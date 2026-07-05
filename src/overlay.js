// redline-anywhere — overlay UI (shadow-DOM toolbar / rail / popovers)
//
// Redline.overlay.mount(opts) drops the full redline chrome onto a chosen
// content container. requires redline-core.js (window.Redline) first.
//
// opts:
//   container       — the content element to freeze + edit (required)
//   store           — {loadChain, saveChain, loadComments, saveComments};
//                     each may be sync or return a promise (required)
//   exportName      — basename for the .redline.json download (default "page")
//   onReset         — optional; shown as a "reset" button when provided
//   onDataReplaced  — optional; called after a successful import persisted
//                     (the demo reloads; the extension remounts in place)
//
// returns a handle: { unmount, save, isDirty, getCleanHtml, getState }.
// unmount() saves if dirty, removes every listener/timer/DOM node the mount
// added, and restores the container's pre-mount HTML.
//
// shadow-boundary note (the ONE place selection APIs cross it): the content
// container is LIGHT DOM and every piece of overlay chrome is SHADOW DOM.
// selection and caret reads — captureCaret/restoreCaret, caretNow(),
// selectionInfo() — all call document.getSelection(), which only reports
// light-DOM ranges, i.e. ranges inside the container. nothing inside the
// shadow root is ever selected through those APIs; events originating in the
// shadow root are recognized via composedPath() and skipped by the
// container-side handlers.
(() => {
  "use strict";

  const mount = async (opts) => {
    const RL = window.Redline.core;
    const RA = window.Redline.anchors;
    const RD = window.Redline.doc;
    const pc = opts.container;
    if (!pc) { console.error("[redline] overlay: no container"); return null; }
    const store = opts.store;
    if (!store) { console.error("[redline] overlay: no store adapter"); return null; }

    // every listener added outside the shadow root goes through listen() so
    // unmount() can tear the overlay down without a page reload
    const disposers = [];
    const listen = (t, ev, fn, o) => {
      t.addEventListener(ev, fn, o);
      disposers.push(() => t.removeEventListener(ev, fn, o));
    };
    const persist = (p, what) =>
      Promise.resolve(p).catch((e) => console.warn(`[redline] ${what} failed:`, e));

    // ---- page-freeze: capture the pristine original BEFORE any restore ----
    const pristineHtml = pc.innerHTML;
    let chain = (await store.loadChain()) ||
      [{ ts: RL.nowSec(), author: "original", html: pristineHtml }];
    let comments = (await store.loadComments()) || [];
    // the live edited copy (clean html, no redline residue) — restored from
    // the last snapshot, plus whatever is typed on top of it this session
    let currentCleanHtml = chain[chain.length - 1].html;
    let author = RL.currentAuthor();
    let mode = "edit";
    let dirty = false;
    let engine = null;

    // original blocks come from chain[0] (the frozen original), parsed once
    const odoc = new DOMParser().parseFromString(
      `<article>${chain[0].html}</article>`, "text/html");
    const oBlocks = RL.blocksOf(odoc.querySelector("article"));

    // ---- shadow host ----
    // host sits at the body origin (body margin is neutralized by using page
    // coordinates), so children absolutely positioned inside the shadow root
    // use document/page coordinates directly
    const host = document.createElement("div");
    host.id = "redline-overlay";
    host.style.cssText = "position:absolute;left:0;top:0;width:0;height:0;";
    document.body.appendChild(host);
    const root = host.attachShadow({ mode: "open" });
    const shadowStyle = document.createElement("style");
    shadowStyle.textContent = SHADOW_CSS();   // defined at the bottom of this file
    root.appendChild(shadowStyle);
    // event helper: did this composed event originate inside the overlay?
    const fromOverlay = (e) => {
      const t = e.composedPath && e.composedPath()[0];
      return !!(t && t.getRootNode && t.getRootNode() === root);
    };
    const pathMatches = (e, sel) =>
      (e.composedPath ? e.composedPath() : []).some(
        (n) => n.nodeType === 1 && n.matches && n.matches(sel));

    // ---- toolbar (dashboard taste: mono, lowercase, dark panel) ----
    const bar = document.createElement("div");
    bar.id = "rl-toolbar";
    const MODES = ["edit", "review", "clean", "original"];
    bar.innerHTML =
      '<span class="rl-brand"><span class="rl-dot" id="rl-dot"></span>redline</span>' +
      MODES.map((m) =>
        `<a class="rl-mode${m === "edit" ? " on" : ""}" href="#" data-mode="${m}">${m}</a>`
      ).join('<span class="rl-sep">·</span>') +
      '<button id="rl-author" class="rl-chip" title="editing as — click to change (persists)"></button>' +
      '<button id="rl-undo" title="undo (⌘z) — session-local, one step per typing burst" disabled>undo</button>' +
      '<span class="rl-sep">·</span>' +
      '<button id="rl-redo" title="redo (⇧⌘z / ⌘y)" disabled>redo</button>' +
      '<button id="rl-save" title="append a snapshot to the local chain (⌘s)">save</button>' +
      '<span class="rl-counts" id="rl-counts"></span>' +
      '<select id="rl-gran" title="diff granularity — smart: phrase-level rewrites, char-level typo fixes">' +
      '<option value="smart">smart</option><option value="words">words</option><option value="chars">chars</option></select>' +
      '<span class="rl-legend" id="rl-legend"></span>' +
      '<button id="rl-export" class="rl-ghost" title="download .redline.json (chain + comments)">export</button>' +
      '<button id="rl-import" class="rl-ghost" title="restore from a .redline.json file">import</button>' +
      '<button id="rl-reset" class="rl-ghost" title="discard everything, back to the pristine page">reset</button>' +
      '<span class="rl-status" id="rl-status">live redline · local only</span>' +
      '<input type="file" id="rl-file" accept=".json,application/json" style="display:none">';
    root.appendChild(bar);

    const $ = (sel) => root.querySelector(sel);
    const dot = $("#rl-dot");
    const statusEl = $("#rl-status");
    const saveBtn = $("#rl-save");
    const undoBtn = $("#rl-undo");
    const redoBtn = $("#rl-redo");
    const chipBtn = $("#rl-author");
    const countsEl = $("#rl-counts");
    const legendEl = $("#rl-legend");
    const gran = $("#rl-gran");
    gran.value = RL.loadGranularity();

    const setStatus = (text, cls) => {
      statusEl.className = "rl-status" + (cls ? " " + cls : "");
      statusEl.textContent = text;
    };
    const stamp = () => new Date().toTimeString().slice(0, 8);
    const setDirty = (v) => {
      dirty = v;
      dot.classList.toggle("dirty", v);
      if (v) setStatus("unsaved edits");
    };
    listen(window, "beforeunload", (e) => {
      if (!dirty) return;
      e.preventDefault();
      e.returnValue = "";
    });

    const refreshChip = () => { chipBtn.textContent = author; };
    refreshChip();
    chipBtn.addEventListener("click", () => {
      const v = prompt("author (a-z0-9_-, max 32):", author);
      if (v === null) return;
      author = RL.normAuthor(v);
      RL.setAuthor(author);
      refreshChip();
      refreshLegend();
    });

    const legendHtml = (authorList) =>
      authorList.filter((a) => a !== "original").map((a) =>
        `<span class="rl-swatch" style="background:${RL.authorColor(a)}"></span>${RL.esc(a)}`
      ).join(" ");
    const refreshLegend = () => {
      const attr = engine && engine.getAttr();
      const authorList = attr ? [...new Set(attr.authors.concat([author]))] : [author];
      RL.ensureAuthorStyles(authorList);
      legendEl.innerHTML = legendHtml(authorList);
    };

    // ---- attribution (composed locally from the chain, no server) ----
    let attr = null;
    const recomposeAttribution = () => {
      try {
        attr = RL.buildAttribution(chain);
        if (engine) engine.setAttribution(attr);
        refreshLegend();
      } catch (e) {
        console.warn("[redline] attribution compose failed:", e);
      }
    };

    // ---- hover tooltip (lives in the shadow root, tracks light-DOM spans) --
    const tip = document.createElement("div");
    tip.id = "rl-tooltip";
    root.appendChild(tip);
    const hideTip = () => { tip.style.display = "none"; };
    listen(document, "mouseover", (e) => {
      const span = e.target.closest && e.target.closest("ins.rl,del.rl");
      if (!span || !span.getAttribute("data-a") || !pc.contains(span)) return hideTip();
      const kind = span.tagName === "INS" ? "added" : "deleted";
      const a = span.getAttribute("data-a");
      const ts = +span.getAttribute("data-ts");
      tip.textContent = `${kind} by ${a} · ${RL.fmtTs(ts)}` +
        (span.hasAttribute("data-w") ? " · unsaved" : "");
      tip.style.display = "block";
      tip.style.visibility = "hidden";
      const r = span.getBoundingClientRect();
      let left = r.left + scrollX;
      left = Math.max(4, Math.min(left, scrollX + innerWidth - tip.offsetWidth - 4));
      tip.style.left = left + "px";
      tip.style.top = (r.top + scrollY - tip.offsetHeight - 6) + "px";
      tip.style.visibility = "visible";
    });
    listen(window, "scroll", hideTip, { passive: true });

    // ---- serialization: PURE edited content (no overlay residue ever) ----
    const stripCommentSpans = (n) => {
      n.querySelectorAll("span.rl-cmt").forEach((el) => {
        while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el);
        el.remove();
      });
    };
    const cleanBlockHtml = (el) => {
      const c = el.cloneNode(true);
      stripCommentSpans(c);
      c.querySelectorAll("del.rl,[data-rl]").forEach((d) => d.remove());
      c.querySelectorAll("ins.rl").forEach((i) => {
        while (i.firstChild) i.parentNode.insertBefore(i.firstChild, i);
        i.remove();
      });
      return c.innerHTML;
    };
    const extract = () => {
      const clone = pc.cloneNode(true);
      // blocks whose edited text still equals their pre-render text get their
      // stashed clean markup back — the redline flattens inline markup in
      // CHANGED blocks; this keeps every untouched block byte-faithful
      const liveBlocks = engine ? engine.liveBlocks() : [];
      const cloneBlocks = RL.blocksOf(clone);
      if (cloneBlocks.length === liveBlocks.length) {
        liveBlocks.forEach((live, i) => {
          if (live.__rlClean !== undefined &&
              RL.blockEditedText(live) === live.__rlCleanText)
            cloneBlocks[i].innerHTML = live.__rlClean;
        });
      }
      stripCommentSpans(clone);
      clone.querySelectorAll("[data-rl]").forEach((el) => el.remove());
      clone.querySelectorAll("del.rl").forEach((el) => el.remove());
      clone.querySelectorAll("ins.rl").forEach((el) => {
        while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el);
        el.remove();
      });
      clone.querySelectorAll("[contenteditable]").forEach((el) => el.removeAttribute("contenteditable"));
      clone.querySelectorAll(".rl-changed").forEach((el) => {
        el.classList.remove("rl-changed");
        if (!el.getAttribute("class")) el.removeAttribute("class");
      });
      return clone.innerHTML;
    };

    // ---- engine lifecycle + modes ----
    const buildEngine = () => {
      engine = RL.createEngine({
        pc,
        oBlocks,
        editable: mode === "edit",
        getChip: () => author,
        onCounts: (html) => { countsEl.innerHTML = html; },
        granularity: gran.value,
      });
      if (attr) engine.setAttribution(attr);
    };

    const enterMode = (m) => {
      if (m === mode && engine) return;
      // capture unsaved edits before tearing down the redline view
      if ((mode === "edit" || mode === "review") && engine)
        currentCleanHtml = extract();
      engine = null;
      countsEl.innerHTML = "";
      mode = m;
      bar.querySelectorAll("a.rl-mode").forEach((a) =>
        a.classList.toggle("on", a.getAttribute("data-mode") === m));
      pc.classList.toggle("rl-editing", m === "edit");
      if (m === "original") {
        pc.contentEditable = "false";
        pc.innerHTML = chain[0].html;
      } else if (m === "clean") {
        pc.contentEditable = "false";
        pc.innerHTML = currentCleanHtml;
      } else {
        pc.contentEditable = m === "edit" ? "true" : "false";
        pc.innerHTML = currentCleanHtml;
        buildEngine();
        engine.renderAll();
        if (m === "edit") initUndo();   // session stack rebased on mode entry
      }
      repaint();   // comments repaint (hides rail/highlights outside edit+review)
    };
    bar.querySelectorAll("a.rl-mode").forEach((a) => {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        enterMode(a.getAttribute("data-mode"));
      });
    });

    gran.addEventListener("change", () => {
      RL.saveGranularity(gran.value);
      if (engine) engine.setGranularity(gran.value);
    });

    // ---- live re-diff: reducer-driven debounce ----
    let redState = RL.initialState();
    let timer = null;
    let activeBlock = null;

    const doRender = () => {
      if (!engine) return;
      if (activeBlock && !engine.blockCountChanged() && pc.contains(activeBlock))
        engine.renderBlock(activeBlock);
      else engine.renderAll();
      checkpointNow();                    // debounce commit = undo checkpoint
    };
    const dispatch = (ev) => {
      const { state, actions } = RL.reduce(redState, ev);
      redState = state;
      for (const a of actions) {
        if (a === "cancel") { clearTimeout(timer); timer = null; }
        if (a === "schedule") { clearTimeout(timer); timer = setTimeout(() => dispatch("timer"), RL.DEBOUNCE_MS); }
        if (a === "render") doRender();
      }
    };

    listen(pc, "input", () => {
      if (mode !== "edit") return;
      setDirty(true);
      const sel = getSelection();
      if (sel.rangeCount) {
        let n = sel.getRangeAt(0).startContainer;
        if (n.nodeType === 3) n = n.parentElement;
        const block = n && n.closest ? n.closest(RL.BLOCK_SEL) : null;
        activeBlock = block && pc.contains(block) ? block : null;
      }
      dispatch("input");
    });
    listen(pc, "compositionstart", () => {
      if (ust) { ust = RL.undo.compStart(ust); undoButtons(); }   // IME guard
      dispatch("compstart");
    });
    listen(pc, "compositionend", () => {
      if (ust) { ust = RL.undo.compEnd(ust); undoButtons(); }
      dispatch("compend");
    });
    listen(document, "selectionchange", () => {
      const sel = getSelection();
      if (!sel.rangeCount || !pc.contains(sel.anchorNode)) return;
      dispatch(sel.isCollapsed ? "sel-collapsed" : "sel-ranged");
      if (!ust || !sel.isCollapsed || mode !== "edit") return;
      const c = caretNow();
      if (!c) return;
      if (c.blockIdx !== lastCaretBlockIdx) {   // focus moved to another block:
        lastCaretBlockIdx = c.blockIdx;         // commit any pending burst first
        checkpointNow();
      }
      // quiet caret move: update the burst-start basis (no-op while dirty)
      ust = RL.undo.noteCaret(ust, c.blockIdx, c.off, RL.blockEditedText(c.block));
    });

    // ---- undo/redo wiring ----
    let ust = null;             // stack state (session-local; unmount clears it)
    let committedSnap = null;   // clean article snapshot at the last checkpoint
    let lastCaretBlockIdx = -1;

    const undoButtons = () => {
      undoBtn.disabled = !(ust && RL.undo.canUndo(ust));
      redoBtn.disabled = !(ust && RL.undo.canRedo(ust));
    };
    const liveBlocksNow = () => (engine ? engine.liveBlocks() : RL.blocksOf(pc));
    const blockTexts = () => liveBlocksNow().map(RL.blockEditedText);
    const caretNow = () => {                    // -> {blockIdx, off, block} | null
      const sel = getSelection();
      if (!sel.rangeCount) return null;
      const blocks = liveBlocksNow();
      const idx = blocks.findIndex((b) => b.contains(sel.getRangeAt(0).startContainer));
      if (idx < 0) return null;
      const off = RL.captureCaret(blocks[idx]);
      return off === null ? null : { blockIdx: idx, off, block: blocks[idx] };
    };
    const snapNow = (caret) =>
      ({ texts: blockTexts(), caret: caret || { blockIdx: -1, off: 0 }, html: extract() });

    const initUndo = () => {
      ust = RL.undo.create(blockTexts());
      committedSnap = snapNow(caretNow());
      lastCaretBlockIdx = -1;
      undoButtons();
    };

    // checkpoint = push per-block deltas vs the committed baseline; block-
    // count changes become one structural entry. no-op mid-composition/clean.
    const checkpointNow = () => {
      if (!ust || mode !== "edit") return;
      const c = caretNow();
      const r = RL.undo.checkpoint(ust, blockTexts(), c ? c.blockIdx : -1, c ? c.off : 0);
      if (r.structural) {
        const after = snapNow(c);
        const r2 = RL.undo.pushStructural(ust, { structural: true, before: committedSnap, after });
        ust = r2.st;
        if (r2.pushed) committedSnap = after;
      } else {
        ust = r.st;
        if (r.pushed) committedSnap = snapNow(c);
      }
      undoButtons();
    };

    // apply = restore block text, re-render through the engine path, then
    // park the caret at the recorded edited-text offset
    const applyStep = (dir) => {
      if (!ust || !engine) return;
      const r = dir < 0 ? RL.undo.undo(ust) : RL.undo.redo(ust);
      if (!r.entry) return;
      ust = r.st;
      const a = RL.undo.applyInfo(r.entry, dir < 0 ? "before" : "after");
      if (a.structural) {
        pc.innerHTML = a.entry[dir < 0 ? "before" : "after"].html;
      } else {
        const blocks = engine.liveBlocks();
        for (const s of a.sets) {
          const b = blocks[s.blockIdx];
          if (b) b.textContent = s.text;        // engine re-renders below
        }
      }
      activeBlock = null;                       // block identity may have changed
      engine.renderAll();
      const target = engine.liveBlocks()[a.caret.blockIdx];
      if (target) { pc.focus(); RL.restoreCaret(target, a.caret.off); }
      committedSnap = snapNow(a.caret);
      setDirty(true);                           // undo past a save point stays saveable
      undoButtons();
    };

    // ⌘z / ⇧⌘z / ⌘y — intercepted ONLY while the selection is inside the
    // container, never when typing in overlay inputs (composedPath check).
    // the pending burst is checkpointed first, so ⌘z undoes it.
    const doUndo = () => { checkpointNow(); applyStep(-1); };
    const doRedo = () => { checkpointNow(); applyStep(+1); };
    undoBtn.addEventListener("click", doUndo);
    redoBtn.addEventListener("click", doRedo);
    listen(window, "keydown", (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "s") { e.preventDefault(); save(); return; }
      const isUndo = k === "z" && !e.shiftKey;
      const isRedo = (k === "z" && e.shiftKey) || k === "y";
      if (!isUndo && !isRedo) return;
      if (!ust || mode !== "edit") return;
      if (fromOverlay(e)) return;               // typing in a comment box etc.
      const sel = getSelection();
      if (!sel.rangeCount || !pc.contains(sel.anchorNode)) return;
      e.preventDefault();                       // native undo is broken under re-render
      if (isUndo) doUndo(); else doRedo();
    });
    // paste/cut: commit the pending burst first so paste/cut is its own entry
    listen(pc, "paste", checkpointNow);
    listen(pc, "cut", checkpointNow);
    listen(pc, "blur", checkpointNow);

    // ---- save: append a snapshot to the chain via the store adapter ----
    // the chain mutation is synchronous (so export right after save sees it);
    // persistence is awaited for the status line / error path.
    const save = () => {
      checkpointNow();                          // pre-save checkpoint
      const html = (mode === "edit" || mode === "review") && engine
        ? extract() : currentCleanHtml;
      currentCleanHtml = html;
      if (html === chain[chain.length - 1].html) {
        setDirty(false);
        dot.className = "rl-dot";
        setStatus(`no changes · ${chain.length} snapshot${chain.length === 1 ? "" : "s"} · ${stamp()}`, "ok");
        return Promise.resolve();
      }
      chain.push({ ts: RL.nowSec(), author, html });
      return Promise.all([store.saveChain(chain), store.saveComments(comments)])
        .then(() => {
          setDirty(false);
          dot.className = "rl-dot";
          setStatus(`saved · ${chain.length} snapshots · ${stamp()}`, "ok");
          // saved content is the new baseline for every block's clean stash
          if (engine) for (const b of engine.liveBlocks()) {
            if (b.__rlClean === undefined) continue;
            const t = RL.blockEditedText(b);
            if (t !== b.__rlCleanText) { b.__rlClean = cleanBlockHtml(b); b.__rlCleanText = t; }
          }
          recomposeAttribution();
          if (engine) engine.renderAll();
        })
        .catch((err) => {
          dot.className = "rl-dot err";
          setStatus(`save error: ${err.message}`, "err");
        });
    };
    saveBtn.addEventListener("click", save);

    // ---- export / import / reset ----
    $("#rl-export").addEventListener("click", () => {
      // export the LIVE state including unsaved edits (snapshot them first;
      // the chain push is synchronous, persistence continues in background)
      if (dirty) save();
      const doc = RD.exportDoc(chain, comments);
      const blob = new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = (opts.exportName || "page") + ".redline.json";
      a.click();
      URL.revokeObjectURL(a.href);
      setStatus(`exported · ${chain.length} snapshots · ${comments.length} comments`, "ok");
    });
    const fileInput = $("#rl-file");
    $("#rl-import").addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      const f = fileInput.files && fileInput.files[0];
      if (!f) return;
      const rd = new FileReader();
      rd.onload = () => {
        try {
          const doc = JSON.parse(rd.result);
          if (!RD.validateDoc(doc)) throw new Error("not a redline.json export");
          Promise.all([store.saveChain(doc.chain), store.saveComments(doc.comments)])
            .then(() => {
              dirty = false;                    // suppress the beforeunload prompt
              if (opts.onDataReplaced) opts.onDataReplaced();
            })
            .catch((err) => setStatus(`import error: ${err.message}`, "err"));
        } catch (err) {
          setStatus(`import error: ${err.message}`, "err");
        }
      };
      rd.readAsText(f);
    });
    const resetBtn = $("#rl-reset");
    if (opts.onReset) {
      resetBtn.addEventListener("click", () => {
        if (!confirm("discard all local edits, snapshots and comments?")) return;
        dirty = false;
        opts.onReset();
      });
    } else resetBtn.style.display = "none";

    // =====================================================================
    // selection comments — quote+context anchors over the live redline.
    // highlights are display-only spans (span.rl-cmt) stripped by every
    // serializer and re-applied after each re-render via a MutationObserver.
    // margin rail on wide viewports (greedy stacking + click-to-align),
    // popover fallback under 1200px. orphans live in the list panel.
    const REPAINT_MS = 500;   // > DEBOUNCE_MS so the redline settles first
    let placements = new Map();  // id -> {blockIdx,start,end,method} | null (orphan)
    let reattachId = null;
    let painting = false;
    let composing = false;
    let repaintTimer = null;

    const blocks = () => RL.blocksOf(pc);
    const cBlockTexts = () => blocks().map(RL.blockEditedText);
    // DOM boundary -> edited-text offset within its block
    const editedOffset = (block, node, off) => {
      const r = document.createRange();
      r.selectNodeContents(block);
      r.setEnd(node, off);
      const frag = r.cloneContents();
      let dead = 0;
      frag.querySelectorAll("del.rl,[data-rl]").forEach((d) => { dead += d.textContent.length; });
      return frag.textContent.length - dead;
    };
    const blockOfNode = (node) => {
      let n = node.nodeType === 3 ? node.parentElement : node;
      const b = n && n.closest ? n.closest(RL.BLOCK_SEL) : null;
      return b && pc.contains(b) ? b : null;
    };

    const unwrap = (el) => {
      while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el);
      el.remove();
    };
    const unpaint = () => {
      const touched = new Set();
      pc.querySelectorAll("span.rl-cmt").forEach((s) => { touched.add(s.parentNode); unwrap(s); });
      touched.forEach((p) => { if (p && p.normalize) p.normalize(); });
    };
    const wrapSpan = (block, start, end, id, resolved) => {
      const w = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      let acc = 0;
      const pieces = [];
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (RL.inDel(n)) continue;
        const len = n.nodeValue.length;
        const s = Math.max(start - acc, 0), e = Math.min(end - acc, len);
        if (s < e) pieces.push({ n, s, e });
        acc += len;
        if (acc >= end) break;
      }
      for (const p of pieces) {
        const r = document.createRange();
        r.setStart(p.n, p.s); r.setEnd(p.n, p.e);
        const span = document.createElement("span");
        span.className = "rl-cmt" + (resolved ? " rl-cmt-resolved" : "");
        span.setAttribute("data-cmt-id", id);
        try { r.surroundContents(span); } catch (err) { /* single-text-node ranges are safe */ }
      }
    };

    const reanchorAll = () => {
      const texts = cBlockTexts();
      placements = new Map();
      for (const c of comments) placements.set(c.id, RA.reanchor(c.anchor, texts));
    };

    const commentsVisible = () => mode === "edit" || mode === "review";
    const repaint = () => {
      painting = true;
      let caretBlock = null, caretOff = null;
      const sel = getSelection();
      if (mode === "edit" && sel.rangeCount && sel.isCollapsed && pc.contains(sel.anchorNode)) {
        caretBlock = blockOfNode(sel.anchorNode);
        if (caretBlock) caretOff = RL.captureCaret(caretBlock);
      }
      unpaint();
      reanchorAll();
      if (commentsVisible()) {
        const bs = blocks();
        for (const c of comments) {
          if (c.resolved) continue;
          const p = placements.get(c.id);
          if (p && bs[p.blockIdx]) wrapSpan(bs[p.blockIdx], p.start, p.end, c.id, c.resolved);
        }
      }
      if (caretBlock && caretOff !== null && pc.contains(caretBlock))
        RL.restoreCaret(caretBlock, caretOff);
      refreshCmtToolbar();
      if (panel.style.display === "block") renderPanel();
      renderRail();
      mo.takeRecords();          // swallow our own mutations
      painting = false;
    };
    const scheduleRepaint = () => {
      clearTimeout(repaintTimer);
      repaintTimer = setTimeout(() => {
        const sel = getSelection();
        if (composing || (sel.rangeCount && !sel.isCollapsed && pc.contains(sel.anchorNode)))
          return scheduleRepaint();   // wait out IME / an active selection
        repaint();
      }, REPAINT_MS);
    };
    const mo = new MutationObserver(() => { if (!painting) scheduleRepaint(); });
    mo.observe(pc, { childList: true, subtree: true, characterData: true });
    disposers.push(() => mo.disconnect());
    listen(pc, "compositionstart", () => { composing = true; });
    listen(pc, "compositionend", () => { composing = false; });

    // local comment ops (no server round-trip; persistence via the adapter)
    const newId = () =>
      "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const commentOp = (payload) => {
      const find = () => comments.find((x) => x.id === payload.id);
      switch (payload.op) {
        case "add":
          comments.push({
            id: newId(), author, ts: RL.nowSec(),
            body: payload.body, anchor: payload.anchor,
            resolved: false, replies: [],
          });
          break;
        case "reply": {
          const c = find(); if (!c) return;
          c.replies.push({ author, ts: RL.nowSec(), body: payload.body });
          break;
        }
        case "resolve": { const c = find(); if (c) c.resolved = true; break; }
        case "unresolve": { const c = find(); if (c) c.resolved = false; break; }
        case "delete":
          comments = comments.filter((x) => x.id !== payload.id);
          break;
        case "reattach": {
          const c = find(); if (!c) return;
          c.anchor = payload.anchor;
          break;
        }
      }
      persist(store.saveComments(comments), "comment save");
      repaint();
    };

    // ---- floating comment ui (all inside the shadow root) ----
    const mkBox = (id, cls) => {
      const d = document.createElement("div");
      d.id = id;
      if (cls) d.className = cls;
      d.style.display = "none";
      root.appendChild(d);
      return d;
    };
    const selBtn = mkBox("rl-cmt-btn");
    const newBox = mkBox("rl-cmt-new", "rl-cmt-box");
    const thread = mkBox("rl-cmt-thread", "rl-cmt-box");
    const panel = mkBox("rl-cmt-panel", "rl-cmt-box");

    const placeAt = (box, rect, below) => {
      box.style.display = "block";
      box.style.visibility = "hidden";
      let left = rect.left + scrollX;
      left = Math.max(4, Math.min(left, scrollX + innerWidth - box.offsetWidth - 4));
      box.style.left = left + "px";
      box.style.top = below
        ? (rect.bottom + scrollY + 6) + "px"
        : (rect.top + scrollY - box.offsetHeight - 6) + "px";
      box.style.visibility = "visible";
    };
    const hide = (box) => { box.style.display = "none"; };
    const hideFloats = () => { hide(selBtn); hide(newBox); hide(thread); };

    // selection -> floating comment button
    let pendingSel = null;
    const selectionInfo = () => {
      const sel = getSelection();
      if (!sel.rangeCount || sel.isCollapsed) return null;
      const r = sel.getRangeAt(0);
      const startBlock = blockOfNode(r.startContainer);
      if (!startBlock || !pc.contains(r.startContainer)) return null;
      const bs = blocks();
      const bi = bs.indexOf(startBlock);
      if (bi < 0) return null;
      const start = editedOffset(startBlock, r.startContainer, r.startOffset);
      // cross-block selections clamp to the start block (anchors are block-local)
      const end = blockOfNode(r.endContainer) === startBlock
        ? editedOffset(startBlock, r.endContainer, r.endOffset)
        : RL.blockEditedText(startBlock).length;
      if (start >= end) return null;   // entirely inside a del island
      return { blockIdx: bi, start, end, rect: r.getBoundingClientRect() };
    };
    let selTimer = null;
    listen(document, "selectionchange", () => {
      clearTimeout(selTimer);
      selTimer = setTimeout(() => {
        if (newBox.style.display === "block") return;   // typing a comment
        if (!commentsVisible()) { hide(selBtn); pendingSel = null; return; }
        const info = selectionInfo();
        if (!info) { hide(selBtn); pendingSel = null; return; }
        pendingSel = info;
        selBtn.textContent = reattachId ? "re-attach" : "comment";
        placeAt(selBtn, info.rect, true);
      }, 150);
    });
    selBtn.addEventListener("mousedown", (e) => e.preventDefault()); // keep the selection
    selBtn.addEventListener("click", () => {
      if (!pendingSel) return;
      const anchor = RA.makeAnchor(cBlockTexts(), pendingSel.blockIdx,
                                   pendingSel.start, pendingSel.end);
      hide(selBtn);
      if (reattachId) {
        const id = reattachId;
        reattachId = null;
        commentOp({ op: "reattach", id, anchor });
        return;
      }
      openNewBox(anchor, pendingSel.rect);
    });

    // new-comment box
    const openNewBox = (anchor, rect) => {
      newBox.innerHTML =
        `<div class="rl-cmt-quote">“${RL.esc(anchor.exact.slice(0, 120))}` +
        `${anchor.exact.length > 120 ? "…" : ""}”</div>` +
        '<textarea id="rl-cmt-input" rows="3" placeholder="comment…"></textarea>' +
        '<div class="rl-cmt-row">' +
        `<span class="rl-cmt-meta">as ${RL.esc(author)}</span>` +
        '<button id="rl-cmt-post">comment</button>' +
        '<button id="rl-cmt-cancel" class="rl-cmt-ghost">cancel</button></div>';
      placeAt(newBox, rect, true);
      const input = newBox.querySelector("#rl-cmt-input");
      input.focus();
      const close = () => hide(newBox);
      newBox.querySelector("#rl-cmt-cancel").addEventListener("click", close);
      newBox.querySelector("#rl-cmt-post").addEventListener("click", () => {
        const body = input.value.trim();
        if (!body) return;
        close();
        commentOp({ op: "add", body, anchor });
      });
      input.addEventListener("keydown", (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter")
          newBox.querySelector("#rl-cmt-post").click();
      });
    };

    // thread popover (the <1200px fallback; also used when no rail card)
    const entryHtml = (a, ts, body) =>
      `<div class="rl-cmt-entry"><span class="rl-cmt-meta">${RL.esc(a)} · ` +
      `${RL.fmtTs(ts)}</span><div class="rl-cmt-body">${RL.esc(body)}</div></div>`;
    const openThread = (id, rect) => {
      const c = comments.find((x) => x.id === id);
      if (!c) return;
      thread.innerHTML =
        entryHtml(c.author, c.ts, c.body) +
        c.replies.map((r) => entryHtml(r.author, r.ts, r.body)).join("") +
        '<textarea id="rl-cmt-reply" rows="2" placeholder="reply…"></textarea>' +
        '<div class="rl-cmt-row">' +
        '<button id="rl-cmt-reply-btn">reply</button>' +
        `<button id="rl-cmt-resolve">${c.resolved ? "unresolve" : "resolve"}</button>` +
        '<button id="rl-cmt-delete" class="rl-cmt-ghost" title="delete this thread">delete</button></div>';
      placeAt(thread, rect, true);
      const act = (payload) => () => { hide(thread); commentOp(payload); };
      thread.querySelector("#rl-cmt-resolve").addEventListener("click",
        act({ op: c.resolved ? "unresolve" : "resolve", id }));
      thread.querySelector("#rl-cmt-delete").addEventListener("click",
        act({ op: "delete", id }));
      thread.querySelector("#rl-cmt-reply-btn").addEventListener("click", () => {
        const body = thread.querySelector("#rl-cmt-reply").value.trim();
        if (!body) return;
        hide(thread);
        commentOp({ op: "reply", id, body });
      });
    };

    listen(pc, "click", (e) => {
      const s = e.target.closest && e.target.closest("span.rl-cmt");
      if (!s) return;
      const id = s.getAttribute("data-cmt-id");
      // with the rail up, a highlight click aligns its card; the popover is
      // the narrow-viewport (or no-card) fallback
      if (railActive() && cardOf(id)) { focusCard(id); return; }
      openThread(id, s.getBoundingClientRect());
    });

    // close floats on outside click / escape (composedPath-aware: the boxes
    // live in the shadow root, so e.target alone would only show the host)
    listen(document, "mousedown", (e) => {
      for (const box of [newBox, thread, panel]) {
        if (box.style.display !== "block") continue;
        const path = e.composedPath ? e.composedPath() : [];
        if (path.includes(box)) continue;
        if (pathMatches(e, "#rl-toolbar,#rl-cmt-btn") ||
            (e.target.closest && e.target.closest("span.rl-cmt"))) continue;
        hide(box);
      }
    });
    listen(document, "keydown", (e) => {
      if (e.key !== "Escape") return;
      hideFloats(); hide(panel);
      if (reattachId) { reattachId = null; refreshCmtToolbar(); }
    });

    // list panel (open · resolved · orphaned + re-attach)
    const jumpTo = (id) => {
      const span = pc.querySelector(`span.rl-cmt[data-cmt-id="${CSS.escape(id)}"]`);
      if (!span) return;
      span.scrollIntoView({ block: "center", behavior: "smooth" });
      pc.querySelectorAll(`span.rl-cmt[data-cmt-id="${CSS.escape(id)}"]`).forEach((s) => {
        s.classList.add("rl-cmt-flash");
        setTimeout(() => s.classList.remove("rl-cmt-flash"), 1300);
      });
      if (railActive() && cardOf(id)) focusCard(id);
    };
    const rowHtml = (c, kind) => {
      const q = c.anchor.exact.slice(0, 48) + (c.anchor.exact.length > 48 ? "…" : "");
      const b = c.body.slice(0, 64) + (c.body.length > 64 ? "…" : "");
      const n = c.replies.length ? ` · ${c.replies.length} repl${c.replies.length === 1 ? "y" : "ies"}` : "";
      return `<div class="rl-cmt-item rl-cmt-${kind}" data-id="${c.id}">` +
        `<div class="rl-cmt-quote">“${RL.esc(q)}”</div>` +
        `<div class="rl-cmt-body">${RL.esc(b)}</div>` +
        `<span class="rl-cmt-meta">${RL.esc(c.author)} · ${RL.fmtTs(c.ts)}${n}` +
        (kind === "orphan" ? ' · <button class="rl-cmt-reattach">re-attach</button>' : "") +
        (kind === "resolved" ? ' · <button class="rl-cmt-unresolve">unresolve</button>' : "") +
        "</span></div>";
    };
    const renderPanel = () => {
      const placed = [], resolved = [], orphans = [];
      for (const c of comments) {
        if (c.resolved) { resolved.push(c); continue; }
        (placements.get(c.id) ? placed : orphans).push(c);
      }
      panel.innerHTML =
        '<div class="rl-cmt-row rl-cmt-panel-head">' +
        `<span class="rl-cmt-meta">${placed.length + orphans.length} open · ` +
        `${resolved.length} resolved · ${orphans.length} orphaned</span>` +
        '<button id="rl-cmt-close" class="rl-cmt-ghost">close</button></div>' +
        (comments.length ? "" : '<div class="rl-cmt-meta">no comments yet — select text to add one</div>') +
        placed.map((c) => rowHtml(c, "open")).join("") +
        resolved.map((c) => rowHtml(c, "resolved")).join("") +
        (orphans.length
          ? '<div class="rl-cmt-meta rl-cmt-sect">orphaned — the quoted text was rewritten; ' +
            "click re-attach, then select a new range</div>" +
            orphans.map((c) => rowHtml(c, "orphan")).join("")
          : "");
      panel.querySelector("#rl-cmt-close").addEventListener("click", () => hide(panel));
      panel.querySelectorAll(".rl-cmt-item").forEach((row) => {
        row.addEventListener("click", (e) => {
          if (e.target.classList.contains("rl-cmt-reattach")) {
            reattachId = row.getAttribute("data-id");
            hide(panel);
            refreshCmtToolbar();
            return;
          }
          if (e.target.classList.contains("rl-cmt-unresolve")) {
            commentOp({ op: "unresolve", id: row.getAttribute("data-id") });
            return;
          }
          jumpTo(row.getAttribute("data-id"));
        });
      });
    };

    // ---- margin rail: right-gutter cards, anchor-aligned, greedy-stacked ---
    const RAIL_BREAK = 1200;   // px viewport floor — below it the popover rules
    const RAIL_GAP = 10;
    const RAIL_PAD = 18;
    const RAIL_MAXW = 300;
    const RAIL_MINW = 150;
    let focusedId = null;
    let hoverId = null;

    const rail = document.createElement("div");
    rail.id = "rl-cmt-rail";
    rail.style.display = "none";
    root.appendChild(rail);
    const SVGNS = "http://www.w3.org/2000/svg";
    const wire = document.createElementNS(SVGNS, "svg");
    wire.id = "rl-cmt-wire";
    wire.style.display = "none";
    const wirePath = document.createElementNS(SVGNS, "path");
    wire.appendChild(wirePath);
    root.appendChild(wire);

    const railActive = () => {
      if (!commentsOn || !commentsVisible() || innerWidth < RAIL_BREAK) return false;
      return innerWidth - pc.getBoundingClientRect().right >= RAIL_MINW + RAIL_PAD;
    };
    const spanOf = (id) =>
      pc.querySelector(`span.rl-cmt[data-cmt-id="${CSS.escape(id)}"]`);
    const cardOf = (id) =>
      rail.querySelector(`.rl-cmt-card[data-id="${CSS.escape(id)}"]`);

    const markActive = () => {
      pc.querySelectorAll("span.rl-cmt-active")
        .forEach((s) => s.classList.remove("rl-cmt-active"));
      if (focusedId && rail.style.display !== "none")
        pc.querySelectorAll(`span.rl-cmt[data-cmt-id="${CSS.escape(focusedId)}"]`)
          .forEach((s) => s.classList.add("rl-cmt-active"));
    };

    // anchor <-> card connector, drawn for the hovered or focused pair
    const drawWire = (id) => {
      const span = id ? spanOf(id) : null;
      const card = id ? cardOf(id) : null;
      if (!span || !card || rail.style.display === "none" ||
          card.style.display === "none") { wire.style.display = "none"; return; }
      const sr = span.getBoundingClientRect();
      const pcRight = pc.getBoundingClientRect().right + scrollX;
      const x0 = Math.min(sr.right + scrollX, pcRight);
      const y0 = sr.bottom + scrollY - 1;
      const x1 = pcRight + RAIL_PAD / 2;                    // elbow in the gutter
      const x2 = parseFloat(rail.style.left) || (pcRight + RAIL_PAD);
      const y1 = (parseFloat(card.style.top) || 0) + 1;
      const W = Math.ceil(x2 + 4), H = Math.ceil(Math.max(y0, y1) + 8);
      wire.setAttribute("width", W);
      wire.setAttribute("height", H);
      wire.setAttribute("viewBox", `0 0 ${W} ${H}`);
      wirePath.setAttribute("d", `M ${x0} ${y0} L ${x1} ${y0} L ${x1} ${y1} L ${x2} ${y1}`);
      wire.style.display = "block";
    };

    const cardHtml = (c) => {
      const q = c.anchor.exact.slice(0, 60) + (c.anchor.exact.length > 60 ? "…" : "");
      return `<div class="rl-cmt-card${c.resolved ? " rl-cmt-resolved" : ""}" data-id="${c.id}">` +
        `<div class="rl-cmt-quote">“${RL.esc(q)}”</div>` +
        entryHtml(c.author, c.ts, c.body) +
        c.replies.map((r) => entryHtml(r.author, r.ts, r.body)).join("") +
        '<textarea class="rl-cmt-card-reply" rows="1" placeholder="reply…"></textarea>' +
        '<div class="rl-cmt-row">' +
        '<button class="rl-cmt-card-post">reply</button>' +
        `<button class="rl-cmt-card-resolve">${c.resolved ? "unresolve" : "resolve"}</button>` +
        "</div></div>";
    };

    // rebuild card DOM (drafts + textarea focus survive the rebuild)
    const buildCards = () => {
      const drafts = new Map();
      rail.querySelectorAll(".rl-cmt-card").forEach((card) => {
        const t = card.querySelector("textarea");
        if (t && (t.value || root.activeElement === t))
          drafts.set(card.getAttribute("data-id"),
            { v: t.value, foc: root.activeElement === t,
              s: t.selectionStart, e: t.selectionEnd });
      });
      const visible = comments.filter((c) => !c.resolved && placements.get(c.id));
      rail.innerHTML = visible.map(cardHtml).join("");
      rail.querySelectorAll(".rl-cmt-card").forEach((card) => {
        const id = card.getAttribute("data-id");
        card.addEventListener("mousedown", () => {
          if (focusedId !== id) focusCard(id);
        });
        card.querySelector(".rl-cmt-card-resolve").addEventListener("click", () => {
          const c = comments.find((x) => x.id === id);
          if (!c) return;
          commentOp({ op: c.resolved ? "unresolve" : "resolve", id });
        });
        card.querySelector(".rl-cmt-card-post").addEventListener("click", () => {
          const body = card.querySelector("textarea").value.trim();
          if (!body) return;
          commentOp({ op: "reply", id, body });
        });
        const d = drafts.get(id);
        if (d) {
          const t = card.querySelector("textarea");
          t.value = d.v;
          if (d.foc) { t.focus(); t.setSelectionRange(d.s, d.e); }
        }
      });
    };

    // greedy top-down collision stacking; the focused pair aligns exactly
    // and shoves its neighbors up/down
    const positionCards = () => {
      const pcr = pc.getBoundingClientRect();
      const left = pcr.right + scrollX + RAIL_PAD;
      const width = Math.min(RAIL_MAXW, innerWidth - pcr.right - RAIL_PAD - 16);
      rail.style.display = "block";
      rail.style.left = left + "px";
      rail.style.top = "0px";
      rail.style.width = width + "px";
      const items = [];
      rail.querySelectorAll(".rl-cmt-card").forEach((card) => {
        const span = spanOf(card.getAttribute("data-id"));
        if (!span) { card.style.display = "none"; return; }
        card.style.display = "block";
        items.push({ id: card.getAttribute("data-id"), card,
                     anchor: span.getBoundingClientRect().top + scrollY });
      });
      items.sort((a, b) => a.anchor - b.anchor);
      items.forEach((it) => { it.h = it.card.offsetHeight; });
      const tops = items.map((it) => it.anchor);
      const f = items.findIndex((it) => it.id === focusedId);
      if (f >= 0) {
        for (let i = f - 1; i >= 0; i--)         // shove neighbors above upward
          tops[i] = Math.min(items[i].anchor, tops[i + 1] - RAIL_GAP - items[i].h);
        for (let i = f + 1; i < items.length; i++)
          tops[i] = Math.max(items[i].anchor, tops[i - 1] + items[i - 1].h + RAIL_GAP);
      } else {
        for (let i = 1; i < items.length; i++)
          tops[i] = Math.max(items[i].anchor, tops[i - 1] + items[i - 1].h + RAIL_GAP);
      }
      items.forEach((it, i) => {
        it.card.style.top = Math.max(4, tops[i]) + "px";
        it.card.classList.toggle("rl-cmt-focus", it.id === focusedId);
      });
    };

    const focusCard = (id) => {
      focusedId = id;
      positionCards();
      markActive();
      drawWire(id);
    };

    const renderRail = () => {
      if (!railActive()) {
        rail.style.display = "none";
        wire.style.display = "none";
        focusedId = null;
        hoverId = null;
        markActive();
        return;
      }
      buildCards();
      positionCards();
      markActive();
      drawWire(hoverId || focusedId);
    };

    // hover on either side of a pair lights the connector
    listen(pc, "mouseover", (e) => {
      const s = e.target.closest && e.target.closest("span.rl-cmt");
      if (!s || !railActive()) return;
      hoverId = s.getAttribute("data-cmt-id");
      drawWire(hoverId);
    });
    listen(pc, "mouseout", (e) => {
      if (!(e.target.closest && e.target.closest("span.rl-cmt"))) return;
      hoverId = null;
      drawWire(focusedId);
    });
    rail.addEventListener("mouseover", (e) => {
      const card = e.target.closest(".rl-cmt-card");
      if (!card) return;
      hoverId = card.getAttribute("data-id");
      drawWire(hoverId);
    });
    rail.addEventListener("mouseout", (e) => {
      if (!e.target.closest(".rl-cmt-card")) return;
      hoverId = null;
      drawWire(focusedId);
    });

    // click anywhere else releases the focused pair
    listen(document, "mousedown", (e) => {
      if (!focusedId) return;
      const path = e.composedPath ? e.composedPath() : [];
      if (path.includes(rail)) return;
      if (pathMatches(e, "#rl-toolbar,.rl-cmt-box,#rl-cmt-btn") ||
          (e.target.closest && e.target.closest("span.rl-cmt"))) return;
      focusedId = null;
      positionCards();
      markActive();
      drawWire(null);
    });

    // resize: rail appears/disappears at the breakpoint + card widths rewrap
    let railResizeTimer = null;
    listen(window, "resize", () => {
      clearTimeout(railResizeTimer);
      railResizeTimer = setTimeout(renderRail, 150);
    });
    listen(window, "load", renderRail);   // late layout shifts

    // ---- comments toolbar chunk ----
    let commentsOn = RL.prefGet("comments.show") !== "0";   // default on
    let countBtn = null, cmtBtn = null;
    const refreshCmtToolbar = () => {
      if (!countBtn) return;
      const open = comments.filter((c) => !c.resolved).length;
      countBtn.textContent = reattachId
        ? "select text to re-attach…"
        : `${open} comment${open === 1 ? "" : "s"}`;
      countBtn.classList.toggle("rl-cmt-arm", !!reattachId);
      cmtBtn.textContent = `comments: ${commentsOn ? "on" : "off"}`;
      cmtBtn.classList.toggle("on", commentsOn);
    };
    {
      const sep = document.createElement("span");
      sep.className = "rl-sep";
      sep.textContent = "·";
      countBtn = document.createElement("button");
      countBtn.id = "rl-cmt-count";
      countBtn.title = "comments — click for the list panel (jump · resolved · orphans · re-attach)";
      cmtBtn = document.createElement("button");
      cmtBtn.id = "rl-cmt-toggle";
      cmtBtn.title = "comment display — off hides the margin rail and all highlights";
      const anchorEl = bar.querySelector("#rl-counts");
      bar.insertBefore(sep, anchorEl);
      bar.insertBefore(countBtn, anchorEl);
      bar.insertBefore(cmtBtn, anchorEl);
      cmtBtn.addEventListener("click", () => {
        commentsOn = !commentsOn;
        RL.prefSet("comments.show", commentsOn ? "1" : "0");
        repaint();
      });
      countBtn.addEventListener("click", () => {
        if (reattachId) { reattachId = null; refreshCmtToolbar(); return; }
        if (panel.style.display === "block") return hide(panel);
        renderPanel();
        panel.style.display = "block";
      });
      refreshCmtToolbar();
    }

    // ---- unmount: save if dirty, undo every page-side effect ----
    let unmounted = false;
    const unmount = async () => {
      if (unmounted) return;
      unmounted = true;
      try { if (dirty) await save(); } catch (e) { console.warn("[redline] unmount save failed:", e); }
      clearTimeout(timer);
      clearTimeout(repaintTimer);
      clearTimeout(selTimer);
      clearTimeout(railResizeTimer);
      for (const d of disposers) { try { d(); } catch { /* ignore */ } }
      host.remove();
      pc.classList.remove("rl-editing");
      if (!pc.getAttribute("class")) pc.removeAttribute("class");
      pc.removeAttribute("contenteditable");
      pc.innerHTML = pristineHtml;              // page returns to normal
    };

    // ---- light-DOM mark styles (ins/del/comment spans live in the page) ----
    // the demo page carries these in its own stylesheet (injectMarkCss:false);
    // on arbitrary pages the overlay must bring them along — and remove them
    // again at unmount.
    let markStyle = null;
    if (opts.injectMarkCss !== false) {
      markStyle = document.createElement("style");
      markStyle.setAttribute("data-rl-marks", "1");
      markStyle.textContent = MARK_CSS();
      document.head.appendChild(markStyle);
      disposers.push(() => markStyle.remove());
    }

    // ---- boot ----
    if (chain.length > 1) pc.innerHTML = currentCleanHtml;   // restore last snapshot
    recomposeAttribution();
    pc.classList.add("rl-editing");
    pc.contentEditable = "true";
    buildEngine();
    engine.renderAll();
    initUndo();
    repaint();
    setStatus(`live redline · ${chain.length} snapshot${chain.length === 1 ? "" : "s"} · local only`);

    return {
      unmount,
      save,
      isDirty: () => dirty,
      getCleanHtml: () => {
        if ((mode === "edit" || mode === "review") && engine)
          currentCleanHtml = extract();
        return currentCleanHtml;
      },
      getState: () => ({ chain, comments, mode }),
    };

    // light-DOM stylesheet for the redline marks themselves (self-contained
    // colors — host pages have no --rl-* variables). kept visually identical
    // to the demo page's mark styles.
    function MARK_CSS() { return `
.rl-editing {
  outline: 1px dashed rgba(108, 139, 239, 0.45);
  outline-offset: 10px;
  border-radius: 2px;
}
ins.rl {
  color: #188038;
  text-decoration: underline;
  text-decoration-color: #188038;
  text-underline-offset: 2px;
  background: transparent;
}
del.rl {
  color: #c5221f;
  text-decoration: line-through;
  background: rgba(197, 34, 31, 0.08);
  cursor: default;              /* del-islands are atomic, not editable */
}
.rl-del-block { opacity: 0.9; cursor: default; }
.rl-changed { border-left: 2px solid rgba(108, 139, 239, 0.45); padding-left: 8px; }
span.rl-cmt {
  background: rgba(212, 163, 90, 0.22);
  border-bottom: 1px dotted #b8863b;
  cursor: pointer;
}
span.rl-cmt.rl-cmt-resolved { background: rgba(137, 147, 167, 0.12); border-bottom-color: #8993a7; }
span.rl-cmt.rl-cmt-flash { background: rgba(212, 163, 90, 0.5); transition: background 1.2s; }
span.rl-cmt.rl-cmt-active { background: rgba(212, 163, 90, 0.42); }
`; }

    // shadow-root stylesheet (dashboard taste: mono, lowercase, dark panel)
    function SHADOW_CSS() { return `
:host { all: initial; }
* { box-sizing: border-box; }
:host {
  --bg: #0d0f13;
  --panel: #14171d;
  --line: #1e2230;
  --text: #d6dbe6;
  --dim: #8993a7;
  --accent: rgb(108 139 239);
  --accent-soft: rgba(108, 139, 239, 0.12);
  --accent-line: rgba(108, 139, 239, 0.35);
  --ok: #6fbf8a;
  --warn: #d4a35a;
  --bad: #d47878;
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace;
}
#rl-toolbar {
  position: fixed;
  bottom: 16px;
  right: 16px;
  z-index: 2147483000;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 10px;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.45);
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.45;
  color: var(--text);
  max-width: calc(100vw - 32px);
  flex-wrap: wrap;
}
#rl-toolbar .rl-brand { color: var(--dim); }
#rl-toolbar .rl-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--ok);
  box-shadow: 0 0 8px var(--ok);
  margin-right: 6px;
  vertical-align: 1px;
  transition: background 120ms, box-shadow 120ms;
}
#rl-toolbar .rl-dot.dirty { background: var(--warn); box-shadow: 0 0 8px var(--warn); }
#rl-toolbar .rl-dot.err   { background: var(--bad);  box-shadow: 0 0 8px var(--bad); }
#rl-toolbar a.rl-mode {
  color: var(--dim);
  text-decoration: none;
  padding: 2px 6px;
  border-radius: 6px;
  cursor: pointer;
}
#rl-toolbar a.rl-mode:hover { color: var(--text); background: rgba(255, 255, 255, 0.05); }
#rl-toolbar a.rl-mode.on { color: var(--accent); background: var(--accent-soft); }
#rl-toolbar .rl-sep { color: var(--line); }
#rl-toolbar button {
  font: inherit;
  color: var(--text);
  background: var(--accent-soft);
  border: 1px solid var(--accent-line);
  border-radius: 6px;
  padding: 2px 10px;
  cursor: pointer;
}
#rl-toolbar button:hover { background: rgba(108, 139, 239, 0.22); }
#rl-toolbar button:disabled { opacity: 0.5; cursor: default; }
#rl-toolbar button.rl-ghost {
  background: transparent;
  border-color: var(--line);
  color: var(--dim);
}
#rl-toolbar button.rl-ghost:hover { color: var(--text); background: rgba(255, 255, 255, 0.05); }
#rl-toolbar select {
  font: inherit;
  color: var(--text);
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 1px 4px;
}
#rl-toolbar .rl-status { color: var(--dim); }
#rl-toolbar .rl-status.ok  { color: var(--ok); }
#rl-toolbar .rl-status.err { color: var(--bad); }
#rl-toolbar .rl-counts { color: var(--dim); }
#rl-toolbar .rl-counts b { color: var(--text); font-weight: 600; }
#rl-toolbar .rl-chip {
  background: rgba(111, 191, 138, 0.12);
  border: 1px solid rgba(111, 191, 138, 0.35);
  color: var(--text);
}
#rl-toolbar .rl-chip:hover { background: rgba(111, 191, 138, 0.22); }
#rl-toolbar .rl-legend { color: var(--dim); }
#rl-toolbar .rl-swatch {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 2px;
  margin-right: 3px;
  vertical-align: 0;
}
#rl-toolbar button.rl-cmt-arm { background: rgba(212, 163, 90, 0.16); border-color: rgba(212, 163, 90, 0.55); }
#rl-tooltip {
  display: none;
  position: absolute;
  z-index: 2147483001;
  padding: 3px 8px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 6px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45);
  font-family: var(--mono);
  font-size: 11px;
  line-height: 1.45;
  color: var(--text);
  white-space: nowrap;
  pointer-events: none;
}
#rl-cmt-btn {
  position: absolute;
  z-index: 2147483001;
  padding: 3px 10px;
  background: var(--panel);
  border: 1px solid rgba(212, 163, 90, 0.55);
  border-radius: 6px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45);
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.45;
  color: var(--warn);
  cursor: pointer;
  user-select: none;
}
#rl-cmt-btn:hover { background: rgba(212, 163, 90, 0.16); }
.rl-cmt-box {
  position: absolute;
  z-index: 2147483001;
  width: 320px;
  max-width: calc(100vw - 32px);
  padding: 10px 12px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 10px;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.45);
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.45;
  color: var(--text);
}
.rl-cmt-box textarea, .rl-cmt-card textarea {
  width: 100%;
  box-sizing: border-box;
  margin: 6px 0;
  font: inherit;
  color: var(--text);
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 4px 6px;
  resize: vertical;
}
.rl-cmt-box button, .rl-cmt-card button {
  font: inherit;
  color: var(--text);
  background: var(--accent-soft);
  border: 1px solid var(--accent-line);
  border-radius: 6px;
  padding: 2px 10px;
  cursor: pointer;
}
.rl-cmt-box button:hover, .rl-cmt-card button:hover { background: rgba(108, 139, 239, 0.22); }
.rl-cmt-box button.rl-cmt-ghost {
  background: transparent;
  border-color: var(--line);
  color: var(--dim);
}
.rl-cmt-row { display: flex; align-items: center; gap: 8px; }
.rl-cmt-row .rl-cmt-meta { margin-right: auto; }
.rl-cmt-quote {
  color: var(--dim);
  border-left: 2px solid rgba(212, 163, 90, 0.55);
  padding-left: 8px;
  margin: 2px 0 4px;
}
.rl-cmt-meta { color: var(--dim); font-size: 11px; }
.rl-cmt-body { white-space: pre-wrap; margin: 2px 0 6px; }
.rl-cmt-entry { border-bottom: 1px solid var(--line); margin-bottom: 6px; }
.rl-cmt-entry:last-of-type { border-bottom: none; }
#rl-cmt-panel {
  position: fixed;
  right: 16px;
  bottom: 64px;
  width: 360px;
  max-height: 60vh;
  overflow-y: auto;
  z-index: 2147483001;
}
.rl-cmt-panel-head { border-bottom: 1px solid var(--line); padding-bottom: 6px; }
.rl-cmt-item {
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 6px 8px;
  margin: 8px 0;
  cursor: pointer;
}
.rl-cmt-item:hover { border-color: var(--accent-line); }
.rl-cmt-item .rl-cmt-body { margin-bottom: 2px; }
.rl-cmt-item.rl-cmt-resolved { opacity: 0.6; }
.rl-cmt-item.rl-cmt-orphan { border-style: dashed; cursor: default; }
.rl-cmt-sect { display: block; margin-top: 10px; }
.rl-cmt-reattach, .rl-cmt-unresolve { font-size: 11px; padding: 0 6px; }
#rl-cmt-rail {
  position: absolute;
  top: 0;
  z-index: 2147482000;               /* under popovers + toolbar */
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.45;
  color: var(--text);
}
.rl-cmt-card {
  position: absolute;
  left: 0;
  right: 0;
  box-sizing: border-box;
  padding: 8px 10px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 8px;
  box-shadow: 0 3px 12px rgba(0, 0, 0, 0.35);
  cursor: pointer;
  transition: top 160ms ease;
}
.rl-cmt-card:hover { border-color: rgba(212, 163, 90, 0.45); }
.rl-cmt-card.rl-cmt-focus {
  border-color: var(--warn);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.5);
  z-index: 3;
}
.rl-cmt-card .rl-cmt-quote {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.rl-cmt-card button { font-size: 11px; padding: 1px 8px; }
#rl-cmt-wire {
  position: absolute;
  top: 0;
  left: 0;
  pointer-events: none;
  z-index: 2147481999;
}
#rl-cmt-wire path {
  stroke: var(--warn);
  stroke-width: 1.25;
  fill: none;
  opacity: 0.8;
}
`; }
  };

  window.Redline.overlay = { mount };
})();
