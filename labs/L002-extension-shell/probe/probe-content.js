// L002 probe content glue (ISOLATED world — chrome.storage is reachable here,
// and the engine only needs the shared DOM). first injection mounts the
// overlay on the page's <article> with a chrome.storage.local adapter keyed
// by normalized URL; injecting again toggles the overlay off.
(() => {
  "use strict";
  const pageKey = () => {
    const u = new URL(location.href);
    u.hash = "";
    for (const k of [...u.searchParams.keys()])
      if (/^utm_/i.test(k)) u.searchParams.delete(k);
    return "page:" + u.origin + u.pathname + (u.search || "");
  };
  const KEY = pageKey();

  if (window.__rlProbe) {           // second injection = toggle off
    window.__rlProbe.handle.unmount().then(() => {
      document.title = "probe:off";
      delete window.__rlProbe;
    });
    return;
  }

  const load = async () => (await chrome.storage.local.get(KEY))[KEY] || null;
  // chain + comments live in ONE record per page; concurrent read-modify-write
  // (save() persists both at once) must be serialized or one write clobbers
  // the other — found in this lab's (c) scenario.
  let writeQ = Promise.resolve();
  const update = (fn) => (writeQ = writeQ.then(async () => {
    const rec = (await load()) || {};
    fn(rec);
    await chrome.storage.local.set({ [KEY]: rec });
  }));
  const store = {
    loadChain: async () => (await load())?.chain || null,
    saveChain: (chain) => update((rec) => {
      rec.chain = chain;
      rec.meta = { url: location.href, title: document.title, savedAt: Date.now() };
    }),
    loadComments: async () => (await load())?.comments || [],
    saveComments: (comments) => update((rec) => { rec.comments = comments; }),
  };

  const container = document.querySelector("article") || document.querySelector("main");
  if (!container) { document.title = "probe:no-container"; return; }
  window.Redline.overlay.mount({ container, store }).then((handle) => {
    window.__rlProbe = { handle, key: KEY };
    document.title = "probe:on";
  });
})();
