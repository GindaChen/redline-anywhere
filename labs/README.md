# labs

Risk-reduction labs for the parts of the design that are NOT yet proven
(see `design/DESIGN.md` § known hard problems). Each lab is a self-contained,
reproducible experiment with a hypothesis, a runnable fixture, and a verdict —
built before the corresponding feature, not after.

Planned:

- **L001 — dynamic pages**: can live-DOM editing coexist with React/Vue
  hydration re-renders, or must frozen-copy mode be the default? (This decides
  whether "any page" is honest.)
- **L002 — shadow DOM**: rail positioning + selection APIs across the shadow
  boundary (`getSelection()` composition differs per browser).
- **L003 — MV3 extension packaging**: content-script world, CSP interactions,
  storage quotas for large pages.

None run yet — the v0 demo (`docs/index.html`) only uses mechanisms that were
already validated elsewhere.
