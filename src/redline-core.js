// redline-anywhere — engine core (store-agnostic, no build step)
//
// page-freeze model: a chosen content container's initial HTML is frozen as
// the "original"; the container becomes contenteditable and the diff between
// the frozen original and the live edited copy IS the annotation, rendered
// just-in-time with jsdiff (global `Diff`, vendored in vendor/diff.js).
//
// modules (all under window.Redline):
//   Redline.granularity — smart diff pipeline: word-anchor -> run-merge -> char-refine
//   Redline.anchors     — quote+context comment anchors with fuzzy re-anchor
//   Redline.core        — caret map, debounce/IME reducer, undo stack,
//                         attribution compose, block pairing, render engine,
//                         pluggable pref store (author + granularity + ui prefs)
//   Redline.doc         — .redline.json export/validate (schema only; the
//                         chain/comments store itself is an injected adapter)
(() => {
  "use strict";
  if (typeof Diff === "undefined") {
    console.error("[redline] jsdiff missing (load vendor/diff.js first)");
    return;
  }
  if (window.Redline) return;   // idempotent: never redefine a live engine

  // =========================================================================
  // Redline.granularity — smart display granularity (pure pipeline over jsdiff)
  // stage 1 word-anchor (diffWordsWithSpace) -> stage 2 run-merge (absorb
  // trivial equal slivers flanked by changes; collapse each change group to
  // one del + one ins) -> stage 3 char-refine (short, similar, whitespace-free
  // del/ins pairs re-diff with diffChars so typo fixes render surgically).
  //
  // token-stream invariant (required by the renderer's offset bookkeeping):
  // concat(removed values + equal values) === original text, and
  // concat(added values + equal values) === edited text, in stream order.
  const granularity = (() => {
    // pinned judgment constants
    const SLIVER_MAX_NONSPACE = 3;   // equal runs with <= this many non-space chars are absorbable
    const REFINE_MAX_LEN = 25;       // char-refine only when both sides are <= this long...
    const REFINE_MIN_OVERLAP = 0.6;  // ...and overlap = equalChars / max(lenA, lenB) >= this

    const isChange = (t) => !!(t.added || t.removed);
    const nonSpace = (s) => s.replace(/\s/g, "").length;
    const isSliver = (t) => !isChange(t) && nonSpace(t.value) <= SLIVER_MAX_NONSPACE;

    // stage 2: collapse each maximal group of changes-plus-absorbed-slivers
    // into one del token + one ins token. an equal run is absorbed only when
    // it is a sliver AND flanked by changes on both sides.
    const mergeRuns = (toks) => {
      const out = [];
      let i = 0;
      while (i < toks.length) {
        if (!isChange(toks[i])) { out.push(toks[i]); i++; continue; }
        let del = "", ins = "", j = i, absorbed = false;
        while (j < toks.length) {
          const t = toks[j];
          if (isChange(t)) {
            if (t.removed) del += t.value; else ins += t.value;
            j++;
          } else if (isSliver(t) && j + 1 < toks.length && isChange(toks[j + 1])) {
            del += t.value; ins += t.value; j++;   // absorbed: lives on both sides
            absorbed = true;
          } else break;
        }
        // groups that absorbed a sliver span multiple words: mark them so
        // stage 3 never char-refines a merged phrase back into confetti
        if (del) out.push(absorbed ? { value: del, removed: true, merged: true }
                                   : { value: del, removed: true });
        if (ins) out.push(absorbed ? { value: ins, added: true, merged: true }
                                   : { value: ins, added: true });
        i = j;
      }
      return out;
    };

    // stage 3 predicate: char-overlap ratio = equal chars of diffChars(a, b)
    // over max(len) — the symmetric 2*eq/(lenA+lenB) form re-fragments real
    // word rewrites and was rejected when this pipeline was validated.
    const charOverlap = (a, b, diffChars) => {
      if (!a.length || !b.length) return 0;
      let eq = 0;
      for (const t of diffChars(a, b)) if (!isChange(t)) eq += t.value.length;
      return eq / Math.max(a.length, b.length);
    };

    // char-refine is for IN-WORD fixes only: never on merged phrase groups,
    // and never across whitespace (word anchoring guarantees a true typo pair
    // is a single whitespace-free token on each side)
    const shouldRefine = (delTok, insTok, diffChars) => {
      if (delTok.merged || insTok.merged) return false;
      const del = delTok.value, ins = insTok.value;
      if (/\s/.test(del) || /\s/.test(ins)) return false;
      return del.length <= REFINE_MAX_LEN && ins.length <= REFINE_MAX_LEN &&
        charOverlap(del, ins, diffChars) >= REFINE_MIN_OVERLAP;
    };

    // full pipeline: word tokens -> merged runs -> per-pair char refinement
    const smartDiff = (oldText, newText, D) => {
      const merged = mergeRuns(D.diffWordsWithSpace(oldText, newText));
      const out = [];
      for (let i = 0; i < merged.length; i++) {
        const t = merged[i];
        const n = merged[i + 1];
        if (t.removed && n && n.added) {
          if (shouldRefine(t, n, D.diffChars))
            out.push(...D.diffChars(t.value, n.value));
          else { out.push(t); out.push(n); }
          i++;
        } else out.push(t);
      }
      return out;
    };

    return {
      SLIVER_MAX_NONSPACE, REFINE_MAX_LEN, REFINE_MIN_OVERLAP,
      isChange, isSliver, mergeRuns, charOverlap, shouldRefine, smartDiff,
    };
  })();

  // =========================================================================
  // Redline.anchors — quote+context comment anchors (pure module)
  // extraction (selection text + <=32-char prefix/suffix + blockHint) and
  // re-anchoring (exact-near-hint -> exact-anywhere -> whitespace-normalized
  // fuzzy -> orphan). operates entirely in EDITED-TEXT space: callers pass
  // block texts with del-island text already excluded, so anchors never see
  // redline residue. fuzzy similarity is a char-bigram dice coefficient —
  // position-independent, cheap, good enough to separate "lightly edited
  // quote" from "heavy rewrite".
  const anchors = (() => {
    // pinned judgment constants
    const CTX_MAX = 32;          // prefix/suffix capture length
    const HINT_RADIUS = 2;       // "near hint" = within this many blocks
    const HINT_CTX_MIN = 0.5;    // near-hint exact match must keep >= half its context
    const FUZZY_MIN_SIM = 0.6;   // dice similarity floor for the fuzzy stage
    const FUZZY_MIN_LEN = 4;     // quotes shorter than this never fuzzy-match

    const makeAnchor = (blockTexts, blockIdx, start, end) => {
      const t = blockTexts[blockIdx];
      if (t === undefined || start < 0 || end > t.length || start >= end)
        throw new Error("makeAnchor: bad selection");
      return {
        exact: t.slice(start, end),
        prefix: t.slice(Math.max(0, start - CTX_MAX), start),
        suffix: t.slice(end, end + CTX_MAX),
        blockHint: blockIdx,
      };
    };

    const occurrences = (hay, needle) => {
      const out = [];
      if (!needle) return out;
      let i = hay.indexOf(needle);
      while (i >= 0) { out.push(i); i = hay.indexOf(needle, i + 1); }
      return out;
    };

    // contiguous context agreement around an occurrence, 0..1 — a contiguous
    // run outward from the occurrence, NOT a bag of chars (bag scoring lets
    // shuffled contexts tie with intact ones)
    const ctxScore = (text, start, end, prefix, suffix) => {
      const denom = prefix.length + suffix.length;
      if (!denom) return 1;
      let m = 0;
      for (let i = 1; i <= prefix.length; i++) {
        if (text[start - i] === prefix[prefix.length - i]) m++; else break;
      }
      for (let i = 0; i < suffix.length; i++) {
        if (text[end + i] === suffix[i]) m++; else break;
      }
      return m / denom;
    };

    // whitespace-normalize with an index map back into the raw string
    const normalize = (s) => {
      let text = "";
      const map = [];
      let wsStart = -1, started = false;
      for (let k = 0; k < s.length; k++) {
        const c = s[k];
        if (/\s/.test(c)) { if (wsStart < 0) wsStart = k; continue; }
        if (wsStart >= 0 && started) { text += " "; map.push(wsStart); }
        wsStart = -1;
        text += c; map.push(k);
        started = true;
      }
      return { text, map };
    };

    // char-bigram dice similarity, 0..1 (multiset intersection)
    const bigrams = (s) => {
      const m = new Map();
      for (let i = 0; i < s.length - 1; i++) {
        const b = s.slice(i, i + 2);
        m.set(b, (m.get(b) || 0) + 1);
      }
      return m;
    };
    const dice = (a, b) => {
      if (a === b) return a.length ? 1 : 0;
      if (a.length < 2 || b.length < 2) return 0;
      const A = bigrams(a), B = bigrams(b);
      let inter = 0, an = 0, bn = 0;
      for (const [g, c] of A) { an += c; if (B.has(g)) inter += Math.min(c, B.get(g)); }
      for (const c of B.values()) bn += c;
      return (2 * inter) / (an + bn);
    };

    // returns {blockIdx, start, end, method: "exact-hint"|"exact"|"fuzzy", sim}
    // in edited-text space, or null (orphan — never a wrong span).
    const reanchor = (anchor, blockTexts) => {
      const { exact, prefix, suffix, blockHint } = anchor;
      if (!exact) return null;

      const cands = [];
      for (let bi = 0; bi < blockTexts.length; bi++) {
        for (const pos of occurrences(blockTexts[bi], exact)) {
          cands.push({
            blockIdx: bi, start: pos, end: pos + exact.length,
            ctx: ctxScore(blockTexts[bi], pos, pos + exact.length, prefix, suffix),
            dist: Math.abs(bi - blockHint),
          });
        }
      }
      // context beats hint proximity: two identical sentences in different
      // blocks resolve by their surroundings first, hint only breaks ties
      const byBest = (a, b) => (b.ctx - a.ctx) || (a.dist - b.dist) || (a.start - b.start);
      const near = cands.filter((c) => c.dist <= HINT_RADIUS && c.ctx >= HINT_CTX_MIN)
        .sort(byBest);
      if (near.length) {
        const c = near[0];
        return { blockIdx: c.blockIdx, start: c.start, end: c.end, method: "exact-hint", sim: 1 };
      }
      if (cands.length) {
        const c = cands.sort(byBest)[0];
        return { blockIdx: c.blockIdx, start: c.start, end: c.end, method: "exact", sim: 1 };
      }

      // fuzzy: sliding bigram-dice windows over each block's normalized text,
      // context as a tiebreaker, hint as a nudge
      const A = normalize(exact);
      if (A.text.length < FUZZY_MIN_LEN) return null;
      const Ap = normalize(prefix), As = normalize(suffix);
      const L = A.text.length;
      let best = null;
      for (let bi = 0; bi < blockTexts.length; bi++) {
        const N = normalize(blockTexts[bi]);
        if (!N.text.length) continue;
        const lens = [...new Set([Math.round(L * 0.8), L, Math.round(L * 1.25)])]
          .filter((l) => l >= 2 && l <= N.text.length);
        const step = Math.max(1, Math.floor(L / 10));
        const distPen = 0.02 * Math.min(Math.abs(bi - blockHint), 5);
        const consider = (i, len) => {
          if (i < 0 || len < 2 || i + len > N.text.length) return;
          const sim = dice(N.text.slice(i, i + len), A.text);
          if (sim < FUZZY_MIN_SIM) return;
          const cp = Ap.text ? dice(N.text.slice(Math.max(0, i - Ap.text.length), i), Ap.text) : 1;
          const cs = As.text ? dice(N.text.slice(i + len, i + len + As.text.length), As.text) : 1;
          const score = sim + 0.1 * (cp + cs) / 2 - distPen;
          if (!best || score > best.score)
            best = { score, sim, bi, i, len, N };
        };
        for (const len of lens)
          for (let i = 0; i + len <= N.text.length; i += step) consider(i, len);
        // seed candidates where the normalized context matches exactly
        if (Ap.text)
          for (const p of occurrences(N.text, Ap.text)) consider(p + Ap.text.length, L);
        if (As.text)
          for (const p of occurrences(N.text, As.text)) consider(p - L, L);
      }
      if (!best) return null;
      // local refinement: hill-climb the window edges (the slide is strided)
      const { N } = best;
      const stride = Math.max(1, Math.floor(L / 10));
      for (let di = -stride; di <= stride; di++)
        for (let dl = -3; dl <= 3; dl++) {
          const i = best.i + di, len = best.len + dl;
          if (i < 0 || len < 2 || i + len > N.text.length) continue;
          const sim = dice(N.text.slice(i, i + len), A.text);
          if (sim > best.sim) best = { ...best, sim, i, len };
        }
      if (best.sim < FUZZY_MIN_SIM) return null;
      const rawStart = N.map[best.i];
      const rawEnd = N.map[best.i + best.len - 1] + 1;
      return { blockIdx: best.bi, start: rawStart, end: rawEnd, method: "fuzzy", sim: best.sim };
    };

    return {
      CTX_MAX, HINT_RADIUS, HINT_CTX_MIN, FUZZY_MIN_SIM, FUZZY_MIN_LEN,
      makeAnchor, reanchor, normalize, dice, ctxScore, occurrences,
    };
  })();

  // =========================================================================
  // Redline.core — block model, caret map, reducer, undo, attribution, engine
  const core = (() => {
    const BLOCK_SEL = "p,h1,h2,h3,h4,h5,h6,li,blockquote,figcaption,pre,td,th";
    const SIM_THRESHOLD = 0.35; // word-jaccard: below this a block pair is "wildly dissimilar"
    const WINDOW = 2;           // block-pairing realign lookahead
    const DEBOUNCE_MS = 400;    // live re-diff debounce

    const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const escAttr = (s) => esc(s).replace(/"/g, "&quot;");
    const nowSec = () => Math.floor(Date.now() / 1000);

    // ---- pref store: author / granularity / ui toggles ----
    // default adapter = page localStorage (the demo); shells with their own
    // persistence (the extension uses chrome.storage) install a synchronous
    // in-memory cache with write-through via setPrefStore BEFORE mounting.
    const PREF_NS = "redline.anywhere.";
    let prefStore = {
      get: (k) => { try { return localStorage.getItem(PREF_NS + k); } catch { return null; } },
      set: (k, v) => { try { localStorage.setItem(PREF_NS + k, v); } catch { /* ignore */ } },
    };
    const setPrefStore = (s) => { prefStore = s; };
    const prefGet = (k) => prefStore.get(k);
    const prefSet = (k, v) => prefStore.set(k, v);

    // ---- authors: normalization, hues, identity ----
    const AUTHOR_COLORS = {};   // ins hues (del stays the red)
    const PALETTE = ["#188038", "#1a73e8", "#9334e6", "#e37400", "#007b83", "#b80672"];
    let paletteNext = 0;

    const normAuthor = (s) => {
      const a = (s || "").trim().toLowerCase().split(/\s+/)[0]
        .replace(/[^a-z0-9_-]/g, "").slice(0, 32);
      return a || "you";
    };
    const authorColor = (a) => {
      if (!AUTHOR_COLORS[a]) AUTHOR_COLORS[a] = PALETTE[paletteNext++ % PALETTE.length];
      return AUTHOR_COLORS[a];
    };
    const currentAuthor = () => normAuthor(prefGet("author") || "you");
    const setAuthor = (a) => prefSet("author", normAuthor(a));

    // per-author ins hues, injected into the LIGHT DOM head (the redline spans
    // live inside the content container, outside the shadow root)
    let styleEl = null;
    const knownAuthors = new Set();
    const ensureAuthorStyles = (authorList) => {
      let added = false;
      for (const a of authorList) if (!knownAuthors.has(a)) { knownAuthors.add(a); added = true; }
      if (!added) return;
      if (!styleEl) {
        styleEl = document.createElement("style");
        styleEl.setAttribute("data-rl-authors", "1");
        document.head.appendChild(styleEl);
      }
      styleEl.textContent = [...knownAuthors].map((a) => {
        const c = authorColor(a);
        return `ins.rl[data-a="${a}"]{color:${c};text-decoration-color:${c};}`;
      }).join("\n");
    };

    const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const fmtTs = (sec) => {
      const d = new Date(sec * 1000);
      const p = (n) => String(n).padStart(2, "0");
      return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${p(d.getHours())}:${p(d.getMinutes())}`;
    };

    // ---- block model: leaf blocks only; skip overlay-inserted ghosts ----
    const blocksOf = (root) =>
      [...root.querySelectorAll(BLOCK_SEL)].filter(
        (el) => !el.querySelector(BLOCK_SEL) && !el.hasAttribute("data-rl") && !el.closest("[data-rl]"));

    const wordSet = (t) => new Set(t.toLowerCase().split(/\s+/).filter(Boolean));
    const sim = (a, b) => {
      const A = wordSet(a), B = wordSet(b);
      if (!A.size && !B.size) return 1;
      let inter = 0;
      for (const w of A) if (B.has(w)) inter++;
      return inter / (A.size + B.size - inter);
    };

    // pairing: by index, ±WINDOW realign, else whole-block del+ins
    // returns ops: {pair:[oi,ej]} | {del:oi, before:ej} | {ins:ej}
    const pairBlocks = (O, E) => {
      const ops = [];
      let i = 0, j = 0;
      while (i < O.length && j < E.length) {
        if (sim(O[i], E[j]) >= SIM_THRESHOLD) { ops.push({ pair: [i, j] }); i++; j++; continue; }
        let done = false;
        for (let k = 1; k <= WINDOW && !done; k++) {
          if (j + k < E.length && sim(O[i], E[j + k]) >= SIM_THRESHOLD) {
            for (let t = 0; t < k; t++) ops.push({ ins: j + t });
            j += k; done = true;
          } else if (i + k < O.length && sim(O[i + k], E[j]) >= SIM_THRESHOLD) {
            for (let t = 0; t < k; t++) ops.push({ del: i + t, before: j });
            i += k; done = true;
          }
        }
        if (!done) { ops.push({ del: i, before: j }); ops.push({ ins: j }); i++; j++; }
      }
      while (i < O.length) ops.push({ del: i++, before: E.length });
      while (j < E.length) ops.push({ ins: j++ });
      return ops;
    };

    // ---- edited-text space + caret map ----
    // "edited text" of a live block = text content excluding del islands;
    // caret offsets live in that space, so re-rendering the redline around
    // the caret never corrupts it.
    const inDel = (node) => {
      for (let e = node.parentElement; e; e = e.parentElement)
        if (e.matches && e.matches("del.rl,[data-rl]")) return true;
      return false;
    };
    const blockEditedText = (el) => {
      let t = "";
      const w = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) if (!inDel(n)) t += n.nodeValue;
      return t;
    };
    // caret -> edited-text offset (del islands are zero-width)
    const captureCaret = (block) => {
      const sel = getSelection();
      if (!sel.rangeCount) return null;
      const r0 = sel.getRangeAt(0);
      if (!block.contains(r0.startContainer)) return null;
      const r = document.createRange();
      r.selectNodeContents(block);
      r.setEnd(r0.startContainer, r0.startOffset);
      const frag = r.cloneContents();
      let dead = 0;
      frag.querySelectorAll("del.rl,[data-rl]").forEach((d) => { dead += d.textContent.length; });
      return frag.textContent.length - dead;
    };
    // edited-text offset -> caret; when the offset is ambiguous between two
    // DOM positions, the EARLIEST editable text node wins — keeps the caret
    // at the end of a just-typed ins run and before a del island at a boundary
    const restoreCaret = (block, offset) => {
      const sel = getSelection();
      const place = (node, off) => {
        const r = document.createRange();
        r.setStart(node, off); r.collapse(true);
        sel.removeAllRanges(); sel.addRange(r);
      };
      const w = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      let acc = 0, last = null;
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (inDel(n)) continue;
        if (acc + n.nodeValue.length >= offset) return place(n, offset - acc);
        acc += n.nodeValue.length;
        last = n;
      }
      if (last) return place(last, last.nodeValue.length);
      const r = document.createRange();                    // all-del / empty block
      r.selectNodeContents(block); r.collapse(false);
      sel.removeAllRanges(); sel.addRange(r);
    };

    // ---- debounce / IME / selection reducer ----
    // one render per typing burst; zero renders mid-IME-composition; renders
    // deferred while a selection is ranged, firing once after it collapses.
    const initialState = () => ({ composing: false, ranged: false, armed: false, pending: false });
    const reduce = (st, ev) => {
      const s = { ...st };
      const actions = [];
      switch (ev) {
        case "input":
          if (s.composing || s.ranged) s.pending = true;
          else { s.armed = true; actions.push("schedule"); }
          break;
        case "compstart":
          s.composing = true;
          if (s.armed) { s.armed = false; s.pending = true; actions.push("cancel"); }
          break;
        case "compend":
          s.composing = false;
          if (s.pending && !s.ranged) { s.pending = false; s.armed = true; actions.push("schedule"); }
          break;
        case "sel-ranged":
          s.ranged = true;
          if (s.armed) { s.armed = false; s.pending = true; actions.push("cancel"); }
          break;
        case "sel-collapsed":
          s.ranged = false;
          if (s.pending && !s.composing) { s.pending = false; s.armed = true; actions.push("schedule"); }
          break;
        case "timer":
          s.armed = false;
          if (s.composing || s.ranged) s.pending = true;
          else actions.push("render");
          break;
      }
      return { state: s, actions };
    };

    // ---- undo/redo stack ----
    // session-local stack of per-block delta entries over EDITED-TEXT space:
    //   entry = { deltas: [{blockIdx, before, after, caretBefore, caretAfter}],
    //             caretBefore: {blockIdx, off}, caretAfter: {blockIdx, off} }
    // coalescing is by construction: callers checkpoint only at the debounce
    // commit (plus focus change / paste / cut / pre-save). redo branch clears
    // on new input; 200-entry cap; IME guard. structural entries (block count
    // changed) carry opaque before/after payloads.
    const undoStack = (() => {
      const CAP = 200;

      const create = (blockTexts, cap = CAP) => ({
        committed: blockTexts.slice(),      // text at the last checkpoint, per block
        carets: blockTexts.map(() => 0),    // caret at the last quiet point, per block
        entries: [],                        // entries[0..top) undoable, entries[top..) redoable
        top: 0,
        cap,
        composing: false,
      });

      const canUndo = (st) => !st.composing && st.top > 0;
      const canRedo = (st) => !st.composing && st.top < st.entries.length;

      const compStart = (st) => ({ ...st, composing: true });
      const compEnd = (st) => ({ ...st, composing: false });

      // caret moved with NO text change: update the burst-start caret basis
      const noteCaret = (st, idx, off, currentText) => {
        if (idx < 0 || idx >= st.committed.length) return st;
        if (currentText !== undefined && currentText !== st.committed[idx]) return st;
        const carets = st.carets.slice();
        carets[idx] = off;
        return { ...st, carets };
      };

      // internal: append an entry — clears the redo branch, evicts over cap
      const push = (st, entry, committed, carets) => {
        const entries = st.entries.slice(0, st.top);
        entries.push(entry);
        while (entries.length > st.cap) entries.shift();
        return { ...st, entries, top: entries.length, committed, carets };
      };

      // compare ALL current block texts against the committed baseline; push
      // one entry with a delta per changed block. never mid-composition.
      const checkpoint = (st, texts, caretIdx, caretOff) => {
        if (st.composing) return { st, pushed: false };          // IME guard
        if (texts.length !== st.committed.length)
          return { st, pushed: false, structural: true };
        const deltas = [];
        for (let i = 0; i < texts.length; i++) {
          if (texts[i] === st.committed[i]) continue;
          deltas.push({
            blockIdx: i,
            before: st.committed[i],
            after: texts[i],
            caretBefore: st.carets[i],
            caretAfter: i === caretIdx ? caretOff : texts[i].length,
          });
        }
        if (!deltas.length)                                      // quiet point
          return { st: caretIdx >= 0 ? noteCaret(st, caretIdx, caretOff) : st, pushed: false };
        const carrier = deltas.some((d) => d.blockIdx === caretIdx)
          ? caretIdx : deltas[deltas.length - 1].blockIdx;
        const entry = {
          deltas,
          caretBefore: { blockIdx: carrier, off: st.carets[carrier] },
          caretAfter: {
            blockIdx: carrier,
            off: carrier === caretIdx ? caretOff : texts[carrier].length,
          },
        };
        const committed = texts.slice();
        const carets = st.carets.slice();
        for (const d of deltas) carets[d.blockIdx] = d.caretAfter;
        if (caretIdx >= 0 && caretIdx < carets.length) carets[caretIdx] = caretOff;
        return { st: push(st, entry, committed, carets), pushed: true };
      };

      // structural checkpoint (block count changed):
      //   entry = { structural: true, before: {texts, caret, html}, after: {...} }
      const pushStructural = (st, entry) => {
        if (st.composing) return { st, pushed: false };          // IME guard
        const committed = entry.after.texts.slice();
        const carets = committed.map(() => 0);
        const c = entry.after.caret;
        if (c && c.blockIdx >= 0 && c.blockIdx < carets.length) carets[c.blockIdx] = c.off;
        return { st: push(st, entry, committed, carets), pushed: true };
      };

      // side = "before" (undo) | "after" (redo): what the caller must apply
      const applyInfo = (entry, side) => {
        if (entry.structural)
          return { structural: true, entry, sets: null, caret: entry[side].caret };
        return {
          structural: false, entry,
          sets: entry.deltas.map((d) => ({
            blockIdx: d.blockIdx,
            text: side === "before" ? d.before : d.after,
          })),
          caret: side === "before" ? entry.caretBefore : entry.caretAfter,
        };
      };

      const step = (st, dir) => {                                // dir: -1 undo, +1 redo
        if (dir < 0 ? !canUndo(st) : !canRedo(st)) return { st, entry: null };
        const entry = st.entries[dir < 0 ? st.top - 1 : st.top];
        const side = dir < 0 ? "before" : "after";
        let committed, carets;
        if (entry.structural) {
          committed = entry[side].texts.slice();
          carets = committed.map(() => 0);
          const c = entry[side].caret;
          if (c && c.blockIdx >= 0 && c.blockIdx < carets.length) carets[c.blockIdx] = c.off;
        } else {
          committed = st.committed.slice();
          carets = st.carets.slice();
          for (const d of entry.deltas) {
            committed[d.blockIdx] = side === "before" ? d.before : d.after;
            carets[d.blockIdx] = side === "before" ? d.caretBefore : d.caretAfter;
          }
        }
        return { st: { ...st, top: st.top + dir, committed, carets }, entry };
      };

      return {
        CAP, create, checkpoint, pushStructural,
        undo: (st) => step(st, -1), redo: (st) => step(st, +1),
        canUndo, canRedo, applyInfo, compStart, compEnd, noteCaret,
      };
    })();

    // ---- attribution composition over the snapshot chain ----
    // cells: { ch, author, ts, snap, dead: null|{author,ts}, origIdx }
    // equal runs carry attribution forward, inserted runs take the
    // transition's author, deletions become in-place tombstones tied back to
    // snapshot 0 via origIdx (so <del> spans in the 2-way redline are
    // attributable).
    const composeChain = (snapshots, diffChars) => {
      if (!snapshots.length) return [];
      const s0 = snapshots[0];
      let cells = [...s0.text].map((ch, i) => ({
        ch, author: s0.author, ts: s0.ts, snap: 0, dead: null, origIdx: i,
      }));
      for (let k = 1; k < snapshots.length; k++) {
        const { author, ts, text } = snapshots[k];
        const prev = cells.filter((c) => !c.dead).map((c) => c.ch).join("");
        const out = [];
        let p = 0;
        const takeLive = (n, kill) => {
          while (n > 0) {
            while (cells[p] && cells[p].dead) out.push(cells[p++]);
            const c = cells[p++];
            out.push(kill ? { ...c, dead: { author, ts } } : c);
            n--;
          }
        };
        for (const t of diffChars(prev, text)) {
          if (t.added)
            for (const ch of t.value)
              out.push({ ch, author, ts, snap: k, dead: null, origIdx: null });
          else takeLive(t.value.length, !!t.removed);
        }
        while (p < cells.length) out.push(cells[p++]);
        cells = out;
      }
      return cells;
    };

    // snapshot chain [{ts, author, html}] -> lookup structures over
    // concatenated block text
    const buildAttribution = (chain) => {
      const snapText = (html) => {
        const doc = new DOMParser().parseFromString(
          `<article>${html}</article>`, "text/html");
        return blocksOf(doc.querySelector("article"))
          .map((b) => b.textContent).join("\n");
      };
      const snaps = chain.map((s) => ({
        author: normAuthor(s.author), ts: s.ts, text: snapText(s.html),
      }));
      const cells = composeChain(snaps, Diff.diffChars);
      const live = cells.filter((c) => !c.dead);
      const delByOrig = {};
      for (const c of cells) if (c.dead && c.origIdx !== null) delByOrig[c.origIdx] = c.dead;
      return {
        snaps,
        finalText: live.map((c) => c.ch).join(""),
        liveCells: live.map((c) => ({ author: c.author, ts: c.ts, working: false })),
        delByOrig,
        origText: snaps.length ? snaps[0].text : "",
        authors: [...new Set(snaps.map((s) => s.author))],
      };
    };

    // alignment map between two mostly-equal texts: m[toIdx] = fromIdx | -1
    const mapIdx = (fromText, toText) => {
      if (fromText === toText) return null; // identity
      const m = new Array(toText.length).fill(-1);
      let fi = 0, ti = 0;
      for (const t of Diff.diffChars(fromText, toText)) {
        if (t.added) ti += t.value.length;
        else if (t.removed) fi += t.value.length;
        else {
          for (let k = 0; k < t.value.length; k++) m[ti + k] = fi + k;
          fi += t.value.length; ti += t.value.length;
        }
      }
      return m;
    };

    const GRANULARITIES = ["smart", "words", "chars"];
    const loadGranularity = () => {
      const g = prefGet("granularity");
      return GRANULARITIES.includes(g) ? g : "smart";
    };
    const saveGranularity = (g) => prefSet("granularity", g);

    // ---- render engine (shared by edit + review modes) ----
    // opts: { pc, oBlocks, editable, getChip, onCounts, granularity }
    // known limitation (accepted): inline markup (links/code/bold) inside
    // CHANGED blocks is flattened to plain text in the rendered redline;
    // untouched blocks keep their markup byte-faithful via the clean stash.
    const createEngine = (opts) => {
      const pc = opts.pc;
      const oText = opts.oBlocks.map((b) => b.textContent);
      const origStarts = [];
      { let acc = 0; for (const t of oText) { origStarts.push(acc); acc += t.length + 1; } }
      const engineOrigText = oText.join("\n");

      const st = {
        granularity: opts.granularity || "smart",
        attr: null,
        ops: [],
        ghosts: [],
        blockCount: -1,      // live block count at the last full render
        liveMap: undefined,  // live idx -> attr.finalText idx (null = identity)
        origMap: undefined,  // engine orig idx -> attr.origText idx
        eText: [], liveStarts: [],
      };

      const chip = () => normAuthor(opts.getChip ? opts.getChip() : currentAuthor());

      // attribution lookups (null attr -> spans carry no author data)
      const liveAuthorAt = (i) => {
        const a = st.attr;
        if (!a) return null;
        const ai = st.liveMap === null ? i : (st.liveMap ? st.liveMap[i] : -1);
        if (ai == null || ai < 0 || ai >= a.liveCells.length)
          return { author: chip(), ts: nowSec(), working: true }; // typed since last save
        return a.liveCells[ai];
      };
      const delAuthorAt = (i) => {
        const a = st.attr;
        if (!a) return null;
        const ai = st.origMap === null ? i : (st.origMap ? st.origMap[i] : -1);
        const d = ai >= 0 && ai != null ? a.delByOrig[ai] : null;
        return d || { author: chip(), ts: nowSec(), working: true }; // deleted since last save
      };

      // group consecutive chars by identical attribution into one span
      const runsHtml = (tag, text, at, lookup) => {
        if (!st.attr) {
          const extra = tag === "del" ? ' contenteditable="false"' : "";
          return `<${tag} class="rl"${extra}>${esc(text)}</${tag}>`;
        }
        let html = "", i = 0;
        while (i < text.length) {
          const a = lookup(at + i);
          let j = i + 1;
          while (j < text.length) {
            const b = lookup(at + j);
            if (b.author !== a.author || b.ts !== a.ts || !!b.working !== !!a.working) break;
            j++;
          }
          const extra = (tag === "del" ? ' contenteditable="false"' : "") +
            ` data-a="${escAttr(a.author)}" data-ts="${a.ts}"` +
            (a.working ? ' data-w="1"' : "");
          html += `<${tag} class="rl"${extra}>${esc(text.slice(i, j))}</${tag}>`;
          i = j;
        }
        return html;
      };

      const renderTokens = (toks, origAt, liveAt) => {
        let html = "", op = origAt, lp = liveAt;
        for (const t of toks) {
          if (t.added) { html += runsHtml("ins", t.value, lp, liveAuthorAt); lp += t.value.length; }
          else if (t.removed) { html += runsHtml("del", t.value, op, delAuthorAt); op += t.value.length; }
          else { html += esc(t.value); op += t.value.length; lp += t.value.length; }
        }
        return html;
      };

      const liveBlocks = () => blocksOf(pc);

      const refreshLiveText = () => {
        const blocks = liveBlocks();
        st.eText = blocks.map(blockEditedText);
        st.liveStarts = [];
        let acc = 0;
        for (const t of st.eText) { st.liveStarts.push(acc); acc += t.length + 1; }
        const liveGlobal = st.eText.join("\n");
        if (st.attr) {
          st.liveMap = mapIdx(st.attr.finalText, liveGlobal);
          st.origMap = mapIdx(st.attr.origText, engineOrigText);
        }
        return blocks;
      };

      // default "smart" = word-anchor -> run-merge -> char-refine.
      // display-only: counts stay diffChars-accurate, caret/undo/attribution
      // machinery untouched.
      const diffFn = () => {
        if (st.granularity === "words") return Diff.diffWordsWithSpace;
        if (st.granularity === "chars") return Diff.diffChars;
        return (o, e) => granularity.smartDiff(o, e, Diff);
      };

      const stashClean = (el) => {
        if (el.__rlClean === undefined) {
          // display-only comment highlights must never enter the stash —
          // unwrap them from a clone (text kept, span dropped)
          const c = el.cloneNode(true);
          c.querySelectorAll("span.rl-cmt").forEach((s) => {
            while (s.firstChild) s.parentNode.insertBefore(s.firstChild, s);
            s.remove();
          });
          el.__rlClean = c.innerHTML;
          el.__rlCleanText = blockEditedText(el);
        }
      };

      const blockCounts = (oi, ej) => {
        let ins = 0, del = 0;
        for (const t of Diff.diffChars(oText[oi], st.eText[ej])) {
          if (t.added) ins += t.value.length;
          else if (t.removed) del += t.value.length;
        }
        return { ins, del };
      };

      const counts = { changed: 0, ins: 0, del: 0, perBlock: {} };
      const pushCounts = () => {
        if (!opts.onCounts) return;
        opts.onCounts(
          `<b>${counts.changed}</b> block${counts.changed === 1 ? "" : "s"} changed · ` +
          `<b>+${counts.ins}</b> / <b>−${counts.del}</b> chars`);
      };
      const recount = () => {
        counts.changed = 0; counts.ins = 0; counts.del = 0;
        for (const k of Object.keys(counts.perBlock)) {
          const c = counts.perBlock[k];
          counts.changed++; counts.ins += c.ins; counts.del += c.del;
        }
        pushCounts();
      };

      const renderPair = (blocks, oi, ej) => {
        const target = blocks[ej];
        if (!target) return;
        if (oText[oi] === st.eText[ej]) {
          delete counts.perBlock["p" + ej];
          if (target.__rlWrit) {           // block returned to original text
            target.innerHTML =
              target.__rlClean !== undefined && target.__rlCleanText === st.eText[ej]
                ? target.__rlClean : esc(st.eText[ej]);
            target.classList.remove("rl-changed");
            target.__rlWrit = false;
          }
          return;
        }
        stashClean(target);
        target.__rlWrit = true;
        target.innerHTML = renderTokens(diffFn()(oText[oi], st.eText[ej]),
                                        origStarts[oi], st.liveStarts[ej]);
        target.classList.add("rl-changed");
        counts.perBlock["p" + ej] = blockCounts(oi, ej);
      };

      const renderAll = () => {
        // reset ghosts from the previous render
        for (const g of st.ghosts) g.remove();
        st.ghosts = [];
        const blocks = refreshLiveText();
        st.blockCount = blocks.length;
        st.ops = pairBlocks(oText, st.eText);
        counts.perBlock = {};
        const caretBlock = opts.editable ? blocks.find((b) => {
          const s = getSelection();
          return s.rangeCount && b.contains(s.getRangeAt(0).startContainer);
        }) : null;
        const caret = caretBlock ? captureCaret(caretBlock) : null;

        for (const op of st.ops) {
          if (op.pair) renderPair(blocks, op.pair[0], op.pair[1]);
          else if (op.ins !== undefined) {
            const target = blocks[op.ins];
            if (!target) continue;
            stashClean(target);
            target.__rlWrit = true;
            target.innerHTML = runsHtml("ins", st.eText[op.ins], st.liveStarts[op.ins], liveAuthorAt);
            target.classList.add("rl-changed");
            counts.perBlock["i" + op.ins] = { ins: st.eText[op.ins].length, del: 0 };
          } else if (op.del !== undefined) {
            const src = opts.oBlocks[op.del];
            const ghost = document.createElement(src.tagName);
            ghost.className = "rl-del-block rl-changed";
            ghost.setAttribute("data-rl", "1");
            ghost.contentEditable = "false";
            ghost.innerHTML = runsHtml("del", oText[op.del], origStarts[op.del], delAuthorAt);
            const anchor = blocks[op.before];
            if (anchor) anchor.before(ghost);
            else pc.appendChild(ghost);
            st.ghosts.push(ghost);
            counts.perBlock["d" + op.del] = { ins: 0, del: oText[op.del].length };
          }
        }
        recount();
        if (caretBlock && caret !== null) restoreCaret(caretBlock, caret);
      };

      // re-diff a single (active) block; falls back to renderAll when the
      // block structure changed (enter/paste created or removed blocks)
      const renderBlock = (el) => {
        const blocks = refreshLiveText();
        const ej = blocks.indexOf(el);
        if (ej < 0 || blocks.length !== st.blockCount) return renderAll();
        const op = st.ops.find((o) => (o.pair && o.pair[1] === ej) || o.ins === ej);
        if (!op) return renderAll();
        const caret = opts.editable ? captureCaret(el) : null;
        if (op.pair) renderPair(blocks, op.pair[0], ej);
        else {
          stashClean(el);
          el.__rlWrit = true;
          el.innerHTML = runsHtml("ins", st.eText[ej], st.liveStarts[ej], liveAuthorAt);
          el.classList.add("rl-changed");
          counts.perBlock["i" + ej] = { ins: st.eText[ej].length, del: 0 };
        }
        recount();
        if (caret !== null) restoreCaret(el, caret);
      };

      return {
        renderAll, renderBlock, liveBlocks,
        blockCountChanged: () => liveBlocks().length !== st.blockCount,
        setGranularity: (g) => { st.granularity = g; renderAll(); },
        setAttribution: (attr) => {
          st.attr = attr;
          if (attr) ensureAuthorStyles(attr.authors.concat([chip()]));
        },
        getAttr: () => st.attr,
      };
    };

    return {
      BLOCK_SEL, DEBOUNCE_MS,
      esc, escAttr, nowSec, fmtTs,
      setPrefStore, prefGet, prefSet,
      normAuthor, currentAuthor, setAuthor, authorColor, ensureAuthorStyles,
      blocksOf, inDel, blockEditedText, pairBlocks,
      captureCaret, restoreCaret,
      initialState, reduce,
      undo: undoStack,
      composeChain, buildAttribution, mapIdx,
      loadGranularity, saveGranularity, createEngine,
    };
  })();

  // =========================================================================
  // Redline.doc — the .redline.json interchange schema (store-agnostic).
  // snapshot chain: [{ts, author, html}], chain[0] = the frozen original.
  // comments: [{id, author, ts, body, anchor, resolved, replies}].
  const doc = (() => {
    const exportDoc = (chain, comments) => ({
      format: "redline.json", version: 1,
      exportedAt: core.nowSec(), chain, comments,
    });
    const validateDoc = (d) =>
      d && d.format === "redline.json" &&
      Array.isArray(d.chain) && d.chain.length >= 1 &&
      d.chain.every((s) => typeof s.html === "string" && typeof s.ts === "number") &&
      Array.isArray(d.comments);
    return { exportDoc, validateDoc };
  })();

  window.Redline = { granularity, anchors, core, doc, version: "0.2.0" };
})();
