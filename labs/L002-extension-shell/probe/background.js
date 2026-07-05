// L002 probe — MV3 service worker. injects the real multi-file engine into a
// tab via chrome.scripting. the harness drives this worker over CDP; the
// icon/command paths exist to mirror the shipped extension's wiring.
const ENGINE_FILES = [
  "diff.js",
  "redline-core.js",
  "watchdog.js",
  "overlay.js",
  "probe-content.js",
];

async function inject(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ENGINE_FILES });
  return { ok: true };
}

// exposed for the CDP harness (evaluated inside this worker)
globalThis.probeInject = async (tabId) => {
  try {
    if (tabId == null) {
      const tabs = await chrome.tabs.query({});
      tabId = tabs[tabs.length - 1].id;
    }
    return await inject(tabId);
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
};

chrome.action.onClicked.addListener((tab) => { if (tab && tab.id) inject(tab.id); });
chrome.commands.onCommand.addListener(async (cmd, tab) => {
  if (cmd === "toggle-redline" && tab && tab.id) inject(tab.id);
});
