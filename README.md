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

**v0 — single-file demo.** The engine and overlay live in
[`docs/index.html`](docs/index.html). Extension and embed-script shells are
planned; see [`design/DESIGN.md`](design/DESIGN.md) for the full design and
[`labs/`](labs/) for the planned risk-reduction labs (dynamic pages, shadow-DOM
isolation, MV3 packaging).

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
