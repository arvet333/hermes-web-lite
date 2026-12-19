#!/usr/bin/env node
/* README screenshots on the demo stand (demo.py) using headless Chromium over CDP.
   No npm dependencies: Node >= 22 (global WebSocket) and a local chromium binary.

   Usage:
     python3 demo.py &                       # demo stand on :8081
     node tools/screenshots.mjs              # writes docs/screenshots/*.png
   Env: DEMO_BASE (default http://127.0.0.1:8081), CHROME_BIN (default: chromium)
*/
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const base = process.env.DEMO_BASE || "http://127.0.0.1:8081";
const chromeBin = process.env.CHROME_BIN || "chromium";
const outDir = join(root, "docs", "screenshots");
const profile = `/tmp/hermes-web-lite-shots-${process.pid}`;
const cdpPort = 9333;

const shots = [
  { name: "desktop.png", w: 1440, h: 900, dsf: 2, mobile: false,
    session: "demo_refactor", title: "Refactor CSV import script" },
  { name: "mobile.png", w: 390, h: 844, dsf: 2, mobile: true,
    session: "demo_lisbon", title: "Lisbon trip: 4-day itinerary" },
];

mkdirSync(outDir, { recursive: true });

const chrome = spawn(chromeBin, [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
  "--hide-scrollbars", "--no-first-run", "--disable-extensions", "--disable-sync",
  "--mute-audio", `--remote-debugging-port=${cdpPort}`, "--remote-allow-origins=*",
  `--user-data-dir=${profile}`, "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
let chromeErr = "";
chrome.stderr.on("data", (d) => { chromeErr = (chromeErr + d).slice(-2000); });

async function waitCdp() {
  for (let i = 0; i < 180; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
      if (r.ok) return (await r.json()).webSocketDebuggerUrl;
    } catch {}
    await sleep(250);
  }
  throw new Error("chromium did not open CDP port:\n" + chromeErr);
}

// English UI labels for the README shots (the client itself ships Russian labels;
// readers are told to ask their agent to translate them).
const EN_LABELS = {
  "Сессии": "Chats",
  "Проекты": "Projects",
  "＋ Новый чат": "＋ New chat",
  "Сообщение…": "Message…",
  "Сообщение...": "Message...",
  "Поиск по чатам…": "Search chats…",
  "Поиск по чатам...": "Search chats...",
};

async function translateUi(sessionId) {
  const js = `(() => {
    const M = ${JSON.stringify(EN_LABELS)};
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) {
      const n = w.currentNode, t = n.nodeValue.trim();
      if (M[t]) n.nodeValue = n.nodeValue.replace(t, M[t]);
    }
    document.querySelectorAll("[placeholder],[aria-label],[data-placeholder],[title]").forEach(el => {
      for (const a of ["placeholder", "aria-label", "data-placeholder", "title"]) {
        const v = el.getAttribute(a);
        if (v && M[v]) el.setAttribute(a, M[v]);
      }
    });
  })()`;
  await send("Runtime.evaluate", { expression: js }, sessionId);
}

let nextId = 1;
const pending = new Map();
let ws;

function send(method, params = {}, sessionId) {
  const id = nextId++;
  const msg = { id, method, params };
  if (sessionId) msg.sessionId = sessionId;
  ws.send(JSON.stringify(msg));
  return new Promise((res, rej) => pending.set(id, { res, rej }));
}

async function main() {
  ws = new WebSocket(await waitCdp());
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.rej(new Error(m.error.message)); else p.res(m.result);
    }
  };

  for (const s of shots) {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Emulation.setDeviceMetricsOverride", {
      width: s.w, height: s.h, deviceScaleFactor: s.dsf, mobile: s.mobile,
    }, sessionId);
    if (s.mobile) {
      await send("Emulation.setTouchEmulationEnabled", { enabled: true }, sessionId);
    }
    await send("Page.enable", {}, sessionId);
    // preselect the session before the app boots (same-origin localStorage)
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `try { localStorage.setItem("hl_session", ${JSON.stringify(s.session)}); } catch (e) {}`,
    }, sessionId);
    await send("Page.navigate", { url: `${base}/?api=1` }, sessionId);
    const t0 = Date.now();
    const st = (expr) => send("Runtime.evaluate", { expression: expr, returnByValue: true }, sessionId)
      .then((r) => r?.result?.value).catch(() => null);
    let state = null;
    for (let i = 0; i < 100; i++) {
      await sleep(300);
      state = await st(`JSON.stringify({
        booted: typeof booting !== "undefined" && !booting,
        rows: document.querySelectorAll("#sessions .srow .t").length,
        title: (document.getElementById("h-title") || {}).textContent || "",
        msgs: document.querySelectorAll("#log .msg").length,
      })`);
      try {
        const s2 = JSON.parse(state || "null");
        if (s2 && s2.booted && s2.rows > 0 && s2.title === s.title && s2.msgs > 0) break;
      } catch {}
    }
    console.log(`  ${s.name}: ready in ${((Date.now() - t0) / 1000).toFixed(1)}s`, state);
    await sleep(500);
    await translateUi(sessionId);
    await sleep(300);
    const { data } = await send("Page.captureScreenshot", { format: "png", fromSurface: true }, sessionId);
    const file = join(outDir, s.name);
    writeFileSync(file, Buffer.from(data, "base64"));
    console.log("saved", file, Buffer.from(data, "base64").length, "bytes");
    await send("Target.closeTarget", { targetId });
  }
}

try {
  await main();
} finally {
  try { ws?.close(); } catch {}
  try { chrome.kill("SIGTERM"); } catch {}
  await sleep(500);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
