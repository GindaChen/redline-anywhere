// redline-anywhere — churn watchdog (external-mutation detector, L001)
//
// live-DOM editing loses fights with framework re-renders (hydration, timer
// ticks, store updates). this watchdog tells OUR mutations (engine renders,
// comment repaints, the user typing) apart from EXTERNAL ones with a simple,
// lab-validated discriminator:
//
//   any user interaction (keydown / input / mousedown, captured document-wide
//   so shadow-root toolbar clicks count) marks an activity timestamp; a
//   mutation batch arriving with NO user activity in the last quietMs that
//   removes redline markup, replaces children wholesale, or rewrites text is
//   EXTERNAL. threshold external batches inside windowMs => onChurn fires
//   (once; reset() re-arms).
//
// the engine's own work always trails user input by <= ~900ms (400ms diff
// debounce + 500ms comment repaint), safely inside the 1200ms default quiet
// window. pure background churn (setInterval re-renders) has no user activity
// at all, so it is caught within `threshold` ticks. the cost: an external
// re-render racing a click can slip a batch — churn is periodic, so the next
// tick catches it.
(() => {
  "use strict";
  if (window.RedlineWatchdog) return;

  // opts: { container, onChurn(report), threshold=3, windowMs=10000, quietMs=1200 }
  const create = (opts) => {
    const container = opts.container;
    const threshold = opts.threshold ?? 3;
    const windowMs = opts.windowMs ?? 10000;
    const quietMs = opts.quietMs ?? 1200;

    let lastActivity = Date.now();     // mount counts as activity
    let events = [];                   // timestamps of external batches
    let fired = false;

    const markActivity = () => { lastActivity = Date.now(); };
    const ACTIVITY_EVENTS = ["keydown", "input", "mousedown", "paste", "cut"];
    for (const ev of ACTIVITY_EVENTS)
      document.addEventListener(ev, markActivity, true);

    const hasRlMarkup = (n) =>
      n.nodeType === 1 && n.matches && (
        n.matches("ins.rl,del.rl,span.rl-cmt,[data-rl]") ||
        !!n.querySelector("ins.rl,del.rl,span.rl-cmt,[data-rl]"));

    // aggregate across the whole batch: frameworks (React commits) emit the
    // removal and the insertion of a swapped element as SEPARATE records, so
    // a per-record removed+added test misses keyed remounts entirely
    // (found in this lab's S4 scenario).
    const isExternalBatch = (records) => {
      let added = false, removed = false;
      for (const r of records) {
        if (r.type === "characterData") return true;            // text rewritten while quiet
        if (r.type === "childList") {
          if (r.addedNodes.length) added = true;
          if (r.removedNodes.length) removed = true;
          for (const n of r.removedNodes) if (hasRlMarkup(n)) return true;
        }
      }
      return added && removed;                                  // wholesale swap
    };

    const mo = new MutationObserver((records) => {
      const now = Date.now();
      if (now - lastActivity < quietMs) return;                 // our editor's wake
      if (!isExternalBatch(records)) return;
      events.push(now);
      events = events.filter((t) => now - t <= windowMs);
      if (!fired && events.length >= threshold) {
        fired = true;
        if (opts.onChurn) opts.onChurn({ count: events.length, windowMs });
      }
    });
    mo.observe(container, { childList: true, subtree: true, characterData: true });

    return {
      externalEvents: () => events.length,
      hasFired: () => fired,
      reset: () => { events = []; fired = false; },
      disconnect: () => {
        mo.disconnect();
        for (const ev of ACTIVITY_EVENTS)
          document.removeEventListener(ev, markActivity, true);
      },
    };
  };

  window.RedlineWatchdog = { create };
})();
