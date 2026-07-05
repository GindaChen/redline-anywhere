# labs

Risk-reduction labs for the parts of the design that are NOT yet proven
(see `design/DESIGN.md` § known hard problems). Each lab is a self-contained,
reproducible experiment with a hypothesis, a runnable fixture, and a verdict —
built before the corresponding feature, not after.

Protocol per lab: `README.md` (Hypothesis / How to run / Expected vs Observed /
Verdict), an idempotent `run.sh`, and `artifacts/run.log` from the last run.
`lib/` holds the shared dependency-free CDP driver + static server.

- **L001 — dynamic pages** (`L001-dynamic-pages/`, RUN — verdict: live-DOM
  default with watchdog + freeze-copy takeover offer): can live-DOM editing
  coexist with React re-renders? Yes while the framework's vdom for the edited
  subtree is stable; churning subtrees clobber edits within a tick, the
  watchdog detects it within ~3 ticks, and the freeze-copy takeover continues
  the session.
- **L002 — MV3 extension world** (`L002-extension-shell/`, RUN — verdict:
  PASS): activeTab+scripting-only injection of the multi-file engine, shadow
  overlay from the isolated world, chrome.storage.local round-trip (writes
  must be serialized), toggle off/on. Also pinned: branded Chrome ≥ 137 needs
  CDP `Extensions.loadUnpacked` for automation, and no code runs without a
  user-gesture grant.
- **L003 — extension packaging extras** (planned): Web Store packaging, CSP
  interactions on hostile pages, storage quotas for very large pages.
