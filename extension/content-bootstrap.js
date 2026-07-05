// redline anywhere — content bootstrap (ISOLATED world; chrome.storage lives
// here, the engine only needs the shared DOM).
//
// injected by the service worker on the first icon/⌥⇧R invocation for a tab.
// responsibilities:
//   - double-inject guard: a second injection (or an rl-toggle message)
//     toggles the overlay instead of stacking a new one
//   - scope pick: auto-detect the main content container (article -> main ->
//     largest-text heuristic), outline it, let the user confirm with a click
//     or cycle candidates with esc; the confirmed scope is remembered per page
//   - storage adapter over chrome.storage.local, one record per normalized
//     URL (hash + utm_* stripped), writes serialized (L002)
//   - churn watchdog + freeze-copy takeover banner (per the L001 verdict:
//     live-DOM default, takeover offered on churn)
(() => {
  "use strict";
  if (window.__redlineBootstrap) { window.__redlineBootstrap.toggle(); return; }

  const RL = () => window.Redline.core;

  // ---------------------------------------------------------------- page key
  const pageKey = () => {
    const u = new URL(location.href);
    u.hash = "";
    for (const k of [...u.searchParams.keys()])
      if (/^utm_/i.test(k)) u.searchParams.delete(k);
    return "page:" + u.origin + u.pathname + (u.search || "");
  };
  const KEY = pageKey();
  const exportName = () =>
    (location.hostname + location.pathname)
      .replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "page";

  // ------------------------------------------------------------------ store
  // one record per page: { chain, comments, scope, meta }. writes serialized —
  // save() persists chain and comments concurrently and a read-modify-write
  // adapter loses one of them otherwise (L002 finding).
  const load = async () => (await chrome.storage.local.get(KEY))[KEY] || null;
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
      rec.meta = {
        url: location.href,
        title: document.title || location.hostname,
        savedAt: Math.floor(Date.now() / 1000),
      };
    }),
    loadComments: async () => (await load())?.comments || [],
    saveComments: (comments) => update((rec) => {
      rec.comments = comments;
      if (rec.meta) rec.meta.savedAt = Math.floor(Date.now() / 1000);
    }),
  };

  // ------------------------------------------------------------------ prefs
  // the core wants a synchronous pref store (author, granularity, ui bits);
  // seed a cache from chrome.storage.local and write through.
  let prefs = null;
  const initPrefs = async () => {
    if (prefs) return;
    prefs = (await chrome.storage.local.get("prefs")).prefs || {};
    RL().setPrefStore({
      get: (k) => (k in prefs ? prefs[k] : null),
      set: (k, v) => { prefs[k] = v; chrome.storage.local.set({ prefs }); },
    });
  };

  // ----------------------------------------------------------- scope detect
  const textLen = (el) => ((el && el.innerText) || "").trim().length;
  const SKIP_TAGS = /^(SCRIPT|STYLE|NOSCRIPT|NAV|HEADER|FOOTER|ASIDE|FORM|IFRAME)$/;
  const detectCandidates = () => {
    const cands = [];
    const push = (el) => {
      if (el && el !== document.documentElement && !cands.includes(el) && textLen(el) > 200)
        cands.push(el);
    };
    push(document.querySelector("article"));
    push(document.querySelector("main"));
    // largest-text heuristic: descend from body while a single child holds
    // most of the text — the tightest dominant container
    let el = document.body;
    for (;;) {
      const total = textLen(el) || 1;
      const kids = [...el.children].filter((k) => !SKIP_TAGS.test(k.tagName));
      const dominant = kids.find((k) => textLen(k) / total >= 0.6);
      if (!dominant) break;
      el = dominant;
    }
    push(el);
    push(document.body);                       // last resort, always confirmable
    return cands;
  };

  const cssPath = (el) => {
    if (el === document.body) return "body";
    const parts = [];
    for (let e = el; e && e !== document.body; e = e.parentElement) {
      if (e.id) { parts.unshift(`#${CSS.escape(e.id)}`); break; }
      const tag = e.tagName.toLowerCase();
      const sibs = e.parentElement
        ? [...e.parentElement.children].filter((s) => s.tagName === e.tagName) : [e];
      parts.unshift(sibs.length > 1 ? `${tag}:nth-of-type(${sibs.indexOf(e) + 1})` : tag);
    }
    return parts.join(" > ");
  };

  // -------------------------------------------------- scope confirm outline
  // outline the current candidate; click confirms, esc cycles, ✕ cancels.
  const confirmScope = (cands) => new Promise((resolve) => {
    const host = document.createElement("div");
    host.style.cssText = "position:absolute;left:0;top:0;width:0;height:0;z-index:2147483002;";
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      #rl-pick-outline {
        position: absolute; box-sizing: border-box; cursor: pointer;
        border: 2px dashed rgb(108 139 239); border-radius: 4px;
        background: rgba(108, 139, 239, 0.07);
      }
      #rl-pick-label {
        position: fixed; top: 12px; left: 50%; transform: translateX(-50%);
        display: flex; align-items: center; gap: 10px;
        background: #14171d; color: #d6dbe6; border: 1px solid #1e2230;
        border-radius: 8px; padding: 6px 12px;
        font: 12px/1.5 ui-monospace, "SF Mono", Menlo, monospace;
        box-shadow: 0 6px 24px rgba(0,0,0,0.45); white-space: nowrap;
      }
      #rl-pick-label b { color: rgb(108 139 239); font-weight: 600; }
      #rl-pick-label button {
        font: inherit; color: #8993a7; background: transparent;
        border: 1px solid #1e2230; border-radius: 6px; padding: 0 8px; cursor: pointer;
      }
      #rl-pick-label button:hover { color: #d6dbe6; }
    </style>
    <div id="rl-pick-outline" title="click to redline this region"></div>
    <div id="rl-pick-label">
      <span>redline this region? <b>click to confirm</b> · esc cycles (<span id="rl-pick-n"></span>)</span>
      <button id="rl-pick-cancel">cancel</button>
    </div>`;
    document.body.appendChild(host);
    const outline = root.getElementById("rl-pick-outline");
    const counter = root.getElementById("rl-pick-n");
    let i = 0;

    const place = () => {
      const r = cands[i].getBoundingClientRect();
      outline.style.left = (r.left + scrollX - 6) + "px";
      outline.style.top = (r.top + scrollY - 6) + "px";
      outline.style.width = (r.width + 12) + "px";
      outline.style.height = (r.height + 12) + "px";
      counter.textContent = `${i + 1}/${cands.length}`;
    };
    const done = (el) => {
      removeEventListener("keydown", onKey, true);
      removeEventListener("resize", place);
      removeEventListener("scroll", place, true);
      host.remove();
      resolve(el);
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault(); e.stopPropagation();
        i = (i + 1) % cands.length;
        place();
      } else if (e.key === "Enter") {
        e.preventDefault(); e.stopPropagation();
        done(cands[i]);
      }
    };
    outline.addEventListener("click", () => done(cands[i]));
    root.getElementById("rl-pick-cancel").addEventListener("click", () => done(null));
    addEventListener("keydown", onKey, true);
    addEventListener("resize", place);
    addEventListener("scroll", place, { capture: true, passive: true });
    place();
  });

  // ------------------------------------------------- watchdog + takeover UI
  const state = {
    status: "off",           // off | starting | on
    handle: null,
    wd: null,
    container: null,         // the live (page-owned) container
    frozen: null,            // the frozen copy, when taken over
    banner: null,
  };

  const removeBanner = () => { if (state.banner) { state.banner.remove(); state.banner = null; } };

  const showBanner = () => {
    if (state.banner || state.frozen) return;
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;z-index:2147483003;";
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      #rl-banner {
        position: fixed; top: 12px; left: 50%; transform: translateX(-50%);
        display: flex; align-items: center; gap: 12px;
        background: #14171d; color: #d6dbe6; border: 1px solid rgba(212,163,90,0.55);
        border-radius: 8px; padding: 8px 14px; max-width: min(720px, calc(100vw - 32px));
        font: 12px/1.5 ui-monospace, "SF Mono", Menlo, monospace;
        box-shadow: 0 6px 24px rgba(0,0,0,0.45);
      }
      #rl-banner .warn { color: #d4a35a; }
      #rl-banner button {
        font: inherit; border-radius: 6px; padding: 2px 10px; cursor: pointer;
        color: #d6dbe6; background: rgba(212,163,90,0.16); border: 1px solid rgba(212,163,90,0.55);
        white-space: nowrap;
      }
      #rl-banner button.ghost { background: transparent; border-color: #1e2230; color: #8993a7; }
    </style>
    <div id="rl-banner">
      <span><span class="warn">this page keeps re-rendering itself</span> —
      live edits here can be overwritten between saves.</span>
      <button id="rl-freeze">freeze a copy &amp; keep editing</button>
      <button id="rl-dismiss" class="ghost">keep editing live</button>
    </div>`;
    document.body.appendChild(host);
    state.banner = host;
    root.getElementById("rl-freeze").addEventListener("click", () => takeover());
    root.getElementById("rl-dismiss").addEventListener("click", () => {
      removeBanner();
      if (state.wd) state.wd.reset();          // re-arm; churn will re-offer
    });
  };

  const showRestoreBanner = () => {
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;z-index:2147483003;";
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      #rl-banner {
        position: fixed; top: 12px; left: 50%; transform: translateX(-50%);
        display: flex; align-items: center; gap: 12px;
        background: #14171d; color: #d6dbe6; border: 1px solid #1e2230;
        border-radius: 8px; padding: 8px 14px;
        font: 12px/1.5 ui-monospace, "SF Mono", Menlo, monospace;
        box-shadow: 0 6px 24px rgba(0,0,0,0.45);
      }
      #rl-banner b { color: rgb(108 139 239); font-weight: 600; }
      #rl-banner button {
        font: inherit; color: #8993a7; background: transparent;
        border: 1px solid #1e2230; border-radius: 6px; padding: 2px 10px; cursor: pointer;
      }
      #rl-banner button:hover { color: #d6dbe6; }
    </style>
    <div id="rl-banner">
      <span>editing a <b>frozen copy</b> — the live page is hidden underneath.</span>
      <button id="rl-restore">restore the live page</button>
    </div>`;
    document.body.appendChild(host);
    state.banner = host;
    root.getElementById("rl-restore").addEventListener("click", () => restoreLive());
  };

  const armWatchdog = (container) => window.RedlineWatchdog.create({
    container,
    onChurn: () => showBanner(),               // L001 defaults: 3 / 10s / 1200ms
  });

  // freeze-copy takeover (mechanic validated in L001): persist, unmount, hide
  // the live container, mount on a static sibling clone of the edited state.
  const takeover = async () => {
    if (!state.handle || state.frozen) return;
    removeBanner();
    const clean = state.handle.getCleanHtml(); // capture unsaved edits
    await state.handle.unmount();              // saves if dirty
    if (state.wd) { state.wd.disconnect(); state.wd = null; }
    const copy = state.container.cloneNode(false);
    copy.removeAttribute("id");
    copy.setAttribute("data-rl-frozen", "1");
    copy.innerHTML = clean;                    // the frozen edited state (a
    // saved chain re-renders over it at mount; without one this IS the copy)
    state.container.style.display = "none";
    state.container.after(copy);
    state.frozen = copy;
    state.handle = await window.Redline.overlay.mount({
      container: copy, store, exportName: exportName(),
    });
    showRestoreBanner();
  };

  const restoreLive = async () => {
    if (!state.frozen) return;
    removeBanner();
    await state.handle.unmount();
    state.frozen.remove();
    state.frozen = null;
    state.container.style.display = "";
    state.handle = await window.Redline.overlay.mount({
      container: state.container, store, exportName: exportName(),
    });
    state.wd = armWatchdog(state.container);
  };

  // -------------------------------------------------------------- lifecycle
  const activate = async () => {
    if (state.status !== "off") return;
    state.status = "starting";
    try {
      await initPrefs();
      const rec = await load();
      let container = null;
      if (rec && rec.scope) {                  // remembered scope for this page
        try { container = document.querySelector(rec.scope); } catch { /* stale */ }
        if (container && textLen(container) < 40) container = null;
      }
      if (!container) {
        container = await confirmScope(detectCandidates());
        if (!container) { state.status = "off"; return; }
        await update((r) => { r.scope = cssPath(container); });
      }
      state.container = container;
      state.handle = await window.Redline.overlay.mount({
        container, store, exportName: exportName(),
      });
      state.wd = armWatchdog(container);
      state.status = "on";
    } catch (e) {
      console.error("[redline] activate failed:", e);
      state.status = "off";
    }
  };

  const deactivate = async () => {
    if (state.status !== "on") return;
    state.status = "starting";
    try {
      removeBanner();
      if (state.wd) { state.wd.disconnect(); state.wd = null; }
      if (state.frozen) {
        await state.handle.unmount();
        state.frozen.remove();
        state.frozen = null;
        state.container.style.display = "";
      } else {
        await state.handle.unmount();
      }
      state.handle = null;
      state.container = null;
    } finally {
      state.status = "off";
    }
  };

  const toggle = () => {
    if (state.status === "on") deactivate();
    else if (state.status === "off") activate();
  };

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === "rl-toggle") {
      toggle();
      sendResponse({ ok: true, status: state.status });
    }
  });

  window.__redlineBootstrap = { toggle, activate, deactivate, takeover, restoreLive, state };
  activate();                                  // first injection = activate
})();
