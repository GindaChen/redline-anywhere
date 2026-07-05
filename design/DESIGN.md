# redline-anywhere — design (v0 draft, for iteration)

**Distilled words: page-freeze redline overlay.** Freeze any webpage's content as the
"original"; an overlay makes it editable in place; the diff *is* the annotation —
rendered just-in-time, Google-Docs-suggesting style.

The mechanisms here were proven in a private prototype (an in-place editorial-review
tool built and validated lab-by-lab); this project generalizes them into a layer you
can drop onto any page.

## Three layers

1. **Engine — `redline-core.js`** (vanilla JS, no build step, framework-agnostic):
   - JIT diff render: jsdiff + smart granularity (word-anchor → run-merge → char-refine)
   - Live editing: contenteditable + caret map in edited-text space + non-editable
     del-islands + IME suspension
   - Undo/redo: per-block delta stack, coalesced per typing burst
   - Comments: quote+prefix/suffix anchors with fuzzy re-anchor and orphan recovery
   - Attribution: snapshot chain → per-author character attribution
   - Storage adapters: localStorage (demo) / IndexedDB (extension) / `.redline.json`
     export-import (sharing) / HTTP adapter (future server sync)

2. **Overlay UI** — toolbar + comment margin rail rendered inside a **shadow DOM** so
   host-page CSS and the overlay can't contaminate each other. Controls: modes
   (edit / review / clean / original), granularity select, identity chip, undo·redo,
   comment rail toggle, save/export.

3. **Shells** (thin wrappers around engine + overlay):
   - **Demo page** (`docs/index.html`, this repo, GitHub Pages) — self-contained sample
     article + overlay; v0 deliverable.
   - **Embed script** — one `<script>` tag a site owner adds (Hypothesis-style).
   - **Chrome extension (MV3)** — content script injects the same overlay on any page;
     popup lists pages with redlines; chrome.storage/IndexedDB persistence.

## Core model

- **Original** = first-activation snapshot of the chosen content container, keyed by
  normalized URL + content hash. Edits/comments live as a snapshot chain against it.
- **Scope selection**: auto-detect the main content container (`article`, `main`,
  largest text block heuristic) with a click-to-pick element fallback.
- **Page drift**: if the underlying page changes on a later visit (site redeploy),
  quote-anchored re-anchoring + an explicit "rebase onto new page" action;
  unresolvable spans become orphans, never silently lost.
- **Sharing v0 = files, not servers**: export `.redline.json` (chain + comments) or a
  "baked" self-contained HTML (page + redlines embedded, readable by anyone).
  Server sync is v1.

## Known hard problems (lab these before believing the design)

- **L001 — dynamic pages**: React/Vue hydration re-renders will fight contenteditable
  and DOM-patching. v0 stance: detect heavy mutation (MutationObserver churn) and warn
  / fall back to frozen-copy mode (edit a static clone, not the live DOM). This is THE
  risk that decides whether "any page" is honest.
- **L002 — shadow-DOM isolation**: rail positioning + selection APIs across the
  shadow boundary (getSelection composition differs).
- **L003 — extension packaging**: MV3 content-script world, CSP interactions, storage
  quotas for large pages.

## v0 demo scope (docs/index.html, single file)

Sample article (fictional topic, rich prose, links, code, a list, a table) + overlay
with: live smart redline while typing, granularity select, undo/redo, selection
comments (rail on wide viewports, popover fallback), localStorage persistence,
export/import JSON, reset. jsdiff inlined. No build step, no dependencies, works from
file:// and GitHub Pages.

## Open decisions (iterating)

1. ~~Scope selection default~~ **DECIDED (ADR 0002, shipped)**: auto-detect
   (`article` → `main` → largest-text descent) + outline with click-confirm /
   esc-cycle; the confirmed scope is remembered per page.
2. ~~Priority after demo~~ **DECIDED (ADR 0002, shipped)**: Chrome extension
   (MV3, activeTab-only, load-unpacked) — `extension/`. Embed script remains
   future work.
3. Sharing: is file export/import + baked HTML enough for v0, or is server sync needed sooner?
4. ~~Live-DOM vs frozen-copy default~~ **DECIDED (L001 verdict, shipped)**:
   live-DOM is the default; a churn watchdog offers a freeze-copy takeover on
   re-rendering pages. See `labs/L001-dynamic-pages/` and ADR 0002 lab notes.
5. Name: `redline-anywhere` is a working title — rename freely.
