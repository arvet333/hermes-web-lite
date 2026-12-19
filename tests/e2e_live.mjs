/* Живой прогон клиента против настоящего сервера (serve.py :8080 + гейтвей).
   Не входит в run.mjs: сеть и модель настоящие, создаёт временную сессию и удаляет её.
   Запуск: cd tests && node e2e_live.mjs
*/
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const BASE = "http://127.0.0.1:8080";
const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const raw = readFileSync(`${ROOT}/client/index.html`, "utf8");
const marked = readFileSync(`${ROOT}/client/marked.min.js`, "utf8");
const html = raw.replace(/<script[^>]*src=["']marked\.min\.js["'][^>]*><\/script>/, () => `<script>${marked}</script>`);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const dom = new JSDOM(html, {
  url: BASE + "/",
  runScripts: "dangerously",
  pretendToBeVisual: true,
  beforeParse(w) {
    w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    Object.defineProperty(w.HTMLElement.prototype, "innerText", { configurable: true, get() { return this.textContent; }, set(v) { this.textContent = v; } });
    w.TextDecoder = TextDecoder; w.TextEncoder = TextEncoder;
    w.Response = Response; w.ReadableStream = ReadableStream;
    w.fetch = (u, o) => globalThis.fetch(new URL(String(u), BASE + "/").toString(), o);
  },
});
const win = dom.window;
win.addEventListener("error", e => console.log("PAGE ERROR:", e.message));
for (let i = 0; i < 100 && !win.eval("WST.up"); i++) await sleep(100);
console.log("WS_API:", win.eval("WS_API"), "| WST.up:", win.eval("WST.up"), "| off:", win.eval("WST.off"),
  "| бут завершён:", win.eval("typeof booting !== 'undefined' && !booting"));

console.log("открыто при старте:", win.eval("S.sessionId"));
const before = win.eval("S.sessionId");
const nr = await win.eval("newSession().then(() => 'ok', e => 'ERR ' + (e && e.message))");
await sleep(800);
let sid = win.eval("S.sessionId");
console.log("newSession:", nr, "| сессия:", sid, "| тост:", win.eval("document.getElementById('toast').textContent"));
if (!sid || sid === before || !String(sid).startsWith("local-")) {
  console.log("СТОП: новая сессия не создана через сокет — ничего не отправляю и не удаляю");
  win.close(); process.exit(2);
}

const inp = win.document.getElementById("input");
inp.textContent = "Ответь ровно одним словом: ок";
inp.dispatchEvent(new win.Event("input", { bubbles: true }));
win.eval("send()");

let text = "";
for (let i = 0; i < 90; i++) {
  await sleep(1000);
  text = win.document.getElementById("log").textContent;
  if (text.includes("ок") && !win.eval("S.runs.size")) break;
}
console.log("лента:", JSON.stringify(text.slice(0, 120)));
console.log("прогон закончен:", !win.eval("S.runs.size"));
console.log("чипов:", win.document.querySelectorAll("#log .chip").length);

/* уборка: удаляем ТОЛЬКО свою временную сессию (local-*, создана этим прогоном) */
if (String(sid).startsWith("local-")) {
  const key = (await (await fetch(BASE + "/session.json")).json()).key;
  const del = await fetch(`http://127.0.0.1:8642/api/sessions/${encodeURIComponent(sid)}`, {
    method: "DELETE", headers: { Authorization: "Bearer " + key } });
  console.log("удаление своей сессии:", del.status);
}
win.close();
process.exit(text.includes("ок") ? 0 : 1);
