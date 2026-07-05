# redline-anywhere

**Page-freeze redline overlay** — freeze a page, edit it in place, and the diff *is*
the annotation, rendered live, suggestion-style.

**Live demo:** https://gindachen.github.io/redline-anywhere/

The demo freezes a sample article as the "original" and drops the overlay on it:
type anywhere and your changes render as a live redline (green insertions,
red struck deletions), select text to leave anchored comments, save snapshots to
build per-author attribution — all in one self-contained HTML file, no server,
no build step.

## Status

**v0.2 — demo + Chrome extension (load-unpacked).** The canonical engine lives
in [`src/`](src/) (`redline-core.js`, `overlay.js`, `watchdog.js`, vendored
jsdiff); the demo ([`docs/index.html`](docs/index.html)) and the extension
([`extension/`](extension/)) carry verbatim copies guarded by
`tools/check-drift.sh`. See [`design/DESIGN.md`](design/DESIGN.md) for the
design, [`design/decisions/`](design/decisions/) for the ADRs, and
[`labs/`](labs/) for the run risk-reduction labs (dynamic pages, MV3
extension world).

## Chrome extension

Install (no store listing yet — load unpacked):

1. clone this repo
2. open `chrome://extensions`, turn on **Developer mode** (top right)
3. **Load unpacked** → pick the [`extension/`](extension/) directory

Use:

- on any page, press **⌥⇧R** (Alt+Shift+R) — or click the toolbar icon and
  hit **redline this page**
- the extension outlines what it thinks the main content is: **click to
  confirm**, **esc** to cycle candidates; your pick is remembered per page
- edit in place — the diff renders live; select text to comment; **save**
  snapshots the chain; **⌥⇧R** again toggles the overlay off (state stays)
- the toolbar **popup** is the index: every redlined page with its counts,
  open / export `.redline.json` / import / delete, and your author identity
- on pages that keep re-rendering themselves (heavy hydration), a banner
  offers to **freeze a copy** and keep editing there — one click restores the
  live page

Privacy: the extension requests **activeTab + scripting + storage** only — no
`host_permissions`, no "read all sites" warning. Nothing is injected into any
page until *you* invoke it on that tab, and everything it saves stays in
extension-local storage on your machine (`chrome.storage.local`); there is no
server. Auto-restoring the overlay when you revisit a page is deliberately
impossible under this model — re-invoke with ⌥⇧R, and pages opened from the
popup show a badge hint when they need it.

## Features

| feature | how it works |
|---|---|
| live redline | contenteditable article re-diffed against the frozen original per typing burst (400 ms debounce), with a caret map in edited-text space so re-renders never lose the caret |
| smart granularity | word-anchor → run-merge → char-refine pipeline: phrase-level rendering for rewrites, char-level for typo fixes; `words` and `chars` modes selectable |
| undo/redo | session-local per-block delta stack, one entry per typing burst, ⌘Z / ⇧⌘Z / ⌘Y intercepted only inside the article |
| comments | selection → quote + ≤32-char prefix/suffix anchors; re-anchoring is exact → fuzzy → orphan (never a wrong span); margin rail on wide viewports, popover fallback |
| attribution | snapshot chain (`{ts, author, html}`) composed into per-author character attribution; each author gets a hue, hover any mark for who/when |
| modes | edit / review (read-only redline) / clean (edited text only) / original (the frozen page) |
| persistence | localStorage snapshot chain + comments; export/import `.redline.json`; reset to pristine |
| isolation | all overlay chrome lives in a shadow DOM; the host page and the overlay can't contaminate each other's styles |

## Run locally

No dependencies, no build:

```sh
open docs/index.html          # works from file://
# or
python3 -m http.server -d docs
```

## License

MIT — see [LICENSE](LICENSE). The demo inlines [jsdiff](https://github.com/kpdecker/jsdiff)
9.0.0 (BSD-3-Clause); see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
