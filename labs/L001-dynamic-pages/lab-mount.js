// L001 glue: mount the overlay + watchdog on a fixture container with an
// in-memory store, and expose the freeze-copy takeover mechanic — the same
// mechanic the extension content-bootstrap ships (this lab validates it).
window.__lab = (() => {
  "use strict";
  const mem = { chain: null, comments: [] };
  const store = {
    loadChain: () => mem.chain,
    saveChain: (c) => { mem.chain = JSON.parse(JSON.stringify(c)); },
    loadComments: () => mem.comments,
    saveComments: (c) => { mem.comments = JSON.parse(JSON.stringify(c)); },
  };

  let handle = null;
  let wd = null;
  let liveContainer = null;
  let frozenCopy = null;
  const state = { mounted: false, churn: null, takeover: false };

  const mount = async (container) => {
    liveContainer = container;
    handle = await window.Redline.overlay.mount({ container, store });
    wd = window.RedlineWatchdog.create({
      container,
      quietMs: 800, threshold: 3, windowMs: 10000,
      onChurn: (r) => { state.churn = r; },
    });
    state.mounted = true;
    return handle;
  };

  // freeze-copy takeover: persist, unmount, hide the live (framework-owned)
  // container, insert a frozen sibling carrying the clean edited content, and
  // remount on the copy. the store chain is shared, so the redline (diff vs
  // chain[0]) carries over. restore() undoes it.
  const takeover = async () => {
    if (!handle || !liveContainer) throw new Error("not mounted");
    const clean = handle.getCleanHtml();   // capture unsaved edits
    await handle.unmount();                // saves if dirty
    wd.disconnect();
    const copy = liveContainer.cloneNode(false);
    copy.removeAttribute("id");
    copy.setAttribute("data-rl-frozen", "1");
    copy.innerHTML = clean;                // the frozen edited state (a saved
    // chain re-renders over it at mount; without one this IS the copy)
    liveContainer.style.display = "none";
    liveContainer.after(copy);
    frozenCopy = copy;
    handle = await window.Redline.overlay.mount({ container: copy, store });
    state.takeover = true;
    return copy;
  };

  const restore = async () => {
    if (!frozenCopy) return;
    await handle.unmount();
    frozenCopy.remove();
    frozenCopy = null;
    liveContainer.style.display = "";
    state.takeover = false;
  };

  return {
    mount, takeover, restore, store: mem, state,
    handle: () => handle,
    watchdog: () => wd,
    container: () => (frozenCopy || liveContainer),
  };
})();
