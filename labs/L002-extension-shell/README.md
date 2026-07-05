# L002 — MV3 extension world: inject, isolate, store

## Hypothesis

An MV3 extension with only `activeTab` + `scripting` + `storage` +
`unlimitedStorage` can (a) inject the real multi-file engine
(`vendor/diff.js`, `redline-core.js`, `watchdog.js`, `overlay.js` + a content
glue) via `chrome.scripting.executeScript` on invocation, (b) render the
shadow-DOM overlay on a real served page from the isolated content-script
world, and (c) round-trip the snapshot chain through `chrome.storage.local`
keyed by normalized URL — with toggle-off/toggle-on restoring redlines.

## How to run

```sh
./run.sh          # writes artifacts/run.log
```

Requires node ≥ 21 and Google Chrome. The harness assembles two throwaway
probe builds under `artifacts/build/` (probe glue + verbatim `src/` engine
files), launches headless Chrome, and drives the extension service worker +
page over CDP.

## Expected vs Observed

| check | expected | observed |
|---|---|---|
| (a) multi-file inject | 5-file `executeScript` succeeds | PASS |
| (b) shadow overlay on a real page | overlay + toolbar render, article editable, isolated world reaches the shared DOM | PASS |
| (c) storage round-trip | save → one `page:<normalized url>` record with a 2-snapshot chain | PASS **after a fix**: `save()` persists chain and comments concurrently; a read-modify-write adapter over one record per page loses one of the writes — the adapter must serialize writes (promise queue). The shipped bootstrap uses the same queue. |
| (d)(d') toggle | 2nd injection unmounts + restores the page; 3rd re-mounts with redlines restored from storage | PASS |
| (e) activeTab-only, no gesture | `executeScript` refused | PASS — `"Cannot access contents of the page…"`; page provably untouched |

Two environment findings, recorded for the shipped tooling:

1. **Branded Chrome ≥ 137 removed `--load-extension`.** The working automation
   path is the CDP `Extensions.loadUnpacked` command behind
   `--enable-unsafe-extension-debugging` (works in `--headless=new`).
2. **Automation caveat for activeTab:** the user gesture that grants
   `activeTab` (toolbar icon / ⌥⇧R) happens in browser UI that CDP cannot
   synthesize. Positive-path runs therefore use a probe build with an explicit
   localhost `host_permissions` grant; the gesture path executes the *same*
   `executeScript` call with the grant supplied by the gesture instead. The
   negative test (e) pins down that without such a grant nothing runs.

Full log: `artifacts/run.log`.

## Verdict

**PASS — the MV3 shell design is sound as specified in ADR 0002.**
activeTab-only + on-invocation `chrome.scripting` injection of plain multi-file
content scripts works with no build step; the shadow overlay works from the
isolated world; extension-scoped `chrome.storage.local` round-trips per
normalized-URL records (with serialized writes). One design consequence: any
"auto-activate" flow (e.g. reopening a page from the popup index) cannot
programmatically inject without a fresh gesture — the shipped extension
attempts it and falls back to a badge hint.
