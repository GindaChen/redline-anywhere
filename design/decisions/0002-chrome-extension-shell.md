# 0002 — Chrome extension shell

**Design words: install once, invoke anywhere — activeTab overlay, extension-scoped storage.**

## Context
The v0 demo proved the engine (live smart redline, undo, comments rail, attribution,
export/import) in a single self-contained page. The next shell must make it usable on
any website the user happens to open — install once in the browser, no per-site setup
(unlike per-project dev tools such as react-grab).

## Decision

### Activation & permissions
- **MV3 extension.** Nothing runs on any page until invoked: `activeTab` + `scripting`
  permissions only — the toolbar icon click (or the ⌥⇧R command) programmatically
  injects the content script into the current tab. No broad host permissions, no
  ambient content scripts, no "read all sites" install warning.
- Invoking again toggles the overlay off (page returns to normal; state stays saved).

### Scope pick on arbitrary pages
- On first activation: auto-detect the main content container (`article` → `main` →
  largest-contiguous-text-block heuristic), outline it, and let the user confirm with
  a click or cycle candidates (esc / arrows) — the decided form of DESIGN.md open
  question 1. The confirmed container is frozen as the page's "original".

### Storage
- `chrome.storage.local` + `unlimitedStorage`, keyed by normalized URL (origin + path,
  no fragment/tracking params) + content hash. Extension-scoped: survives site-data
  clears, invisible to the host page (a content-script IndexedDB would live in the
  site's origin — rejected).
- Snapshot chain + comments per page, same `.redline.json` schema as the demo —
  export/import is interchangeable between demo and extension.
- **Popup** = the index: list of redlined pages (title, changes, comments, last edit),
  click to reopen + auto-activate; per-page export/import/delete; identity setting.
  No ambient badge on navigation (would require host access) — the popup is the index.

### Dynamic pages (L001, now load-bearing)
- Default: live-DOM editing (the demo behavior). A MutationObserver watchdog on the
  chosen container detects external mutations (framework re-renders); on churn above
  threshold it offers a one-click **freeze-copy takeover**: the container is replaced
  by the frozen edited copy for the session (banner shows this happened, one click
  restores the live page). L001 measures real sites and may flip the default.

### Code layout (no build step)
- `src/redline-core.js` + `src/overlay.js` become the canonical engine (extracted from
  the demo); the extension loads them as plain content-script files — MV3 allows
  multi-file injection, so no bundler.
- `docs/index.html` (the Pages demo) keeps its inlined copy; `tools/check-drift.sh`
  fails if the inlined copy diverges from `src/` (a drift check, not a build).
- `extension/`: manifest.json, background service worker (routes icon/command →
  inject), content bootstrap, popup.html/js, icons.

### Distribution
- Now: `chrome://extensions` → Developer mode → Load unpacked → `extension/`.
- Later: Chrome Web Store (needs icons/screenshots/privacy blurb — separate task).

## Trade-offs
- activeTab means no auto-restore of the overlay when revisiting a redlined page —
  the user re-invokes (or opens via popup, which auto-activates). Accepted for the
  privacy/permission win; revisit with optional per-site host grants if it grates.
- Live-DOM default will lose fights with aggressive hydration until L001 tunes the
  watchdog; freeze-copy is the honest fallback.
- Engine now exists in two forms (src/ + inlined demo) guarded by a drift check —
  the price of keeping both "no build step" and a single-file demo.

## Lab notes (post-run)

- **L001 (dynamic pages) — verdict: live-DOM stays the default; freeze-copy is
  the offered takeover, not the default.** Measured: edits survive React
  re-renders indefinitely while the framework's vdom for the edited subtree is
  stable (the common reading-page case); text-patching or key-remounting ticks
  clobber edits within one tick. The shipped watchdog (external-mutation
  batches ≥ 3 within 10s, 1200ms user-activity quiet window) fired within ~3
  ticks in both churn modes, and the freeze-copy takeover carried the chain +
  post-takeover edits losslessly. Two implementation facts baked in from the
  lab: framework element swaps arrive as *separate* MutationRecords (the
  external test aggregates added/removed across the batch), and edits typed
  between churn onset and the takeover click can be lost — the banner says so.
- **L002 (MV3 world) — verdict: PASS as designed.** Multi-file plain-script
  injection, isolated-world overlay, per-URL chrome.storage.local records all
  work; storage adapter writes must be serialized (one record per page,
  concurrent chain+comments saves otherwise lose one write). Confirmed
  negative: without a gesture-granted activeTab, executeScript is refused —
  so the popup's "open + auto-activate" can only *attempt* injection and must
  fall back to a badge hint; and branded Chrome ≥ 137 removed
  --load-extension, so automation loads unpacked extensions via the CDP
  Extensions domain (`--enable-unsafe-extension-debugging`).

## When to revisit
Web Store review may force permission or CSP changes; multi-device sync would move
storage to chrome.storage.sync/backend — both are post-v1.
