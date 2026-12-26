// Headless browser viewport width check for E2E (zero external dependencies).
// Uses local Chrome/Chromium/Edge over CDP and verifies window.innerWidth before scrollWidth.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  process.env.CHROMIUM_PATH,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  path.join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);

export function findChromeBinary() {
  return CHROME_CANDIDATES.find((p) => fs.existsSync(p)) ?? null;
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const listeners = new Map();

    ws.addEventListener("open", () => {
      const send = (method, params = {}, sessionId) =>
        new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { res, rej });
          const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
          ws.send(JSON.stringify(payload));
        });
      const on = (event, fn) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(fn);
        return () => listeners.get(event)?.delete(fn);
      };
      resolve({ send, on, close: () => ws.close() });
    });

    ws.addEventListener("error", (err) => reject(err));
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message ?? JSON.stringify(msg.error)));
        else res(msg.result);
      } else if (msg.method && listeners.has(msg.method)) {
        for (const fn of listeners.get(msg.method)) fn(msg.params, msg.sessionId);
      }
    });
  });
}

async function launchBrowser(binary) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "parsec-e2e-chrome-"));
  const proc = spawn(
    binary,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("Chrome did not expose DevTools endpoint in time")), 15_000);
    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    };
    proc.stderr.on("data", onData);
    proc.stdout.on("data", onData);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${buf.slice(0, 400)}`));
    });
  });

  const cdp = await connectCdp(wsUrl);
  const cleanup = async () => {
    try {
      cdp.close();
    } catch {
      // ignore
    }
    try {
      proc.kill();
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 150));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };
  return { cdp, cleanup };
}

export async function checkMobileViewports(baseUrl, routes, widths = [360, 390, 768]) {
  const binary = findChromeBinary();
  if (!binary) {
    throw new Error("No Chrome/Chromium binary found for mobile viewport E2E check (set CHROME_PATH)");
  }
  const { cdp, cleanup } = await launchBrowser(binary);
  const failures = [];
  let checked = 0;
  try {
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);

    for (const width of widths) {
      await cdp.send(
        "Emulation.setDeviceMetricsOverride",
        { width, height: 844, deviceScaleFactor: 1, mobile: true },
        sessionId,
      );
      for (const route of routes) {
        const loadDone = new Promise((resolve) => {
          const off = cdp.on("Page.loadEventFired", (_p, sid) => {
            if (sid === sessionId) {
              off();
              resolve();
            }
          });
          setTimeout(() => {
            off();
            resolve();
          }, 8_000);
        });
        await cdp.send("Page.navigate", { url: `${baseUrl}${route}` }, sessionId);
        await loadDone;
        await new Promise((r) => setTimeout(r, 450));

        const evalRes = await cdp.send(
          "Runtime.evaluate",
          {
            expression: `(() => ({ innerWidth: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }))()`,
            returnByValue: true,
          },
          sessionId,
        );
        const { innerWidth, scrollWidth } = evalRes.result.value ?? {};
        checked++;
        if (innerWidth !== width) {
          failures.push(`${route} @ ${width}px: innerWidth=${innerWidth} (expected ${width})`);
          continue;
        }
        if (scrollWidth > innerWidth) {
          failures.push(`${route} @ ${width}px: scrollWidth=${scrollWidth} > innerWidth=${innerWidth}`);
        }
      }
    }
  } finally {
    await cleanup();
  }
  if (failures.length > 0) {
    throw new Error(`Viewport overflow or width mismatch:\n${failures.join("\n")}`);
  }
  return { checked, widths, routes: routes.length };
}
