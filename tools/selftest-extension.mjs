#!/usr/bin/env node
// tools/selftest-extension.mjs — end-to-end self-test of extension/ in real
// Chrome over CDP (see labs/L002 for the method + the activeTab automation
// caveat: positive-path runs use a build with host_permissions for the test
// hosts because CDP cannot synthesize the icon/⌥⇧R gesture; the pristine
// shipped manifest is negative-tested at the end).
//
//   node tools/selftest-extension.mjs [--online]   (--online adds wikipedia)
import { cpSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  launchChrome, openPage, waitForLoad, evalIn, findTarget, attach,
  loadExtension, click, sleep,
} from "../labs/lib/cdp.mjs";
import { serveRoot } from "../labs/lib/serve.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ONLINE = process.argv.includes("--online");

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures++;
};
const observe = (name, detail) => console.log(`OBSERVED  ${name} — ${detail}`);

// assemble a test build (shipped files + host grants for the test hosts)
function assemble(hostPerms) {
  const dir = mkdtempSync(join(tmpdir(), "rl-ext-"));
  cpSync(join(ROOT, "extension"), dir, { recursive: true });
  const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  if (hostPerms.length) m.host_permissions = hostPerms;
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(m, null, 2));
  return dir;
}

const { port, close } = await serveRoot(ROOT);
const fixtureUrl = `http://127.0.0.1:${port}/labs/L002-extension-shell/fixture.html`;
const reactUrl = `http://127.0.0.1:${port}/labs/L001-dynamic-pages/fixture-react.html?mode=text`;
const wikiUrl = "https://en.wikipedia.org/wiki/Estuary";

const dlDir = mkdtempSync(join(tmpdir(), "rl-dl-"));
const { browser, kill } = await launchChrome({
  headless: true,
  args: ["--enable-unsafe-extension-debugging"],
});

// console/exception collector for extension contexts
const extErrors = [];
browser.onEvent((m) => {
  if (m.method === "Runtime.exceptionThrown") {
    const d = m.params.exceptionDetails;
    const where = d.url || (d.exception && d.exception.description) || "";
    extErrors.push(`${where}: ${d.exception?.description || d.text}`);
  }
  if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
    extErrors.push(m.params.args.map((a) => a.value ?? a.description ?? "").join(" "));
  }
});

const swEval = (sw, expr) => evalIn(browser, sw, expr);
const toggleTab = (sw, needle) => swEval(sw, `(async () => {
  const tabs = await chrome.tabs.query({});
  const t = tabs.reverse().find((t) => (t.url || "").includes(${JSON.stringify(needle)}));
  if (!t) return { ok: false, error: "tab not found" };
  return await toggle(t.id);
})()`);

// click the scope-confirm outline with a real (trusted) CDP mouse click
async function confirmScopeByClick(page) {
  const rect = await evalIn(browser, page, `(() => {
    for (const el of document.body.children) {
      if (el.shadowRoot && el.shadowRoot.getElementById("rl-pick-outline")) {
        const r = el.shadowRoot.getElementById("rl-pick-outline").getBoundingClientRect();
        return { x: r.left + Math.min(r.width / 2, 200), y: r.top + Math.min(r.height / 2, 200),
                 w: r.width, h: r.height };
      }
    }
    return null;
  })()`);
  if (!rect) return null;
  await click(browser, page, rect.x, rect.y);
  await sleep(700);
  return rect;
}

const DOM_STATE = `(() => {
  const host = document.getElementById("redline-overlay");
  return {
    overlay: !!(host && host.shadowRoot && host.shadowRoot.querySelector("#rl-toolbar")),
    ins: document.querySelectorAll("ins.rl").length,
    del: document.querySelectorAll("del.rl").length,
    picker: [...document.body.children].some((el) =>
      el.shadowRoot && el.shadowRoot.getElementById("rl-pick-outline")),
    banner: [...document.body.children].some((el) =>
      el.shadowRoot && el.shadowRoot.getElementById("rl-banner")),
    frozen: !!document.querySelector("[data-rl-frozen]"),
  };
})()`;

