# L001 — dynamic pages: live-DOM editing vs framework re-renders

**This lab decides the shipped default** for the extension on arbitrary pages
(DESIGN.md open decision 4): live-DOM editing (the demo behavior) vs a
freeze-copy default.

## Hypothesis

Live-DOM contenteditable editing coexists with framework re-renders as long as
the framework's virtual DOM for the edited subtree stays stable; when the
framework actively patches or remounts that subtree, edits are clobbered — but
a MutationObserver churn watchdog can detect it within a few render ticks and
a freeze-copy takeover (edit a static sibling clone, hide the live node) can
continue the session losslessly from there.

## How to run

```sh
./run.sh          # writes artifacts/run.log
```

Requires node ≥ 21 and Google Chrome (headless, throwaway profile). The React
fixture uses a **vendored** React 18.3.1 UMD (`vendor/`) — no network at run
time. Scenarios:

- **S1** static page (control)
- **S2** React app re-rendering on a 1s timer, article vdom **stable** (`?mode=gentle`)
- **S3** React patching every paragraph's **text** each tick (`?mode=text`),
  then a freeze-copy takeover mid-churn
- **S4** React **remounting** every paragraph via changing keys (`?mode=remount`)

## Expected vs Observed

| scenario | expected | observed |
|---|---|---|
| S1 static | redline renders, survives idling, watchdog quiet | PASS — ins marks render, 0 external events over 4s idle |
| S2 gentle | edits survive stable-vdom re-renders | PASS — 5 ticks, edit + redline intact, 0 external events (React diffs vdom, not DOM, so it never touches the edited subtree) |
| S3 text-patch | edits clobbered within ~1 tick; watchdog fires | as expected — redline visible after the 400ms debounce, gone after the next tick; watchdog fired at 3 external batches (~3s); takeover then carried the chain and post-takeover edits survived 3+ further ticks |
| S4 key-remount | same, hardest case | watchdog fired (external=6/6 ticks) — **after a fix**: React commits element swaps as *separate* MutationRecords (removal record + insertion record), so the external-batch test must aggregate added/removed across the whole batch, not per record |

Full log: `artifacts/run.log`.

## Verdict

**Live-DOM editing stays the default; freeze-copy is the offered fallback, not
the default.** Grounds:

1. Static pages and stable-vdom framework pages (S1, S2) — the common case for
   reading/reviewing — work perfectly live, and freezing them by default would
   cost dead links/JS for no benefit.
2. Actively churning subtrees (S3, S4) clobber edits within one tick, so the
   watchdog (threshold 3 external batches / 10s, 1200ms user-activity quiet
   window in the shipped config) fires within ~3 ticks and the takeover banner
   offers a one-click freeze-copy that demonstrably continues the session.
3. Known cost, accepted and shown honestly: edits typed *between* churn onset
   and the takeover click can be lost on such pages (the snapshot chain keeps
   everything saved up to the last save). The banner says so.

The shipped watchdog config and the takeover mechanic in
`extension/content-bootstrap.js` are exactly what this lab validated
(`src/watchdog.js`, `lab-mount.js` takeover()).
