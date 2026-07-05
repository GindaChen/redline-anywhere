#!/usr/bin/env node
// tools/smoke-demo.mjs — functional smoke test of the demo page after a
// src/ re-inline: boot, live redline on a programmatic edit, save, restore
// across reload, comment anchor round-trip. run: node tools/smoke-demo.mjs
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, openPage, waitForLoad, evalIn, sleep } from "../labs/lib/cdp.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const server = createServer((req, res) => {
  try {
    const p = req.url === "/" ? "/index.html" : req.url.split("?")[0];
    res.setHeader("content-type", p.endsWith(".html") ? "text/html" : "text/plain");
    res.end(readFileSync(join(ROOT, "docs", p)));
  } catch {
    res.statusCode = 404;
    res.end("not found");
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const url = `http://127.0.0.1:${port}/index.html`;

const { browser, kill } = await launchChrome({ headless: true });
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures++;
};

try {
  const { sessionId } = await openPage(browser, url);
  await waitForLoad(browser, sessionId);
  await sleep(300);

  const boot = await evalIn(browser, sessionId, `(() => {
    const pc = document.getElementById("doc");
    const host = document.getElementById("redline-overlay");
    return {
      version: window.Redline && window.Redline.version,
      editable: pc.isContentEditable,
      overlay: !!(host && host.shadowRoot),
      toolbar: !!(host && host.shadowRoot.querySelector("#rl-toolbar")),
      handle: !!window.__redlineDemo,
    };
  })()`);
  check("engine boots", boot.version === "0.2.0", `version=${boot.version}`);
  check("article editable", boot.editable === true);
  check("shadow overlay + toolbar", boot.overlay && boot.toolbar);
  check("mount handle exposed", boot.handle);

  // programmatic edit -> live redline after the debounce
  await evalIn(browser, sessionId, `(() => {
    const pc = document.getElementById("doc");
    const b = window.Redline.core.blocksOf(pc)[2];
    b.textContent = b.textContent.replace(/^(\\S+\\s+\\S+)/, "$1 (freshly reworded)");
    pc.dispatchEvent(new InputEvent("input", { bubbles: true }));
  })()`);
  await sleep(800);
  const marks = await evalIn(browser, sessionId, `(() => {
    const pc = document.getElementById("doc");
    return { ins: pc.querySelectorAll("ins.rl").length, del: pc.querySelectorAll("del.rl").length };
  })()`);
  check("live redline renders", marks.ins > 0, `ins=${marks.ins} del=${marks.del}`);

  // save via the toolbar button -> localStorage chain grows
  const saved = await evalIn(browser, sessionId, `(() => {
    document.getElementById("redline-overlay").shadowRoot.querySelector("#rl-save").click();
    return new Promise((r) => setTimeout(() => {
      const c = JSON.parse(localStorage.getItem("redline.anywhere.demo.chain") || "[]");
      r({ len: c.length });
    }, 300));
  })()`);
  check("save appends snapshot", saved.len === 2, `chain length=${saved.len}`);

  // reload -> redlines restore
  await evalIn(browser, sessionId, "location.reload(); undefined");
  await sleep(1500);
  const restored = await evalIn(browser, sessionId, `(() => {
    const pc = document.getElementById("doc");
    return { ins: pc.querySelectorAll("ins.rl").length,
             snap: JSON.parse(localStorage.getItem("redline.anywhere.demo.chain") || "[]").length };
  })()`);
  check("redlines restore after reload", restored.ins > 0 && restored.snap === 2,
        `ins=${restored.ins} chain=${restored.snap}`);

  // comment via the ops path (anchor round-trip through repaint)
  const cmt = await evalIn(browser, sessionId, `(async () => {
    const pc = document.getElementById("doc");
    const RL = window.Redline.core, RA = window.Redline.anchors;
    const texts = RL.blocksOf(pc).map(RL.blockEditedText);
    const bi = texts.findIndex((t) => t.length > 60);
    const anchor = RA.makeAnchor(texts, bi, 10, 34);
    const p = RA.reanchor(anchor, texts);
    return { anchored: !!p && p.method === "exact-hint" };
  })()`);
  check("comment anchor round-trip", cmt.anchored);

  const errors = await evalIn(browser, sessionId, "window.__rlErrors || []");
  check("no page errors captured", (errors || []).length === 0);
} finally {
  kill();
  server.close();
}
console.log(failures ? `\n${failures} FAILURE(S)` : "\nsmoke: all green");
process.exit(failures ? 1 : 0);
