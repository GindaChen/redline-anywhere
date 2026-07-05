# 0001 — page-freeze redline overlay

**Design words: page-freeze redline overlay** (engine + shadow-DOM overlay + thin shells).

## Context
A private prototype proved the full mechanism set for in-place editorial review of a
rendered page: JIT redline over an edited copy, live caret-safe editing, smart diff
granularity, quote-anchored comments, snapshot-chain attribution — each validated by a
dedicated lab. This project abstracts that into something that works on any webpage —
a Chrome extension or page overlay — as a public project.

## Decision
- One framework-agnostic vanilla-JS **engine** (`redline-core.js`) ports the proven
  machinery; storage becomes an adapter interface (localStorage / IndexedDB / file
  export / HTTP later) replacing the prototype's git-based history.
- The UI lives in a **shadow DOM** overlay (toolbar + margin rail) so host-page CSS and
  the overlay are mutually isolated.
- **Shells are thin**: demo page (GitHub Pages) → Chrome MV3 extension → embed script. Demo first.
- **Original = first-activation snapshot** of an auto-detected (or user-picked) content
  container, keyed by normalized URL + content hash; edits form a snapshot chain against it.
- Local-first; sharing v0 via `.redline.json` export or baked self-contained HTML. No server.

## Reasoning
Every hard mechanism is already proven — the abstraction risk is not the diff/edit
machinery but the hostile-host-page problem (dynamic re-rendering, CSS/selection
isolation). So the engine ports, and this project's labs target only the new risks.

## Trade-offs
- Live-DOM editing on framework-hydrated pages may prove untenable → frozen-copy mode
  fallback (edit a static clone) is designed in from day one.
- No server in v0 means no real-time multi-user; server sync is a v1 concern.

## When to revisit
After L001 (dynamic pages): if frozen-copy mode must be the default, the extension's
pitch changes from "edit any live page" to "freeze & redline any page" — honest, still useful.
