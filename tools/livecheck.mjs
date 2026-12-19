#!/usr/bin/env node
/* Живая автопроверка web-клиента на реальном гейтвее (без участия человека).
   Открывает текущую/заданную сессию как приложение (jsdom), снимает таймлайн,
   проверяет: пустой экран/исчезновение сообщений, последнее сообщение пользователя,
   живой пузырь/«печатает», дубли, переключения. Запуск:
     node tools/livecheck.mjs [session_id] [--seconds=6]
   Возвращает exit 1 при провале. Лог: $LIVECHECK_LOG или /tmp/livecheck.log
*/
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { JSDOM, VirtualConsole } from "../tests/node_modules/jsdom/lib/api.js";
const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const LOG = process.env.LIVECHECK_LOG || "/tmp/livecheck.log";
writeFileSync(LOG, "");
const say = (s) => { appendFileSync(LOG, s + "\n"); console.log(s); };
const base = process.env.LITE_BASE || "http://127.0.0.1:8080";
const strict = process.argv.includes("--strict");
const argSid = process.argv.find(a => a.startsWith("api_") || a.startsWith("local-")) || "";
const seconds = Math.max(3, Number((process.argv.find(a => a.startsWith("--seconds=")) || "").split("=")[1] || 6));
const key = (await (await fetch(base + "/session.json")).json()).key;
const live = await (await fetch(base + "/live")).json().catch(() => ({ busy: [] }));
const busyIds = new Set((live.busy || []).map(b => b && b.session_id).filter(Boolean));
let target = argSid;
if (!target){
  target = [...busyIds][0] || "";
  if (!target){
    const list = await (await fetch("http://127.0.0.1:8642/api/sessions?limit=20", { headers: { Authorization: "Bearer " + key } })).json();
    const rows = list.data || list.sessions || [];
    target = (rows.find(r => r && r.id) || {}).id || "";
  }
}
if (!target){ console.error("нет сессии для проверки"); process.exit(2); }
const isBusy = busyIds.has(target);
say(`старт: target=${target} busy=${isBusy} base=${base}`);

const raw = readFileSync(`${ROOT}/client/index.html`, "utf8");
const marked = readFileSync(`${ROOT}/client/marked.min.js`, "utf8");
const html = raw.replace(/<script[^>]*src=["']marked\.min\.js["'][^>]*><\/script>/, () => `<script>${marked}</script>`);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function cleanContent(x){
  let s = String(x || "");
  s = s.replace(/\[OUT-OF-BAND USER MESSAGE[^\]]*\]\s*([\s\S]*?)\s*\[\/OUT-OF-BAND USER MESSAGE\]/g, "$1");
  return s.replace(/\s+/g, " ").trim();
}
async function bootClient({ storage = {}, htmlOverride = html } = {}){
  const vc = new VirtualConsole();
  const dom = new JSDOM(htmlOverride, { url: base + "/", runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w){
      for (const [k, v] of Object.entries(storage)) w.localStorage.setItem(k, v);
      w.localStorage.setItem("hl_session", target);
      w.localStorage.setItem("hl_srv", "http://127.0.0.1:8642");
      w.localStorage.setItem("hl_key", key);
      w.matchMedia = () => ({ matches: false, addEventListener(){}, removeEventListener(){} });
      Object.defineProperty(w.HTMLElement.prototype, "innerText", { configurable: true,
        get(){ return this.textContent; }, set(v){ this.textContent = v; } });
      w.TextDecoder = TextDecoder; w.TextEncoder = TextEncoder;
      w.ReadableStream = globalThis.ReadableStream; w.Response = globalThis.Response; w.AbortController = globalThis.AbortController;
      w.fetch = (u, o) => { let x = String(u); if (!/^https?:/i.test(x)) x = new URL(x, base + "/").toString(); return fetch(x, o); };
    } });
  const win = dom.window, doc = win.document;
  return { dom, win, doc, close(){ try { win.close(); } catch {} },
    storage(){ const o = {}; for (let i = 0; i < win.localStorage.length; i++){ const k = win.localStorage.key(i); o[k] = win.localStorage.getItem(k); } return o; } };
}
function snapState(win, doc){
  return JSON.parse(win.eval(`(() => {
    const l = document.getElementById('log');
    const msgs = [...l.querySelectorAll('.msg')];
    const agents = msgs.filter(b => b.classList.contains('agent'));
    const users = msgs.filter(b => b.classList.contains('user'));
    const ct = S.sessionId ? S.runs.get(S.sessionId) : null;
    return JSON.stringify({
      owner: logOwner, msgs: msgs.length, agents: agents.length, users: users.length,
      chips: l.querySelectorAll('.chip').length, typing: l.querySelectorAll('.typing').length,
      text: (l.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
      bubbles: msgs.map(b => (b.classList.contains('user') ? 'U' : 'A') + ':' + ((b.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60))),
      run: !!ct, det: ct ? !!ct.detached : null, done: ct ? !!ct.done : null,
      sid: S.sessionId || '', loading: booting
    });
  })()`));
}
function detectProblems(st, { expectBusy } = {}){
  const p = [];
  if (st.agents > 1){
    const texts = st.bubbles.filter(x => x.startsWith('A:') && x.length > 25).map(x => x.slice(2, 45));
    const seen = new Map(); let dup = 0;
    for (const t of texts){ if (t.trim()){ seen.set(t, (seen.get(t) || 0) + 1); if (seen.get(t) > 1) dup++; } }
    if (dup) p.push(`дубли пузырей/текста (${dup})`);
  }
  if (st.agents === 0 && st.users > 0 && expectBusy) p.push("нет живого пузыря при идущем ходе");
  return p;
}

