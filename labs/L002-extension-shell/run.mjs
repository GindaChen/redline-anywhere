#!/usr/bin/env node
// L002 harness — proves the MV3 extension world:
//   (a) chrome.scripting injects the real multi-file engine (isolated world)
//   (b) the shadow overlay renders on a served page
//   (c) chrome.storage.local round-trips from the content script
//   (d) toggle off / toggle on restores the redline from storage
//   (e) NEGATIVE: with an activeTab-only manifest, executeScript WITHOUT a
//       user gesture is refused — the automation caveat this lab documents:
//       CDP cannot click the real toolbar icon, so positive-path runs use a
//       build with a localhost host_permission; the icon/⌥⇧R gesture path is
//       the same executeScript call with the grant supplied by the gesture.
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, openPage, waitForLoad, evalIn, findTarget, attach, loadExtension, sleep } from "../lib/cdp.mjs";
import { serveRoot } from "../lib/serve.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const BUILD = join(HERE, "artifacts", "build");

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures++;
};
const observe = (name, detail) => console.log(`OBSERVED  ${name} — ${detail}`);

const manifest = (extra) => ({
  manifest_version: 3,
  name: "redline probe (L002)",
  version: "0.0.1",
  permissions: ["activeTab", "scripting", "storage", "unlimitedStorage"],
  background: { service_worker: "background.js" },
  action: {},
  commands: {
    "toggle-redline": {
      suggested_key: { default: "Alt+Shift+R" },
      description: "toggle the redline overlay",
    },
  },
  ...extra,
});

function assemble(name, extra) {
  const dir = join(BUILD, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(join(HERE, "probe", "background.js"), join(dir, "background.js"));
  cpSync(join(HERE, "probe", "probe-content.js"), join(dir, "probe-content.js"));
  cpSync(join(ROOT, "src", "vendor", "diff.js"), join(dir, "diff.js"));
  for (const f of ["redline-core.js", "overlay.js", "watchdog.js"])
    cpSync(join(ROOT, "src", f), join(dir, f));
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest(extra), null, 2));
  return dir;
}

// branded Chrome >= 137 dropped --load-extension; load over CDP instead
// (Extensions.loadUnpacked behind --enable-unsafe-extension-debugging)
async function withExtension(dir, fn) {
  const { browser, kill } = await launchChrome({
    headless: true,
    args: ["--enable-unsafe-extension-debugging"],
  });
  try {
    const extId = await loadExtension(browser, dir);
    const swTarget = await findTarget(browser, (t) =>
      t.type === "service_worker" && t.url.startsWith(`chrome-extension://${extId}/`));
    const sw = await attach(browser, swTarget.targetId);
    await fn(browser, sw, extId);
  } finally {
    kill();
  }
}

const { port, close } = await serveRoot(ROOT);
const fixtureUrl = `http://127.0.0.1:${port}/labs/L002-extension-shell/fixture.html`;

try {
  // ---- positive path: engine injection + overlay + storage round-trip ----
  const granted = assemble("granted", {
    host_permissions: ["http://127.0.0.1/*", "http://localhost/*"],
  });
  await withExtension(granted, async (browser, sw) => {
    const { sessionId: page } = await openPage(browser, fixtureUrl);
    await waitForLoad(browser, page);

    const inj = await evalIn(browser, sw, "probeInject()");
    check("(a) chrome.scripting injects 5-file engine", inj && inj.ok === true,
          JSON.stringify(inj));
    await sleep(600);

    const dom = await evalIn(browser, page, `(() => {
      const host = document.getElementById("redline-overlay");
      return {
        overlay: !!(host && host.shadowRoot),
        toolbar: !!(host && host.shadowRoot.querySelector("#rl-toolbar")),
        editable: document.querySelector("article").isContentEditable,
        title: document.title,
      };
    })()`);
    check("(b) shadow overlay renders on a real page",
          dom.overlay && dom.toolbar && dom.editable && dom.title === "probe:on",
          JSON.stringify(dom));

    // edit + save -> chrome.storage.local (asserted from the service worker)
    await evalIn(browser, page, `(() => {
      const pc = document.querySelector("article");
      const b = pc.querySelectorAll("p")[0];
      b.textContent = b.textContent.replace("keeper", "lampkeeper");
      pc.dispatchEvent(new InputEvent("input", { bubbles: true }));
    })()`);
    await sleep(800);
    const marked = await evalIn(browser, page,
      `document.querySelectorAll("article ins.rl").length`);
    check("(b') live redline renders", marked > 0, `ins=${marked}`);
    await evalIn(browser, page,
      `document.getElementById("redline-overlay").shadowRoot.querySelector("#rl-save").click()`);
    await sleep(600);
    const stored = await evalIn(browser, sw, `chrome.storage.local.get(null).then((all) => {
      const keys = Object.keys(all).filter((k) => k.startsWith("page:"));
      const rec = all[keys[0]];
      return { keys, chainLen: rec && rec.chain ? rec.chain.length : 0,
               title: rec && rec.meta && rec.meta.title };
    })`);
    check("(c) chrome.storage.local round-trip (keyed by normalized url)",
          stored.keys.length === 1 && stored.chainLen === 2 &&
          stored.keys[0].includes("127.0.0.1") && stored.keys[0].includes("fixture.html"),
          JSON.stringify(stored));

    // toggle off (second injection) -> page back to normal
    await evalIn(browser, sw, "probeInject()");
    await sleep(600);
    const off = await evalIn(browser, page, `(() => ({
      overlay: !!document.getElementById("redline-overlay"),
      ins: document.querySelectorAll("article ins.rl").length,
      editable: document.querySelector("article").isContentEditable,
    }))()`);
    check("(d) toggle off restores the page", !off.overlay && off.ins === 0 && !off.editable,
          JSON.stringify(off));

    // toggle on again -> redline restored from storage
    await evalIn(browser, sw, "probeInject()");
    await sleep(800);
    const on = await evalIn(browser, page, `(() => ({
      overlay: !!document.getElementById("redline-overlay"),
      ins: document.querySelectorAll("article ins.rl").length,
    }))()`);
    check("(d') toggle on restores redlines from storage", on.overlay && on.ins > 0,
          JSON.stringify(on));
  });

  // ---- negative path: pristine activeTab-only manifest, no gesture ----
  const pristine = assemble("pristine", {});
  await withExtension(pristine, async (browser, sw) => {
    const { sessionId: page } = await openPage(browser, fixtureUrl);
    await waitForLoad(browser, page);
    const inj = await evalIn(browser, sw, "probeInject()");
    check("(e) activeTab-only: executeScript WITHOUT gesture is refused",
          inj && inj.ok === false && /cannot .*access|permission/i.test(inj.error || ""),
          JSON.stringify(inj));
    const untouched = await evalIn(browser, page,
      `!document.getElementById("redline-overlay")`);
    check("(e') page untouched without a grant", untouched === true);
    observe("(e) automation caveat",
      "the real icon-click/⌥⇧R gesture grants activeTab per Chrome's UI, which CDP cannot synthesize; " +
      "the gesture path runs the SAME executeScript call — mechanics proven above with an explicit localhost grant");
  });
} finally {
  close();
}
console.log(failures ? `\nL002: ${failures} FAILURE(S)` : "\nL002: all green");
process.exit(failures ? 1 : 0);