async function runFlow(sw, page, needle, keyNeedle, label) {
  // toggle on -> scope picker appears
  let r = await toggleTab(sw, needle);
  check(`${label}: inject via chrome.scripting`, r && r.ok === true, JSON.stringify(r));
  await sleep(1200);
  let s = await evalIn(browser, page, DOM_STATE);
  check(`${label}: scope auto-detect outlines a region`, s.picker === true, JSON.stringify(s));

  // trusted click confirms the outlined container
  const rect = await confirmScopeByClick(page);
  check(`${label}: outline click-confirm mounts the overlay`, !!rect, rect && `outlined ${Math.round(rect.w)}x${Math.round(rect.h)}`);
  await sleep(1200);
  s = await evalIn(browser, page, DOM_STATE);
  check(`${label}: shadow overlay up`, s.overlay === true && !s.picker, JSON.stringify(s));

  // edit two sentences in two blocks -> live redline. NOTE: the bootstrap +
  // engine live in the ISOLATED content-script world; this eval runs in the
  // main world, so it drives the shared DOM only (which is the honest test).
  await evalIn(browser, page, `(() => {
    const pc = document.querySelector('[contenteditable="true"]');
    const blocks = [...pc.querySelectorAll("p,li")]
      .filter((b) => !b.closest("[data-rl]") && !b.querySelector("p,li") &&
                     b.textContent.trim().length > 80).slice(0, 2);
    blocks[0].textContent = blocks[0].textContent.replace(/^(\\s*\\S+\\s+\\S+)/, "$1 — carefully reworded here —");
    blocks[1].textContent = blocks[1].textContent.replace(/\\.\\s*$/, ", with a trailing amendment.");
    pc.dispatchEvent(new InputEvent("input", { bubbles: true }));
  })()`);
  await sleep(1000);
  s = await evalIn(browser, page, DOM_STATE);
  check(`${label}: live redline on two edited sentences`, s.ins >= 2, `ins=${s.ins} del=${s.del}`);

  // save -> chain stored under the normalized url key
  await evalIn(browser, page,
    `document.getElementById("redline-overlay").shadowRoot.querySelector("#rl-save").click()`);
  await sleep(1200);
  const stored = await swEval(sw, `chrome.storage.local.get(null).then((all) => {
    const keys = Object.keys(all).filter((k) => k.startsWith("page:"));
    const key = keys.find((k) => k.includes(${JSON.stringify(keyNeedle)}));
    const rec = key ? all[key] : null;
    return { key, chainLen: rec && rec.chain ? rec.chain.length : 0,
             scope: rec && rec.scope, title: rec && rec.meta && rec.meta.title };
  })`);
  check(`${label}: chain saved under normalized url key`,
        !!stored.key && stored.chainLen === 2 && !!stored.scope, JSON.stringify(stored));

  // toggle off -> page back to normal; toggle on -> redlines restore, no picker
  await toggleTab(sw, needle);
  await sleep(1000);
  s = await evalIn(browser, page, DOM_STATE);
  check(`${label}: toggle off restores the page`, !s.overlay && s.ins === 0, JSON.stringify(s));
  await toggleTab(sw, needle);
  await sleep(1500);
  s = await evalIn(browser, page, DOM_STATE);
  check(`${label}: toggle on restores redlines (remembered scope, no picker)`,
        s.overlay && s.ins > 0 && !s.picker, `ins=${s.ins}`);
  return stored;
}