/* 1) первый (тёплый) запуск: набираем реальную историю и сохраняем localStorage-снимок */
const warm = await bootClient();
const warmTimeline = [];
let wprev = "";
for (let i = 0; i < 36; i++){
  await sleep(100);
  const st = snapState(warm.win, warm.doc);
  const keyS = JSON.stringify([st.msgs, st.chips, st.typing, st.text.slice(0, 40), st.run, st.loading]);
  if (keyS !== wprev){ wprev = keyS; warmTimeline.push(`${((i + 1) / 10).toFixed(1)}s msgs=${st.msgs} chips=${st.chips} typ=${st.typing} run=${st.run ? 1 : 0} text=${JSON.stringify(st.text.slice(0, 35))}`); }
}
const savedStorage = warm.storage();
warm.close();
say("первый запуск (без снимка):\n  " + warmTimeline.join("\n  "));
if (!savedStorage.hl_hist_v1) say("  ВНИМАНИЕ: снимок истории hl_hist_v1 не сохранился");

/* 2) холодное переоткрытие приложения со снимком: экран не должен пустовать и терять сообщение */
const msgsResp = await (await fetch(`http://127.0.0.1:8642/api/sessions/${target}/messages?limit=200&order=latest&include_compacted=1`, { headers: { Authorization: "Bearer " + key } })).json();
const recent = (msgsResp.data || []).slice();   /* API отдаёт по возрастанию id */
const lastUser = [...recent].reverse().find(m => m.role === "user" && !/internal_notification|process_complete|async_delegation_complete/.test(String(m.display_kind || "")) && cleanContent(m.content));
const wantSnippet = lastUser ? cleanContent(lastUser.content).slice(0, 28) : "";
const cold = await bootClient({ storage: savedStorage });
let tFirstText = null, tFirstAny = null, blankAfter = 0, hadContent = false, lastSt = null;
let maxMsgsAfter = 0, maxChipsAfter = 0, minChipsAfter = null, maxAgentsAfter = 0;
const coldLog = []; let cprev = "";
for (let i = 0; i < seconds * 10; i++){
  await sleep(100);
  const st = snapState(cold.win, cold.doc);
  lastSt = st;
  if (hadContent){
    maxMsgsAfter = Math.max(maxMsgsAfter, st.msgs);
    maxAgentsAfter = Math.max(maxAgentsAfter, st.agents);
    maxChipsAfter = Math.max(maxChipsAfter, st.chips);
    if (minChipsAfter == null || st.chips < minChipsAfter) minChipsAfter = st.chips;
  }
  const hasContent = st.msgs > 0 && (st.text.length > 0 || st.chips > 0 || st.typing > 0);
  if (hasContent && tFirstAny == null) tFirstAny = (i + 1) / 10;
  if (st.text.length > 0 && tFirstText == null) tFirstText = (i + 1) / 10;
  if (hasContent) hadContent = true;
  else if (hadContent) blankAfter++;
  const s = `${st.msgs},${st.chips},${st.typing},${st.text.slice(0, 28)}`;
  if (s !== cprev){ cprev = s; coldLog.push(`${((i + 1) / 10).toFixed(1)}s msgs=${st.msgs} chips=${st.chips} typ=${st.typing} run=${st.run ? 1 : 0} text=${JSON.stringify(st.text.slice(0, 35))}`); }
}
const coldFinalText = lastSt ? lastSt.bubbles.join(" | ") : "";
say("холодное открытие (со снимком):\n  " + coldLog.join("\n  "));
const failures = [];
if (tFirstAny == null || tFirstAny > 1.0) failures.push(`первый контент появился поздно: ${tFirstAny == null ? "никогда" : tFirstAny + "s"} (>1.0s)`);
else say(`ok  первый контент через ${tFirstAny}s`);
if (blankAfter > 2) failures.push(`после появления контент пропадал (${blankAfter * 0.1}s суммарно) — моргание`);
else say("ok  контент после первого появления не пропадал");
if (lastSt && (maxChipsAfter - lastSt.chips > Math.max(4, Math.ceil(lastSt.chips * 0.25))
    || maxMsgsAfter - lastSt.msgs >= 2 || maxAgentsAfter - lastSt.agents >= 1)){
  failures.push(`вспышка дублей: пик чипов ${maxChipsAfter}→${lastSt.chips}, пузырей ${maxMsgsAfter}→${lastSt.msgs}, агентов ${maxAgentsAfter}→${lastSt.agents}`);
} else say("ok  без вспышек дублей при холодном открытии");
if (wantSnippet && !coldFinalText.includes(wantSnippet.slice(0, Math.min(18, wantSnippet.length)))){
  failures.push(`последнее сообщение пользователя не на экране: «${wantSnippet}…»`);
} else if (wantSnippet) say(`ok  последнее сообщение пользователя на экране`);

