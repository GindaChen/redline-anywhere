#!/usr/bin/env node
// L001 harness — measures live-DOM editing vs framework re-renders.
// scenarios: static page; React gentle / text-patch / key-remount ticks;
// watchdog detection; freeze-copy takeover continuity.
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, openPage, waitForLoad, evalIn, sleep } from "../lib/cdp.mjs";
import { serveRoot } from "../lib/serve.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { port, close } = await serveRoot(ROOT);
const base = `http://127.0.0.1:${port}/labs/L001-dynamic-pages`;

const { browser, kill } = await launchChrome({ headless: true });
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures++;
};
const observe = (name, detail) => console.log(`OBSERVED  ${name} — ${detail}`);

const EDIT = `(() => {
  const pc = window.__lab.container();
  const b = window.Redline.core.blocksOf(pc)[1];
  b.textContent = b.textContent.replace(/^(\\S+\\s+\\S+)/, "$1 [edited-by-lab]");
  pc.dispatchEvent(new InputEvent("input", { bubbles: true }));
})()`;
const SNAP = `(() => {
  const pc = window.__lab.container();
  return {
    ins: pc.querySelectorAll("ins.rl").length,
    del: pc.querySelectorAll("del.rl").length,
    hasEdit: pc.textContent.includes("[edited-by-lab]"),
    churn: window.__lab.state.churn,
    external: window.__lab.watchdog() ? window.__lab.watchdog().externalEvents() : -1,
    ticks: window.__reactTicks || 0,
  };
})()`;

async function openFixture(path) {
  const { sessionId } = await openPage(browser, `${base}/${path}`);
  await waitForLoad(browser, sessionId);
  for (let i = 0; i < 50 && !(await evalIn(browser, sessionId, "window.__lab.state.mounted")); i++)
    await sleep(100);
  return sessionId;
}

try {
  // ---- scenario 1: static page (control) ----
  {
    const s = await openFixture("fixture-static.html");
    await evalIn(browser, s, EDIT);
    await sleep(900);
    let r = await evalIn(browser, s, SNAP);
    check("S1 static: live redline renders", r.ins > 0 && r.hasEdit, `ins=${r.ins}`);
    await sleep(4000);   // idle — nothing external should be counted
    r = await evalIn(browser, s, SNAP);
    check("S1 static: watchdog stays quiet", r.external === 0 && !r.churn,
          `external=${r.external}`);
    check("S1 static: edit survives idling", r.hasEdit && r.ins > 0);
  }

  // ---- scenario 2: React, gentle ticks (article vdom stable) ----
  {
    const s = await openFixture("fixture-react.html?mode=gentle");
    await evalIn(browser, s, EDIT);
    await sleep(900);
    let r = await evalIn(browser, s, SNAP);
    check("S2 gentle: live redline renders under React", r.ins > 0, `ins=${r.ins}`);
    await sleep(4500);   // >4 ticks
    r = await evalIn(browser, s, SNAP);
    observe("S2 gentle after ticks", `ticks=${r.ticks} ins=${r.ins} edit=${r.hasEdit} external=${r.external}`);
    check("S2 gentle: edit SURVIVES stable-vdom re-renders", r.hasEdit && r.ins > 0);
    check("S2 gentle: watchdog stays quiet", !r.churn, `external=${r.external}`);
  }

  // ---- scenario 3: React, text-patch ticks (vdom text changes every tick) ----
  {
    const s = await openFixture("fixture-react.html?mode=text");
    await evalIn(browser, s, EDIT);
    await sleep(500);    // right after the 400ms diff debounce
    let r = await evalIn(browser, s, SNAP);
    observe("S3 text: redline right after debounce",
            `ins=${r.ins} edit=${r.hasEdit} (a 1s tick can clobber it before this snapshot)`);
    await sleep(6400);   // ~6 ticks of React patching paragraph text
    r = await evalIn(browser, s, SNAP);
    observe("S3 text after ticks", `ticks=${r.ticks} ins=${r.ins} edit=${r.hasEdit} external=${r.external} churn=${JSON.stringify(r.churn)}`);
    check("S3 text: watchdog detects churn", !!r.churn, `external=${r.external}`);
    const clobbered = !r.hasEdit || r.ins === 0;
    observe("S3 text: live-DOM edit fate", clobbered ? "CLOBBERED by React (as expected)" : "survived");

    // freeze-copy takeover: continue editing on a frozen sibling
    await evalIn(browser, s, "window.__lab.takeover()");
    await sleep(500);
    r = await evalIn(browser, s, SNAP);
    check("S3 takeover: frozen copy carries the redline", r.ins > 0,
          `ins=${r.ins} edit=${r.hasEdit}`);
    await evalIn(browser, s, EDIT.replace("[edited-by-lab]", "[edited-after-takeover]"));
    await sleep(900);
    await sleep(3500);   // more ticks against the hidden live container
    r = await evalIn(browser, s, SNAP);
    const post = await evalIn(browser, s,
      `window.__lab.container().textContent.includes("[edited-after-takeover]")`);
    check("S3 takeover: edits persist through further ticks", post && r.ins > 0,
          `ins=${r.ins}`);
  }

  // ---- scenario 4: React, key-remount ticks (hardest case) ----
  {
    const s = await openFixture("fixture-react.html?mode=remount");
    await evalIn(browser, s, EDIT);
    await sleep(900);
    await sleep(5000);
    const r = await evalIn(browser, s, SNAP);
    observe("S4 remount after ticks", `ticks=${r.ticks} ins=${r.ins} edit=${r.hasEdit} external=${r.external} churn=${JSON.stringify(r.churn)}`);
    check("S4 remount: watchdog detects churn", !!r.churn, `external=${r.external}`);
  }
} finally {
  kill();
  close();
}
console.log(failures ? `\nL001: ${failures} FAILURE(S)` : "\nL001: all green");
process.exit(failures ? 1 : 0);
