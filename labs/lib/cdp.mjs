// labs/lib/cdp.mjs — dependency-free Chrome DevTools Protocol driver.
// node >= 21 (global WebSocket + fetch). launches the local Chrome binary,
// attaches to targets, evaluates expressions. shared by the labs and the
// extension self-test; not shipped.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CHROME =
  process.env.CHROME_BIN ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners) fn(msg);
      }
    });
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error("ws connect failed")), { once: true });
    });
    return new CDP(ws);
  }

  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    this.ws.send(JSON.stringify(msg));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 30000);
    });
  }

  onEvent(fn) { this.listeners.push(fn); }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

// launch Chrome with a throwaway profile; returns {proc, browser: CDP, kill}
export async function launchChrome({ headless = true, args = [] } = {}) {
  const userDataDir = mkdtempSync(join(tmpdir(), "rl-chrome-"));
  const base = [
    `--user-data-dir=${userDataDir}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-popup-blocking",
    "--hide-crash-restore-bubble",
  ];
  if (headless) base.push("--headless=new");
  else base.push("--window-position=-3000,0");   // offscreen headful fallback
  const proc = spawn(CHROME, [...base, ...args, "about:blank"], { stdio: "ignore" });

  // DevToolsActivePort appears once the debugger is listening
  const portFile = join(userDataDir, "DevToolsActivePort");
  let port = null;
  for (let i = 0; i < 100; i++) {
    if (existsSync(portFile)) {
      const txt = readFileSync(portFile, "utf8").split("\n")[0].trim();
      if (txt) { port = +txt; break; }
    }
    await sleep(100);
  }
  if (!port) { proc.kill(); throw new Error("chrome did not expose a debugging port"); }

  const info = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const browser = await CDP.connect(info.webSocketDebuggerUrl);
  const kill = () => {
    browser.close();
    try { proc.kill(); } catch { /* ignore */ }
    setTimeout(() => { try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ } }, 500);
  };
  return { proc, browser, port, kill, userDataDir };
}

// open a page target and return an attached session
export async function openPage(browser, url) {
  const { targetId } = await browser.send("Target.createTarget", { url });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  await browser.send("Page.enable", {}, sessionId);
  await browser.send("Runtime.enable", {}, sessionId);
  return { targetId, sessionId };
}

export async function waitForLoad(browser, sessionId, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const r = await evalIn(browser, sessionId, "document.readyState");
    if (r === "complete") return;
    await sleep(100);
  }
  throw new Error("page load timeout");
}

// evaluate an expression (awaits promises, returns JSON value)
export async function evalIn(browser, sessionId, expression) {
  const r = await browser.send("Runtime.evaluate", {
    expression, awaitPromise: true, returnByValue: true,
  }, sessionId);
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error("page eval failed: " + (d.exception?.description || d.text));
  }
  return r.result.value;
}

// load an unpacked extension via CDP. NOTE: branded Chrome >= 137 removed the
// --load-extension flag; the supported automation path is the Extensions CDP
// domain, which requires launching with --enable-unsafe-extension-debugging.
export async function loadExtension(browser, path) {
  const { id } = await browser.send("Extensions.loadUnpacked", { path });
  return id;
}

// find a target by predicate on targetInfo (e.g. extension service worker)
export async function findTarget(browser, pred, timeoutMs = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const { targetInfos } = await browser.send("Target.getTargets");
    const t = targetInfos.find(pred);
    if (t) return t;
    await sleep(200);
  }
  throw new Error("target not found");
}

export async function attach(browser, targetId) {
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  await browser.send("Runtime.enable", {}, sessionId);
  return sessionId;
}

// real (trusted) mouse click at page coordinates — needed for user-gesture
// dependent paths like the scope-confirm click
export async function click(browser, sessionId, x, y) {
  for (const type of ["mousePressed", "mouseReleased"]) {
    await browser.send("Input.dispatchMouseEvent", {
      type, x, y, button: "left", clickCount: 1,
    }, sessionId);
  }
}

// trusted key press (with modifiers bitmask: alt=1, ctrl=2, meta=4, shift=8)
export async function key(browser, sessionId, keyDef) {
  const { key: k, code, keyCode, modifiers = 0, text } = keyDef;
  await browser.send("Input.dispatchKeyEvent", {
    type: text ? "keyDown" : "rawKeyDown",
    key: k, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
    modifiers, text,
  }, sessionId);
  await browser.send("Input.dispatchKeyEvent", {
    type: "keyUp", key: k, code, windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode, modifiers,
  }, sessionId);
}

export { sleep };
