// redline anywhere — MV3 service worker.
// routes the ⌥⇧R command and popup requests to the content bootstrap:
// first invocation injects the multi-file engine (plain files, no build step)
// via chrome.scripting under the gesture-granted activeTab; later invocations
// reach the already-injected bootstrap by message and just toggle.
"use strict";

const ENGINE_FILES = [
  "diff.js",
  "redline-core.js",
  "watchdog.js",
  "overlay.js",
  "content-bootstrap.js",
];

async function toggle(tabId) {
  // an injected bootstrap answers rl-toggle; a fresh page throws (no receiver)
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: "rl-toggle" });
    if (res && res.ok) return { ok: true, via: "message" };
  } catch (e) { /* no content script in this tab yet — inject below */ }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ENGINE_FILES });
    return { ok: true, via: "inject" };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

chrome.commands.onCommand.addListener((cmd, tab) => {
  if (cmd === "toggle-redline" && tab && tab.id != null) toggle(tab.id);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  if (msg.type === "rl-activate-tab") {          // popup: toggle the given tab
    toggle(msg.tabId).then(sendResponse);
    return true;
  }
  if (msg.type === "rl-open-page") {             // popup: open a saved page
    (async () => {
      const tab = await chrome.tabs.create({ url: msg.url });
      const { pending = {} } = await chrome.storage.session.get("pending");
      pending[tab.id] = true;
      await chrome.storage.session.set({ pending });
      sendResponse({ ok: true, tabId: tab.id });
    })();
    return true;
  }
});

// auto-activate for pages opened from the popup index. per L002 this can only
// be ATTEMPTED: activeTab needs a fresh gesture, so on refusal we leave a
// badge hint instead of silently failing.
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== "complete") return;
  const { pending = {} } = await chrome.storage.session.get("pending");
  if (!pending[tabId]) return;
  delete pending[tabId];
  await chrome.storage.session.set({ pending });
  const r = await toggle(tabId);
  if (!r.ok) {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#c5221f" });
    await chrome.action.setBadgeText({ tabId, text: "⌥⇧R" });
    await chrome.action.setTitle({
      tabId,
      title: "redline anywhere — press ⌥⇧R (or reopen this popup) to activate on this page",
    });
  }
});