try {
  const extDir = assemble([`http://127.0.0.1/*`, "http://localhost/*", "https://en.wikipedia.org/*"]);
  const extId = await loadExtension(browser, extDir);
  const swTarget = await findTarget(browser, (t) =>
    t.type === "service_worker" && t.url.startsWith(`chrome-extension://${extId}/`));
  const sw = await attach(browser, swTarget.targetId);
  await browser.send("Browser.setDownloadBehavior", {
    behavior: "allow", downloadPath: dlDir, eventsEnabled: false,
  }).catch(() => {});

  // ---- static fixture flow ----
  const { sessionId: page1 } = await openPage(browser, fixtureUrl);
  await waitForLoad(browser, page1);
  await runFlow(sw, page1, "fixture.html", "fixture.html", "fixture");

  // ---- wikipedia flow (network) ----
  if (ONLINE) {
    const { sessionId: page2 } = await openPage(browser, wikiUrl);
    await waitForLoad(browser, page2, 30000);
    await sleep(1000);
    await runFlow(sw, page2, "wikipedia.org/wiki/Estuary", "en.wikipedia.org/wiki/Estuary", "wikipedia");
  } else {
    observe("wikipedia", "skipped (run with --online)");
  }

  // ---- popup index ----
  const { sessionId: popup } = await openPage(browser, `chrome-extension://${extId}/popup.html`);
  await waitForLoad(browser, popup);
  await sleep(800);
  const pop = await evalIn(browser, popup, `(() => {
    const pages = [...document.querySelectorAll(".page")].map((p) => ({
      title: p.querySelector(".title").textContent,
      url: p.querySelector(".url").textContent,
      meta: p.querySelector(".meta").textContent,
    }));
    return { head: document.querySelector("#pages-head").textContent, pages };
  })()`);
  const fixtureRow = pop.pages.find((p) => p.url.includes("fixture.html"));
  check("popup: lists saved pages with counts",
        !!fixtureRow && /1 snapshot/.test(fixtureRow.meta) && /\+\d+/.test(fixtureRow.meta) &&
        /comment/.test(fixtureRow.meta) && pop.pages.length >= (ONLINE ? 2 : 1),
        JSON.stringify(pop));
  if (ONLINE) {
    const wikiRow = pop.pages.find((p) => p.url.includes("wikipedia"));
    check("popup: wikipedia row present", !!wikiRow && /Estuary/i.test(wikiRow.title),
          wikiRow && wikiRow.title);
  }

  // ---- export via the popup -> valid .redline.json on disk ----
  await evalIn(browser, popup, `(() => {
    const row = [...document.querySelectorAll(".page")]
      .find((p) => p.querySelector(".url").textContent.includes("fixture.html"));
    row.querySelector(".export").click();
  })()`);
  await sleep(1500);
  const dl = readdirSync(dlDir).find((f) => f.endsWith(".redline.json"));
  let docOk = false, docDetail = "no download";
  if (dl) {
    try {
      const doc = JSON.parse(readFileSync(join(dlDir, dl), "utf8"));
      docOk = doc.format === "redline.json" && doc.version === 1 &&
        Array.isArray(doc.chain) && doc.chain.length === 2 &&
        doc.chain.every((s) => typeof s.html === "string" && typeof s.ts === "number" &&
                               typeof s.author === "string") &&
        Array.isArray(doc.comments);
      docDetail = `${dl}: chain=${doc.chain.length} comments=${doc.comments.length}`;
    } catch (e) { docDetail = String(e); }
  }
  check("popup: export produces schema-valid .redline.json", docOk, docDetail);

  // ---- react fixture: watchdog fires, freeze-copy takeover works ----
  const { sessionId: page3 } = await openPage(browser, reactUrl);
  await waitForLoad(browser, page3);
  await sleep(800);
  await toggleTab(sw, "fixture-react.html");
  await sleep(1200);
  await confirmScopeByClick(page3);
  await sleep(1000);
  let s3 = await evalIn(browser, page3, DOM_STATE);
  check("react: overlay mounts on churning page", s3.overlay === true, JSON.stringify(s3));
  await sleep(6000);            // idle through ticks -> watchdog banner
  s3 = await evalIn(browser, page3, DOM_STATE);
  check("react: watchdog fires the takeover banner", s3.banner === true, JSON.stringify(s3));
  await evalIn(browser, page3, `(() => {
    for (const el of document.body.children)
      if (el.shadowRoot && el.shadowRoot.getElementById("rl-freeze"))
        el.shadowRoot.getElementById("rl-freeze").click();
  })()`);
  await sleep(1500);
  s3 = await evalIn(browser, page3, DOM_STATE);
  check("react: freeze-copy takeover mounts on the frozen clone",
        s3.frozen === true && s3.overlay === true, JSON.stringify(s3));
  await evalIn(browser, page3, `(() => {
    const pc = document.querySelector("[data-rl-frozen]");
    const b = [...pc.querySelectorAll("p")].find((x) =>
      !x.closest("[data-rl]") && x.textContent.length > 80);
    b.textContent = b.textContent + " [after-takeover]";
    pc.dispatchEvent(new InputEvent("input", { bubbles: true }));
  })()`);
  await sleep(4000);            // more ticks against the hidden live container
  const survives = await evalIn(browser, page3,
    `document.querySelector("[data-rl-frozen]").textContent.includes("[after-takeover]")`);
  check("react: edits persist on the frozen copy through further ticks", survives === true);

  // ---- extension-context console errors ----
  const extOnly = extErrors.filter((e) => e.includes("chrome-extension://"));
  check("zero console errors from extension contexts", extOnly.length === 0,
        extOnly.slice(0, 3).join(" | ") || "clean");
  if (extErrors.length) observe("all collected errors (any context)", extErrors.slice(0, 5).join(" | "));
} finally {
  kill();
  close();
}

// ---- negative path: the SHIPPED manifest (activeTab-only), no gesture ----
{
  const { browser: b2, kill: k2 } = await launchChrome({
    headless: true, args: ["--enable-unsafe-extension-debugging"],
  });
  const { port: p2, close: c2 } = await serveRoot(ROOT);
  try {
    const extId = await loadExtension(b2, join(ROOT, "extension"));
    const swT = await findTarget(b2, (t) =>
      t.type === "service_worker" && t.url.startsWith(`chrome-extension://${extId}/`));
    const sw2 = await attach(b2, swT.targetId);
    const { sessionId: pg } = await openPage(b2,
      `http://127.0.0.1:${p2}/labs/L002-extension-shell/fixture.html`);
    await waitForLoad(b2, pg);
    const r = await evalIn(b2, sw2, `(async () => {
      const tabs = await chrome.tabs.query({});
      return await toggle(tabs[tabs.length - 1].id);
    })()`);
    check("shipped manifest: executeScript without gesture is refused (activeTab-only)",
          r && r.ok === false && /cannot|permission/i.test(r.error || ""), JSON.stringify(r));
  } finally {
    k2();
    c2();
  }
}

console.log(failures ? `\nself-test: ${failures} FAILURE(S)` : "\nself-test: all green");
process.exit(failures ? 1 : 0);
