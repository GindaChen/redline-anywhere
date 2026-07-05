// redline anywhere — popup: the index of redlined pages (chrome.storage.local
// "page:*" records) + per-page export/import/delete + identity + toggle.
// activeTab means no ambient badge on navigation; this popup IS the index.
"use strict";

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const statusEl = $("#status");
const setStatus = (text, cls) => {
  statusEl.className = cls || "";
  statusEl.textContent = text;
  if (text) setTimeout(() => { statusEl.textContent = ""; statusEl.className = ""; }, 4000);
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const fmtTs = (sec) => {
  if (!sec) return "—";
  const d = new Date(sec * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${p(d.getHours())}:${p(d.getMinutes())}`;
};

const textOf = (html) => {
  const div = document.createElement("div");
  div.innerHTML = html;
  return div.textContent || "";
};
const changeCounts = (chain) => {
  if (!chain || chain.length < 2) return { ins: 0, del: 0 };
  let ins = 0, del = 0;
  for (const t of Diff.diffChars(textOf(chain[0].html), textOf(chain[chain.length - 1].html))) {
    if (t.added) ins += t.value.length;
    else if (t.removed) del += t.value.length;
  }
  return { ins, del };
};

// ---- identity ----
const authorInput = $("#author");
const normAuthor = (s) =>
  (s || "").trim().toLowerCase().split(/\s+/)[0].replace(/[^a-z0-9_-]/g, "").slice(0, 32);
(async () => {
  const { prefs = {} } = await chrome.storage.local.get("prefs");
  authorInput.value = prefs.author || "";
})();
authorInput.addEventListener("change", async () => {
  const { prefs = {} } = await chrome.storage.local.get("prefs");
  prefs.author = normAuthor(authorInput.value) || "you";
  authorInput.value = prefs.author;
  await chrome.storage.local.set({ prefs });
  setStatus(`editing as ${prefs.author}`, "ok");
});

// ---- toggle current tab ----
$("#toggle").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  const r = await chrome.runtime.sendMessage({ type: "rl-activate-tab", tabId: tab.id });
  if (r && r.ok) window.close();
  else setStatus(`cannot redline this page (${(r && r.error) || "restricted url"})`, "err");
});

// ---- page index ----
const download = (name, obj) => {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
};
const exportDoc = (rec) => ({
  format: "redline.json", version: 1,
  exportedAt: Math.floor(Date.now() / 1000),
  chain: rec.chain, comments: rec.comments || [],
});
const validDoc = (d) =>
  d && d.format === "redline.json" &&
  Array.isArray(d.chain) && d.chain.length >= 1 &&
  d.chain.every((s) => typeof s.html === "string" && typeof s.ts === "number") &&
  Array.isArray(d.comments);

async function render() {
  const all = await chrome.storage.local.get(null);
  const entries = Object.entries(all)
    .filter(([k, v]) => k.startsWith("page:") && v && Array.isArray(v.chain))
    .sort((a, b) => ((b[1].meta && b[1].meta.savedAt) || 0) - ((a[1].meta && a[1].meta.savedAt) || 0));
  $("#pages-head").textContent = entries.length
    ? `${entries.length} redlined page${entries.length === 1 ? "" : "s"}` : "";
  const pages = $("#pages");
  pages.innerHTML = "";
  if (!entries.length) {
    pages.innerHTML = '<div id="empty">no redlined pages yet — open any page and ' +
      "press <kbd>⌥⇧R</kbd> (or the button above) to start.</div>";
    return;
  }
  for (const [key, rec] of entries) {
    const url = (rec.meta && rec.meta.url) || key.slice(5);
    const title = (rec.meta && rec.meta.title) || url;
    const open = (rec.comments || []).filter((c) => !c.resolved).length;
    const { ins, del } = changeCounts(rec.chain);
    const el = document.createElement("div");
    el.className = "page";
    el.innerHTML =
      `<div class="title" title="open + activate">${esc(title)}</div>` +
      `<div class="url">${esc(url)}</div>` +
      `<div class="meta">${rec.chain.length - 1} snapshot${rec.chain.length === 2 ? "" : "s"} · ` +
      `<span class="ins">+${ins}</span> / <span class="del">−${del}</span> chars · ` +
      `${open} comment${open === 1 ? "" : "s"} · ${fmtTs(rec.meta && rec.meta.savedAt)}</div>` +
      '<div class="row">' +
      '<button class="open">open</button>' +
      '<button class="export ghost">export</button>' +
      '<button class="import ghost">import</button>' +
      '<button class="delete ghost danger">delete</button></div>';
    el.querySelector(".title").addEventListener("click", () => openPage(url));
    el.querySelector(".open").addEventListener("click", () => openPage(url));
    el.querySelector(".export").addEventListener("click", () => {
      const name = url.replace(/^https?:\/\//, "").replace(/[^a-z0-9]+/gi, "-")
        .replace(/^-+|-+$/g, "").slice(0, 60) || "page";
      download(`${name}.redline.json`, exportDoc(rec));
      setStatus("exported", "ok");
    });
    el.querySelector(".import").addEventListener("click", () => importInto(key));
    el.querySelector(".delete").addEventListener("click", async () => {
      if (!confirm(`delete all redlines + comments for\n${url}?`)) return;
      await chrome.storage.local.remove(key);
      setStatus("deleted", "ok");
      render();
    });
    pages.appendChild(el);
  }
}

async function openPage(url) {
  await chrome.runtime.sendMessage({ type: "rl-open-page", url });
  window.close();
}

const fileInput = $("#file");
function importInto(key) {
  fileInput.onchange = () => {
    const f = fileInput.files && fileInput.files[0];
    fileInput.value = "";
    if (!f) return;
    const rd = new FileReader();
    rd.onload = async () => {
      try {
        const doc = JSON.parse(rd.result);
        if (!validDoc(doc)) throw new Error("not a redline.json export");
        const all = await chrome.storage.local.get(key);
        const rec = all[key] || {};
        rec.chain = doc.chain;
        rec.comments = doc.comments;
        if (rec.meta) rec.meta.savedAt = Math.floor(Date.now() / 1000);
        await chrome.storage.local.set({ [key]: rec });
        setStatus(`imported ${doc.chain.length} snapshots, ${doc.comments.length} comments`, "ok");
        render();
      } catch (e) {
        setStatus(`import error: ${e.message}`, "err");
      }
    };
    rd.readAsText(f);
  };
  fileInput.click();
}

render();