/* 3) дубли/живой пузырь на итоговом состоянии */
const liveAfter = await (await fetch(base + "/live")).json().catch(() => ({ busy: [] }));
const busyNow = (liveAfter.busy || []).some(b => b && b.session_id === target);
const finalSt = snapState(cold.win, cold.doc);
const probs = detectProblems(finalSt, { expectBusy: busyNow });
for (const p of probs) failures.push(p);
if (busyNow && finalSt.typing === 0 && finalSt.agents === 0) failures.push("ход идёт, но нет ни пузыря, ни индикатора");
else if (busyNow && finalSt.typing > 0) say(`ok  «печатает» виден (typing=${finalSt.typing})`);
if (finalSt.agents > 1) say(`инфо: пузырей ассистента ${finalSt.agents} (проверка дублей выше)`);
cold.close();

/* 4) переключение туда-обратно (если есть другой чат) */
let other = "";
try {
  const list = await (await fetch("http://127.0.0.1:8642/api/sessions?limit=20", { headers: { Authorization: "Bearer " + key } })).json();
  const rows = (list.data || list.sessions || []).filter(r => r && r.id !== target && !busyIds.has(r.id));
  other = rows.length ? rows[0].id : "";
} catch {}
if (other){
  const sw = await bootClient({ storage: savedStorage });
  await sleep(1200);
  const before = snapState(sw.win, sw.doc);
  await sw.win.eval(`loadSession(${JSON.stringify(other)})`);
  await sleep(350);
  const mid = snapState(sw.win, sw.doc);
  await sw.win.eval(`loadSession(${JSON.stringify(target)})`);
  await sleep(450);
  const back1 = snapState(sw.win, sw.doc);
  await sw.win.eval("window.__chkNodes=[...document.querySelectorAll('#log .msg[data-hist]')]; 1");
  await sleep(1400);
  const back2 = snapState(sw.win, sw.doc);
  const late = JSON.parse(sw.win.eval(`JSON.stringify({
    kept: window.__chkNodes.length > 0 && window.__chkNodes.every(n => n.isConnected),
    count: window.__chkNodes.length,
    fullAfter: (window.__hlRenderLog || []).filter(e => e.full).length,
    soft: (window.__hlRenderLog || []).filter(e => !e.full).length
  })`));
  say(`переключение: туда msgs=${mid.msgs} typ=${mid.typing}; назад msgs=${back1.msgs}/${back2.msgs} typ=${back1.typing}/${back2.typing} агентов=${back2.agents}; узлы истории сохранены=${late.kept} (${late.count}), soft=${late.soft}`);
  if (back1.msgs === 0 || back2.msgs === 0) failures.push("после возврата в чат пустая лента");
  if (back2.msgs > 0 && back2.text.length === 0) failures.push("после возврата пустой текст ленты");
  if (late.count > 0 && !late.kept) failures.push("после возврата свежая история пересобрала ленту заново (полная перерисовка)");
  const swProbs = detectProblems(back2, { expectBusy: isBusy });
  for (const p of swProbs) failures.push("после переключения: " + p);
  sw.close();
}

if (failures.length){
  say(`ПРОВАЛ (${failures.length}):`);
  for (const f of failures) say("  FAIL " + f);
  process.exit(1);
} else {
  say("OK: проверка пройдена");
  process.exit(0);
}
