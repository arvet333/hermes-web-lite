
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const raw = readFileSync(`${ROOT}/client/index.html`, "utf8");
const marked = readFileSync(`${ROOT}/client/marked.min.js`, "utf8");
const html = raw.replace(/<script[^>]*src=["']marked\.min\.js["'][^>]*><\/script>/, () => `<script>${marked}</script>`);

let passed = 0, failed = 0;
const fails = [];
function check(cond, name, extra) {
  if (cond) { passed++; console.log("  ok   " + name); }
  else { failed++; fails.push(name); console.log("  FAIL " + name + (extra ? "  -> " + JSON.stringify(extra) : "")); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- фейковый api_server ---------- */
function makeServer() {
  const S = {
    sessions: [], messages: {}, runs: {}, nextRun: 1, requests: [],
    sseQueue: {}, holdRuns: false, readUnread: {}, readAt: {},
  };
  S.addSession = (id, title, opts = {}) => {
    S.sessions.push({ id, title, source: opts.source || "api_server", started_at: opts.started_at || 1000,
      last_active: opts.last_active || 2000, message_count: (S.messages[id] || []).length,
      last_user_at: opts.last_user_at || 0,
      ...(opts._lineage_root_id ? { _lineage_root_id: opts._lineage_root_id } : {}),
      ...(opts._lineage_ids ? { _lineage_ids: opts._lineage_ids } : {}) });
    S.messages[id] = S.messages[id] || [];
  };
  S.addMsg = (sid, m) => { S.messages[sid].push(m); const s = S.sessions.find(x => x.id === sid); if (s) { s.message_count = S.messages[sid].length; } };
  S.json = (obj, status = 200) => Promise.resolve({ ok: status < 400, status, body: null,
    json: async () => obj, text: async () => JSON.stringify(obj) });
  S.sse = (frames) => {
    const text = frames.map(f => "data: " + JSON.stringify(f) + "\n\n").join("");
    let sent = false;
    return Promise.resolve({ ok: true, status: 200, json: async () => ({}),
      body: { getReader() { return { read() {
        if (sent) return Promise.resolve({ done: true, value: undefined });
        sent = true; return Promise.resolve({ done: false, value: new TextEncoder().encode(text) });
      } }; } } });
  };
  S.fetch = (url, opts = {}) => {
    const u = new URL(url, "http://127.0.0.1:8080");
    const p = u.pathname, method = (opts.method || "GET").toUpperCase();
    let body = null;
    try { body = opts.body ? JSON.parse(opts.body) : null; } catch {}
    S.requests.push({ method, path: p, body, search: u.search });
    if (p === "/session.json") return S.json({ same_origin: true, api: "webapp" });
    const withU = (s) => ({ ...s, message_count: (S.messages[s.id] || []).length,
      unread: !!((S.readUnread || {})[s.id]),
      last_read_at: (s.id in (S.readAt || {})) ? S.readAt[s.id] : (s.last_read_at ?? null) });
    if (p === "/sessions") {
      return S.json({ object: "list", data: S.sessions.map(withU) });
    }
    if (p === "/user-times") return S.json({ times: S.userTimes || {} });
    /* проекты: listView /projects + /projects/sessions (serve.py читает свои sqlite) */
    if (p === "/projects") return S.json({ projects: S.projects || [], membership: S.membership || {} });
    if (p === "/projects/sessions") {
      const pid = u.searchParams.get("project") || "";
      return S.json({ project: (S.projects || []).find(x => x.id === pid) || null,
        sessions: (S.projectSessions && S.projectSessions[pid]) || [] });
    }
    if (p === "/sessions/search") {
      /* как serve.py: от 3 символов, FTS/название/id; сниппет с маркерами \x01..\x02 */
      const q = (u.searchParams.get("q") || "").trim();
      const limit = Number(u.searchParams.get("limit") || 20);
      const ql = q.toLowerCase();
      const results = [];
      if (ql.length >= 3) {
        for (const s of S.sessions) {
          let snippet = null, role = "";
          if (String(s.title || "").toLowerCase().includes(ql)) {
            snippet = "";
          } else {
            for (const m of (S.messages[s.id] || [])) {
              const c = String(m.content || "");
              const i = c.toLowerCase().indexOf(ql);
              if (i >= 0) {
                snippet = "…" + c.slice(Math.max(0, i - 16), i) + "\u0001" + c.slice(i, i + ql.length)
                  + "\u0002" + c.slice(i + ql.length, i + ql.length + 28) + "…";
                role = m.role || "";
                break;
              }
            }
          }
          if (snippet !== null) results.push({ id: s.id, title: s.title || "", snippet, role,
            started_at: s.started_at || 0, last_active: s.last_active || 0 });
        }
      }
      return S.json({ q, results: results.slice(0, limit) });
    }
    if (p === "/api/sessions" && method === "GET") {
      /* как официальный /api/sessions слушателя гейтвея: {sessions,total,...} + серверные фильтры */
      const sp = u.searchParams;
      const exc = new Set(String(sp.get("exclude_sources") || "").split(",").filter(Boolean));
      const minM = Number(sp.get("min_messages") || 0);
      const arch = sp.get("archived") || "exclude";
      const limit = Math.min(Number(sp.get("limit") || 20), 100);
      if (Number(sp.get("limit") || 20) > 100)
        return S.json({ detail: [{ type: "less_than_equal", loc: ["query", "limit"], msg: "le 100" }] }, 422);
      let rows = S.sessions.map(s => ({ archived: false, hidden: 0, ...withU(s) }));
      rows = rows.filter(s => !exc.has(String(s.source || "").toLowerCase()));
      rows = rows.filter(s => arch === "include" || (arch === "exclude" ? !s.archived : !!s.archived));
      rows = rows.filter(s => (s.message_count || 0) >= minM);
      return S.json({ sessions: rows.slice(0, limit), total: rows.length, limit,
        offset: Number(sp.get("offset") || 0), storage: {} });
    }
    let m = p.match(/^\/api\/sessions\/([^/]+)\/mutation-snapshot$/);
    if (m) {
      const sid = decodeURIComponent(m[1]);
      const s = S.sessions.find(x => x.id === sid);
      return S.json({ session_id: sid, exists: !!s,
        runtime_revision: s ? (s.revision || 0) : 0,
        runtime_generation: s ? (s.generation || 0) : null, project_id: null });
    }
    m = p.match(/^\/api\/sessions\/([^/]+)\/messages$/);
    if (m) {
      const sid = decodeURIComponent(m[1]);
      const inc = u.searchParams.get("include_compacted") === "1";
      const all = (S.messages[sid] || []).filter(m => inc || !m.compacted);
      const limit = Number(u.searchParams.get("limit") || 500);
      const offsetP = Number(u.searchParams.get("offset") || 0);
      const order = u.searchParams.get("order") || "oldest";
      const bc = u.searchParams.get("before_cursor");
      let page, hasMore, nextCursor = null, offset = 0;
      if (bc){
        /* как официальный cursor: before_cursor = индекс (исключительно) конца страницы в all */
        const end = Math.max(0, Math.min(all.length, Number(String(bc).split(":")[1] || 0)));
        const start = Math.max(0, end - limit);
        page = all.slice(start, end);              /* старые первыми, как отдаёт гейтвей */
        hasMore = start > 0;
        if (hasMore) nextCursor = "idx:" + start;
        offset = start;
      } else if (order === "latest"){
        const start = Math.max(0, all.length - offsetP - limit);
        page = all.slice(start, Math.max(0, all.length - offsetP));
        hasMore = start > 0;
        if (hasMore) nextCursor = "idx:" + start;
        offset = offsetP;
      } else {
        page = all.slice(offsetP, offsetP + limit);
        hasMore = all.length > offsetP + limit;
        if (hasMore) nextCursor = "idx:" + (offsetP + limit);
        offset = offsetP;
      }
      const pag = { limit, offset, order, returned: page.length, has_more: hasMore };
      if (nextCursor) pag.next_cursor = nextCursor;
      return S.json({ session_id: sid, profile: "default", messages: page, pagination: pag });
    }
    m = p.match(/^\/api\/sessions\/([^/]+)$/);
    if (m) {
      const sid = decodeURIComponent(m[1]);
      const s = S.sessions.find(x => x.id === sid);
      if (!s) return S.json({ error: { message: "not found" } }, 404);
      if (method === "DELETE") {
        /* как шлюз: без request_id/expected_revision — 409, со устаревшей ревизией — revision_conflict */
        const qp = u.searchParams;
        if (!qp.get("request_id") || qp.get("expected_revision") == null)
          return S.json({ detail: "client_upgrade_required: this app is out of sync (different versions) with the Hermes backend; update the app to edit sessions" }, 409);
        if (Number(qp.get("expected_revision")) !== (s.revision || 0))
          return S.json({ detail: "revision_conflict" }, 409);
        S.sessions = S.sessions.filter(x => x.id !== sid);
        return S.json({ ok: true, session_id: sid, revision: (s.revision || 0) + 1, operation: "delete",
          deleted_ids: [sid] });
      }
      if (method === "PATCH") {
        if (!body || !body.request_id || typeof body.expected_revision !== "number")
          return S.json({ detail: "client_upgrade_required: this app is out of sync (different versions) with the Hermes backend; update the app to edit sessions" }, 409);
        if (Number(body.expected_revision) !== (s.revision || 0))
          return S.json({ detail: "revision_conflict" }, 409);
        if ("title" in body) {
          const t = String(body.title || "").trim();
          if (!t) return S.json({ error: { message: "title must not be empty" } }, 400);
          if (S.sessions.some(x => x.id !== sid && x.title === t))
            return S.json({ error: { message: "duplicate title" } }, 400);
          s.title = t;
        }
        if ("unread" in body) {
          S.readUnread = S.readUnread || {};
          S.readAt = S.readAt || {};
          if (body.unread){ S.readUnread[sid] = true; S.readAt[sid] = 0; }
          else { delete S.readUnread[sid]; S.readAt[sid] = Date.now() / 1000; }
        }
        s.revision = (s.revision || 0) + 1;
        return S.json({ ok: true, session_id: sid, revision: s.revision, execution_generation: s.generation || 0,
          operation: "sidebar", ...(s.title ? { title: s.title } : {}),
          session: withU(s) });
      }
      return S.json({ object: "hermes.session", session: withU(s) });
    }
    if (p.startsWith("/api/sessions/") && p.endsWith("/model")) return S.json({ ok: true });
    return S.json({ error: { message: "unhandled " + method + " " + p } }, 404);
  };
  return S;
}

/* ---------- фейковый гейтвей (/ws, JSON-RPC hermes-gateway-v1) ---------- */
function makeGateway(srv) {
  const G = { sent: [], clients: [], adm: 0, lastSubmit: null, afterPrompt: null, reqId: 900, resps: [], receipt: { status: "started", outcome: null } };
  G.emit = (ev) => {
    const frame = JSON.stringify({ jsonrpc: "2.0", method: "event", params: ev });
    for (const c of G.clients) c._deliver(frame);
  };
  G.request = (method, params) => {
    const id = ++G.reqId;
    const frame = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    for (const c of G.clients) c._deliver(frame);
    return id;
  };
  class FakeWS {
    constructor(url) {
      this.url = url; this.readyState = 0; G.clients.push(this);
      setTimeout(() => {
        this.readyState = 1;
        this._deliver(JSON.stringify({ jsonrpc: "2.0", method: "event",
          params: { type: "gateway.ready", payload: { skin: {} }, session_id: null } }));
      }, 5);
    }
    _deliver(text) { setTimeout(() => { if (this.onmessage) this.onmessage({ data: text }); }, 5); }
    _reply(id, result, error) { this._deliver(JSON.stringify(error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result })); }
    send(text) {
      const m = JSON.parse(text);
      G.sent.push(m);
      if (m.result !== undefined || m.error !== undefined) { G.resps.push(m); return; }   /* ответ на запрос сервера */
      if (m.method === "client.capabilities") return this._reply(m.id, { server_requests: ["clarify", "approval"] });
      if (m.method === "session.create") {
        if (G.createFail) {
          /* сбой/таймаут создания: ошибка RPC (по умолчанию сразу, с задержкой — «ответ пришёл уже после ухода в другой чат») */
          const fail = () => this._reply(m.id, undefined, { code: 4001, message: G.createFail });
          if (G.createFailDelay) return setTimeout(fail, G.createFailDelay);
          return fail();
        }
        const sid = "local-ws" + (G.adm + 1);
        if (srv) srv.addSession(sid, null, { started_at: Date.now() / 1000, last_active: Date.now() / 1000 });
        const reply = () => this._reply(m.id, { session_id: sid, stored_session_id: sid, message_count: 0, messages: [], info: {} });
        if (G.createDelay) return setTimeout(reply, G.createDelay);
        return reply();
      }
      if (m.method === "projects.update") {
        const p = (srv.projects || []).find(x => x.id === m.params.id);
        if (p) {
          if (m.params.name != null) p.name = m.params.name;
          if (m.params.color != null) p.color = m.params.color || null;
        }
        return this._reply(m.id, { project: p || {} });
      }
      if (m.method === "session.resume") {
        const sid = m.params.session_id;
        const row = srv.sessions.find(x => x.id === sid);
        if (!row || row.resume_not_found) return this._deliver(JSON.stringify({ jsonrpc: "2.0", id: m.id,
          error: { code: 4001, message: "not_found", data: { reason: "not_found" } } }));
        const rx = typeof srv.resumeFor === "function" ? (srv.resumeFor(sid) || {}) : (srv.resumeExtra || {});
        const __reply = () => this._reply(m.id, Object.assign({ session_id: sid, stored_session_id: sid, messages: [], message_count: 0,
          execution_generation: 7 }, rx));
        if (G.resumeDelay) return setTimeout(__reply, G.resumeDelay);
        return __reply();
      }
      if (m.method === "prompt.submit") {
        const aid = "adm" + (++G.adm);
        G.lastSubmit = { sid: m.params.session_id, text: m.params.text, aid, submission_id: m.params.submission_id };
        this._reply(m.id, { admission_id: aid, ref: { session_id: m.params.session_id }, status: "queued" });
        if (G.afterPrompt) setTimeout(() => G.afterPrompt(G.lastSubmit, this), 10);
        return;
      }
      if (m.method === "session.interrupt") {
        /* как настоящий гейтвей: без актуального execution_generation — stale_generation */
        if (m.params.execution_generation !== 7)
          return this._deliver(JSON.stringify({ jsonrpc: "2.0", id: m.id,
            error: { code: 4001, message: "stale_generation", data: { reason: "stale_generation" } } }));
        G.lastInterrupt = m.params;
        return this._reply(m.id, { status: "interrupted" });
      }
      if (m.method === "session.steer") return this._reply(m.id, { status: "queued", text: m.params.text,
        execution_generation: m.params.execution_generation });
      if (m.method === "session.active_list") {
        return this._reply(m.id, { sessions: srv.sessions.map(x => ({ id: x.id, session_key: x.id,
          status: x.status || (x.running ? "working" : "idle") })) });
      }
      if (m.method === "session.list") {
        /* как настоящий гейтвей: stored-фид НЕ отдаёт сессии, которые сейчас «смотрят» (они в live) */
        const stored = m.params && m.params.scope === "stored";
        const picker = !!(m.params && m.params.picker);
        const liveOnly = srv.liveOnly || new Set();
        const list = srv.sessions.filter(x => !stored || !liveOnly.has(x.id));
        return this._reply(m.id, { scope: stored ? "stored" : "live", next_cursor: null,
          sessions: list.map(x => Object.assign({ id: x.id, session_id: x.id, title: x.title || "",
            source: x.source || "api_server", started_at: x.started_at || 0,
            message_count: (srv.messages[x.id] || []).length, running: !!x.running },
            picker ? { last_active_at: x.last_active || 0, preview: "", last_reply: "" } : {})) });
      }
      if (m.method === "prompt.receipt") return this._reply(m.id, Object.assign({ admission_id: m.params.admission_id }, G.receipt));
      if (m.method === "image.attach_bytes"){
        G.images = G.images || []; G.images.push(m.params);
        return this._reply(m.id, { attached: true, count: G.images.length, path: "/tmp/staged-image",
          name: m.params.filename || "image", mime: "image/png", bytes: 1, ext: m.params.ext || "" });
      }
      if (m.method === "file.attach"){
        G.files = G.files || []; G.files.push(m.params);
        const nm = m.params.name || "file";
        return this._reply(m.id, { attached: true, name: nm, path: "/tmp/" + nm,
          ref_path: "attachments/" + nm, ref_text: "@file:" + nm, uploaded: true });
      }
      if (m.method === "session.events.since"){
        const rr = typeof G.sinceFor === "function" ? (G.sinceFor(m.params) || { events: [] }) : { events: [] };
        return this._reply(m.id, rr);
      }
      this._reply(m.id, {});
    }
    close() { this.readyState = 3; setTimeout(() => { if (this.onclose) this.onclose({}); }, 0); }
  }
  G.install = (window) => {
    window.WebSocket = FakeWS;
    window.Response = Response;
    window.ReadableStream = ReadableStream;
    window.AbortController = AbortController;
  };
  return G;
}

/* ---------- инстанс клиента ---------- */
async function boot(server, { prefillLocalStorage = {}, url = "http://127.0.0.1:8080/", beforeParse = null } = {}) {
  const dom = new JSDOM(html, {
    url,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(window) {
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      Object.defineProperty(window.HTMLElement.prototype, "innerText", {
        configurable: true,
        get() { return this.textContent; },
        set(v) { this.textContent = v; },
      });
      window.TextDecoder = TextDecoder;
      window.TextEncoder = TextEncoder;
      if (!window.crypto || !window.crypto.randomUUID) {
        window.crypto = { randomUUID: () => "uuid-" + Math.random().toString(16).slice(2) };
      }
      window.fetch = (url, opts) => server.fetch(url, opts);
      const jsdomWS = window.WebSocket;
      if (beforeParse) beforeParse(window);
      /* без фейкового гейтвея сокет выключен: иначе jsdom лез бы в настоящий serve.py */
      if (window.WebSocket === jsdomWS) window.WebSocket = undefined;
      for (const [k, v] of Object.entries(prefillLocalStorage)) window.localStorage.setItem(k, v);
    },
  });
  await sleep(700);
  return dom;
}

const W = dom => dom.window;
const ev = (dom, code) => dom.window.eval(code);
const logMsgs = dom => dom.window.document.querySelectorAll("#log .msg");

/* ================= сценарии ================= */
async function s1_boot_and_chips() {
  console.log("\n1. старт: история, чипы только у последнего ответа");
  const srv = makeServer();
  srv.addSession("s1", "Первый чат");
  srv.addMsg("s1", { id: 1, role: "user", content: "раз", timestamp: 1000 });
  srv.addMsg("s1", { id: 2, role: "assistant", content: "делаю", timestamp: 1005,
    tool_calls: [{ id: "c1", function: { name: "terminal", arguments: '{"command":"ls -la"}' } }] });
  srv.addMsg("s1", { id: 3, role: "tool", tool_call_id: "c1", tool_name: "terminal", content: '{"output":"ok"}', timestamp: 1006 });
  srv.addMsg("s1", { id: 4, role: "assistant", content: "готово", timestamp: 1007 });
  srv.addMsg("s1", { id: 5, role: "user", content: "два", timestamp: 1010 });
  srv.addMsg("s1", { id: 6, role: "assistant", content: "второй ответ", timestamp: 1015,
    tool_calls: [{ id: "c2", function: { name: "read_file", arguments: '{"path":"/root/x.txt"}' } }] });
  srv.addMsg("s1", { id: 7, role: "tool", tool_call_id: "c2", tool_name: "read_file", content: '{"content":"hi"}', timestamp: 1016 });
  srv.addMsg("s1", { id: 8, role: "assistant", content: "второй готово", timestamp: 1017 });

  const dom = await boot(srv, { prefillLocalStorage: { hl_sess: "s1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  await ev(dom, "loadSession('s1')");
  await sleep(600);
  const doc = W(dom).document;
  const agents = [...doc.querySelectorAll("#log .msg.agent")];
  /* история рисует каждый ответ с текстом отдельно (по сообщению на шаг хода) */
  /* как официальный hydration: ход сворачивается в ОДИН пузырь частями (текст, чипы, ответ) */
  check(logMsgs(dom).length === 4, "четыре пузыря (2 хода по одному + 2 моих)", logMsgs(dom).length);
  const withChips = agents.filter(a => a.querySelectorAll(".chip").length);
  check(withChips.length === 1, "чипы в истории — только у последнего хода (c2)", withChips.length);
  const a1 = agents.find(a => a.textContent.includes("делаю"));
  check(!!a1 && a1.querySelectorAll(".chip").length === 0 && a1.textContent.includes("готово")
    && a1.textContent.includes("делаю"), "старый ход 1: текст без чипов (история не засоряется)", a1 && a1.textContent.slice(0, 60));
  const kids1 = a1 ? [...a1.children].map(c => c.className || "txt").join(",") : "";
  check(kids1 === "txt,txt", "старый ход 1: только текстовые части (текст, потом ответ)", kids1);
  const a2 = agents.find(a => a.textContent.includes("второй ответ"));
  check(!!a2 && a2.querySelectorAll(".chip").length === 1 && a2.textContent.includes("read_file") && a2.textContent.includes("/root/x.txt")
    && a2.textContent.includes("второй готово"), "последний ход 2: «второй ответ» + чип read_file /root/x.txt + «второй готово»", a2 && a2.textContent.slice(0, 80));
  const kids2 = a2 ? [...a2.children].map(c => c.className === "tools" ? "tools" : "txt").join(",") : "";
  check(kids2 === "txt,tools,txt", "порядок частей последнего хода: текст → чипы → текст", kids2);
  dom.window.close();
}

async function s2_ws_run_and_steer() {
  console.log("\n2. прогон: текст, чипы и steer на ходу (через сокет)");
  const srv = makeServer();
  srv.addSession("s2", "Второй", { source: "local" });
  const gw = makeGateway(srv);
  let holdSecond = false;
  gw.afterPrompt = (sub) => {
    const emit = (ev) => gw.emit(Object.assign({ session_id: sub.sid }, ev));
    if (!holdSecond){
      holdSecond = true;
      emit({ type: "message.start", seq: 1, payload: { turn_id: "t1" } });
      emit({ type: "tool.start", seq: 2, payload: { tool_id: "c1", name: "terminal", context: "date", args: {} } });
      emit({ type: "tool.complete", seq: 3, payload: { tool_id: "c1", name: "terminal", is_error: false } });
      emit({ type: "message.delta", seq: 4, payload: { text: "ответ готов" } });
      emit({ type: "message.complete", seq: 5, payload: { text: "ответ готов", status: "complete" } });
      srv.addMsg(sub.sid, { id: 10, role: "user", content: sub.text, timestamp: 1100 });
      srv.addMsg(sub.sid, { id: 11, role: "assistant", content: "ответ готов", timestamp: 1110 });
    } else {
      /* второй ход держим «идущим»: на нём проверяем steer */
      emit({ type: "message.start", seq: 6, payload: { turn_id: "t2" } });
    }
  };
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_sess: "s2", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(700);
  await ev(dom, "loadSession('s2')");
  await sleep(400);
  const inp = doc.getElementById("input");
  inp.textContent = "проверка";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  await ev(dom, "send()");
  await sleep(900);
  check(doc.querySelectorAll("#log .chip").length === 1, "чип появился", doc.querySelectorAll("#log .chip").length);
  check(doc.getElementById("log").textContent.includes("ответ готов"), "текст ответа в ленте");

  /* второй ход держим открытым (afterPrompt не шлёт message.complete) */
  inp.textContent = "второй вопрос";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  win.eval("send().catch(()=>{}); 1");
  await sleep(500);
  /* ход ещё идёт — пишем уточнение: send() уходит в session.steer */
  inp.textContent = "уточнение";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  win.eval("send().catch(()=>{}); 1");
  await sleep(400);
  const st = gw.sent.filter(m => m.method === "session.steer").pop();
  check(!!st && st.params.text === "уточнение", "session.steer ушёл с текстом", st && st.params);
  check(inp.textContent === "", "поле очищено после steer");
  check(!!doc.querySelector("#log .msg.user.steer"), "добавлен пузырь «на ходу»");
  dom.window.close();
}

async function s4_busy_dots() {
  console.log("\n4. индикатор чужого хода — внутри пузыря");
  const srv = makeServer();
  srv.addSession("s4", "Четвёртый");
  srv.addMsg("s4", { id: 1, role: "user", content: "раз", timestamp: 1000 });
  srv.addMsg("s4", { id: 2, role: "assistant", content: "готово", timestamp: 1005 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_sess: "s4", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  ev(dom, "loadSession('s4')");
  await sleep(500);
  const win = W(dom), doc = win.document;
  const out = win.eval(`(() => {
    const sid = S.sessionId; S.runs.delete(sid); S.finishedAt.clear();
    S.busy = new Set([sid]); S.busyPrev = new Set([sid]);
    const before = document.querySelectorAll('#log > *').length;
    clearBusyMark(); syncBusyMark(S.busyPrev); syncBusyMark(S.busyPrev);
    const agents = [...document.querySelectorAll('#log .msg.agent')];
    const last = agents[agents.length - 1];
    return { newNodes: document.querySelectorAll('#log > *').length - before,
             dotsInside: last ? last.querySelectorAll('.typing i').length : 0,
             bareDots: document.querySelectorAll('#log > .typing').length,
             emptyBubble: document.querySelectorAll('#log .msg.agent.busy').length };
  })()`);
  check(out.newNodes === 0 && out.dotsInside === 3, "точки внутри последнего ответа", out);
  check(out.bareDots === 0 && out.emptyBubble === 0, "нет точек вне пузыря и пустых пузырей", out);
  dom.window.close();
}

async function s5_sorting() {
  console.log("\n5. список сессий: по моему последнему сообщению");
  const srv = makeServer();
  srv.addSession("a", "старое моё", { last_user_at: 100, last_active: 900 });
  srv.addSession("b", "свежее моё", { last_user_at: 800, last_active: 810 });
  srv.addMsg("a", { id: 1, role: "user", content: "раз", timestamp: 100 });
  srv.addMsg("b", { id: 2, role: "user", content: "два", timestamp: 800 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_sess: "a", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  await sleep(600);
  const win = W(dom);
  await win.eval("loadSessionList()");
  await sleep(400);
  const rows = [...win.document.querySelectorAll("#sessions .srow")].map(r => r.dataset.sid);
  check(rows[0] === "b", "сверху та, где я писал позже", rows);
  dom.window.close();
}

async function s6_midrun_rerender() {
  console.log("\n6. перерисовка посреди прогона — без дублей");
  const srv = makeServer();
  srv.addSession("s6", "Шестой", { source: "local" });
  srv.addMsg("s6", { id: 1, role: "user", content: "раз", timestamp: 1000 });
  srv.addMsg("s6", { id: 2, role: "assistant", content: "старый ответ", timestamp: 1005 });
  const gw = makeGateway(srv);
  gw.afterPrompt = (sub) => {
    const emit = (ev) => gw.emit(Object.assign({ session_id: sub.sid }, ev));
    emit({ type: "message.start", seq: 1, payload: { turn_id: "t1" } });
    emit({ type: "tool.start", seq: 2, payload: { tool_id: "c1", name: "terminal", context: "ls", args: {} } });
    emit({ type: "message.delta", seq: 3, payload: { text: "новый ответ" } });
    /* ход не завершаем: текст должен копиться в буфере живого пузыря */
  };
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_sess: "s6", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(600);
  await ev(dom, "loadSession('s6')");
  await sleep(400);
  doc.getElementById("input").textContent = "запрос";
  doc.getElementById("input").dispatchEvent(new win.Event("input", { bubbles: true }));
  win.eval("send().catch(()=>{}); 1");      // прогон не финиширует
  await sleep(700);
  /* посреди прогона перечитываем сессию (как при возврате из списка) */
  win.eval("loadSession('s6')");
  await sleep(600);
  const agents = [...doc.querySelectorAll("#log .msg.agent")];
  const texts = agents.map(a => a.textContent.replace(/\s+/g, " ").trim());
  check(texts.filter(t => t.includes("новый ответ")).length === 0, "недописанный текст в ленту не выводится (ждём финал)", texts);
  check(win.eval("!!(S.runs.get(S.sessionId) && String(S.runs.get(S.sessionId).pendText || '').includes('новый ответ'))"),
    "текст копится в буфере живого пузыря до терминального события");
  dom.window.close();
}

async function s8_ws_run() {
  console.log("\n8. WS: новый чат и прогон через гейтвей (api_server не дёргается)");
  const srv = makeServer();
  srv.addSession("old", "Старый чат");
  srv.addMsg("old", { id: 1, role: "user", content: "старое", timestamp: 1000 });
  const gw = makeGateway(srv);
  gw.afterPrompt = (sub) => {
    const emit = (ev) => gw.emit(Object.assign({ session_id: sub.sid }, ev));
    emit({ type: "session.info", seq: 1, payload: { stored_session_id: sub.sid, pending: [{ admission_id: sub.aid }] } });
    emit({ type: "message.start", seq: 2, payload: { turn_id: "t1" } });
    emit({ type: "tool.start", seq: 3, payload: { tool_id: "c1", name: "terminal", context: "date", args: {} } });
    emit({ type: "tool.complete", seq: 4, payload: { tool_id: "c1", name: "terminal", is_error: false } });
    emit({ type: "message.delta", seq: 5, payload: { text: "готово " } });
    emit({ type: "message.delta", seq: 6, payload: { text: "из сокета" } });
    emit({ type: "message.complete", seq: 7, payload: { text: "готово из сокета", status: "complete" } });
    srv.addMsg(sub.sid, { id: 10, role: "user", content: sub.text, timestamp: 1100 });
    srv.addMsg(sub.sid, { id: 11, role: "assistant", content: "готово из сокета", timestamp: 1110 });
  };
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_sess: "old", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(300);
  check(win.eval("WST.up") === true, "сокет поднялся (gateway.ready)", win.eval("WST.up"));

  await ev(dom, "newSession()");
  await sleep(150);
  check(win.eval("S.sessionId") === "", "новый чат открыт, но сессия ещё не создана", win.eval("S.sessionId"));
  check(!gw.sent.some(m => m.method === "session.create"), "session.create не уходит до первой отправки");

  doc.getElementById("input").textContent = "привет";
  doc.getElementById("input").dispatchEvent(new win.Event("input", { bubbles: true }));
  await ev(dom, "send()");
  await sleep(900);
  check(win.eval("S.sessionId") === "local-ws1", "сессия создана через сокет по первой отправке", win.eval("S.sessionId"));
  check(doc.getElementById("log").textContent.includes("готово из сокета"), "поток из WS дорисован в ленте");
  check(doc.querySelectorAll("#log .chip").length === 1, "чип инструмента из tool.start", doc.querySelectorAll("#log .chip").length);
  const pv = doc.querySelector("#log .chip .pv");
  check(!!pv && pv.textContent.includes("date"), "в чипе видно превью из context (а не пусто)", pv && pv.textContent);
  check(!!doc.querySelector("#log .chip .tick"), "галочка из is_error:false — ✓", doc.querySelector("#log .chip") && doc.querySelector("#log .chip").outerHTML);
  check(!srv.requests.some(r => r.path === "/v1/runs"), "REST /v1/runs не использовался");
  check(gw.sent.some(m => m.method === "prompt.submit" && m.params.text === "привет" && m.params.submission_id),
    "prompt.submit ушёл с submission_id", gw.sent.filter(m => m.method === "prompt.submit"));
  check(gw.sent.some(m => m.method === "client.capabilities" && m.params.server_requests === true),
    "client.capabilities объявил server_requests");
  dom.window.close();
}

async function s9_ws_clarify() {
  console.log("\n9. WS: clarify спрашивает гейтвей, ответ уходит в сокет");
  const srv = makeServer();
  srv.addSession("c1", "Кларифи");
  const gw = makeGateway(srv);
  gw.afterPrompt = (sub) => {
    const emit = (ev) => gw.emit(Object.assign({ session_id: sub.sid }, ev));
    emit({ type: "session.info", seq: 1, payload: { stored_session_id: sub.sid, pending: [{ admission_id: sub.aid }] } });
    emit({ type: "message.start", seq: 2, payload: { turn_id: "t2" } });
    setTimeout(() => {
      gw.request("clarify", { session_id: sub.sid, questions: [{ qid: "q1", question: "Какой цвет?", choices: ["красный", "синий"] }] });
    }, 60);
  };
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_sess: "c1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(300);
  await ev(dom, "loadSession('c1')");
  await sleep(300);
  doc.getElementById("input").textContent = "покрась";
  doc.getElementById("input").dispatchEvent(new win.Event("input", { bubbles: true }));
  ev(dom, "send()");
  await sleep(500);
  const card = doc.querySelector("#log .card");
  check(!!card && card.textContent.includes("Какой цвет?"), "карточка clarify нарисована", card && card.textContent.slice(0, 40));
  const opt = card && card.querySelector(".opts button");
  if (opt) opt.click();
  await sleep(400);
  const resp = gw.resps.find(m => m.result && m.result.answers);
  check(!!resp && resp.result.answers.q1 === "красный" && resp.result.outcome === "submitted",
    "ответ ушёл в сокет как result.answers.q1", gw.resps);
  // завершаем ход, иначе send() висит
  gw.emit({ session_id: "c1", type: "message.complete", seq: 9, payload: { text: "покрашено", status: "complete" } });
  await sleep(500);
  dom.window.close();
}

async function s10_telegram_session_goes_ws() {
  console.log("\n10. телеграмная сессия: ход через сокет (REST её больше не принимает — 409)");
  const srv = makeServer();
  srv.addSession("tg1", "Телеграмный чат", { source: "telegram" });
  const gw = makeGateway(srv);
  gw.afterPrompt = (sub) => {
    gw.emit({ session_id: sub.sid, type: "message.complete", seq: 1, execution_generation: 9,
      payload: { text: "ок-тг", status: "complete" } });
    srv.addMsg(sub.sid, { id: 10, role: "user", content: sub.text, timestamp: 1100 });
    srv.addMsg(sub.sid, { id: 11, role: "assistant", content: "ок-тг", timestamp: 1110 });
  };
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_sess: "tg1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(400);
  await ev(dom, "loadSession('tg1')");
  await sleep(400);
  doc.getElementById("input").textContent = "проверка";
  doc.getElementById("input").dispatchEvent(new win.Event("input", { bubbles: true }));
  ev(dom, "send()");
  await sleep(1000);
  check(gw.sent.some(m => m.method === "prompt.submit" && m.params.session_id === "tg1"),
    "prompt.submit ушёл в сокет по телеграмной сессии", gw.sent.filter(m => m.method === "prompt.submit"));
  check(!srv.requests.some(r => r.path === "/v1/runs" && r.method === "POST"), "REST /v1/runs не использовался");
  check(doc.getElementById("log").textContent.includes("ок-тг"), "ответ из сокета дорисован в ленте");
  dom.window.close();
}

async function s12_steer_passes_generation() {
  console.log("\n12. /steer в WS-прогоне: уходит с execution_generation (иначе 4001→409)");
  const srv = makeServer();
  srv.addSession("st1", "Чат для стира", { source: "local" });
  const gw = makeGateway(srv);
  let release = null;
  gw.afterPrompt = (sub) => {
    gw.emit({ session_id: sub.sid, type: "message.start", seq: 1, payload: { turn_id: "t1" } });
    release = () => gw.emit({ session_id: sub.sid, type: "message.complete", seq: 2,
      payload: { text: "итог", status: "complete" } });
  };
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_sess: "st1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(400);
  await ev(dom, "loadSession('st1')");
  await sleep(400);
  doc.getElementById("input").textContent = "раз";
  doc.getElementById("input").dispatchEvent(new win.Event("input", { bubbles: true }));
  ev(dom, "send()");
  await sleep(700);
  await ev(dom, 'steer("поправка")');
  await sleep(400);
  const st = gw.sent.find(m => m.method === "session.steer");
  check(!!st && st.params.text === "поправка", "session.steer ушёл в сокет", st && st.params);
  check(!!st && st.params.execution_generation === 7, "в нём execution_generation из resume", st && st.params.execution_generation);
  check(!doc.getElementById("toast").textContent.includes("не принимает"),
    "нет тоста «прогон уже не принимает уточнения»", doc.getElementById("toast").textContent);
  if (release) release();
  await sleep(300);
  dom.window.close();
}

function hhRows(srv, sid, turns) {
  for (let i = 0; i < turns; i++) {
    srv.addMsg(sid, { id: i * 5 + 1, role: "user", content: "вопрос " + i, timestamp: 1000 + i });
    srv.addMsg(sid, { id: i * 5 + 2, role: "assistant", content: "", timestamp: 1000 + i });
    srv.addMsg(sid, { id: i * 5 + 3, role: "tool", tool_call_id: "c" + i, tool_name: "terminal", content: '{"output":"ok"}', timestamp: 1000 + i });
    srv.addMsg(sid, { id: i * 5 + 4, role: "tool", tool_call_id: "c" + i + "b", tool_name: "terminal", content: '{"output":"ok"}', timestamp: 1000 + i });
    srv.addMsg(sid, { id: i * 5 + 5, role: "assistant", content: "ответ " + i, timestamp: 1000 + i });
  }
}

async function s13_history_opens_with_100_rows() {
  console.log("\n13. история: открытие одним запросом на 100 строк, пузырей — все видимые (40 из 100 строк)");
  const srv = makeServer();
  srv.addSession("hh", "Длинный чат");
  hhRows(srv, "hh", 20);
  const gw = makeGateway(srv);
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "hh", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(1200);
  const pages = srv.requests.filter(r => r.path.startsWith("/api/sessions/hh/messages")).length;
  const bubbles = doc.querySelectorAll("#log .msg").length;
  check(pages === 1, "первый запрос истории — ровно один", pages);
  check(bubbles === 40, "в ленте 40 пузырей из 100 строк (тул-колы не считаются)", bubbles);
  check(win.eval("histMsgs.length") === 100, "загружены все 100 строк", win.eval("histMsgs.length"));
  check(win.eval("histMore") === false, "старее ничего нет");
  check(!doc.querySelector("#log .more"), "кнопки «Показать раньше» в ленте нет");
  dom.window.close();
}

async function s14_autoload_older_on_scroll_top() {
  console.log("\n14. автодогрузка: прокрутка к верху сама догружает предыдущую порцию");
  const srv = makeServer();
  srv.addSession("hh2", "Длинный чат 2");
  hhRows(srv, "hh2", 40);
  const gw = makeGateway(srv);
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_sess: "hh2", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(1200);
  const before = doc.querySelectorAll("#log .msg").length;
  const rowsBefore = win.eval("histMsgs.length");
  check(win.eval("histMore") === true, "история загружена не вся — есть ещё", rowsBefore);
  const logEl = doc.getElementById("log");
  logEl.scrollTop = 0;
  logEl.dispatchEvent(new win.Event("scroll"));
  await sleep(1800);
  const after = doc.querySelectorAll("#log .msg").length;
  const rowsAfter = win.eval("histMsgs.length");
  check(rowsAfter > rowsBefore, "при скролле к верху догрузились старые строки", rowsBefore + " -> " + rowsAfter);
  check(after > before, "и пузырей стало больше", before + " -> " + after);
  check(win.eval("histMore") === false, "дошли до начала истории — кнопок/догрузки больше нет");
  dom.window.close();
}

async function s15_chatty_session_trims_to_60_bubbles() {
  console.log("\n15. болтливый чат: в 100 строках >60 пузырей — рисуем последние 60, старые автодогрузкой");
  const srv = makeServer();
  srv.addSession("chatty", "Болтливый чат");
  for (let i = 0; i < 75; i++) {
    srv.addMsg("chatty", { id: i * 2 + 1, role: "user", content: "вопрос " + i, timestamp: 1000 + i });
    srv.addMsg("chatty", { id: i * 2 + 2, role: "assistant", content: "ответ " + i, timestamp: 1000 + i });
  }
  const gw = makeGateway(srv);
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "chatty", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(1000);
  const bubbles = doc.querySelectorAll("#log .msg").length;
  check(bubbles === 60, "нарисовано ровно 60 пузырей (старые отрезаны)", bubbles);
  check(win.eval("histMsgs.length") === 60, "в окне 60 строк (30 ходов)", win.eval("histMsgs.length"));
  check(win.eval("histMore") === true, "старое осталось — есть что догружать");
  const logEl = doc.getElementById("log");
  logEl.scrollTop = 0;
  logEl.dispatchEvent(new win.Event("scroll"));
  await sleep(1500);
  const after = doc.querySelectorAll("#log .msg").length;
  check(after === 120, "скролл к верху догрузил ещё 60 пузырей", after);
  dom.window.close();
}

async function s16_archived_rows_load_with_include_compacted() {
  console.log("\n16. сжатая история: без include_compacted старые строки не видны — клиент просит display-вид");
  const srv = makeServer();
  srv.addSession("cmp1", "Сжатый чат");
  /* 20 старых строк (сжаты в архив) + 10 живых */
  for (let i = 0; i < 10; i++) {
    srv.addMsg("cmp1", { id: i * 2 + 1, role: "user", content: "старый вопрос " + i, timestamp: 1000 + i, compacted: true });
    srv.addMsg("cmp1", { id: i * 2 + 2, role: "assistant", content: "старый ответ " + i, timestamp: 1000 + i, compacted: true });
  }
  for (let i = 0; i < 5; i++) {
    srv.addMsg("cmp1", { id: 100 + i * 2, role: "user", content: "новый вопрос " + i, timestamp: 2000 + i });
    srv.addMsg("cmp1", { id: 101 + i * 2, role: "assistant", content: "новый ответ " + i, timestamp: 2000 + i });
  }
  const gw = makeGateway(srv);
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "cmp1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(1000);
  const reqs = srv.requests.filter(r => r.path.startsWith("/api/sessions/cmp1/messages") && /[?&]limit=/.test(r.search || ""));
  check(reqs.length >= 1 && reqs.every(r => /include_compacted=1/.test(r.search || "")),
    "все запросы истории — с include_compacted=1", reqs.map(r => r.search));
  const bubbles = doc.querySelectorAll("#log .msg").length;
  check(bubbles === 30, "видны и новые, и архивные пузыри (30 из 30 строк)", bubbles);
  check(win.eval("histMsgs.length") === 30, "загружены все 30 строк (20 архивных + 10 живых)", win.eval("histMsgs.length"));
  check(win.eval("histMore") === false, "старее ничего нет");
  dom.window.close();
}

async function s17_list_via_ws() {
  console.log("\n17. список: REST /api/sessions, точечный патч по sessions.changed, «в работе» из active_list, зелёная точка");
  const srv = makeServer();
  /* a1 старше по началу, но последняя активность свежее — сортировка по last_active, не по started_at */
  srv.addSession("a1", "Первый чат", { started_at: 1000, last_active: 9000, source: "telegram" });
  srv.addMsg("a1", { id: 1, role: "user", content: "раз", timestamp: 8000 });
  srv.addSession("a2", "Второй чат", { started_at: 5000, last_active: 4000, source: "telegram" });
  srv.addMsg("a2", { id: 2, role: "user", content: "два", timestamp: 3900 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "a1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(800);
  check(win.eval("WST.up") === true, "сокет поднялся");
  const fullList = () => srv.requests.filter(r => r.method === "GET" && r.path === "/api/sessions" && (r.search || "").includes("limit=100") && (r.search || "").includes("exclude_sources=")).length;
  check(fullList() >= 1, "список запрошен REST /api/sessions?limit=100…exclude_sources (как у официального)", fullList());
  check(!gw.sent.some(m => m.method === "session.list"), "WS session.list для списка не используется");
  check(doc.querySelectorAll("#sessions .srow").length === 2, "в списке 2 строки", doc.querySelectorAll("#sessions .srow").length);
  const row1 = doc.querySelector("#sessions .srow");
  check(!!row1 && (row1.textContent || "").includes("Первый чат"),
    "первой — свежая по last_active (а не по started_at)", row1 && row1.textContent.slice(0, 40));

  /* sessions.changed: патчим ТОЛЬКО изменившиеся сессии, полный список не перезапрашиваем */
  const before = fullList();
  srv.addSession("a3", "Третий чат", { source: "telegram", started_at: 6000, last_active: 9999 });
  srv.addMsg("a3", { id: 3, role: "user", content: "три", timestamp: 9990 });
  srv.sessions.find(x => x.id === "a1").running = true;
  gw.emit({ type: "sessions.changed", payload: { profiles: ["default"],
    changes: [{ profile: "default", seq: 1, session_ids: ["a3", "a1"] }] } });
  await sleep(1000);
  check(srv.requests.some(r => r.method === "GET" && r.path === "/api/sessions/a3"), "изменившаяся сессия дозапрошена точечно (/api/sessions/a3)");
  check(fullList() === before, "полный список по событию не перезапрашивался (только дельта)", [before, fullList()]);
  check(doc.querySelectorAll("#sessions .srow").length === 3, "новая сессия появилась по событию", doc.querySelectorAll("#sessions .srow").length);
  check([...doc.querySelectorAll("#sessions .srow")][0].textContent.includes("Третий чат"), "и встала наверх (свежий last_active)");
  check(gw.sent.some(m => m.method === "session.active_list"), "статусы «в работе» — из session.active_list");
  check(win.eval("S.busy.has('a1')") === true, "a1 в работе → S.busy", win.eval("[...S.busy]"));
  const a1dot = doc.querySelector('#sessions .srow[data-sid="a1"] .dot');
  check(!!a1dot && a1dot.className === "dot run", "жёлтая точка у a1", a1dot && a1dot.className);

  /* a1 закончил, но он открыт на экране → «увидено», зелёной точки нет */
  srv.sessions.find(x => x.id === "a1").running = false;
  gw.emit({ type: "sessions.changed", payload: { changes: [{ profile: "default", seq: 2, session_ids: ["a1"] }] } });
  await sleep(1000);
  check(win.eval("S.busy.has('a1')") === false, "running снят — S.busy пуст по a1");
  check(win.eval("dotClass('a1')") === "dot", "открытый чат просмотрен — зелёной точки нет", win.eval("dotClass('a1')"));

  /* a2 (не открыт): закончил ход → зелёная точка «готово, не прочитано» — всегда, не «через раз» */
  srv.sessions.find(x => x.id === "a2").running = true;
  gw.emit({ type: "sessions.changed", payload: { changes: [{ profile: "default", seq: 3, session_ids: ["a2"] }] } });
  await sleep(1000);
  check(win.eval("S.busy.has('a2')") === true, "a2 в работе");
  srv.sessions.find(x => x.id === "a2").running = false;
  gw.emit({ type: "sessions.changed", payload: { changes: [{ profile: "default", seq: 4, session_ids: ["a2"] }] } });
  await sleep(1000);
  check(win.eval("dotClass('a2')") === "dot done", "a2 закончил в фоне → зелёная точка done", win.eval("dotClass('a2')"));
  const a2dot = doc.querySelector('#sessions .srow[data-sid="a2"] .dot');
  check(!!a2dot && a2dot.className === "dot done", "и в DOM точка a2 зелёная", a2dot && a2dot.className);

  /* удалённая сессия уходит из списка по deleted_ids */
  srv.sessions = srv.sessions.filter(x => x.id !== "a3");
  gw.emit({ type: "sessions.changed", payload: { changes: [{ profile: "default", seq: 5, deleted_ids: ["a3"] }] } });
  await sleep(700);
  check(![...doc.querySelectorAll("#sessions .srow")].some(e => (e.textContent || "").includes("Третий чат")),
    "удалённая сессия пропала из списка");

  /* новый чат: черновая строка «Новый чат» сразу в списке (сессия на сервере ещё не создана),
     при первой отправке тот же узел получает реальный id */
  await ev(dom, "newSession()");
  check(win.eval("S.sessionId") === "", "новый чат открыт без сессии на сервере");
  const draftEl = doc.querySelector('#sessions .srow[data-sid="__new__"]');
  check(!!draftEl && (draftEl.textContent || "").includes("Новый чат") && draftEl.classList.contains("cur"),
    "черновая строка «Новый чат» сразу в списке и подсвечена", doc.querySelectorAll("#sessions .srow").length);
  check(doc.querySelectorAll("#sessions .srow[data-sid]").length === 3,
    "строк 3: черновая сверху + две старые", doc.querySelectorAll("#sessions .srow[data-sid]").length);
  doc.getElementById("input").textContent = "первое сообщение";
  doc.getElementById("input").dispatchEvent(new win.Event("input", { bubbles: true }));
  doc.getElementById("send").click();
  await sleep(400);
  const sid = win.eval("S.sessionId");
  check(String(sid).startsWith("local-"), "чат создан после первой отправки", sid);
  const convEl = doc.querySelector(`#sessions .srow[data-sid="${sid}"]`);
  check(!!convEl && convEl === draftEl && doc.querySelectorAll("#sessions .srow[data-sid]").length === 3,
    "черновая строка стала настоящей без дубля и без пересоздания узла", doc.querySelectorAll("#sessions .srow").length);
  dom.window.close();
}

async function s20_foreign_turn_streams() {
  console.log("\n20. ход с другого устройства в открытом чате: подписка, стрим и чипы на лету");
  const srv = makeServer();
  srv.addSession("f1", "Чат на двух устройствах", { source: "telegram" });
  srv.addMsg("f1", { id: 1, role: "user", content: "старое", timestamp: 1000 });
  srv.addMsg("f1", { id: 2, role: "assistant", content: "старый ответ", timestamp: 1010 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "f1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(700);
  check(win.eval("WST.up") === true, "сокет поднялся");
  check(gw.sent.some(m => m.method === "session.resume" && m.params.session_id === "f1"),
    "открытый чат подписан на поток сессии (session.resume без нашего POST)", gw.sent.filter(m => m.method === "session.resume").map(m => m.params && m.params.session_id));
  check(!srv.requests.some(r => r.path === "/v1/runs"), "REST /v1/runs не трогали");

  /* телефон прислал сообщение: оно уже в базе, ход идёт (события с admission_id, как шлёт гейтвей) */
  const adm = "admF1", nowS = Math.floor(Date.now() / 1000);
  srv.addMsg("f1", { id: 3, role: "user", content: "вопрос с телефона", timestamp: nowS });
  const emit = (ev) => gw.emit(Object.assign({ session_id: "f1", admission_id: adm, execution_generation: 7 }, ev));
  emit({ type: "message.start", seq: 1, payload: { turn_id: "tf" } });
  await sleep(300);
  check(win.eval("S.runs.has('f1')") === true, "живой пузырь заведён без нашего POST (чужой ход)");
  check(doc.querySelectorAll("#log .msg.agent .typing").length === 1, "в живом пузыре точки «печатает»");
  emit({ type: "tool.start", seq: 2, payload: { tool_id: "c1", name: "terminal", context: "ls -la", args: {} } });
  emit({ type: "message.delta", seq: 3, payload: { text: "смотрю " } });
  await sleep(120);   /* перерисовка дельт троттлится 55 мс в streamEvents */
  emit({ type: "message.delta", seq: 4, payload: { text: "файлы" } });
  await sleep(400);
  const chip = doc.querySelector("#log .chip");
  check(!!chip && chip.textContent.includes("terminal") && chip.querySelector(".pv").textContent.includes("ls -la"),
    "чип инструмента виден на лету (не после конца хода)", chip && chip.textContent);
  check(!doc.getElementById("log").textContent.includes("смотрю файлы"), "недописанный текст не стримится в ленту (ждём финал)");
  check(win.eval("String((S.runs.get('f1')||{}).pendText || '')").includes("смотрю файлы"), "накопленный текст лежит в буфере хода");
  /* тихая перечитка подтянула сообщение с телефона в ленту (как у официального: новый
     user-месседж виден сразу), при этом живой пузырь и его текст на месте */
  check((doc.getElementById("log").textContent.match(/вопрос с телефона/g) || []).length === 1,
    "тихая перечитка добавила сообщение с телефона (один раз, без дубля)",
    (doc.getElementById("log").textContent.match(/вопрос с телефона/g) || []).length);
  emit({ type: "tool.complete", seq: 5, payload: { tool_id: "c1", name: "terminal", is_error: false } });
  emit({ type: "message.complete", seq: 6, payload: { text: "смотрю файлы — готово", status: "complete" } });
  const tEnd = nowS + 2;
  srv.addMsg("f1", { id: 4, role: "assistant", content: "смотрю файлы — готово", timestamp: tEnd });
  await sleep(700);
  check(win.eval("S.runs.has('f1')") === false, "после message.complete живой пузырь снят");
  check(doc.getElementById("log").textContent.includes("смотрю файлы — готово"), "финальный текст в ленте");
  check(!!doc.querySelector("#log .chip .tick"), "галочка ✓ на чипе после tool.complete");
  await sleep(2100);
  check(doc.getElementById("log").textContent.includes("вопрос с телефона"),
    "после конца хода подтянулось сообщение с другого устройства (история перечитана)");
  check(doc.getElementById("log").textContent.includes("старый ответ"), "старая история на месте (не задвоилась)");
  dom.window.close();
}

async function s21_machinery_hidden_steer_labeled() {
  console.log("\n21. история: сервисные уведомления скрыты, «на ходу» помечено; steer в чужом ходе оставляет «стоп»");
  const srv = makeServer();
  srv.addSession("h1", "Чат с уведомлениями", { source: "telegram" });
  srv.addMsg("h1", { id: 1, role: "user", content: "первый вопрос", timestamp: 1000 });
  srv.addMsg("h1", { id: 2, role: "assistant", content: "первый ответ", timestamp: 1010 });
  srv.addMsg("h1", { id: 3, role: "user", timestamp: 1020, display_kind: "internal_notification",
    content: "[IMPORTANT: Background process proc_abc completed normally (exit code 0). Command: node x.mjs]" });
  srv.addMsg("h1", { id: 4, role: "assistant", content: "Служебное: проба отработала", timestamp: 1030 });
  srv.addMsg("h1", { id: 5, role: "user", timestamp: 1040, display_kind: "steer",
    content: "[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered once at this position; not tool output and not a new delivery when replayed from conversation history]\nа вот это на ходу\n[/OUT-OF-BAND USER MESSAGE]" });
  srv.addMsg("h1", { id: 6, role: "assistant", content: "финальный ответ", timestamp: 1050 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "h1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(700);
  const txt = doc.getElementById("log").textContent;
  check(!txt.includes("IMPORTANT"), "служебное [IMPORTANT: Background process…] в ленту не попало");
  check(!txt.includes("OUT-OF-BAND"), "обёртка [OUT-OF-BAND…] срезана");
  check(txt.includes("а вот это на ходу"), "текст сообщения «на ходу» виден");
  const steerEl = doc.querySelector("#log .msg.user.steer");
  check(!!steerEl && steerEl.textContent.includes("а вот это на ходу"),
    "у сообщения на ходу есть класс steer (метка «на ходу» над пузырём)", steerEl && steerEl.textContent.slice(0, 40));
  const users = doc.querySelectorAll("#log .msg.user").length;
  check(users === 2, "пузырей пользователя 2 (обычный + на ходу), сервисный скрыт", users);

  /* чужой ход: пишем уточнение «на ходу» из клиента — уходит session.steer, «стоп» остаётся */
  const emit = (ev) => gw.emit(Object.assign({ session_id: "h1", admission_id: "admH", execution_generation: 7 }, ev));
  emit({ type: "message.start", seq: 1, payload: { turn_id: "th" } });
  emit({ type: "tool.start", seq: 2, payload: { tool_id: "c1", name: "terminal", context: "ls", args: {} } });
  await sleep(350);
  check(win.eval("S.runs.has('h1')") === true, "чужой ход подхвачен (живой пузырь есть)");
  doc.getElementById("input").textContent = "уточню на ходу";
  doc.getElementById("input").dispatchEvent(new win.Event("input", { bubbles: true }));
  await ev(dom, "send()");
  await sleep(350);
  const st = gw.sent.find(m => m.method === "session.steer");
  check(!!st && st.params.text === "уточню на ходу" && st.params.execution_generation === 7,
    "send() при чужом ходе ушёл в session.steer с execution_generation (а не новым прогоном)", st && st.params);
  check(!gw.sent.some(m => m.method === "prompt.submit" && m.params.text === "уточню на ходу"),
    "новый prompt.submit не создавали");
  const lastUser = [...doc.querySelectorAll("#log .msg.user")].pop();
  check(!!lastUser && lastUser.classList.contains("steer") && lastUser.textContent.includes("уточню на ходу"),
    "пузырь уточнения с меткой «на ходу»", lastUser && lastUser.className);
  check(win.eval("S.runs.has('h1')") === true, "ctx прогона жив после steer");
  check(win.eval("sendBtn.classList.contains('stop')") === true,
    "кнопка «стоп» на месте (не пропала после отправки на ходу)");
  emit({ type: "message.complete", seq: 3, payload: { text: "готово", status: "complete" } });
  await sleep(600);
  check(win.eval("S.runs.has('h1')") === false, "после финала ctx снят");

  /* сервисный ход (фоновая проба) в WS: message.start с display_kind=internal_notification —
     и последующие его события не должны завести живой пузырь и попасть в ленту */
  const before = doc.getElementById("log").textContent;
  emit({ type: "message.start", seq: 1, payload: { display_kind: "internal_notification", display_text: "фоновая проба" },
    admission_id: "admSvc" });
  emit({ type: "message.delta", seq: 2, payload: { text: "[IMPORTANT: Background process proc_x completed]" }, admission_id: "admSvc" });
  emit({ type: "message.complete", seq: 3, payload: { text: "[IMPORTANT: Background process proc_x completed]", status: "complete" },
    admission_id: "admSvc" });
  await sleep(400);
  check(win.eval("S.runs.has('h1')") === false, "сервисный ход не подхвачен как живой пузырь");
  check(!doc.getElementById("log").textContent.includes("IMPORTANT"), "сервисный текст в ленту не попал");
  check(doc.getElementById("log").textContent === before, "лента не изменилась от сервисного хода");
  dom.window.close();
}

async function s22_chips_history_and_live_sync() {
  console.log("\n22. чат: чипы при своём ответе (не уезжают под служебное), пропущенные шаги досыпаются в живой пузырь");
  const srv = makeServer();
  srv.addSession("c1", "Чат про чипы", { source: "telegram" });
  srv.addMsg("c1", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("c1", { id: 2, role: "assistant", content: "", timestamp: 1005,
    tool_calls: [{ id: "k1", function: { name: "terminal", arguments: '{"command":"ls"}' } }] });
  srv.addMsg("c1", { id: 3, role: "tool", tool_call_id: "k1", tool_name: "terminal", content: '{"output":"ok"}', timestamp: 1006 });
  srv.addMsg("c1", { id: 4, role: "assistant", content: "", timestamp: 1007,
    tool_calls: [{ id: "k2", function: { name: "read_file", arguments: '{"path":"/root/a.txt"}' } }] });
  srv.addMsg("c1", { id: 5, role: "tool", tool_call_id: "k2", tool_name: "read_file", content: '{"content":"x"}', timestamp: 1008 });
  srv.addMsg("c1", { id: 6, role: "assistant", content: "Готово — сделал", timestamp: 1010 });
  srv.addMsg("c1", { id: 7, role: "user", timestamp: 1012, display_kind: "internal_notification",
    content: "[IMPORTANT: Background process proc_x completed normally (exit code 0).]" });
  srv.addMsg("c1", { id: 8, role: "assistant", content: "Служебное: всё ок", timestamp: 1015 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "c1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(700);
  const agents = [...doc.querySelectorAll("#log .msg.agent")];
  const done = agents.find(a => (a.textContent || "").includes("Готово — сделал"));
  const svc = agents.find(a => (a.textContent || "").includes("Служебное: всё ок"));
  check(!!done && done.querySelectorAll(".chip").length === 2,
    "оба шага-чипа (k1,k2) у ответа «Готово»", done && done.querySelectorAll(".chip").length);
  check(!!svc && svc.querySelectorAll(".chip").length === 0, "«Служебное» — отдельный пузырь без чипов", svc && svc.outerHTML.slice(0, 80));
  check(agents.indexOf(done) < agents.indexOf(svc), "порядок: ответ с чипами раньше «Служебное»");
  check(doc.querySelectorAll("#log .chip").length === 2, "всего чипов 2", doc.querySelectorAll("#log .chip").length);

  /* ход идёт, экран был погашен: шаг k3 уже записался в базу без нас, потом пришло живое событие k4 */
  const nowS = Math.floor(Date.now() / 1000) + 1;
  srv.addMsg("c1", { id: 50, role: "user", content: "ещё вопрос", timestamp: nowS });
  srv.addMsg("c1", { id: 51, role: "assistant", content: "", timestamp: nowS + 1,
    tool_calls: [{ id: "k3", function: { name: "terminal", arguments: '{"command":"pip list"}' } }] });
  srv.addMsg("c1", { id: 52, role: "tool", tool_call_id: "k3", tool_name: "terminal", content: '{"output":"ok"}', timestamp: nowS + 1 });
  gw.emit({ session_id: "c1", admission_id: "admL", execution_generation: 9, type: "tool.start", seq: 1,
    payload: { tool_id: "k4", name: "terminal", context: "pwd", args: {} } });
  await sleep(300);
  check(win.eval("S.runs.has('c1')") === true, "чужой ход подхвачен (живой пузырь)");
  const liveBubble = () => [...doc.querySelectorAll("#log .msg.agent")].find(a => (a.textContent || "").includes("pwd"));
  /* (B) после перечитки шаги хода уже в базе — они сразу в том же живом пузыре,
     а не отдельным пузырём в истории */
  const lb0 = liveBubble();
  check(!!lb0 && lb0.querySelectorAll(".chip").length === 2 && lb0.textContent.includes("pip list"),
    "записанные шаги хода досыпаны в живой пузырь (k4 + k3)", lb0 && lb0.querySelectorAll(".chip").length);
  check([...doc.querySelectorAll("#log .msg.agent")].filter(a => (a.textContent || "").includes("pip list")).length === 1,
    "шаг k3 не нарисован отдельным пузырём истории (один пузырь на ход)");
  /* вернулись в ленту / тихая перечитка: k3 остаётся в живом пузыре, без дублей */
  await ev(dom, "loadSession('c1', {silent: true})");
  await sleep(400);
  const lb = liveBubble();
  check(!!lb && lb.querySelectorAll(".chip").length === 2, "после перечитки в живом пузыре оба чипа (k4 + досыпанный k3)", lb && lb.querySelectorAll(".chip").length);
  check(!!lb && (lb.textContent || "").includes("pip list"), "досыпанный чип k3 с превью pip list");
  check(doc.getElementById("log").textContent.includes("ещё вопрос"), "сообщение текущего хода видно");
  /* финал */
  srv.addMsg("c1", { id: 60, role: "assistant", content: "Ответ по ходу", timestamp: nowS + 5 });
  gw.emit({ session_id: "c1", admission_id: "admL", execution_generation: 9, type: "message.complete", seq: 2,
    payload: { text: "Ответ по ходу", status: "complete" } });
  await sleep(1700);
  check(win.eval("S.runs.has('c1')") === false, "финал: живой пузырь снят");
  check(doc.getElementById("log").textContent.includes("Ответ по ходу"), "финальный ответ в ленте");
  dom.window.close();
}

async function s23_live_parts_and_segment_sync() {
  console.log("\n23. живой пузырь частями (текст→чипы→текст) и слияние записанных частей без дублей");
  const srv = makeServer();
  srv.addSession("p2", "Чат частей", { source: "telegram" });
  srv.addMsg("p2", { id: 1, role: "user", content: "начни", timestamp: 900 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "p2", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(600);
  const emit = (ev) => gw.emit(Object.assign({ session_id: "p2", admission_id: "admP", execution_generation: 5 }, ev));
  emit({ type: "message.start", seq: 1, payload: { turn_id: "tp" } });
  emit({ type: "message.delta", seq: 2, payload: { text: "сначала подумаю " } });
  await sleep(120);
  emit({ type: "message.interim", seq: 3, payload: { text: "сначала подумаю ", already_streamed: true } });
  emit({ type: "tool.start", seq: 4, payload: { tool_id: "k1", name: "terminal", context: "ls", args: {} } });
  await sleep(120);
  emit({ type: "tool.complete", seq: 5, payload: { tool_id: "k1", name: "terminal", is_error: false } });
  emit({ type: "message.delta", seq: 6, payload: { text: "теперь " } });
  await sleep(120);
  emit({ type: "message.delta", seq: 7, payload: { text: "ответ" } });
  await sleep(450);
  const bubble = () => [...doc.querySelectorAll("#log .msg.agent")].find(a => (a.textContent || "").includes("сначала подумаю"));
  const kids = () => bubble() ? [...bubble().children].map(c => c.className === "tools" ? "tools" : (c.className || "").includes("typing") ? "typing" : "txt") : [];
  /* новый режим: пока модель пишет, текст не выводится; закрытый сегмент (до tool.start) — показан */
  check(JSON.stringify(kids()) === JSON.stringify(["txt","tools","typing"]), "комментарий до чипа → чипы → «печатает» (недописанный второй текст скрыт)", kids());
  check(bubble().querySelectorAll(".chip").length === 1 && !!bubble().querySelector(".chip .tick"), "чип с ✓ между комментариями");
  check(bubble().children[0].textContent.includes("сначала подумаю"), "закрытый комментарий показан markdown");
  check(!doc.getElementById("log").textContent.includes("теперь ответ"), "недописанный текст после инструмента на экран не выведен");
  check(win.eval("String((S.runs.get('p2')||{}).pendText || '')") === "теперь ответ", "он копится в буфере хода",
    win.eval("String((S.runs.get('p2')||{}).pendText || '')"));
  check(!!bubble().querySelector(".typing"), "пока модель пишет — «печатает» виден");

  /* перечитка истории, пока ход идёт: первый шаг уже в базе (текст + k1) — сливается без дублей */
  const nowS = Date.now() / 1000;
  srv.addMsg("p2", { id: 10, role: "assistant", content: "сначала подумаю", timestamp: nowS - 1.5,
    tool_calls: [{ id: "k1", function: { name: "terminal", arguments: '{"command":"ls"}' } }] });
  srv.addMsg("p2", { id: 11, role: "tool", tool_call_id: "k1", tool_name: "terminal", content: '{"output":"ok"}', timestamp: nowS - 1.5 });
  await ev(dom, "loadSession('p2', {silent: true})");
  await sleep(400);
  check(JSON.stringify(kids()) === JSON.stringify(["txt","tools","typing"]), "после слияния дубля нет (те же части)", kids());
  check((doc.getElementById("log").textContent.match(/сначала подумаю/g) || []).length === 1, "«сначала подумаю» один раз");
  check(bubble().querySelectorAll(".chip").length === 1, "чип k1 не задублировался", bubble().querySelectorAll(".chip").length);
  check(bubble().children[0].textContent.includes("сначала подумаю"), "порядок сохранён после слияния");
  check(win.eval("String((S.runs.get('p2')||{}).pendText || '')") === "теперь ответ", "буфер с недописанным текстом не сброшен перечиткой");

  /* новый tool.start — граница сегмента: накопленный «теперь ответ» показывается и закрывается */
  emit({ type: "tool.start", seq: 9, payload: { tool_id: "k2", name: "terminal", context: "pwd", args: {} } });
  emit({ type: "tool.complete", seq: 10, payload: { tool_id: "k2", name: "terminal", is_error: false } });
  await sleep(120);
  check(JSON.stringify(kids()) === JSON.stringify(["txt","tools","txt","tools","typing"]), "закрытый текст «теперь ответ» появился перед вторым чипом, «печатает» в конце", kids());
  check(!!bubble().querySelector(".typing"), "между шагами (инструмент отработал, модель думает) — точки «печатает» есть");
  emit({ type: "message.delta", seq: 11, payload: { text: "ещё текст" } });
  await sleep(100);
  check(!!bubble().querySelector(".typing") && !doc.getElementById("log").textContent.includes("ещё текст"),
    "недописанный текст не выводится, «печатает» остаётся");

  emit({ type: "message.complete", seq: 12, payload: { text: "Финальный ответ", status: "complete" } });
  await sleep(350);
  check(doc.getElementById("log").textContent.includes("Финальный ответ"), "финальный текст в пузыре");
  check(!doc.getElementById("log").textContent.includes("ещё текст"), "недописанные дельты заменены финальным output");
  check(!bubble() || !bubble().querySelector(".typing"), "после финала точек нет");
  dom.window.close();
}

async function s24_chip_previews_and_final_no_dup() {
  console.log("\n24. чипы: краткое превью как в телеграме (cd-обёртка срезана); финал не двоится");
  const srv = makeServer();
  srv.addSession("p3", "Превью чипов", { source: "telegram" });
  srv.addMsg("p3", { id: 1, role: "user", content: "сделай", timestamp: 950 });
  srv.addMsg("p3", { id: 2, role: "assistant", content: "запускаю", timestamp: 951,
    tool_calls: [
      { id: "k1", function: { name: "terminal", arguments: JSON.stringify({ command: "cd /root/hermes-lite && node tests/run.mjs 2>&1 | tail -20" }) } },
      { id: "k2", function: { name: "terminal", arguments: JSON.stringify({ command: "cd /root/hermes-lite && git add -A && git commit -q -m 'x'" }) } },
    ] });
  srv.addMsg("p3", { id: 3, role: "tool", tool_call_id: "k1", tool_name: "terminal", content: '{"output":"ok"}', timestamp: 952 });
  srv.addMsg("p3", { id: 4, role: "tool", tool_call_id: "k2", tool_name: "terminal", content: '{"output":"ok"}', timestamp: 953 });
  srv.addMsg("p3", { id: 5, role: "assistant", content: "Готово, всё прошло.", timestamp: 954 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "p3", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(600);
  const pvs = [...doc.querySelectorAll("#log .chip .pv")].map(e => e.textContent);
  check(pvs[0] === "node tests/run.mjs", "у «cd … && node tests/run.mjs | tail» превью без cd и хвоста пайпа", pvs[0]);
  check(pvs[1] === "git add -A + 1 команда", "у двух команд — «git add -A + 1 команда»", pvs[1]);
  check(!pvs.some(x => x.includes("cd /root")), "нигде в чипах нет «cd /root/…»", pvs);

  /* живой ход: гейтвей не прислал context, но есть args — превью считаем сами тем же правилом */
  const emit = (ev) => gw.emit(Object.assign({ session_id: "p3", admission_id: "admQ", execution_generation: 5 }, ev));
  emit({ type: "message.start", seq: 1, payload: { turn_id: "tq" } });
  emit({ type: "tool.start", seq: 2, payload: { tool_id: "k9", name: "terminal", args: { command: "cd /srv/app && pytest -q" } } });
  await sleep(200);
  const livePv = [...doc.querySelectorAll("#log .msg.agent .chip .pv")].map(e => e.textContent);
  check(livePv.includes("pytest -q"), "в живом чипе без context превью по args: «pytest -q»", livePv);
  emit({ type: "tool.complete", seq: 3, payload: { tool_id: "k9", name: "terminal", is_error: false } });
  /* поток прислал финальный текст дельтами и message.complete с тем же текстом — НЕ двоится */
  emit({ type: "message.delta", seq: 4, payload: { text: "готово " } });
  await sleep(60);
  emit({ type: "message.delta", seq: 5, payload: { text: "целиком" } });
  await sleep(60);
  emit({ type: "message.complete", seq: 6, payload: { text: "готово целиком", status: "complete" } });
  await sleep(300);
  const bubble = [...doc.querySelectorAll("#log .msg.agent")].find(a => (a.textContent || "").includes("готово"));
  const nText = (String(bubble ? bubble.textContent : "").match(/готово целиком/g) || []).length;
  check(nText === 1, "ответ в живом пузыре ровно один раз (без дубля до перечитки)", nText);
  const txtParts = bubble ? [...bubble.children].filter(c => c.className !== "tools").length : 0;
  check(txtParts === 1, "одна текстовая часть с ответом", txtParts);
  dom.window.close();
}

async function s25_resume_adopt_single_turn_bubble() {
  console.log("\n25. ход идёт (resume running/pending): живой пузырь сразу, один пузырь на ход");
  const srv = makeServer();
  srv.addSession("r1", "Идёт ход", { source: "telegram" });
  srv.addMsg("r1", { id: 1, role: "user", content: "раньше", timestamp: 1000 });
  srv.addMsg("r1", { id: 2, role: "assistant", content: "старый ответ", timestamp: 1001 });
  srv.addMsg("r1", { id: 3, role: "user", content: "сейчас", timestamp: 1002 });
  srv.addMsg("r1", { id: 4, role: "assistant", content: "погнали", timestamp: 1003,
    tool_calls: [{ id: "k1", function: { name: "terminal", arguments: JSON.stringify({ command: "cd /x && pytest -q" }) } }] });
  srv.addMsg("r1", { id: 5, role: "tool", tool_call_id: "k1", tool_name: "terminal", content: '{"output":"ok"}', timestamp: 1004 });
  srv.addMsg("r1", { id: 6, role: "assistant", content: "ещё текст", timestamp: 1005,
    tool_calls: [{ id: "k2", function: { name: "terminal", arguments: JSON.stringify({ command: "cd /x && ls" }) } }] });
  srv.addMsg("r1", { id: 7, role: "tool", tool_call_id: "k2", tool_name: "terminal", content: '{"output":"ok"}', timestamp: 1006 });
  srv.resumeFor = (sid) => sid === "r1" ? { running: true,
    pending: [{ admission_id: "admR", status: "started", display_kind: null }], execution_generation: 5 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "r1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(800);
  const agents = [...doc.querySelectorAll("#log .msg.agent")];
  check(agents.length === 2, "два пузыря: старый ход (история) + идущий ход (живой)", agents.length);
  const oldB = agents[0], liveB = agents[1];
  check(oldB.textContent.includes("старый ответ") && oldB.querySelectorAll(".chip").length === 0, "старый ход как был");
  const lk = [...liveB.children].map(c => c.className === "tools" ? "tools" : (c.className.includes("typing") ? "typing" : "txt"));
  check(JSON.stringify(lk) === JSON.stringify(["txt","tools","txt","tools","typing"]), "живой пузырь: текст → чипы → текст → чипы → «печатает»", lk);
  check(liveB.textContent.includes("погнали") && liveB.textContent.includes("ещё текст"), "записанные шаги хода внутри живого пузыря");
  const pv = liveB.querySelector(".chip .pv");
  check(pv && pv.textContent === "pytest -q", "чип шага с превью", pv && pv.textContent);
  check(win.eval("S.runs.has('r1')") === true, "живой прогон заведён без единого события (по resume)");
  check(win.eval("S.runs.get('r1').runId") === "admR", "admission взят из pending");
  gw.emit({ session_id: "r1", admission_id: "admR", execution_generation: 5, seq: 1, type: "message.start", payload: {} });
  gw.emit({ session_id: "r1", admission_id: "admR", execution_generation: 5, seq: 2, type: "message.delta", payload: { text: "продолжаю" } });
  await sleep(200);
  check(!liveB.textContent.includes("продолжаю") && !!liveB.querySelector(".typing")
    && win.eval("String((S.runs.get('r1')||{}).pendText || '')") === "продолжаю",
    "недописанная дельта скрыта и копится в буфере, «печатает» остаётся");
  dom.window.close();
}

async function s26_switch_cache_and_live_reattach() {
  console.log("\n26. переключение чатов: кэш ленты и живой пузырь возвращаются сразу, без пустого экрана");
  const srv = makeServer();
  srv.addSession("r1", "Идёт ход", { source: "telegram" });
  srv.addMsg("r1", { id: 1, role: "user", content: "сейчас", timestamp: 1002 });
  srv.addMsg("r1", { id: 2, role: "assistant", content: "погнали", timestamp: 1003,
    tool_calls: [{ id: "k1", function: { name: "terminal", arguments: JSON.stringify({ command: "cd /x && pytest -q" }) } }] });
  srv.addMsg("r1", { id: 3, role: "tool", tool_call_id: "k1", tool_name: "terminal", content: '{"output":"ok"}', timestamp: 1004 });
  srv.addSession("r2", "Другой чат", { source: "telegram" });
  srv.addMsg("r2", { id: 1, role: "user", content: "привет", timestamp: 2000 });
  srv.addMsg("r2", { id: 2, role: "assistant", content: "другой ответ", timestamp: 2001 });
  srv.resumeFor = (sid) => sid === "r1" ? { running: true,
    pending: [{ admission_id: "admR", status: "started", display_kind: null }], execution_generation: 5 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "r1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(800);
  check(doc.querySelectorAll("#log .msg.agent").length === 1 && !!doc.querySelector("#log .msg.agent .typing"),
    "r1: один живой пузырь с «печатает»");
  const P = win.eval("loadSession('r2')");
  await sleep(600);
  check(doc.getElementById("log").textContent.includes("другой ответ"), "перешли в r2");
  check(win.eval("S.runs.has('r1')") === true, "r1 остался живым прогоном в фоне (detached)");
  const orig = srv.fetch;
  srv.fetch = async (url, opts) => { if (String(url).includes("/messages")) await sleep(400); return orig(url, opts); };
  win.eval("loadSession('r1')");
  await sleep(40);
  check(doc.getElementById("log").textContent.includes("погнали"), "кэш ленты r1 отрисован сразу, до ответа сети");
  check(!!doc.querySelector("#log .msg.agent .typing"), "живой пузырь (точки «печатает») вернулся сразу");
  await sleep(700);
  const txt = doc.getElementById("log").textContent;
  check(txt.includes("погнали") && txt.includes("сейчас"), "после свежей истории шаги на месте");
  check(doc.querySelectorAll("#log .msg.agent").length === 1, "идущий ход — ровно один пузырь (без дублей)", doc.querySelectorAll("#log .msg.agent").length);
  check(!!doc.querySelector("#log .msg.agent .typing"), "«печатает» на месте и после перечитки");
  dom.window.close();
}

async function s27_wake_and_click_same_session_no_flicker() {
  console.log("\n27. сворачивание/возврат и клик по текущей сессии — без перерисовки ленты");
  const srv = makeServer();
  srv.addSession("r1", "Идёт ход", { source: "telegram" });
  srv.addMsg("r1", { id: 1, role: "user", content: "раньше", timestamp: 1000 });
  srv.addMsg("r1", { id: 2, role: "assistant", content: "старый ответ", timestamp: 1001 });
  srv.addMsg("r1", { id: 3, role: "user", content: "сейчас", timestamp: 1002 });
  srv.addMsg("r1", { id: 4, role: "assistant", content: "погнали", timestamp: 1003,
    tool_calls: [{ id: "k1", function: { name: "terminal", arguments: JSON.stringify({ command: "pytest -q" }) } }] });
  srv.addMsg("r1", { id: 5, role: "tool", tool_call_id: "k1", tool_name: "terminal", content: '{"output":"ok"}', timestamp: 1004 });
  srv.resumeFor = (sid) => sid === "r1" ? { running: true,
    pending: [{ admission_id: "admR", status: "started", display_kind: null }], execution_generation: 5 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "r1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(800);
  const logEl = doc.getElementById("log");
  const histB = [...logEl.querySelectorAll(".msg.agent")].find(a => a.textContent.includes("старый ответ"));
  check(!!histB, "старая история на месте");
  histB.dataset.keep = "1";
  srv.addMsg("r1", { id: 6, role: "assistant", content: "", timestamp: 1006,
    tool_calls: [{ id: "k2", function: { name: "terminal", arguments: JSON.stringify({ command: "echo hi" }) } }] });
  srv.addMsg("r1", { id: 7, role: "tool", tool_call_id: "k2", tool_name: "terminal", content: '{"output":"hi"}', timestamp: 1007 });
  win.eval("loadSession('r1', {silent: true})");
  await sleep(350);
  check(histB.isConnected && histB.dataset.keep === "1", "история не перерисована (тот же DOM-узел) — нет моргания");
  check(logEl.querySelectorAll(".msg.agent").length === 2, "пузырей по-прежнему 2", logEl.querySelectorAll(".msg.agent").length);
  const chipsNow = [...logEl.querySelectorAll(".msg.agent .chip .pv")].map(e => e.textContent);
  check(chipsNow.includes("echo hi") && chipsNow.includes("pytest -q"), "новый шаг k2 досыпан в живой пузырь", chipsNow);
  check(!!logEl.querySelector(".msg.agent .typing"), "«печатает» в живом пузыре есть");

  win.eval("renderSessions([{id:'r1', title:'Идёт ход', last_active: 2000, message_count: 7}])");
  const rq1 = srv.requests.length;
  win.eval("document.querySelector('#sessions .srow.cur .meta').dispatchEvent(new MouseEvent('click', {bubbles:true}))");
  await sleep(350);
  check(histB.isConnected && histB.dataset.keep === "1", "клик по текущей сессии не перерисовал ленту");
  check(!srv.requests.slice(rq1).some(x => x.path.includes("/messages")), "и не дёрнул /messages", srv.requests.slice(rq1).map(x => x.path));
  dom.window.close();
}

async function s28_typing_in_tool_only_chain() {
  console.log("\n28. цепочка инструментов без текста: «печатает» не пропадает");
  const srv = makeServer();
  srv.addSession("t1", "Чипы без текста", { source: "telegram" });
  srv.addMsg("t1", { id: 1, role: "user", content: "го", timestamp: 1000 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "t1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  const emit = (ev) => gw.emit(Object.assign({ session_id: "t1", admission_id: "admT", execution_generation: 3 }, ev));
  emit({ type: "message.start", seq: 1, payload: {} });
  emit({ type: "tool.start", seq: 2, payload: { tool_id: "kk1", name: "terminal", context: "ls", args: {} } });
  await sleep(150);
  const live = () => [...doc.querySelectorAll("#log .msg.agent")].find(a => a.textContent.includes("ls")) || doc.querySelector("#log .msg.agent:last-child");
  check(!!live() && !!live().querySelector(".typing"), "первый инструмент, текста не было — «печатает» есть");
  emit({ type: "tool.complete", seq: 3, payload: { tool_id: "kk1", name: "terminal", is_error: false } });
  emit({ type: "tool.start", seq: 4, payload: { tool_id: "kk2", name: "terminal", context: "pwd", args: {} } });
  await sleep(150);
  check(!!live() && !!live().querySelector(".typing"), "второй инструмент подряд — «печатает» не пропал");
  emit({ type: "message.delta", seq: 5, payload: { text: "думаю" } });
  await sleep(150);
  check(!!live() && !!live().querySelector(".typing") && !live().textContent.includes("думаю"),
    "недописанный текст скрыт, «печатает» остаётся");
  check(win.eval("String((S.runs.get('t1')||{}).pendText || '')") === "думаю", "текст копится в буфере хода");
  emit({ type: "message.complete", seq: 6, payload: { text: "готово", status: "complete" } });
  await sleep(200);
  check(!doc.querySelector("#log .typing"), "финал — точек нет");
  check(doc.getElementById("log").textContent.includes("готово") && !doc.getElementById("log").textContent.includes("думаю"),
    "финал показан, недописанный буфер заменён output");
  dom.window.close();
}

async function s29_final_persisted_while_live_no_duplicate() {
  console.log("\n29. финал записался в базу до message.complete — без дубля пузыря и текста");
  const srv = makeServer();
  srv.addSession("r1", "Идёт ход", { source: "telegram" });
  srv.addMsg("r1", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("r1", { id: 2, role: "assistant", content: "погнали", timestamp: 1001,
    tool_calls: [{ id: "k1", function: { name: "terminal", arguments: JSON.stringify({ command: "pytest -q" }) } }] });
  srv.addMsg("r1", { id: 3, role: "tool", tool_call_id: "k1", tool_name: "terminal", content: '{"output":"ok"}', timestamp: 1002 });
  srv.resumeFor = (sid) => sid === "r1" ? { running: true,
    pending: [{ admission_id: "admR", status: "started", display_kind: null }], execution_generation: 5 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "r1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(800);
  check(doc.querySelectorAll("#log .msg.agent").length === 1, "старт: один живой пузырь");
  /* финальный ответ успел лечь в базу, но событие message.complete ещё не дошло;
     тихая перечитка не должна нарисовать историю хода отдельным пузырём */
  srv.addMsg("r1", { id: 4, role: "assistant", content: "Финальный ответ", timestamp: Date.now() / 1000 });
  win.eval("loadSession('r1', {silent: true})");
  await sleep(400);
  let ags = [...doc.querySelectorAll("#log .msg.agent")];
  check(ags.length === 1, "после тихой перечитки всё ещё один пузырь (не история+лайв)", ags.length);
  check((doc.getElementById("log").textContent.match(/Финальный ответ/g) || []).length === 1,
    "финальный текст в ленте один раз", (doc.getElementById("log").textContent.match(/Финальный ответ/g) || []).length);
  gw.emit({ session_id: "r1", admission_id: "admR", execution_generation: 5, seq: 1,
    type: "message.complete", payload: { text: "Финальный ответ", status: "complete" } });
  await sleep(1600);
  ags = [...doc.querySelectorAll("#log .msg.agent")];
  check(ags.length === 1, "после финала и перечитки — один пузырь", ags.length);
  check((doc.getElementById("log").textContent.match(/Финальный ответ/g) || []).length === 1,
    "текст финала не задвоился", (doc.getElementById("log").textContent.match(/Финальный ответ/g) || []).length);
  check(!!ags[0].querySelector(".chip") && ags[0].textContent.includes("погнали"), "чипы и текст хода в том же пузыре");
  dom.window.close();
}

async function s31_sort_by_last_user_message() {
  console.log("\n31. сортировка списка по времени последнего USER-сообщения (/user-times), а не по активности агента");
  const srv = makeServer();
  srv.addSession("u1", "Старое моё", { last_active: 9000, source: "telegram" });
  srv.addSession("u2", "Свежее моё", { last_active: 4000, source: "telegram" });
  srv.addMsg("u1", { id: 1, role: "user", content: "раз", timestamp: 100 });
  srv.addMsg("u2", { id: 2, role: "user", content: "два", timestamp: 5000 });
  srv.userTimes = { u1: 100, u2: 5000 };
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "u1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(500);
  await win.eval("loadSessionList()");
  await sleep(300);
  const order = () => [...doc.querySelectorAll("#sessions .srow")].map(r => r.dataset.sid);
  check(order()[0] === "u2", "сверху та, где моё последнее сообщение свежее (хотя last_active у u1 больше)", order());
  check(srv.requests.some(x => x.path === "/user-times"), "/user-times спросили у своей статики");
  srv.sessions.find(x => x.id === "u1").last_active = 20000;
  srv.sessions.find(x => x.id === "u2").last_active = 4000;
  await win.eval("loadSessionList()");
  await sleep(300);
  check(order()[0] === "u2", "активность ассистента (last_active) не переставляет строки", order());
  srv.userTimes = { u1: 20000, u2: 5000 };
  await win.eval("loadSessionList()");
  await sleep(300);
  check(order()[0] === "u1", "новое МОЁ сообщение (с другого устройства) подняло u1 наверх", order());
  dom.window.close();
}

async function s32_drafts_per_session_and_switch_no_rerender() {
  console.log("\n32. черновик закреплён за сессией; возврат в чат — один рендер из кэша, без анимации/второй перерисовки");
  const srv = makeServer();
  srv.addSession("qa", "Чат A");
  srv.addMsg("qa", { id: 1, role: "user", content: "вопрос A", timestamp: 1000 });
  srv.addMsg("qa", { id: 2, role: "assistant", content: "ответ A", timestamp: 1001 });
  srv.addSession("qb", "Чат B");
  srv.addMsg("qb", { id: 3, role: "user", content: "вопрос B", timestamp: 1500 });
  srv.addMsg("qb", { id: 4, role: "assistant", content: "ответ B", timestamp: 1501 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "qa", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(700);
  const inp = doc.getElementById("input");
  inp.textContent = "черновик для A";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  await sleep(450);   /* дебаунс сохранения черновика */
  await win.eval("loadSession('qb')");
  await sleep(400);
  check(!doc.getElementById("log").textContent.includes("ответ A") && doc.getElementById("log").textContent.includes("ответ B"), "переключились в B");
  check((inp.innerText || inp.textContent || "").trim() === "", "в B поле пустое (черновик A не уехал)", (inp.innerText || "").slice(0, 20));
  /* возврат в A: считаем вызовы renderHistory и флаг анимации */
  win.eval("window.__rh=[]; window.__origRH = renderHistory; renderHistory = function(m,a,mo){ window.__rh.push(!!a); return window.__origRH(m,a,mo); };");
  await win.eval("loadSession('qa')");
  await sleep(500);
  check((inp.innerText || inp.textContent || "").trim() === "черновик для A", "вернулись в A — черновик вернулся", (inp.innerText || "").slice(0, 30));
  check(!!doc.getElementById("log").textContent.includes("ответ A"), "лента A на месте");
  const rh = win.eval("JSON.stringify(window.__rh)");
  check(rh === "[false]", "возврат в A: ровно один рендер (из кэша) и без анимации (не моргает)", rh);
  check(html.includes("animation:pop .22s cubic-bezier(.2,.9,.3,1)") && !html.includes(".msg.nopop"),
    "анимация появления пузырей (pop) сохранена — мы её не выключаем");
  dom.window.close();
}

async function s33_streaming_trim_and_wheel_unstick() {
  console.log("\n33. живой markdown-стрим: разметка видна сразу, новые слова/элементы проявляются плавно, старые узлы не пересоздаются; wheel снимает прилипание");
  const srv = makeServer();
  srv.addSession("w1", "Чат W");
  srv.addMsg("w1", { id: 1, role: "user", content: "го", timestamp: 1000 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "w1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(500);
  const res = win.eval(`(() => {
    const el = document.createElement("div"); document.body.appendChild(el);
    paintText(el, "**привет**\\nмир", false);
    const streamHtml = el.innerHTML;
    const strong1 = el.querySelector("strong");
    const p1 = el.querySelector("p");
    const streamed = el.textContent;
    /* следующая дельта (короткий ответ) — сразу, без ожидания 400 мс; старые узлы живы */
    paintText(el, "**привет**\\nмир, ещё", false);
    const streamed2 = el.textContent;
    const sameStrong = el.querySelector("strong") === strong1;
    const sameP = el.querySelector("p") === p1;
    const newSpan = !!el.querySelector(".md-new");
    /* недописанная разметка: **жир -> **жирный**, сильный тег появляется по мере созревания */
    const el2 = document.createElement("div"); document.body.appendChild(el2);
    paintText(el2, "**жир", false);
    const rawBefore = el2.textContent;
    paintText(el2, "**жирный**", false);
    const strong2 = el2.querySelector("strong");
    const grewAnim = !!(strong2 && strong2.classList.contains("md-in"));
    paintText(el, "**привет**\\nмир, ещё", true);
    const finalHasStrong = !!el.querySelector("strong");
    const finalSameP = el.querySelector("p") === p1;
    const finalSameStrong = el.querySelector("strong") === strong1;
    const finalClass = el.classList.contains("streaming");
    const finalText = el.textContent;
    el.remove(); el2.remove();
    /* wheel вверх во время стрима: прилипание снимается, автопрокрутка молчит */
    S.stick = true;
    const w = new WheelEvent("wheel", { deltaY: -120, bubbles: true });
    log.dispatchEvent(w);
    const stickAfterWheel = S.stick;
    const touchingAfterWheel = touching;
    return JSON.stringify({ streamed, streamed2, streamHtml, strong1: !!strong1, sameStrong, sameP,
      newSpan, rawBefore, strong2: !!strong2, grewAnim, finalHasStrong, finalSameP, finalSameStrong,
      finalClass, finalText, stickAfterWheel, touchingAfterWheel });
  })()`);
  const o = JSON.parse(res);
  check(o.strong1 === true && o.streamHtml.includes("<strong>"),
    "markdown (жирный) уже отрисован во время стрима", o.streamHtml);
  check(o.streamed.startsWith("привет") && o.streamed.includes("мир"),
    "в стриме без ведущих пустых строк", o.streamed);
  check(o.streamed2.includes("ещё") && o.newSpan === true,
    "следующая дельта видна сразу и её новый текст обёрнут в .md-new для плавного появления", o.streamed2);
  check(o.sameStrong === true && o.sameP === true,
    "старые markdown-узлы переиспользованы (не пересоздаются на каждом кадре)");
  check(!o.rawBefore.includes("жирный") && o.strong2 === true && o.grewAnim === true,
    "недописанный **жир** -> при созревании появляется <strong> с анимацией md-in", o);
  check(o.finalHasStrong === true && o.finalSameP === true && o.finalSameStrong === true && o.finalClass === false,
    "на финише markdown не перерисовывается заново (те же узлы, класс streaming снят)", o);
  check(!o.finalText.includes("\\n") && o.finalText.includes("ещё"), "финальный текст без дублей", o.finalText);
  check(o.stickAfterWheel === false, "wheel вверх снимает прилипание к низу (Mac-скролл не прибивает)", o.stickAfterWheel);
  check(o.touchingAfterWheel === true, "пока крутится колесо, follow() молчит", o.touchingAfterWheel);
  dom.window.close();
}

async function s34_cache_prefetch_after_background_finish() {
  console.log("\n34. чат с зелёной точкой: кэш обновлён в фоне — клик показывает свежее без старого+моргания");
  const srv = makeServer();
  srv.addSession("ca", "Чат A", { source: "telegram" });
  srv.addMsg("ca", { id: 1, role: "user", content: "вопрос A", timestamp: 1000 });
  srv.addMsg("ca", { id: 2, role: "assistant", content: "ответ A", timestamp: 1001 });
  srv.addSession("cb", "Чат B", { source: "telegram" });
  srv.addMsg("cb", { id: 1, role: "user", content: "вопрос B", timestamp: 1100 });
  srv.addMsg("cb", { id: 2, role: "assistant", content: "старое в B", timestamp: 1101 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "ca", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  await win.eval("loadSession('cb')");
  await sleep(500);
  check(doc.getElementById("log").textContent.includes("старое в B"), "B открыт и закэширован со старым ответом");
  await win.eval("loadSession('ca')");
  await sleep(500);
  srv.addMsg("cb", { id: 3, role: "assistant", content: "новое в B", timestamp: 1300 });
  gw.emit({ type: "sessions.changed", session_id: null, payload: { changes: [{ session_ids: ["cb"] }] } });
  await sleep(700);
  win.eval("window.__rh=[]; window.__origRH = renderHistory; renderHistory = function(m,a,mo){ window.__rh.push(!!a); return window.__origRH(m,a,mo); };");
  const p = win.eval("loadSession('cb')");
  await sleep(30);
  check(doc.getElementById("log").textContent.includes("новое в B"), "клик по B: свежее сообщение уже на экране (из обновлённого кэша)");
  await p; await sleep(300);
  const txt = doc.getElementById("log").textContent;
  check(txt.includes("новое в B") && txt.includes("вопрос B"), "B показан со свежим ответом");
  const rh = win.eval("JSON.stringify(window.__rh)");
  check(rh === "[false]", "ровно один рендер из кэша, свежий ответ не вызвал вторую перерисовку", rh);
  dom.window.close();
}

async function s35_reopen_same_chat_no_wipe_or_rerender() {
  console.log("\n35. повторный loadSession уже открытого чата (склейка с фоновым обновлением) — лента не мигает");
  const srv = makeServer();
  srv.addSession("da", "Чат A", { source: "telegram" });
  srv.addMsg("da", { id: 1, role: "user", content: "вопрос A", timestamp: 1000 });
  srv.addMsg("da", { id: 2, role: "assistant", content: "ответ A", timestamp: 1001 });
  srv.addSession("db", "Чат B", { source: "telegram" });
  srv.addMsg("db", { id: 1, role: "user", content: "вопрос B", timestamp: 1100 });
  srv.addMsg("db", { id: 2, role: "assistant", content: "ответ B", timestamp: 1101 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "da", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  await win.eval("loadSession('db')"); await sleep(450);
  await win.eval("loadSession('da')"); await sleep(450);
  srv.addMsg("db", { id: 3, role: "assistant", content: "новое в B", timestamp: 1300 });
  gw.emit({ type: "sessions.changed", session_id: null, payload: { changes: [{ session_ids: ["db"] }] } });
  await sleep(700);
  /* клик, совпавший с фоновым silent-обновлением: loadSession вызывается дважды, второй
     попадает в loadAgain и перезапускает загрузку уже после первого открытия */
  const done = win.eval(`(() => {
    window.__rh = [];
    window.__origRH = renderHistory;
    renderHistory = function(m, a, mo){ window.__rh.push(!!a); return window.__origRH(m, a, mo); };
    const p1 = loadSession('db');
    const p2 = loadSession('db');
    window.__firstMsg = document.querySelector('#log .msg');
    return p1.then(() => p2);
  })()`);
  await done; await sleep(600);
  const txt = doc.getElementById("log").textContent;
  check(txt.includes("новое в B"), "чат открыт со свежим сообщением");
  const same = win.eval("document.querySelector('#log .msg') === window.__firstMsg");
  check(same === true, "лента не сметалась и не перерисовывалась повторно (тот же DOM-узел)");
  const rh = win.eval("JSON.stringify(window.__rh)");
  check(rh === "[false]", "ровно один рендер (из кэша при открытии), повторный loadSession ничего не перерисовал", rh);
  dom.window.close();
}

async function s37_catchup_missed_events_and_typing() {
  console.log("\n37. вернулись в идущий чат: пропущенные события догоняются, «печатает» на месте");
  const srv = makeServer();
  srv.addSession("rb", "Идёт ход", { source: "telegram" });
  srv.addMsg("rb", { id: 1, role: "user", content: "сейчас", timestamp: 1002 });
  srv.addSession("ra", "Другой", { source: "telegram" });
  srv.addMsg("ra", { id: 1, role: "user", content: "привет", timestamp: 2000 });
  srv.addMsg("ra", { id: 2, role: "assistant", content: "другой ответ", timestamp: 2001 });
  srv.resumeFor = (sid) => sid === "rb" ? { running: true,
    pending: [{ admission_id: "admR", status: "started", display_kind: null }], execution_generation: 5 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "rb", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(600);
  check(!!doc.querySelector("#log .msg.agent .typing"), "в идущем чате «печатает» есть сразу");
  gw.emit({ session_id: "rb", admission_id: "admR", execution_generation: 5, seq: 1, type: "message.delta", payload: { text: "част" } });
  await sleep(200);
  check(!doc.getElementById("log").textContent.includes("част") && !!doc.querySelector("#log .msg.agent .typing"),
    "недописанный текст скрыт, «печатает» виден");
  await win.eval("loadSession('ra')"); await sleep(400);
  gw.sinceFor = (params) => {
    if (params.session_id !== "rb" || params.last_seen >= 2) return { events: [] };
    return { events: [
      { session_id: "rb", admission_id: "admR", execution_generation: 5, seq: 2, type: "message.delta", payload: { text: "ь готова" } },
      { session_id: "rb", admission_id: "admR", execution_generation: 5, seq: 3, type: "message.delta", payload: { text: null } },
    ] };
  };
  await win.eval("loadSession('rb')"); await sleep(700);
  const txt = doc.getElementById("log").textContent;
  check(txt.includes("часть готова"), "пропущенная дельта догнана после возврата", txt.slice(-60));
  check(!txt.includes("частчаст"), "текст не удвоился");
  check(!!doc.querySelector("#log .msg.agent .typing"), "«печатает» появился сразу по возврату (а не через следующее событие)");
  dom.window.close();
}

async function s38_wsync_closes_stale_open_text_and_typing() {
  console.log("\n38. чат вернулся, шаг уже записан в базу (чипы есть) — открытая текстовая часть закрывается, «печатает» виден");
  const srv = makeServer();
  srv.addSession("rc", "Идёт ход C", { source: "telegram" });
  srv.addMsg("rc", { id: 1, role: "user", content: "сейчас", timestamp: 1002 });
  srv.addSession("rd", "Другой D", { source: "telegram" });
  srv.addMsg("rd", { id: 1, role: "user", content: "привет", timestamp: 2000 });
  srv.addMsg("rd", { id: 2, role: "assistant", content: "другой ответ D", timestamp: 2001 });
  srv.resumeFor = (sid) => sid === "rc" ? { running: true,
    pending: [{ admission_id: "admC", status: "started", display_kind: null }], execution_generation: 5 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "rc", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(600);
  gw.emit({ session_id: "rc", admission_id: "admC", execution_generation: 5, seq: 1, type: "message.delta", payload: { text: "част" } });
  await sleep(200);
  await win.eval("loadSession('rd')"); await sleep(400);
  /* пока чат был не на экране, события не дошли, но шаг уже записан в базу (текст + тулкол) */
  srv.addMsg("rc", { id: 3, role: "assistant", content: "част", timestamp: 1003,
    tool_calls: [{ id: "k2", function: { name: "terminal", arguments: JSON.stringify({ command: "cd /x && ls -la" }) } }] });
  srv.addMsg("rc", { id: 4, role: "tool", tool_call_id: "k2", tool_name: "terminal", content: "ok", timestamp: 1004 });
  gw.sinceFor = () => ({ events: [] });
  await win.eval("loadSession('rc')"); await sleep(700);
  const live = [...doc.querySelectorAll("#log .msg.agent")].pop();
  check(!!live && live.querySelectorAll(".chip").length === 1, "чип записанного шага в живом пузыре");
  check(!!live.querySelector(".typing"), "«печатает» виден сразу (открытая часть закрыта, не висит без индикатора)");
  const parts = [...live.children].map(c => c.className.includes("typing") ? "typing" : (c.className === "tools" ? "tools" : "txt"));
  check(parts[parts.length - 1] === "typing", "точки в конце пузыря", parts);
  check((live.textContent.match(/част/g) || []).length === 1, "текст шага не размножился");
  dom.window.close();
}

function rhSpyBeforeParse(gw, outKey) {
  return (window) => {
    gw.install(window);
    const iv = setInterval(() => {
      if (typeof window.renderHistory === "function" && !window.__rhWrapped) {
        window.__rhWrapped = true;
        window[outKey || "__rh"] = [];
        const orig = window.renderHistory;
        window.renderHistory = function (m, a, mo) {
          (window[outKey || "__rh"]).push({ a: !!a, n: (m || []).length });
          return orig(m, a, mo);
        };
        clearInterval(iv);
      }
    }, 2);
  };
}

async function s39_boot_running_one_paint_with_typing() {
  console.log("\n39. открытие страницы на идущем чате: один рендер, «печатает» с первого кадра, без второго моргания");
  const srv = makeServer();
  srv.addSession("bootrun", "Идёт ход", { source: "telegram" });
  srv.addMsg("bootrun", { id: 1, role: "user", content: "прошлый", timestamp: 900 });
  srv.addMsg("bootrun", { id: 2, role: "assistant", content: "прошлый ответ", timestamp: 901 });
  srv.addMsg("bootrun", { id: 3, role: "user", content: "сейчас", timestamp: 1002 });
  srv.addMsg("bootrun", { id: 4, role: "assistant", content: "думаю", timestamp: 1003,
    tool_calls: [{ id: "k1", function: { name: "terminal", arguments: JSON.stringify({ command: "cd /x && sleep 30" }) } }] });
  srv.resumeFor = (sid) => sid === "bootrun" ? { running: true,
    pending: [{ admission_id: "admBoot", status: "started", display_kind: null }], execution_generation: 5 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "bootrun", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: rhSpyBeforeParse(gw) });
  const win = W(dom), doc = win.document;
  await sleep(600);
  const rh = win.eval("JSON.stringify(window.__rh || [])");
  check(JSON.parse(rh).length === 1, "за весь старт — ровно один рендер истории (resume дождались до первого кадра)", rh);
  check(win.eval("document.querySelectorAll('#log .msg.agent .typing').length") === 1,
    "«печатает» есть сразу в первом кадре (не появляется через секунду-две)");
  check(win.eval("(() => { const live = [...document.querySelectorAll('#log .msg.agent')].pop(); return JSON.stringify([...live.children].map(c => c.className.includes('typing') ? 'dots' : c.className === 'tools' ? 'tools' : 'txt')); })()") === '["txt","tools","dots"]',
    "живой пузырь сразу с частями: текст → чипы → «печатает»");
  const first = win.eval("window.__keep = document.querySelector('#log .msg.user'); 1");
  await sleep(900);
  check(win.eval("JSON.stringify(window.__rh || [])") === rh, "через секунду после старта второго рендера нет (не моргает)");
  check(win.eval("document.querySelector('#log .msg.user') === window.__keep") === true, "DOM истории не пересоздавался");
  dom.window.close();
}

async function s40_busy_cached_stale_skipped_one_paint() {
  console.log("\n40. клик по чату «в работе» (стартовал с другого устройства) при старом кэше: кэш не показываем — один рендер с живым пузырём и «печатает»");
  const srv = makeServer();
  srv.addSession("be", "Другой", { source: "telegram" });
  srv.addMsg("be", { id: 1, role: "user", content: "привет", timestamp: 2000 });
  srv.addMsg("be", { id: 2, role: "assistant", content: "ответ E", timestamp: 2001 });
  srv.addSession("bj", "В работе", { source: "telegram" });
  srv.addMsg("bj", { id: 1, role: "user", content: "старый вопрос", timestamp: 1000 });
  srv.addMsg("bj", { id: 2, role: "assistant", content: "старый ответ", timestamp: 1001 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "be", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: rhSpyBeforeParse(gw) });
  const win = W(dom), doc = win.document;
  await win.eval("loadSession('bj')"); await sleep(400);
  check(doc.getElementById("log").textContent.includes("старый ответ"), "bj открыт и сохранён в кэше (старое)");
  await win.eval("loadSession('be')"); await sleep(300);
  /* с другого устройства в bj начат ход: в базе новый user, resume говорит running */
  srv.addMsg("bj", { id: 3, role: "user", content: "новый вопрос с телефона", timestamp: 3000 });
  srv.addMsg("bj", { id: 4, role: "assistant", content: "погнали", timestamp: 3001,
    tool_calls: [{ id: "kk", function: { name: "terminal", arguments: JSON.stringify({ command: "cd /x && sleep 20" }) } }] });
  srv.resumeFor = (sid) => sid === "bj" ? { running: true,
    pending: [{ admission_id: "admJ", status: "started", display_kind: null }], execution_generation: 5 } : {};
  win.eval("S.busy.add('bj'); window.__rh = [];");
  await win.eval("loadSession('bj')"); await sleep(500);
  const rh = JSON.parse(win.eval("JSON.stringify(window.__rh || [])"));
  check(rh.length === 1, "ровно один рендер: устаревший кэш не показали, сразу свежее с живым пузырём", JSON.stringify(rh));
  const txt = doc.getElementById("log").textContent;
  check(txt.includes("новый вопрос с телефона"), "новое сообщение пользователя на месте");
  check(win.eval("document.querySelectorAll('#log .msg.agent .typing').length") === 1, "«печатает» виден сразу");
  check(win.eval("S.runs.has('bj')") === true, "живой прогон подхвачен по resume");
  dom.window.close();
}

async function s41_title_switches_immediately() {
  console.log("\n41. смена сессии: название в шапке меняется сразу (из списка), не ждёт /api/sessions/{id}");
  const srv = makeServer();
  srv.addSession("tta", "Первый чат", { source: "telegram" });
  srv.addMsg("tta", { id: 1, role: "user", content: "раз", timestamp: 1000 });
  srv.addMsg("tta", { id: 2, role: "assistant", content: "ответ раз", timestamp: 1001 });
  srv.addSession("ttb", "Второй чат", { source: "telegram" });
  srv.addMsg("ttb", { id: 1, role: "user", content: "два", timestamp: 1100 });
  srv.addMsg("ttb", { id: 2, role: "assistant", content: "ответ два", timestamp: 1101 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "tta", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(900);
  check(doc.getElementById("h-title").textContent === "Первый чат", "в шапке первый чат", doc.getElementById("h-title").textContent);
  const orig = srv.fetch;
  srv.fetch = async (url, opts) => {
    const u = String(url || "");
    if (u.includes("/api/sessions/ttb") && !u.includes("/messages")) await sleep(500);
    return orig(url, opts);
  };
  const p = win.eval("loadSession('ttb')");
  await sleep(30);
  check(doc.getElementById("h-title").textContent === "Второй чат",
    "шапка сменилась сразу из списка (мета ещё грузится 500 мс)", doc.getElementById("h-title").textContent);
  await p; await sleep(150);
  check(doc.getElementById("h-title").textContent === "Второй чат", "после загрузки — тот же заголовок");
  check(doc.getElementById("log").textContent.includes("ответ два"), "история второго чата на месте");
  /* возврат обратно тоже сразу */
  srv.fetch = async (url, opts) => {
    const u = String(url || "");
    if (u.includes("/api/sessions/tta") && !u.includes("/messages")) await sleep(500);
    return orig(url, opts);
  };
  const p2 = win.eval("loadSession('tta')");
  await sleep(30);
  check(doc.getElementById("h-title").textContent === "Первый чат", "обратно — заголовок тоже сразу", doc.getElementById("h-title").textContent);
  await p2;
  dom.window.close();
}

async function s42_new_chat_opens_instantly() {
  console.log("\n42. новый чат: окно открывается сразу и НЕ создаёт сессию; сессия появляется только при первой отправке");
  const srv = makeServer();
  srv.addSession("oldchat", "Старый чат", { source: "telegram" });
  srv.addMsg("oldchat", { id: 1, role: "user", content: "старый вопрос", timestamp: 1000 });
  srv.addMsg("oldchat", { id: 2, role: "assistant", content: "старый ответ", timestamp: 1001 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "oldchat", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(900);
  check(doc.getElementById("h-title").textContent === "Старый чат", "открыт старый чат");
  gw.createDelay = 600;
  win.eval("window.__np = newSession(); 1");
  await sleep(80);
  check(doc.getElementById("h-title").textContent === "Новый чат", "шапка «Новый чат» сразу", doc.getElementById("h-title").textContent);
  check(doc.getElementById("log").children.length === 0, "лента очищена — новое окно чата открыто сразу");
  check(win.eval("S.sessionId") === "", "id ещё не создан");
  check(win.localStorage.getItem("hl_session") === null, "старый id не висит в localStorage");
  check(gw.sent.filter(m => m.method === "session.create").length === 0,
    "просто нажали «Новый чат» и не отправили → сессия на сервере НЕ создана", gw.sent.map(m => m.method));
  const draftRow = doc.querySelector('#sessions .srow[data-sid="__new__"]');
  check(!!draftRow && (draftRow.textContent || "").includes("Новый чат") && draftRow.classList.contains("cur"),
    "черновая строка «Новый чат» уже в списке и подсвечена (сессия при этом не создана)");
  /* человек печатает и жмёт отправить: сессия создаётся только сейчас, сообщение видно сразу */
  const inp = doc.getElementById("input");
  inp.textContent = "привет";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  await sleep(40);
  doc.getElementById("send").click();
  await sleep(80);
  check(gw.sent.filter(m => m.method === "session.create").length === 1, "session.create ушёл только по первой отправке");
  check((doc.getElementById("log").textContent.match(/привет/g) || []).length === 1,
    "сообщение показано в ленте сразу, не дожидаясь ответа создания", doc.getElementById("log").textContent.slice(0, 80));
  check(doc.querySelectorAll("#log .msg.agent .typing").length === 1, "и «печатает» видно сразу, пока сессия создаётся");
  await sleep(900);
  const sid = win.eval("S.sessionId");
  check(sid === "local-ws1", "id нового чата подставлен после ответа session.create", sid);
  check(win.eval("localStorage.getItem('hl_session')") === sid, "id сохранён");
  const txt = doc.getElementById("log").textContent;
  check(txt.includes("привет"), "сообщение ушло в новый чат", txt.slice(0, 60));
  check(gw.sent.some(m => m.method === "prompt.submit" && m.params.text === "привет" && m.params.session_id === sid),
    "отправка дождалась создания и ушла уже с настоящим id");
  check(gw.sent.filter(m => m.method === "session.create").length === 1, "создан ровно один чат");
  const realRow = doc.querySelector('#sessions .srow[data-sid="' + sid + '"]');
  check(!!realRow && realRow === draftRow, "черновая строка стала строкой сессии (тот же DOM-узел)");
  /* новый чат без отправки → черновая строка есть; ушли в другой чат → исчезает */
  await win.eval("newSession(); 1");
  await sleep(80);
  check(!!doc.querySelector('#sessions .srow[data-sid="__new__"]'), "черновая строка «Новый чат» появилась сразу");
  await win.eval("loadSession('oldchat'); 1");
  await sleep(250);
  check(!doc.querySelector('#sessions .srow[data-sid="__new__"]'),
    "ушли из нового чата без отправки — черновая строка исчезла");
  dom.window.close();
}

async function s43_wake_catchup_animates_without_rebuild() {
  console.log("\n43. после сна/фона догрузка шагов: старые чипы остаются, новые дописываются с анимацией (без пересборки пузыря)");
  const srv = makeServer();
  srv.addSession("wake", "Идёт работа", { source: "telegram" });
  srv.addMsg("wake", { id: 1, role: "user", content: "сейчас", timestamp: 1000 });
  srv.resumeFor = (sid) => sid === "wake" ? { running: true,
    pending: [{ admission_id: "admW", status: "started", display_kind: null }], execution_generation: 5 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "wake", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  for (let i = 1; i <= 3; i++) {
    gw.emit({ session_id: "wake", admission_id: "admW", execution_generation: 5, seq: i, type: "tool.start",
      payload: { name: "terminal", tool_id: "t" + i, context: "шаг " + i, args: { command: "echo " + i } } });
  }
  await sleep(150);
  const before = doc.querySelectorAll("#log .msg.agent .chip");
  check(before.length === 3, "в живом пузыре 3 чипа до сна", before.length);
  win.eval("window.__oldChips = [...document.querySelectorAll('#log .msg.agent .chip')]; 1");
  /* пока приложение спало, модель сделала ещё 4 шага и написала текст — всё уже в базе */
  const tsBase = Math.floor(Date.now() / 1000) + 20;
  for (let i = 1; i <= 7; i++) {
    srv.addMsg("wake", { id: 10 + i * 2, role: "assistant", content: "", timestamp: tsBase + i * 2,
      tool_calls: [{ id: "t" + i, function: { name: "terminal", arguments: JSON.stringify({ command: "echo step" + i }) } }] });
    srv.addMsg("wake", { id: 11 + i * 2, role: "tool", tool_call_id: "t" + i, tool_name: "terminal", content: "ok", timestamp: tsBase + i * 2 + 1 });
  }
  srv.addMsg("wake", { id: 60, role: "assistant", content: "продолжаю работу", timestamp: tsBase + 40 });
  await win.eval("loadSession('wake', { silent: true })");
  await sleep(300);
  const res = win.eval(`(() => {
    const live = document.querySelector('#log .msg.agent');
    const chips = [...live.querySelectorAll('.chip')];
    const oldSet = new Set(window.__oldChips);
    const freshChips = chips.filter(c => !oldSet.has(c));
    const freshText = [...live.children].filter(c => c.classList && c.classList.contains('fresh') && !c.classList.contains('tools'));
    return JSON.stringify({
      totalChips: chips.length,
      oldConnected: window.__oldChips.every(c => c.isConnected),
      freshCount: freshChips.length,
      freshAnimated: freshChips.every(c => c.classList.contains('fresh') && !!c.style.animationDelay),
      delays: freshChips.map(c => c.style.animationDelay),
      freshTextCount: freshText.length,
      freshText: freshText.map(c => c.textContent.trim()).join('|'),
      lastIsTyping: live.lastElementChild && live.lastElementChild.classList.contains('typing'),
      agents: document.querySelectorAll('#log .msg.agent').length,
    });
  })()`);
  const o = JSON.parse(res);
  check(o.totalChips === 7, "стало 7 чипов", o.totalChips);
  check(o.oldConnected === true, "старые 3 чипа — те же DOM-узлы (пузырь не пересобирался, не моргнуло)");
  check(o.freshCount === 4, "дописаны 4 новых чипа", o.freshCount);
  check(o.freshAnimated === true, "новые чипы с анимацией fresh и задержкой по очереди", o.delays);
  check(new Set(o.delays).size >= 3, "задержки разные (поочерёдное появление)", o.delays);
  check(o.freshTextCount === 1 && o.freshText === "продолжаю работу", "новый текст тоже дописан с анимацией", o.freshText);
  check(o.lastIsTyping === true, "«печатает» в конце пузыря");
  check(o.agents === 1, "всё в одном живом пузыре", o.agents);
  check(html.includes("chipIn") && html.includes("partIn"), "CSS-анимации chipIn/partIn на месте");
  dom.window.close();
}

async function s44_typing_after_missed_tool_event_with_open_text() {
  console.log("\n44. сон/фон: открытая текстовая часть + записанный тулкол (событие tool.start пропущено) — «печатает» возвращается");
  const srv = makeServer();
  srv.addSession("wake2", "Идёт работа", { source: "telegram" });
  srv.addMsg("wake2", { id: 1, role: "user", content: "сейчас", timestamp: 1000 });
  srv.resumeFor = (sid) => sid === "wake2" ? { running: true,
    pending: [{ admission_id: "admW2", status: "started", display_kind: null }], execution_generation: 5 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "wake2", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  /* началось текстовое пояснение: в лайве оно не выводится, пока не закрыто границей/финалом */
  gw.emit({ session_id: "wake2", admission_id: "admW2", execution_generation: 5, seq: 1, type: "message.delta", payload: { text: "сейчас проверю" } });
  await sleep(150);
  check(!doc.getElementById("log").textContent.includes("сейчас проверю") && !!doc.querySelector("#log .msg.agent .typing"),
    "недописанный текст скрыт, «печатает» виден");
  /* пока спали, модель уже вызвала инструмент (в базе строка assistant с tool_calls без текста) */
  const ts = Math.floor(Date.now() / 1000) + 5;
  srv.addMsg("wake2", { id: 10, role: "assistant", content: "", timestamp: ts,
    tool_calls: [{ id: "kk1", function: { name: "terminal", arguments: JSON.stringify({ command: "echo hi" }) } }] });
  srv.addMsg("wake2", { id: 11, role: "tool", tool_call_id: "kk1", tool_name: "terminal", content: "ok", timestamp: ts + 1 });
  await win.eval("loadSession('wake2', { silent: true })");
  await sleep(300);
  const live = [...doc.querySelectorAll("#log .msg.agent")].pop();
  check(!!live.querySelectorAll(".chip").length && live.querySelectorAll(".chip").length === 1, "тулкол догружен в живой пузырь");
  check(!!live.querySelector(".typing"), "«печатает» вернулся (устаревшая открытая текстовая часть закрыта)");
  check(!live.textContent.includes("сейчас проверю")
    && win.eval("String((S.runs.get('wake2')||{}).pendText || '')").includes("сейчас проверю"),
    "недописанный текст остался в буфере, а не задвоился в DOM");
  dom.window.close();
}

async function s45_finish_race_no_duplicate_message_and_chips() {
  console.log("\n45. подхват на финише: финальный ответ+тулколы уже в базе, resume ещё running — один пузырь, без дубля сообщения и чипов");
  const srv = makeServer();
  srv.addSession("dupc", "Финиш", { source: "telegram" });
  srv.addMsg("dupc", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("dupc", { id: 2, role: "assistant", content: "", timestamp: 1001,
    tool_calls: [{ id: "k1", function: { name: "terminal", arguments: JSON.stringify({ command: "cd /x && pytest -q" }) } }] });
  srv.addMsg("dupc", { id: 3, role: "tool", tool_call_id: "k1", tool_name: "terminal", content: "ok", timestamp: 1002 });
  srv.addMsg("dupc", { id: 4, role: "assistant", content: "Финальный ответ", timestamp: 1003 });
  srv.resumeFor = (sid) => sid === "dupc" ? { running: true,
    pending: [{ admission_id: "admD", status: "started", text: "вопрос", display_kind: null }], execution_generation: 5 } : {};
  const gw = makeGateway(srv);
  gw.sinceFor = (params) => params.session_id === "dupc" && (params.last_seen || 0) < 2 ? { events: [
    { session_id: "dupc", admission_id: "admD", execution_generation: 5, seq: 1, type: "tool.start",
      payload: { name: "terminal", tool_id: "k1", context: "pytest -q", args: {} } },
    { session_id: "dupc", admission_id: "admD", execution_generation: 5, seq: 2, type: "message.delta", payload: { text: "Финальный ответ" } },
  ] } : { events: [] };
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "dupc", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(900);
  const logEl = doc.getElementById("log");
  const agents = [...logEl.querySelectorAll(".msg.agent")];
  check(agents.length === 1, "ровно один пузырь ассистента (живой; история ход не рисует)", agents.length);
  const cnt = (logEl.textContent.match(/Финальный ответ/g) || []).length;
  check(cnt === 1, "финальный ответ не удвоился", cnt);
  const chips = logEl.querySelectorAll(".chip");
  check(chips.length === 1, "тулкол один (не продублирован)", chips.length);
  check(!!agents[0].querySelector(".typing"), "«печатает» на месте");
  dom.window.close();
}

async function s46_visibility_refreshes_chat_when_run_started_while_hidden() {
  console.log("\n46. вернулись из фона, а ход/сообщение появились без нас (из Telegram): открытый чат перечитывается — сообщение и «печатает» на месте");
  const srv = makeServer();
  srv.addSession("vis1", "Фон", { source: "telegram" });
  srv.addMsg("vis1", { id: 1, role: "user", content: "старое сообщение", timestamp: 1000 });
  srv.addMsg("vis1", { id: 2, role: "assistant", content: "старый ответ", timestamp: 1001 });
  let running = false;
  srv.resumeFor = (sid) => sid === "vis1" ? (running ? { running: true,
    pending: [{ admission_id: "admV", status: "started", text: "новое из телеграма", display_kind: null }],
    execution_generation: 7 } : { running: false, pending: [] }) : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "vis1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  check(doc.getElementById("log").textContent.includes("старый ответ"), "старый чат на месте");
  /* пока приложение было в фоне, пришло сообщение и начался ход (сокетных событий мы не видели) */
  srv.addMsg("vis1", { id: 20, role: "user", content: "новое из телеграма", timestamp: Math.floor(Date.now() / 1000) + 1 });
  running = true;
  win.eval("document.dispatchEvent(new Event('visibilitychange'))");
  await sleep(700);
  const logEl = doc.getElementById("log");
  check(logEl.textContent.includes("новое из телеграма"), "новое сообщение пользователя появилось после возврата из фона");
  check(logEl.textContent.includes("старый ответ"), "старые сообщения не пропали");
  check((logEl.textContent.match(/новое из телеграма/g) || []).length === 1, "сообщение ровно один раз");
  const live = [...logEl.querySelectorAll(".msg.agent")].pop();
  check(!!live && live.querySelectorAll(".typing").length === 1, "живой пузырь с «печатает» подхвачен");
  dom.window.close();
}

async function s47_background_final_text_reveals_chunk_by_chunk() {
  console.log("\n47. готовый длинный текст после сна дописывается кусками (.rw) с задержками, а не появляется одним рывком");
  const srv = makeServer();
  srv.addSession("rev1", "Текст", { source: "telegram" });
  srv.addMsg("rev1", { id: 1, role: "user", content: "сделай", timestamp: 1000 });
  srv.resumeFor = (sid) => sid === "rev1" ? { running: true,
    pending: [{ admission_id: "admR", status: "started", text: "сделай", display_kind: null }], execution_generation: 5 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "rev1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  for (let i = 1; i <= 2; i++) gw.emit({ session_id: "rev1", admission_id: "admR", execution_generation: 5, seq: i, type: "tool.start",
    payload: { name: "terminal", tool_id: "rt" + i, context: "шаг " + i, args: { command: "echo " + i } } });
  await sleep(150);
  win.eval("window.__oldR = [...document.querySelectorAll('#log .msg.agent .chip')]");
  const finalText = "Готовый длинный ответ после сна: проверил все шаги, данные совпали, можно пользоваться дальше спокойно.";
  const ts = Math.floor(Date.now() / 1000) + 5;
  srv.addMsg("rev1", { id: 30, role: "assistant", content: finalText, timestamp: ts });
  await win.eval("loadSession('rev1', { silent: true, forceResume: true })");
  await sleep(300);
  const res = win.eval(`(() => {
    const live = document.querySelector('#log .msg.agent');
    const texts = [...live.children].filter(c => c.classList && !c.classList.contains('tools') && !c.classList.contains('typing'));
    const last = texts[texts.length - 1] || null;
    const spans = last ? [...last.querySelectorAll('.rw')] : [];
    const delays = spans.map(x => parseFloat(x.style.animationDelay) || 0);
    return JSON.stringify({
      sameChips: window.__oldR.every(c => c.isConnected),
      text: last ? last.textContent : '',
      fresh: last ? last.classList.contains('fresh') : false,
      host: last ? last.classList.contains('revealHost') : false,
      spans: spans.length,
      sorted: delays.every((v, i) => i === 0 || v >= delays[i - 1]),
      distinct: new Set(delays).size,
    });
  })()`);
  const o = JSON.parse(res);
  check(o.sameChips === true, "старые чипы — те же узлы (без пересборки)");
  check(o.fresh && o.host, "новый текст помечен fresh + revealHost (родитель не мигает целиком)");
  check(o.text.includes("Готовый длинный ответ после сна"), "текст на месте целиком", o.text.slice(0, 60));
  check(o.spans >= 3, "текст разбит на куски .rw", o.spans);
  check(o.sorted === true && o.distinct >= 3, "задержки кусков растут (эффект дописывания)", o.distinct);
  check(html.includes("chunkIn") && html.includes(".rw{animation:chunkIn"), "CSS chunkIn для .rw на месте");
  dom.window.close();
}

async function s48_optimistic_steer_survives_history_refresh() {
  console.log("\n48. своё сообщение (steer), которого ещё нет в истории с сервера, не исчезает при перечитке/возврате из фона");
  const srv = makeServer();
  srv.addSession("lp1", "Своё", { source: "telegram" });
  srv.addMsg("lp1", { id: 1, role: "user", content: "старт", timestamp: 1000 });
  srv.addMsg("lp1", { id: 2, role: "assistant", content: "старый ответ", timestamp: 1001 });
  const gw = makeGateway(srv);
  gw.afterPrompt = (sub) => {
    gw.emit({ session_id: sub.sid, type: "message.start", seq: 1, payload: { turn_id: "t1" } });
    /* ход держим открытым, чтобы отправка ушла в steer */
  };
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "lp1", hl_sess: "lp1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(700);
  /* запускаем свой прогон и шлём уточнение на ходу; в базу сервер строку ещё не записал */
  const inp = doc.getElementById("input");
  inp.textContent = "первый вопрос"; inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  win.eval("send().catch(()=>{}); 1");
  await sleep(900);
  inp.textContent = "уточнение на ходу"; inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  doc.getElementById("send").click();
  await sleep(500);
  check([...doc.querySelectorAll("#log .msg.user.steer")].some(e => e.textContent.includes("уточнение на ходу")),
    "оптимистичный пузырь «на ходу» показан");
  /* показываем, что в истории пока нет steer-строки, но пришло другое сообщение → renderHistory */
  srv.addMsg("lp1", { id: 20, role: "user", content: "ещё сообщение", timestamp: Math.floor(Date.now() / 1000) + 1 });
  await win.eval("loadSession('lp1', { silent: true, forceResume: true })");
  await sleep(400);
  const log = doc.getElementById("log").textContent;
  check((log.match(/уточнение на ходу/g) || []).length === 1, "своё сообщение осталось ровно одно", (log.match(/уточнение на ходу/g) || []).length);
  check(log.includes("ещё сообщение"), "новое сообщение из истории тоже на месте");
  check((log.match(/ещё сообщение/g) || []).length === 1, "новое сообщение не удвоилось");
  dom.window.close();
}

async function s49_history_page_includes_user_message_despite_many_tool_rows() {
  console.log("\n49. длинный ход (100+ строк тулколов): сообщение пользователя не выпадает из окна истории");
  const srv = makeServer();
  srv.addSession("long1", "Длинный", { source: "api_server" });
  srv.addMsg("long1", { id: 1, role: "user", content: "начало разговора", timestamp: 1000 });
  let id = 2;
  for (let i = 0; i < 58; i++){
    srv.addMsg("long1", { id: id++, role: "assistant", content: "", timestamp: 1001 + i * 2,
      tool_calls: [{ id: "L" + i, function: { name: "terminal", arguments: JSON.stringify({ command: "echo " + i }) } }] });
    srv.addMsg("long1", { id: id++, role: "tool", tool_call_id: "L" + i, tool_name: "terminal", content: "ok", timestamp: 1002 + i * 2 });
  }
  srv.addMsg("long1", { id: id++, role: "assistant", content: "итоговый ответ", timestamp: 1300 });
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "long1", hl_sess: "long1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(900);
  const log = doc.getElementById("log").textContent;
  check(log.includes("начало разговора"), "сообщение пользователя, вытесненное первыми 100 строками, догружено");
  check(log.includes("итоговый ответ"), "ответ в ленте");
  dom.window.close();
}

async function s50_history_refresh_patches_dom_instead_of_full_redraw() {
  console.log("\n50. свежая история после кэша патчит только изменённое (старые пузыри — те же DOM-узлы, без полной перерисовки)");
  const srv = makeServer();
  srv.addSession("sa1", "A", { source: "api_server" });
  srv.addMsg("sa1", { id: 1, role: "user", content: "вопрос в A", timestamp: 1000 });
  srv.addMsg("sa1", { id: 2, role: "assistant", content: "старый ответ A", timestamp: 1001 });
  srv.addSession("sb1", "B", { source: "api_server" });
  srv.addMsg("sb1", { id: 1, role: "user", content: "вопрос в B", timestamp: 1002 });
  srv.addMsg("sb1", { id: 2, role: "assistant", content: "ответ B", timestamp: 1003 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "sa1", hl_sess: "sa1",
    hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(600);
  await win.eval("loadSession('sb1')");
  await sleep(500);
  /* в A появилось новое сообщение; возвращаемся: кэш рисуется сразу, свежая история придёт позже */
  srv.addMsg("sa1", { id: 10, role: "user", content: "новое сообщение в A", timestamp: Math.floor(Date.now() / 2000) + 50 });
  const p = win.eval("loadSession('sa1')");
  await sleep(80);
  const oldN = win.eval("window.__oldA = [...document.querySelectorAll('#log .msg[data-hist]')]; window.__oldA.length");
  await p;
  await sleep(500);
  const res = JSON.parse(win.eval(`JSON.stringify({
    same: window.__oldA.every(n => n.isConnected),
    count: window.__oldA.length,
    text: document.getElementById('log').textContent,
    full: (window.__hlRenderLog || []).filter(e => e.full).length,
    soft: (window.__hlRenderLog || []).filter(e => !e.full).length
  })`));
  check(oldN >= 2, "кэш A нарисован сразу (старые пузыри есть)", oldN);
  check(res.text.includes("новое сообщение в A"), "новое сообщение появилось после свежей истории");
  check(res.same === true, "старые пузыри — те же DOM-узлы (полной перерисовки не было)");
  check(res.soft >= 1, "обновление истории прошло мягким патчем", res.soft);
  dom.window.close();
}

async function s51_same_message_new_id_not_duplicated() {
  console.log("\n51. база пересоздала строку с новым id (тот же текст/время) — снимок/кэш не даёт дубля сообщения");
  const srv = makeServer();
  srv.addSession("dupk", "Дубли", { source: "api_server" });
  srv.addMsg("dupk", { id: 50, role: "user", content: "вопрос пользователя", timestamp: 1000.25 });
  srv.addMsg("dupk", { id: 100, role: "assistant", content: "ответ ассистента", timestamp: 1001.5 });
  const snap = { dupk: { t: Date.now(), msgs: [
    { id: 9, role: "user", content: "вопрос пользователя", timestamp: 1000.25 },
    { id: 10, role: "assistant", content: "ответ ассистента", timestamp: 1001.5 },
  ] } };
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "dupk", hl_sess: "dupk", hl_srv: "http://127.0.0.1:8642",
      hl_key: "testkey", hl_hist_v1: JSON.stringify(snap) }, beforeParse: null });
  const win = W(dom), doc = win.document;
  await sleep(800);
  const log = doc.getElementById("log");
  const anst = (log.textContent.match(/ответ ассистента/g) || []).length;
  const usrt = (log.textContent.match(/вопрос пользователя/g) || []).length;
  check(anst === 1, "ответ ассистента ровно один раз (старый id склеен с новым)", anst);
  check(usrt === 1, "вопрос пользователя ровно один раз", usrt);
  check(log.querySelectorAll(".msg").length === 2, "в ленте 2 пузыря, не 4", log.querySelectorAll(".msg").length);
  dom.window.close();
}

async function s52_answer_persisted_before_stream_end_no_duplicate() {
  console.log("\n52. ответ уже в базе (resume ещё running), затем приходит его же дельта — один пузырь и один текст");
  const srv = makeServer();
  srv.addSession("dv1", "Финиш без тулколов", { source: "telegram" });
  srv.addMsg("dv1", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.resumeFor = (sid) => sid === "dv1" ? { running: true,
    pending: [{ admission_id: "admV", status: "started", text: "вопрос", display_kind: null }], execution_generation: 5 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "dv1", hl_sess: "dv1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  /* имитируем чужой/свой ctx без подсказки pending и без границы хода: как после возврата из фона */
  win.eval("(()=>{ const c=S.runs.get('dv1'); if(!c) return 0; c.admissionText=''; c.turnAfterId=null; return 1; })()");
  srv.addMsg("dv1", { id: 10, role: "assistant", content: "Финальный ответ", timestamp: Date.now() / 1000 });
  await win.eval("loadSession('dv1', { silent: true, forceResume: true })");
  await sleep(250);
  gw.emit({ session_id: "dv1", admission_id: "admV", execution_generation: 5, seq: 2, type: "message.delta", payload: { text: "Финальный ответ" } });
  await sleep(300);
  const logEl = doc.getElementById("log");
  const n = (logEl.textContent.match(/Финальный ответ/g) || []).length;
  const agents = logEl.querySelectorAll(".msg.agent").length;
  check(n === 1, "ответ в ленте ровно один раз (история/живой пузырь не двоятся)", n);
  check(agents === 1, "один пузырь ассистента", agents);
  const live = logEl.querySelector(".msg.agent");
  const textParts = live ? [...live.children].filter(c => c.classList && !c.classList.contains("tools") && !c.classList.contains("typing")).length : 0;
  check(textParts === 1, "одна текстовая часть в живом пузыре", textParts);
  dom.window.close();
}

async function s53_silent_refresh_does_not_jump_to_bottom_while_reading() {
  console.log("\n53. тихая перечитка (возврат из фона/реконнект) не дёргает читающего вниз и не перерисовывает ленту");
  const srv = makeServer();
  srv.addSession("read1", "Чтение", { source: "api_server" });
  srv.addMsg("read1", { id: 1, role: "user", content: "вопрос 1", timestamp: 1000 });
  srv.addMsg("read1", { id: 2, role: "assistant", content: "ответ 1", timestamp: 1001 });
  srv.addMsg("read1", { id: 3, role: "user", content: "вопрос 2", timestamp: 1002 });
  srv.addMsg("read1", { id: 4, role: "assistant", content: "ответ 2", timestamp: 1003 });
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "read1", hl_sess: "read1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(700);
  win.eval(`window.__pb = 0; const _pb = pinBottom; pinBottom = function(){ window.__pb++; return _pb.apply(this, arguments); };
    window.__oldRead = document.querySelector('#log .msg.user');
    window.__hlRenderLog = []; window.__hlScrollLog = [];
    S.stick = false; 1`);
  await win.eval("loadSession('read1', { silent: true, forceResume: true })");
  await sleep(350);
  const r = JSON.parse(win.eval(`JSON.stringify({
    pin: window.__pb, stick: S.stick,
    same: window.__oldRead.isConnected,
    renders: window.__hlRenderLog || [],
    scrollJumps: window.__hlScrollLog || []
  })`));
  check(r.pin === 0, "pinBottom не вызван при тихой перечитке", r.pin);
  check(r.stick === false, "состояние чтения (не прилипать к низу) сохранено");
  check(r.same === true, "пузыри ленты — те же DOM-узлы");
  check(r.scrollJumps.length === 0, "программных прыжков скролла нет", r.scrollJumps);
  check(!r.renders.some(e => e.full || e.changed), "DOM не перерисовывался (нет full/changed рендера)", r.renders);
  dom.window.close();
}

async function s54_unread_shared_between_devices() {
  console.log("\n54. зелёная точка «ответ готов, не прочитан» общая для устройств: row.unread из списка + PATCH unread, открыл чат — прочитано");
  const srv = makeServer();
  srv.addSession("u1", "Чат с ответом", { source: "api_server", last_active: 5000 });
  srv.addMsg("u1", { id: 1, role: "user", content: "вопрос", timestamp: 4900 });
  srv.addMsg("u1", { id: 2, role: "assistant", content: "ответ", timestamp: 5000 });
  srv.addSession("u2", "Другой чат", { source: "api_server", last_active: 4000 });
  srv.addMsg("u2", { id: 1, role: "user", content: "тут", timestamp: 3900 });
  srv.readUnread = { u1: true };       /* сервер говорит: u1 не прочитан (как после ответа в фоне) */
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "u2", hl_sess: "u2",
    hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(800);
  check(!srv.requests.some(r => r.path === "/read-state"), "отдельного /read-state нет — unread пришёл в строке списка");
  check(win.eval("dotClass('u1')") === "dot done", "u1 не прочитан на сервере (row.unread=true) → зелёная точка видна", win.eval("dotClass('u1')"));
  const u1row = doc.querySelector('#sessions .srow[data-sid="u1"] .dot');
  check(!!u1row && u1row.className === "dot done", "в DOM строка u1 зелёная", u1row && u1row.className);
  /* открываем u1 — уходит unread:false, точка гаснет и на сервере */
  await win.eval("loadSession('u1')");
  await sleep(500);
  const patch = srv.requests.filter(r => r.method === "PATCH" && r.path === "/api/sessions/u1" && r.body && "unread" in r.body).pop();
  check(!!patch && patch.body.unread === false, "открытие чата → PATCH unread:false", patch && patch.body);
  check(win.eval("dotClass('u1')") === "dot", "после открытия зелёной точки нет", win.eval("dotClass('u1')"));
  check(!srv.readUnread.u1, "и на сервере u1 стал прочитанным");
  /* финал пришёл в фоне (не смотрели): сервер сам вывел unread по новому ответу,
     клиент не должен принудительно обнулять last_read_at */
  await win.eval("loadSession('u2')");      /* ушли в другой чат — u1 больше не на экране */
  await sleep(250);
  srv.readUnread.u1 = true;
  win.eval("finishMark('u1', false); 1");
  await sleep(700);
  check(srv.readUnread.u1 === true, "finishMark(false) → ответ в фоне остаётся unread на сервере");
  check(win.eval("dotClass('u1')") === "dot done", "точка снова зелёная");
  /* а если на другом устройстве ответ УЖЕ прочитан, запоздалый не-watched финиш
     с этого устройства не должен перетереть «прочитано» */
  delete srv.readUnread.u1;
  srv.readAt.u1 = 6000;
  const beforeP = srv.requests.filter(r => r.method === "PATCH" && r.path === "/api/sessions/u1" && r.body && "unread" in r.body).length;
  win.eval("finishMark('u1', false); 1");
  await sleep(2100);
  const afterP = srv.requests.filter(r => r.method === "PATCH" && r.path === "/api/sessions/u1" && r.body && "unread" in r.body).length;
  check(afterP === beforeP && !srv.readUnread.u1 && srv.readAt.u1 === 6000,
    "запоздалый finishMark(false) не ставит unread:true поверх прочитанного на другом устройстве", {beforeP, afterP, unread: srv.readUnread.u1, at: srv.readAt.u1});
  check(win.eval("dotClass('u1')") === "dot", "и зелёная точка не залипает после чужого прочтения");
  dom.window.close();
  srv.readUnread.u1 = true; srv.readAt.u1 = 0;
  /* «другое устройство»: чистое localStorage, тот же сервер */
  const dom2 = await boot(srv, { prefillLocalStorage: { hl_session: "u2", hl_sess: "u2",
    hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win2 = W(dom2);
  await sleep(800);
  check(win2.eval("dotClass('u1')") === "dot done", "на другом устройстве u1 тоже зелёный (row.unread из строки списка)", win2.eval("dotClass('u1')"));
  /* а просмотр (watched) финал не оставляет зелёной точки */
  win2.eval("loadSession('u1')"); await sleep(400);
  win2.eval("finishMark('u1', true); 1"); await sleep(300);
  check(win2.eval("dotClass('u1')") === "dot", "watched-финал прочитан сразу — точки нет", win2.eval("dotClass('u1')"));
  dom2.window.close();
}

async function s55_returning_to_chat_does_not_replay_chip_animations() {
  console.log("\n55. вернулся в чат с идущим ходом: уже показанные тулколы не анимируются заново, новые — анимируются");
  const srv = makeServer();
  srv.addSession("cs", "Идёт ход", { source: "api_server" });
  srv.addMsg("cs", { id: 1, role: "user", content: "старт", timestamp: 1000 });
  srv.addSession("oth", "Другой", { source: "api_server" });
  srv.addMsg("oth", { id: 1, role: "user", content: "другой чат", timestamp: 1001 });
  srv.addMsg("oth", { id: 2, role: "assistant", content: "ответ в другом", timestamp: 1002 });
  srv.resumeFor = (sid) => sid === "cs" ? { running: true,
    pending: [{ admission_id: "admC", status: "started", text: "старт", display_kind: null }], execution_generation: 4 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "cs", hl_sess: "cs", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  const emit = (ev) => gw.emit(Object.assign({ session_id: "cs", admission_id: "admC", execution_generation: 4 }, ev));
  emit({ type: "tool.start", seq: 1, payload: { tool_id: "T1", name: "terminal", context: "echo 1", args: { command: "echo 1" } } });
  emit({ type: "tool.start", seq: 2, payload: { tool_id: "T2", name: "terminal", context: "echo 2", args: { command: "echo 2" } } });
  await sleep(150);
  /* в историю записались шаги 1..4 (пока смотрели/после сна) — wsSync догрузит 3,4 с fresh */
  const ts0 = Date.now() / 1000;
  for (let i = 1; i <= 4; i++){
    srv.addMsg("cs", { id: 10 + i, role: "assistant", content: "", timestamp: ts0 + i,
      tool_calls: [{ id: "T" + i, function: { name: "terminal", arguments: JSON.stringify({ command: "echo " + i }) } }] });
    srv.addMsg("cs", { id: 50 + i, role: "tool", tool_call_id: "T" + i, tool_name: "terminal", content: '{"status":"ok"}', timestamp: ts0 + i + 0.1 });
  }
  await win.eval("loadSession('cs', { silent: true, forceResume: true })");
  await sleep(250);
  const before = JSON.parse(win.eval(`(() => {
    const c = S.runs.get('cs');
    const chips = [...c.agentEl.querySelectorAll('.chip')];
    window.__csRoot = c.agentEl; window.__csChips = chips;
    return JSON.stringify({ chips: chips.length, fresh: [...c.agentEl.querySelectorAll('.chip.fresh')].length });
  })()`));
  check(before.chips >= 4 && before.fresh >= 1, "при первой догрузке новые чипы анимируются (fresh есть)", before);
  await win.eval("loadSession('oth')");
  await sleep(500);
  await win.eval("loadSession('cs')");
  await sleep(600);
  const after = JSON.parse(win.eval(`(() => {
    const c = S.runs.get('cs');
    const chips = [...c.agentEl.querySelectorAll('.chip')];
    return JSON.stringify({
      rootSame: c.agentEl === window.__csRoot && c.agentEl.isConnected,
      nodesSame: window.__csChips.every(n => n.isConnected) && chips.length === window.__csChips.length,
      chips: chips.length,
      fresh: c.agentEl.querySelectorAll('.fresh').length,
      pop: c.agentEl.querySelectorAll('.pop').length,
      anim: c.agentEl.style.animation || ''
    });
  })()`));
  check(after.rootSame === true, "живой пузырь тот же DOM-узел и на месте");
  check(after.nodesSame === true, "уже показанные чипы — те же узлы, ничего не пересоздано", after.chips);
  check(after.fresh === 0, "после возврата нет fresh-классов (анимация не повторяется)", after.fresh);
  check(after.pop === 0 && after.anim === "", "пузырь тоже не pop-ает заново, inline animation не залипает", [after.pop, after.anim]);
  /* новые события после возврата всё ещё анимируются */
  emit({ type: "tool.start", seq: 3, payload: { tool_id: "T5", name: "terminal", context: "echo 5", args: { command: "echo 5" } } });
  await sleep(120);
  check(win.eval("!!S.runs.get('cs').agentEl.querySelector('.chip.fresh')") === true, "новый тулкол после возврата по-прежнему с fresh-анимацией");
  dom.window.close();
}

async function s56_live_bubble_smooth_growth() {
  console.log("\n56. живой тулкол: пузырь плавно растёт по высоте (FLIP), затем стили снимаются");
  const srv = makeServer();
  srv.addSession("gr", "Рост", { source: "api_server" });
  srv.addMsg("gr", { id: 1, role: "user", content: "пуск", timestamp: 1000 });
  srv.resumeFor = (sid) => sid === "gr" ? { running: true,
    pending: [{ admission_id: "admG", status: "started", text: "пуск", display_kind: null }], execution_generation: 5 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "gr", hl_sess: "gr", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom);
  await sleep(700);
  const start = JSON.parse(win.eval(`(() => {
    const c = S.runs.get('gr'); const host = c.agentEl;
    let n = 0;
    host.getBoundingClientRect = () => ({ height: 128, width: 300, top: 0, left: 0, right: 300, bottom: 100 });
    animateBubbleGrowth(host, 100);
    return JSON.stringify({ h: host.style.height, ov: host.style.overflow, tr: host.style.transition });
  })()`));
  check(start.h === "100px" && start.ov === "hidden" && start.tr === "none", "старт роста: высота зафиксирована на старой, overflow hidden", start);
  await sleep(90);
  const mid = JSON.parse(win.eval(`(() => { const h = S.runs.get('gr').agentEl;
    return JSON.stringify({ h: h.style.height, tr: h.style.transition }); })()`));
  check(mid.h === "128px" && /height/.test(mid.tr) && mid.tr.includes("0.38s"), "через кадр высота едет к новой с transition .38s (синхронно чипу)", mid);
  check(win.eval("document.documentElement.innerHTML").includes(".chip.fresh{animation:chipIn .38s")
    || win.eval("document.querySelector('style').textContent").includes(".chip.fresh{animation:chipIn .38s"),
    "CSS chip.fresh тоже .38s — чип и пузырь растут вместе");
  await sleep(600);
  const done = JSON.parse(win.eval(`(() => { const h = S.runs.get('gr').agentEl;
    return JSON.stringify({ h: h.style.height, ov: h.style.overflow, tr: h.style.transition }); })()`));
  check(done.h === "" && done.ov === "" && done.tr === "", "после анимации inline-стили высоты сняты (дальше auto)", done);
  dom.window.close();
}

async function s57_hidden_final_history_reveals_on_return() {
  console.log("\n57. ответ сгенерирован, пока приложение было скрыто (его нет в живом пузыре): при возврате текст плавно раскрывается, а не выскакивает");
  const srv = makeServer();
  srv.addSession("hf", "Фон-история", { source: "api_server" });
  srv.addMsg("hf", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("hf", { id: 2, role: "assistant", content: "старый короткий ответ", timestamp: 1001 });
  srv.resumeFor = (sid) => sid === "hf" ? { running: false, pending: [] } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "hf", hl_sess: "hf", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  let hidden = false;
  Object.defineProperty(doc, "visibilityState", { get: () => hidden ? "hidden" : "visible", configurable: true });
  hidden = true;
  doc.dispatchEvent(new win.Event("visibilitychange"));
  await sleep(100);
  const finalText = "Финальный ответ был готов пока приложение не было на экране: проверил все детали, сверил числа и всё получилось ровно так, как нужно.";
  srv.addMsg("hf", { id: 3, role: "assistant", content: finalText, timestamp: Math.floor(Date.now() / 1000) + 5 });
  hidden = false;
  doc.dispatchEvent(new win.Event("visibilitychange"));
  await sleep(900);
  const out = JSON.parse(win.eval(`(() => {
    const agents = [...document.querySelectorAll('#log .msg.agent[data-hist="1"]')];
    const last = agents[agents.length - 1];
    const parts = last ? [...last.children].filter(c => c.classList && !c.classList.contains('tools')) : [];
    const target = parts[parts.length - 1];
    const old = agents[0];
    return JSON.stringify({
      hasFinal: (document.getElementById('log').textContent || '').includes('Финальный ответ был готов'),
      rw: target ? target.querySelectorAll('.rw').length : 0,
      host: target ? target.classList.contains('revealHost') : false,
      oldRw: old ? old.querySelectorAll('.rw').length : 0
    });
  })()`));
  check(out.hasFinal === true, "новый финальный ответ появился в ленте");
  check(out.rw >= 2, "текст финального ответа разбит на куски .rw (плавное появление)", out.rw);
  check(out.oldRw === 0, "старый ответ не анимируется заново", out.oldRw);
  dom.window.close();
}

async function s58_hidden_final_live_ctx_reveals_on_return() {
  console.log("\n58. финал пришёл, пока вкладка была скрыта и часть текста уже была в живом пузыре: при возврате текст раскрывается кусками один раз");
  const srv = makeServer();
  srv.addSession("hl", "Фон-лайв", { source: "api_server" });
  srv.addMsg("hl", { id: 1, role: "user", content: "запрос", timestamp: 1000 });
  srv.resumeFor = (sid) => sid === "hl" ? { running: true,
    pending: [{ admission_id: "admL", status: "started", text: "запрос", display_kind: null }], execution_generation: 6 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "hl", hl_sess: "hl", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  const finalText = "Готовый финальный текст, который успел прийти пока вкладка была скрыта: проверил все пункты и собрал результат целиком, без пропусков.";
  gw.emit({ session_id: "hl", admission_id: "admL", execution_generation: 6, seq: 1, type: "message.delta",
    payload: { text: finalText } });
  await sleep(180);
  let hidden = false;
  Object.defineProperty(doc, "visibilityState", { get: () => hidden ? "hidden" : "visible", configurable: true });
  hidden = true;
  doc.dispatchEvent(new win.Event("visibilitychange"));
  await sleep(100);
  srv.addMsg("hl", { id: 20, role: "assistant", content: finalText, timestamp: Math.floor(Date.now() / 1000) + 4 });
  hidden = false;
  doc.dispatchEvent(new win.Event("visibilitychange"));
  await sleep(900);
  const out = JSON.parse(win.eval(`(() => {
    const c = S.runs.get('hl');
    const bubble = c && c.agentEl;
    return JSON.stringify({
      live: !!bubble && bubble.isConnected,
      texts: (document.getElementById('log').textContent.match(/Готовый финальный текст/g) || []).length,
      rw: bubble ? bubble.querySelectorAll('.rw').length : 0,
      revealing: !!(bubble && c.parts && c.parts.some(p => p && p.t === 'text' && p.el && p.el._revealing))
    });
  })()`));
  check(out.live === true, "живой пузырь на месте");
  check(out.texts === 1, "финальный текст не задвоился", out.texts);
  check(out.rw >= 2 && out.revealing === true, "текст в живом пузыре раскрыт кусками .rw при возврате", out);
  dom.window.close();
}

async function s59_event_clarify_card_from_local_session() {
  console.log("\n59. local/gui ход: clarify.request приходит событием сессии — карточка рисуется, ответ уходит clarify.respond");
  const srv = makeServer();
  srv.addSession("ev1", "Событийный clarify", { source: "gui" });
  const gw = makeGateway(srv);
  gw.afterPrompt = (sub) => {
    const emit = (ev) => gw.emit(Object.assign({ session_id: sub.sid }, ev));
    emit({ type: "session.info", seq: 1, payload: { stored_session_id: sub.sid, pending: [{ admission_id: sub.aid }] } });
    emit({ type: "message.start", seq: 2, payload: { turn_id: "t2" } });
    setTimeout(() => emit({ type: "clarify.request", seq: 3, payload: {
      kind: "clarify", prompt_id: "clr1", execution_generation: 7,
      question: "Как делаем?", choices: ["Переписать", "Оставить"], multi_select: false } }), 50);
  };
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_sess: "ev1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(300);
  await ev(dom, "loadSession('ev1')");
  await sleep(300);
  doc.getElementById("input").textContent = "погнали";
  doc.getElementById("input").dispatchEvent(new win.Event("input", { bubbles: true }));
  ev(dom, "send()");
  await sleep(450);
  const card = doc.querySelector("#log .card");
  check(!!card && card.textContent.includes("Как делаем?"), "карточка clarify.request (событие) нарисована", card && card.textContent.slice(0, 60));
  const opt = card && card.querySelector(".opts button");
  if (opt) opt.click();
  await sleep(300);
  const resp = gw.sent.find(m => m.method === "clarify.respond");
  check(!!resp && resp.params && resp.params.prompt_id === "clr1"
      && resp.params.execution_generation === 7 && String(resp.params.session_id) === "ev1"
      && resp.params.answer === "Переписать", "ответ ушёл как RPC clarify.respond {prompt_id, execution_generation, answer}", resp && resp.params);
  check(!!card && card.classList.contains("done"), "карточка отметила ответ");
  gw.emit({ session_id: "ev1", type: "clarify.settled", seq: 4,
    payload: { prompt_id: "clr1", execution_generation: 7 } });
  await sleep(150);
  check(!doc.querySelector("#log .card"), "после clarify.settled карточка убрана");
  gw.emit({ session_id: "ev1", type: "message.complete", seq: 9, payload: { text: "готово", status: "complete" } });
  await sleep(400);
  dom.window.close();
}

async function s60_resume_prompts_restore_clarify_card() {
  console.log("\n60. resume вернул prompts (ждущий clarify local/gui) — карточка восстанавливается после перезахода");
  const srv = makeServer();
  srv.addSession("rs1", "Ждёт в resume", { source: "gui" });
  srv.resumeFor = (sid) => sid === "rs1" ? { running: false, pending: [], prompts: [
    { kind: "clarify", prompt_id: "resq", execution_generation: 7,
      question: "Из резюме?", choices: ["Да", "Нет"], multi_select: false }] } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "rs1", hl_sess: "rs1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(800);
  const card = doc.querySelector("#log .card");
  check(!!card && card.textContent.includes("Из резюме?"), "карточка из resume.prompts нарисована", card && card.textContent.slice(0, 50));
  const btn = card && [...card.querySelectorAll(".opts button")].find(b => b.textContent === "Да");
  if (btn) btn.click();
  await sleep(300);
  const resp = gw.sent.find(m => m.method === "clarify.respond" && m.params && m.params.prompt_id === "resq");
  check(!!resp && resp.params.answer === "Да" && resp.params.execution_generation === 7,
    "ответ на восстановленную карточку ушёл clarify.respond", resp && resp.params);
  dom.window.close();
}

async function s61_server_request_clarify_without_live_run() {
  console.log("\n61. JSON-RPC clarify пришёл, когда живого run в клиенте нет — карточка всё равно рисуется и отвечает");
  const srv = makeServer();
  srv.addSession("sr1", "SRQ без run", { source: "api_server" });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "sr1", hl_sess: "sr1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  gw.request("clarify", { session_id: "sr1", questions: [
    { qid: "q1", question: "Без run?", choices: ["А", "Б"] }] });
  await sleep(300);
  const card = doc.querySelector("#log .card");
  check(!!card && card.textContent.includes("Без run?"), "карточка srq clarify нарисована без run", card && card.textContent.slice(0, 50));
  const opt = card && card.querySelector(".opts button");
  if (opt) opt.click();
  await sleep(300);
  const resp = gw.resps.find(m => m.result && m.result.answers && m.result.answers.q1 === "А");
  check(!!resp && resp.result.outcome === "submitted", "ответ ушёл response-кадром {answers.q1, outcome:submitted}", gw.resps);
  dom.window.close();
}

async function s62_foreign_run_does_not_yank_reader_to_bottom() {
  console.log("\n62. чужой ход стартует в открытом чате, пока читаю старые сообщения — лента не прыгает вниз");
  const srv = makeServer();
  srv.addSession("fr1", "Чужой старт", { source: "telegram" });
  srv.addMsg("fr1", { id: 1, role: "user", content: "старое", timestamp: 1000 });
  srv.addMsg("fr1", { id: 2, role: "assistant", content: "старый ответ", timestamp: 1001 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "fr1", hl_sess: "fr1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  win.eval("window.__jb=0; jumpBottom=()=>window.__jb++; S.stick=false;");
  gw.emit({ session_id: "fr1", admission_id: "admFR", execution_generation: 7, type: "message.start", seq: 1,
    payload: { turn_id: "tf" } });
  await sleep(300);
  check(win.eval("S.runs.has('fr1')") === true, "чужой ход подхвачен (живой пузырь есть)");
  check(win.eval("window.__jb") === 0, "jumpBottom не вызван — читающего не швырнуло вниз", win.eval("window.__jb"));
  gw.emit({ session_id: "fr1", admission_id: "admFR", execution_generation: 7, type: "message.complete", seq: 9,
    payload: { text: "ответ", status: "complete" } });
  await sleep(300);
  dom.window.close();
}

async function s63_slow_resume_does_not_hold_blank_history() {
  console.log("\n63. session.resume отвечает медленно (1,8 с), а история уже есть — чат рисуется сразу, не белым экраном");
  const srv = makeServer();
  srv.addSession("sl1", "Медленный resume", { source: "gui" });
  srv.addMsg("sl1", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("sl1", { id: 2, role: "assistant", content: "ответ из истории виден быстро", timestamp: 1001 });
  srv.resumeFor = (sid) => sid === "sl1" ? { running: false, pending: [] } : {};
  const gw = makeGateway(srv);
  gw.resumeDelay = 1800;
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "sl1", hl_sess: "sl1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(100);
  const shownAtBoot = doc.getElementById("log").textContent.includes("ответ из истории виден быстро");
  check(shownAtBoot === true, "история уже на экране, хотя resume ещё не ответил (1800 мс)", doc.getElementById("log").textContent.slice(0, 80));
  await sleep(1700);   /* resume наконец пришёл; тихая перечитка не должна задублировать */
  const n = (doc.getElementById("log").textContent.match(/ответ из истории виден быстро/g) || []).length;
  check(n === 1, "после позднего resume текст ровно один раз", n);
  dom.window.close();
}

async function s64_switch_clears_and_fades_new_chat() {
  console.log("\n64. переключение на другой чат: лента очищается сразу, как раньше, новый чат появляется с fade-анимацией");
  const srv = makeServer();
  srv.addSession("old1", "Старый", { source: "api_server" });
  srv.addMsg("old1", { id: 1, role: "user", content: "старый вопрос", timestamp: 1000 });
  srv.addMsg("old1", { id: 2, role: "assistant", content: "старый ответ на экране", timestamp: 1001 });
  srv.addSession("new1", "Новый", { source: "api_server" });
  srv.addMsg("new1", { id: 1, role: "user", content: "новый вопрос", timestamp: 2000 });
  srv.addMsg("new1", { id: 2, role: "assistant", content: "новый ответ готов", timestamp: 2001 });
  const gw = makeGateway(srv);
  const origFetch = srv.fetch;
  srv.fetch = async (url, opts) => {
    if (String(url).includes("/api/sessions/new1/messages")) await sleep(420);
    return origFetch(url, opts);
  };
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "old1", hl_sess: "old1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  check(doc.getElementById("log").textContent.includes("старый ответ на экране"), "старый чат открыт");
  win.eval("window.__an=0; log.animate=(...a)=>{window.__an++; return { finished: Promise.resolve(), cancel(){} };};");
  win.eval("loadSession('new1')");
  await sleep(100);
  check(doc.querySelectorAll("#log .msg").length === 0, "при осознанном переключении старая лента очищена сразу");
  await sleep(650);
  const txt = doc.getElementById("log").textContent;
  check(txt.includes("новый ответ готов") && !txt.includes("старый ответ на экране"), "после загрузки показан новый чат", txt.slice(0, 120));
  check(win.eval("window.__an") >= 1, "fade-анимация ленты при переключении сохранена", win.eval("window.__an"));
  dom.window.close();
}

async function s65_rapid_tool_chips_growth_not_frozen() {
  console.log("\n65. тулколы идут подряд: рост пузыря не замирает на зафиксированной высоте (отмена прошлого FLIP)");
  const srv = makeServer();
  srv.addSession("gr2", "Рост подряд", { source: "api_server" });
  srv.addMsg("gr2", { id: 1, role: "user", content: "пуск", timestamp: 1000 });
  srv.resumeFor = (sid) => sid === "gr2" ? { running: true,
    pending: [{ admission_id: "admG2", status: "started", text: "пуск", display_kind: null }], execution_generation: 8 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "gr2", hl_sess: "gr2", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom);
  await sleep(700);
  win.eval(`(() => {
    const c = S.runs.get('gr2'); const h = c.agentEl;
    window.__nat = 120;
    h.getBoundingClientRect = () => ({ height: (h.style.height && /px$/.test(h.style.height)) ? parseFloat(h.style.height) : window.__nat,
      width: 300, top: 0, left: 0, right: 300, bottom: 0 });
    window.__h = h;
    animateBubbleGrowth(h, 100);
  })()`);
  await sleep(80);
  const first = JSON.parse(win.eval(`JSON.stringify({h: window.__h.style.height, has: !!window.__h._grow})`));
  check(first.h === "120px" && first.has === true, "первый рост: высота едет к 120px", first);
  /* второй чип пришёл, пока первая анимация ещё активна: стиль зафиксирован на 120px */
  const second = JSON.parse(win.eval(`(() => {
    const h = window.__h;
    window.__nat = 140;
    const before = h.getBoundingClientRect().height;   // как в streamEvents до append: 120
    animateBubbleGrowth(h, before);
    return JSON.stringify({ before, has: !!h._grow });
  })()`));
  check(second.before === 120 && second.has === true, "второй рост начат во время первого", second);
  await sleep(90);
  const mid = JSON.parse(win.eval(`JSON.stringify({h: window.__h.style.height, tr: window.__h.style.transition})`));
  check(mid.h === "140px" && /height/.test(mid.tr), "рост продолжился до новой естественной высоты 140px, а не замер на 120px", mid);
  await sleep(520);
  const done = JSON.parse(win.eval(`JSON.stringify({h: window.__h.style.height, ov: window.__h.style.overflow, tr: window.__h.style.transition, grow: !!window.__h._grow})`));
  check(done.h === "" && done.ov === "" && done.tr === "" && done.grow === false, "после анимации inline-стили сняты", done);
  dom.window.close();
}

async function s67_stale_runs_and_passive_unread_do_not_lie() {
  console.log("\n67. планшет после сна: пассивный busy→idle не перетирает чужое «прочитано», пропущенный финиш не оставляет жёлтую точку");
  const srv = makeServer();
  srv.addSession("cur7", "Текущий", { source: "api_server" });
  srv.addMsg("cur7", { id: 1, role: "user", content: "тут", timestamp: 1000 });
  srv.addSession("oldu", "Давно прочитан", { source: "api_server" });
  srv.addMsg("oldu", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("oldu", { id: 2, role: "assistant", content: "давний ответ", timestamp: 1001 });
  srv.addSession("newu", "Новая", { source: "api_server" });
  srv.addMsg("newu", { id: 1, role: "user", content: "новый вопрос", timestamp: 1002 });
  srv.addMsg("newu", { id: 2, role: "assistant", content: "новый ответ", timestamp: 1003 });
  srv.readAt = { oldu: 12345 };
  srv.readUnread = {};
  const gw = makeGateway(srv);
  gw.receipt = { status: "terminal", outcome: "completed" };
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "cur7", hl_sess: "cur7", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom);
  await sleep(900);
  check(win.eval("WST.up") === true, "сокет поднялся");

  /* пассивный переход busy → idle по сессии, которую уже прочитали на компьютере */
  win.eval("applyBusySet(new Set(['oldu'])); applyBusySet(new Set()); 1");
  await sleep(2100);
  check(!srv.readUnread.oldu && srv.readAt.oldu === 12345,
    "пассивный busy→idle не сбрасывает чужое «прочитано» (last_read_at не обнулён)",
    { unread: srv.readUnread.oldu, at: srv.readAt.oldu });
  check(win.eval("dotClass('oldu')") === "dot", "зелёная точка не залипла на давно прочитанной сессии", win.eval("dotClass('oldu')"));

  /* новая, никогда не отмеченная сессия всё же получает unread после не-watched финиша */
  win.eval("finishMark('newu', false); 1");
  await sleep(2200);
  check(srv.readUnread.newu === true, "новая нетрекнутая сессия после не-watched финиша стала unread", srv.readUnread.newu);

  /* пропущенный финиш: в S.runs завис старый контекст, сервер уже terminal */
  win.eval(`S.runs.set('oldu', { sid:'oldu', runId:'admGhost', done:false, wsAdmission:true,
    agentEl: document.createElement('div'), tools: [], text: '' }); refreshDots(); 1`);
  check(win.eval("dotClass('oldu')") === "dot run", "до сверки у сессии жёлтая точка «в работе»");
  await win.eval("reconcileStaleRuns()");
  await sleep(250);
  check(win.eval("S.runs.has('oldu')") === false, "завершённый пропущенный run убран из S.runs");
  check(win.eval("dotClass('oldu')") !== "dot run", "жёлтая точка пропала без перезапуска", win.eval("dotClass('oldu')"));
  dom.window.close();
}

async function s68_switch_to_busy_chat_shows_typing_immediately() {
  console.log("\n68. переключение в чат с идущей работой: «печатает» видно сразу, не ждём медленный session.resume");
  const srv = makeServer();
  srv.addSession("cur8", "Текущий", { source: "api_server" });
  srv.addMsg("cur8", { id: 1, role: "user", content: "тут", timestamp: 1000 });
  srv.addSession("busy8", "В работе", { source: "api_server" });
  srv.addMsg("busy8", { id: 1, role: "user", content: "старый вопрос", timestamp: 1000 });
  srv.addMsg("busy8", { id: 2, role: "assistant", content: "старый ответ", timestamp: 1001 });
  srv.resumeFor = (sid) => sid === "busy8" ? { running: true,
    pending: [{ admission_id: "admB8", status: "started", text: "новый вопрос", display_kind: null }],
    execution_generation: 9 } : {};
  const gw = makeGateway(srv);
  gw.resumeDelay = 700;                 /* resume отвечает медленно */
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "cur8", hl_sess: "cur8", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(800);
  win.eval("S.busy.add('busy8'); loadSession('busy8');");
  await sleep(140);
  check(doc.querySelectorAll("#log .pending-typing .typing i").length === 3,
    "через 140 мс после переключения «печатает» уже на экране (resume ещё не ответил)", doc.getElementById("log").innerHTML.slice(0, 200));
  await sleep(800);
  check(doc.querySelectorAll("#log .pending-typing").length === 0, "после позднего resume временный плейсхолдер снят");
  check(win.eval("S.runs.has('busy8')") === true, "живой пузырь подхвачен после resume");
  check(doc.querySelectorAll("#log .msg.agent .typing").length === 1, "индикатор живёт уже в живом пузыре", doc.querySelectorAll("#log .msg.agent .typing").length);
  dom.window.close();
}

async function s69_silent_history_update_while_typing_is_smooth() {
  console.log("\n69. тихое обновление во время набора применяется сразу, но плавно: старые узлы не пересоздаются, новое входит с анимацией");
  const srv = makeServer();
  srv.addSession("t69", "Чат", { source: "api_server" });
  srv.addMsg("t69", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("t69", { id: 2, role: "assistant", content: "первый ответ", timestamp: 1001 });
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "t69", hl_sess: "t69", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(800);
  check(doc.getElementById("log").textContent.includes("первый ответ"), "исходная лента на месте");
  win.eval(`window.__anims69 = 0; if (window.Element && Element.prototype) {
    const _a = Element.prototype.animate;
    Element.prototype.animate = function(...args){ window.__anims69++; return _a ? _a.apply(this, args) : { finished: Promise.resolve(), cancel(){} }; };
  }`);
  win.eval("window.__oldAgent69 = document.querySelector('#log .msg.agent');");
  const input = doc.getElementById("input");
  input.textContent = "печатаю следующий вопрос";
  input.dispatchEvent(new win.Event("input", { bubbles: true }));
  srv.addMsg("t69", { id: 3, role: "user", content: "следующий вопрос", timestamp: 1002 });
  srv.addMsg("t69", { id: 4, role: "assistant", content: "второй ответ дописался в базу", timestamp: 1003 });
  await win.eval("loadSession('t69', { silent: true })");
  await sleep(350);
  check(doc.getElementById("log").textContent.includes("второй ответ дописался в базу"),
    "лента обновилась сразу, не дожидаясь очистки поля ввода");
  check(win.eval("window.__oldAgent69 && window.__oldAgent69.isConnected") === true,
    "старый пузырь остался тем же DOM-узлом (не пересобран)");
  check(win.eval("window.__anims69") >= 1, "новый пузырь появился с анимацией (плавно), а не мгновенной подменой", win.eval("window.__anims69"));
  check((doc.getElementById("log").textContent.match(/второй ответ дописался в базу/g) || []).length === 1,
    "новый ответ добавился ровно один раз");
  /* повторная перечитка с теми же данными — DOM не меняется вообще */
  const nodesBefore = doc.querySelectorAll("#log .msg").length;
  const htmlBefore = doc.getElementById("log").innerHTML;
  const animsBefore = win.eval("window.__anims69");
  srv.addMsg("t69", { id: 5, role: "tool", tool_call_id: "x", tool_name: "t", content: "{}", timestamp: 1004 });
  await win.eval("loadSession('t69', { silent: true })");
  await sleep(300);
  check(doc.querySelectorAll("#log .msg").length === nodesBefore && doc.getElementById("log").innerHTML === htmlBefore,
    "те же данные → DOM не изменился ни на узел");
  check(win.eval("window.__anims69") === animsBefore, "и ни одной лишней анимации/рендера не запущено");
  dom.window.close();
}

async function s70_history_update_reuses_live_bubble_and_animates_new() {
  console.log("\n70. тихая перечитка после живого ответа: завершённый пузырь переиспользуется (не мигает), новые пузыри появляются плавно");
  const srv = makeServer();
  srv.addSession("a70", "Чат", { source: "api_server" });
  srv.addMsg("a70", { id: 1, role: "user", content: "старый вопрос", timestamp: 1000 });
  srv.addMsg("a70", { id: 2, role: "assistant", content: "старый ответ", timestamp: 1001 });
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "a70", hl_sess: "a70", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(800);
  win.eval(`window.__anims = 0; if (window.Element && Element.prototype) Element.prototype.animate = function(){ window.__anims++; return { finished: Promise.resolve(), cancel(){} }; };`);
  /* живой пузырь завершившегося хода: в историю он ещё не попал, S.runs уже нет */
  win.eval(`(() => {
    const live = document.createElement('div');
    live.className = 'msg agent';
    live.innerHTML = '<div class="tools"><div class="chip"><span>⚙</span><b>terminal</b><span class="tick">✓</span></div></div><div>готово</div>';
    document.getElementById('log').appendChild(live);
    window.__live70 = live;
  })()`);
  srv.addMsg("a70", { id: 3, role: "user", content: "новый вопрос", timestamp: 1002 });
  srv.addMsg("a70", { id: 4, role: "assistant", content: "готово", timestamp: 1003,
    tool_calls: [{ id: "z1", function: { name: "terminal", arguments: "{}" } }] });
  await win.eval("loadSession('a70', { silent: true })");
  await sleep(350);
  const st = JSON.parse(win.eval(`JSON.stringify({
    same: window.__live70 && window.__live70.isConnected,
    hist: window.__live70 && window.__live70.dataset ? window.__live70.dataset.hist : null,
    agents: document.querySelectorAll('#log .msg.agent').length,
    got: (document.getElementById('log').textContent.match(/готово/g) || []).length
  })`));
  check(st.same === true && st.hist === "1", "завершённый живой пузырь переиспользован как исторический (тот же DOM-узел)", st);
  check(st.agents === 2 && st.got === 1, "дубля пузыря/текста нет: старый ответ + переиспользованный «готово»", st);
  /* новое сообщение истории пришло без набора в поле — должно появиться плавно */
  srv.addMsg("a70", { id: 5, role: "assistant", content: "совсем новое сообщение", timestamp: 1004 });
  const before = win.eval("window.__anims");
  await win.eval("loadSession('a70', { silent: true })");
  await sleep(350);
  check(doc.getElementById("log").textContent.includes("совсем новое сообщение"), "новый пузырь истории на месте");
  check(win.eval("window.__anims") > before, "новый пузырь появился через анимацию (WAAPI animate), а не мгновенной подменой", { before, after: win.eval("window.__anims") });
  check(win.eval("window.__live70.isConnected") === true, "ранее переиспользованный пузырь остался на месте");
  dom.window.close();
}

async function s71_read_dot_self_heals_on_open_chat() {
  console.log("\n71. зелёная точка у открытого на экране чата не залипает: самопрочтение, клик по строке, повтор PATCH");
  const srv = makeServer();
  srv.addSession("c71", "INAV", { source: "local" });
  srv.addMsg("c71", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("c71", { id: 2, role: "assistant", content: "ответ", timestamp: 1001 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "c71", hl_sess: "c71",
    hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(800);

  /* сервер внезапно отдал unread:true для чата, который прямо сейчас открыт и виден */
  srv.readUnread.c71 = true; srv.readAt = srv.readAt || {}; srv.readAt.c71 = 0;
  win.eval("wsFullAt = 0; 1");
  await win.eval("loadSessionList()");
  await sleep(500);
  check(!srv.readUnread.c71, "открытый на экране чат сам дочитывается (PATCH unread:false), зелёная точка не залипает", srv.readUnread.c71);
  check(win.eval("dotClass('c71')") === "dot", "и в списке точки нет", win.eval("dotClass('c71')"));

  /* список загораживает чат (шторка открыта): unread показывается; клик по строке
     уже открытого чата закрывает шторку и снимает точку */
  doc.getElementById("drawer").classList.add("open");
  srv.readUnread.c71 = true; srv.readAt.c71 = 0;
  win.eval("wsFullAt = 0; 1");
  await win.eval("loadSessionList()");
  await sleep(200);
  check(win.eval("dotClass('c71')") === "dot done", "при открытой шторке непрочитанный текущий чат виден зелёным", win.eval("dotClass('c71')"));
  doc.querySelector('#sessions .srow[data-sid="c71"]').click();
  await sleep(350);
  check(!doc.getElementById("drawer").classList.contains("open"), "клик закрыл шторку");
  check(!srv.readUnread.c71 && win.eval("dotClass('c71')") === "dot",
    "клик по строке уже открытого чата снял зелёную точку и на сервере, и локально", { unread: srv.readUnread.c71, dot: win.eval("dotClass('c71')") });

  /* PATCH не дошёл (сеть/502) — повтор, точка не залипает после успешной попытки */
  srv.readUnread.c71 = true; srv.readAt.c71 = 0;
  const orig = srv.fetch; let fail = 1;
  srv.fetch = async (url, opts) => {
    if (String(url).includes("/api/sessions/c71") && opts && String(opts.method).toUpperCase() === "PATCH" && fail > 0){
      fail--;
      return { ok: false, status: 502, json: async () => ({ error: { message: "bad gateway" } }), text: async () => "bad gateway" };
    }
    return orig(url, opts);
  };
  win.eval("setSessionUnread('c71', false, { force: true }); 1");
  await sleep(1200);
  check(!srv.readUnread.c71, "PATCH unread:false повторился после 502 и дошёл до сервера", srv.readUnread.c71);
  dom.window.close();
}

async function s72_old_history_insert_is_silent_and_window_fixed() {
  console.log("\n72. старая история догружается выше: без анимаций и без сдвига чтения; окно запроса истории фиксированное");
  const srv = makeServer();
  srv.addSession("w72", "Старая история", { source: "local" });
  srv.addMsg("w72", { id: 1, role: "user", content: "старый вопрос", timestamp: 1000 });
  srv.addMsg("w72", { id: 2, role: "assistant", content: "старый ответ", timestamp: 1001 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "w72", hl_sess: "w72", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(800);
  win.eval(`window.__anims72 = 0; if (window.Element && Element.prototype) Element.prototype.animate = function(){ window.__anims72++; return { finished: Promise.resolve(), cancel(){} }; };
    window.__scrollSets72 = 0; window.__st72 = 123;
    const lg = document.getElementById('log');
    try { Object.defineProperty(lg, 'scrollTop', { get(){ return window.__st72; }, set(v){ window.__st72 = v; window.__scrollSets72++; }, configurable: true }); } catch {}
    window.__oldMsg72 = document.querySelector('#log .msg.user');`);

  /* выше уже показанной истории появилось старое сообщение (id меньше, timestamp старее) */
  srv.messages.w72.unshift({ id: 0, role: "user", content: "совсем старое сообщение", timestamp: 900 });
  await win.eval("loadSession('w72', { silent: true })");
  await sleep(350);
  check(doc.getElementById("log").textContent.includes("совсем старое сообщение"), "старое сообщение появилось в истории");
  check(win.eval("window.__oldMsg72 && window.__oldMsg72.isConnected") === true, "уже показанные пузыри остались теми же DOM-узлами");
  check(doc.querySelector("#log .msg.user").textContent.includes("совсем старое сообщение"), "старое вставлено выше, перед прежними");
  check(win.eval("window.__anims72") === 0, "вставка выше не анимируется (это не новый контент внизу)", win.eval("window.__anims72"));
  check(win.eval("window.__st72") === 123, "позиция чтения не сдвинулась (scrollTop остался 123)", win.eval("window.__st72"));

  /* повторные тихие перечитки: окно запроса не растёт, число пузырей не меняется */
  await win.eval("loadSession('w72', { silent: true })");
  await sleep(200);
  await win.eval("loadSession('w72', { silent: true })");
  await sleep(250);
  const lims = srv.requests.filter(x => x.path.endsWith("/messages")).map(x => new URLSearchParams(x.search || "").get("limit"));
  check(lims.length >= 2 && lims.every(v => v === "120"), "все запросы истории идут с фиксированным limit=120 (окно не ползёт, как у официала)", lims);
  check(doc.querySelectorAll("#log .msg").length === 3, "пузырей ровно 3 (без повторных догрузок старья)", doc.querySelectorAll("#log .msg").length);

  /* а новое сообщение в хвост — с анимацией */
  srv.addMsg("w72", { id: 3, role: "assistant", content: "новый ответ внизу", timestamp: 1002 });
  await win.eval("loadSession('w72', { silent: true })");
  await sleep(350);
  check(doc.getElementById("log").textContent.includes("новый ответ внизу"), "новый ответ внизу появился");
  check(win.eval("window.__anims72") >= 1, "новое в хвосте появляется с анимацией", win.eval("window.__anims72"));
  dom.window.close();
}

async function s73_hidden_answer_arrived_after_wake_reveals_live() {
  console.log("\n73. ответ сгенерирован пока приложение скрыто: при возврате текст раскрыт кусками .rw, а поздний поток/повторный paint не затирает анимацию");
  const srv = makeServer();
  srv.addSession("r73", "Фон-ответ", { source: "api_server" });
  srv.addMsg("r73", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.resumeFor = (sid) => sid === "r73" ? { running: true,
    pending: [{ admission_id: "admR73", status: "started", text: "вопрос", display_kind: null }],
    execution_generation: 6 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "r73", hl_sess: "r73", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(750);
  check(win.eval("S.runs.has('r73')") === true, "ход в работе, живой пузырь есть");
  const finalText = "Готовый финальный ответ, который модель сгенерировала пока приложение было скрыто: проверил все шаги, сверил результат и собрал всё целиком без пропусков.";
  let hidden = false;
  Object.defineProperty(doc, "visibilityState", { get: () => hidden ? "hidden" : "visible", configurable: true });
  hidden = true;
  doc.dispatchEvent(new win.Event("visibilitychange"));
  await sleep(120);
  /* пока скрыто: ответ дописался в базу; события потока до приложения не дошли */
  srv.addMsg("r73", { id: 20, role: "assistant", content: finalText, timestamp: Math.floor(Date.now() / 1000) + 4 });
  hidden = false;
  doc.dispatchEvent(new win.Event("visibilitychange"));
  await sleep(420);
  const first = JSON.parse(win.eval(`(() => {
    const logEl = document.getElementById('log');
    const bubble = [...logEl.querySelectorAll('.msg.agent')].pop();
    return JSON.stringify({ text: logEl.textContent,
      count: (logEl.textContent.match(/Готовый финальный ответ/g) || []).length,
      rw: bubble ? bubble.querySelectorAll('.rw').length : 0,
      host: !!(bubble && bubble.querySelector('.revealHost')) });
  })()`));
  check(first.count === 1 && first.text.includes("Готовый финальный ответ"), "финальный ответ виден один раз", first.count);
  check(first.rw >= 2 && first.host, "при возврате из фона текст раскрыт кусками .rw (плавное построчное появление)", { rw: first.rw, host: first.host });
  /* теперь приходят запоздалые события потока (replay дельт/финиш) и перечитка */
  gw.emit({ session_id: "r73", admission_id: "admR73", execution_generation: 6, seq: 1,
    type: "message.delta", payload: { text: finalText } });
  await sleep(80);
  gw.emit({ session_id: "r73", admission_id: "admR73", execution_generation: 6, seq: 2,
    type: "message.complete", payload: { text: finalText, status: "complete" } });
  await sleep(1500);
  const after = JSON.parse(win.eval(`(() => {
    const logEl = document.getElementById('log');
    const bubble = [...logEl.querySelectorAll('.msg.agent')].pop();
    return JSON.stringify({ rw: bubble ? bubble.querySelectorAll('.rw').length : 0,
      host: !!(bubble && bubble.querySelector('.revealHost')),
      count: (logEl.textContent.match(/Готовый финальный ответ/g) || []).length });
  })()`));
  check(after.count === 1, "текст не задвоился после replay-событий", after.count);
  check(after.rw >= 2 && after.host, "поздний поток/finish и фоновая перечитка не затёрли .rw-раскрытие", after);
  dom.window.close();
}

async function s18_projects_view_and_tags() {
  console.log("\n18. проекты: метка в общем списке, экран проектов, сессии проекта, чат в проекте");
  const srv = makeServer();
  srv.addSession("p1s", "Чат про клиент", { started_at: 1000, last_active: 9000, source: "telegram" });
  srv.addMsg("p1s", { id: 1, role: "user", content: "раз", timestamp: 1000 });
  srv.addSession("other", "Обычный чат", { started_at: 5000, last_active: 4000 });
  srv.addMsg("other", { id: 2, role: "user", content: "два", timestamp: 2000 });
  srv.projects = [{ id: "p_1", slug: "hermes-lite", name: "hermes-lite", color: "#2fa84f",
    primary_path: "/root/hermes-lite", folders: ["/root/hermes-lite"], count: 1 }];
  srv.membership = { p1s: "p_1" };
  srv.projectSessions = { p_1: [{ id: "p1s", title: "Чат про клиент", source: "telegram",
    started_at: 1000, last_active: 9000, last_user_at: 0, message_count: 1, model: null, running: false }] };
  const gw = makeGateway(srv);
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "other", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(600);
  check(win.eval("WST.up") === true, "сокет поднялся");
  await ev(dom, "loadSessionList()");
  await sleep(400);
  /* метка проекта в общем списке: только цветная полоска у привязанной сессии */
  const tagged = [...doc.querySelectorAll("#sessions .srow")].filter(r => r.classList.contains("proj"));
  check(tagged.length === 1 && tagged[0].dataset.sid === "p1s", "цветная метка проекта только у сессии проекта", tagged.map(r => r.dataset.sid));
  check(!!tagged[0] && tagged[0].title === "hermes-lite", "имя проекта — в подсказке строки", tagged[0] && tagged[0].title);
  check(!doc.querySelector("#sessions .ptag"), "текстовой пилюли проекта в строке нет");
  check(doc.getElementById("btn-projects").hidden === false, "кнопка «Проекты» видна");
  /* экран проектов */
  doc.getElementById("btn-projects").click();
  await sleep(300);
  check(win.eval("listView") === "projects", "открылся экран проектов", win.eval("listView"));
  check(doc.getElementById("dhead-title").textContent === "Проекты", "заголовок «Проекты»", doc.getElementById("dhead-title").textContent);
  const prows = doc.querySelectorAll("#sessions .prow");
  check(prows.length === 1 && (prows[0].textContent || "").includes("hermes-lite"), "в списке проектов 1 проект", prows.length);
  /* проект: только его сессии + кнопка «Чат в проекте» */
  prows[0].querySelector(".meta").click();
  await sleep(300);
  check(win.eval("listView") === "project" && win.eval("viewPid") === "p_1", "открыт проект", win.eval("listView"));
  const srows = doc.querySelectorAll("#sessions .srow[data-sid]");
  check(srows.length === 1 && srows[0].dataset.sid === "p1s", "в проекте только его сессия", [...srows].map(r => r.dataset.sid));
  check(!doc.querySelector("#sessions .srow.proj"), "внутри проекта цветная метка не дублируется");
  check((doc.getElementById("btn-new2").textContent || "").includes("Чат в проекте"),
    "кнопка создания внутри проекта", doc.getElementById("btn-new2").textContent);
  /* создать чат в проекте: окно открывается без сессии; session.create с project_id/cwd — по первой отправке */
  doc.getElementById("btn-new2").click();
  await sleep(250);
  check(!gw.sent.some(m => m.method === "session.create"),
    "кнопка «Чат в проекте» открывает окно без создания сессии до отправки");
  check(win.eval("S.sessionId") === "", "id ещё не создан");
  doc.getElementById("input").textContent = "вопрос в проекте";
  doc.getElementById("input").dispatchEvent(new win.Event("input", { bubbles: true }));
  doc.getElementById("send").click();
  await sleep(500);
  const sc = gw.sent.filter(m => m.method === "session.create").pop();
  check(!!sc && sc.params.project_id === "p_1" && sc.params.cwd === "/root/hermes-lite",
    "session.create ушёл с project_id и cwd проекта по первой отправке", sc && sc.params);
  const hasNew = [...doc.querySelectorAll("#sessions .srow")].some(r => (r.textContent || "").includes("Новый чат"));
  check(hasNew, "новый чат сразу в списке проекта после отправки");
  /* назад: проект -> проекты -> все сессии */
  doc.getElementById("btn-back").click();
  await sleep(200);
  check(win.eval("listView") === "projects" && doc.getElementById("dhead-title").textContent === "Проекты",
    "назад в список проектов", win.eval("listView"));
  doc.getElementById("btn-back").click();
  await sleep(400);
  check(win.eval("listView") === "all" && doc.getElementById("dhead-title").textContent === "Сессии",
    "назад в общий список", win.eval("listView"));
  dom.window.close();
}

async function s19_project_edit_name_and_color() {
  console.log("\n19. правка проекта из веба: переименование и цвет (projects.update по сокету)");
  const srv = makeServer();
  srv.addSession("e1", "Чат проекта", { started_at: 1000, last_active: 9000, source: "local" });
  srv.addMsg("e1", { id: 1, role: "user", content: "раз", timestamp: 1000 });
  srv.projects = [{ id: "p_1", slug: "hermes-lite", name: "hermes-lite", color: null,
    primary_path: "/root/hermes-lite", folders: ["/root/hermes-lite"], count: 1 }];
  srv.membership = { e1: "p_1" };
  srv.projectSessions = { p_1: [{ id: "e1", title: "Чат проекта", source: "local",
    started_at: 1000, last_active: 9000, last_user_at: 0, message_count: 1, model: null, running: false }] };
  const gw = makeGateway(srv);
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "e1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(600);
  await ev(dom, "loadSessionList()");
  await sleep(400);
  doc.getElementById("btn-projects").click();
  await sleep(300);
  const row = doc.querySelector("#sessions .prow");
  check(!!row && !!row.querySelector(".pedit"), "у проекта есть кнопка-карандаш");
  row.querySelector(".pedit").click();
  await sleep(200);
  check(win.eval("listView") === "edit" && doc.getElementById("dhead-title").textContent === "Проект",
    "открылась форма правки", win.eval("listView"));
  const inp = doc.getElementById("pe-name");
  check(!!inp && inp.value === "hermes-lite", "поле названия заполнено текущим именем", inp && inp.value);
  const sws = doc.querySelectorAll("#sessions .swatch[data-color]");
  check(sws.length === 9, "9 цветовых вариантов (8 цветов + авто)", sws.length);
  inp.value = "Веб клиент";
  doc.querySelector('#sessions .swatch[data-color="#c678dd"]').click();
  doc.getElementById("pe-save").click();
  await sleep(400);
  const upd = gw.sent.filter(m => m.method === "projects.update").pop();
  check(!!upd && upd.params.id === "p_1" && upd.params.name === "Веб клиент" && upd.params.color === "#c678dd",
    "projects.update ушёл с id, новым именем и цветом", upd && upd.params);
  check(win.eval("listView") === "projects" && (doc.querySelector("#sessions .prow").textContent || "").includes("Веб клиент"),
    "после сохранения вернулись к проектам, имя обновилось");
  /* назад в общий список — метка с новым именем и цветом */
  doc.getElementById("btn-back").click();
  await sleep(200);
  await ev(dom, "loadSessionList()");
  await sleep(400);
  const tag = doc.querySelector("#sessions .srow[data-sid]");
  check(!!tag && tag.classList.contains("proj") && tag.title === "Веб клиент", "в общем списке метка с новым именем проекта", tag && tag.title);
  check(!!tag && /--pc:\s*#c678dd/i.test(tag.getAttribute("style") || ""), "цвет метки — выбранный", tag && tag.getAttribute("style"));
  /* отмена: ничего не отправляется */
  doc.getElementById("btn-projects").click();
  await sleep(200);
  doc.querySelector("#sessions .prow .pedit").click();
  await sleep(200);
  doc.getElementById("pe-name").value = "Другое имя";
  doc.getElementById("pe-cancel").click();
  await sleep(200);
  const nUpd = gw.sent.filter(m => m.method === "projects.update").length;
  check(nUpd === 1 && win.eval("listView") === "projects", "«Отмена» не шлёт projects.update", nUpd);
  /* открытие списка из проекта (кнопка/свайп) всегда показывает главный список */
  win.eval("listView = 'project'; viewPid = 'p_1'; projCrumbs(); openDrawer();");
  await sleep(250);
  check(win.eval("listView") === "all" && doc.getElementById("dhead-title").textContent === "Сессии"
    && doc.getElementById("btn-back").hidden === true,
    "открытие списка из проекта возвращает главный список сессий",
    win.eval("listView") + " / " + doc.getElementById("dhead-title").textContent);
  dom.window.close();
}

async function s30_rename_and_footer_version() {
  console.log("\n30. карандаш в шапке переименовывает чат (PATCH); в подвале списка только версия");
  const srv = makeServer();
  srv.addSession("n1", "Старый чат", { started_at: 1000, last_active: 2000 });
  srv.addMsg("n1", { id: 1, role: "user", content: "привет", timestamp: 1000 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "n1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(500);
  await ev(dom, "loadSessionList()");
  await sleep(300);
  const BUILD = win.eval("BUILD");
  check(doc.getElementById("dfoot-info").textContent === BUILD, "в подвале списка только версия", doc.getElementById("dfoot-info").textContent);
  const rowMeta = doc.querySelector('#sessions .srow[data-sid="n1"] .meta');
  check(!!rowMeta && rowMeta.textContent.trim() === "Старый чат",
    "в строке сессии только название — без даты и счётчика сообщений", rowMeta && rowMeta.textContent);
  check(!doc.getElementById("btn-new"), "плюса в шапке больше нет");
  const rb = doc.getElementById("btn-rename");
  check(!!rb && rb.getAttribute("aria-label") === "Переименовать чат" && !!rb.querySelector("svg path"), "в шапке карандаш переименования");
  rb.click();
  await sleep(50);
  const inp = doc.getElementById("h-rename");
  check(!inp.hidden && inp.classList.contains("on") && doc.getElementById("h-title").hidden, "поле переименования открылось вместо заголовка");
  check(inp.value === "Старый чат", "поле заполнено текущим названием", inp.value);
  inp.value = "Новое имя";
  inp.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await sleep(300);
  const patches = srv.requests.filter(r => r.method === "PATCH" && r.path === "/api/sessions/n1" && r.body && "title" in r.body);
  check(patches.length === 1 && patches[0].body && patches[0].body.title === "Новое имя", "PATCH ушёл с новым названием", patches.map(x => x.body));
  check(doc.getElementById("h-title").textContent === "Новое имя" && inp.hidden && !inp.classList.contains("on"), "заголовок обновился, поле закрылось", doc.getElementById("h-title").textContent);
  const row = doc.querySelector('#sessions .srow[data-sid="n1"] .t');
  check(!!row && row.textContent === "Новое имя", "строка списка обновилась сразу", row && row.textContent);
  check(doc.getElementById("dfoot-info").textContent === BUILD, "подвал по-прежнему только версия", doc.getElementById("dfoot-info").textContent);
  /* Esc — отмена, без запроса */
  rb.click(); await sleep(50);
  inp.value = "Не сохранять";
  inp.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await sleep(200);
  check(srv.requests.filter(r => r.method === "PATCH" && r.body && "title" in r.body).length === 1 && doc.getElementById("h-title").textContent === "Новое имя", "Esc отменил правку без запроса");
  /* потеря фокуса сохраняет */
  rb.click(); await sleep(50);
  inp.value = "Потеря фокуса";
  inp.dispatchEvent(new win.Event("blur"));
  await sleep(300);
  check(srv.requests.filter(r => r.method === "PATCH" && r.body && "title" in r.body).length === 2 && doc.getElementById("h-title").textContent === "Потеря фокуса", "blur сохранил название", doc.getElementById("h-title").textContent);
  /* кнопка под списком открывает новое окно, но сессию пока не создаёт */
  doc.getElementById("btn-new2").click();
  await sleep(300);
  check(!srv.requests.some(r => r.method === "POST" && r.path === "/api/sessions"),
    "кнопка под списком открывает новый чат без создания сессии до отправки");
  check(win.eval("S.sessionId") === "", "пустая сессия на сервере ещё не создана");
  check(doc.activeElement === doc.getElementById("input"), "после «Новый чат» курсор сразу в поле ввода", doc.activeElement && doc.activeElement.id);
  /* клик по любой части строки (точка справа), а не только по названию */
  doc.querySelector('#sessions .srow[data-sid="n1"] .dot').click();
  await sleep(300);
  check(win.eval("S.sessionId") === "n1", "клик по точке строки открывает сессию", win.eval("S.sessionId"));
  dom.window.close();
}

async function s66_search_spotlight() {
  console.log("\n66. поиск по чатам: иконка в шапке списка, спотлайт, 3+ символа, клик открывает чат");
  const srv = makeServer();
  srv.addSession("s1", "Курсы валют", { started_at: 1000, last_active: 2000 });
  srv.addMsg("s1", { id: 1, role: "user", content: "привет", timestamp: 1000 });
  srv.addMsg("s1", { id: 2, role: "assistant", content: "Да, моргание клавиатуры лечится отключением лишнего рендера", timestamp: 1100 });
  srv.addSession("s2", "Погода на неделю", { started_at: 1500, last_active: 1600 });
  srv.addMsg("s2", { id: 3, role: "user", content: "что там с погодой", timestamp: 1500 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "s2", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(500);
  const btn = doc.getElementById("btn-search");
  check(!!btn && !!btn.querySelector("svg") && !btn.textContent.trim(), "в шапке списка иконка поиска без текста");
  check(doc.querySelector("#drawer .dhead #btn-search") && !doc.querySelector(".dfoot #btn-search"),
    "иконка поиска в .dhead, подвал не тронут");
  check(doc.getElementById("search").hidden, "спотлайт изначально скрыт");
  btn.click();
  await sleep(60);
  const box = doc.getElementById("search"), inp = doc.getElementById("s-input");
  check(!box.hidden, "клик по иконке открывает спотлайт");
  check(doc.activeElement === inp, "курсор сразу в поле поиска", doc.activeElement && doc.activeElement.id);
  check(doc.querySelector("#s-results .sr-empty").textContent.includes("Начните печатать"), "подсказка на пустом поле");
  /* меньше 3 символов — запроса нет */
  inp.value = "мо";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  await sleep(400);
  check(srv.requests.filter(r => r.path === "/sessions/search").length === 0, "от 3 символов: короткий запрос не уходит");
  check(doc.querySelector("#s-results .sr-empty").textContent.includes("3"), "подсказка «минимум 3 символа»");
  /* от 3 символов: debounce → запрос → результаты со сниппетом и <mark> */
  inp.value = "морг";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  await sleep(120);
  check(srv.requests.filter(r => r.path === "/sessions/search").length === 0, "запрос ждёт паузу после ввода (debounce)");
  check(!doc.getElementById("s-spin").hidden, "пока идёт поиск — спиннер");
  await sleep(450);
  const reqs = srv.requests.filter(r => r.path === "/sessions/search");
  check(reqs.length === 1 && decodeURIComponent(reqs[0].search).includes("q=морг"), "ушёл GET /sessions/search?q=морг", reqs.map(r => r.search));
  const items = doc.querySelectorAll("#s-results .sr-item");
  check(items.length === 1 && items[0].dataset.sid === "s1", "найдена одна сессия", items.length);
  check(items[0].querySelector(".sr-t").textContent === "Курсы валют", "в строке заголовок сессии");
  const mark = items[0].querySelector(".sr-s mark");
  check(!!mark && mark.textContent === "морг", "совпадение подсвечено <mark>", items[0].querySelector(".sr-s").innerHTML);
  check(doc.getElementById("s-spin").hidden, "спиннер скрыт после ответа");
  /* клик по результату: спотлайт и drawer закрылись, чат открылся */
  items[0].click();
  await sleep(400);
  check(box.hidden, "клик по результату закрывает спотлайт");
  check(!doc.getElementById("drawer").classList.contains("open"), "drawer закрыт после выбора");
  check(win.eval("S.sessionId") === "s1", "выбранный чат открылся", win.eval("S.sessionId"));
  /* Esc закрывает; совпадение по названию без сниппета */
  btn.click();
  await sleep(60);
  check(inp.value === "", "новое открытие — поле снова пустое");
  inp.value = "Погода";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  await sleep(500);
  const items2 = doc.querySelectorAll("#s-results .sr-item");
  check(items2.length === 1 && items2[0].querySelector(".sr-t").textContent === "Погода на неделю", "находит по названию");
  check(items2[0].querySelector(".sr-s").innerHTML === "", "для совпадения в названии сниппет пустой");
  inp.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await sleep(60);
  check(box.hidden, "Esc закрывает спотлайт");
  /* Enter открывает выбранный результат с клавиатуры */
  btn.click(); await sleep(60);
  inp.value = "морг";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  await sleep(450);
  inp.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await sleep(300);
  check(box.hidden && win.eval("S.sessionId") === "s1", "Enter открывает первый результат");
  /* «ничего не нашлось» и крестик */
  btn.click(); await sleep(60);
  inp.value = "абвгд";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  await sleep(500);
  check(doc.querySelector("#s-results .sr-empty").textContent.includes("Ничего не нашлось"), "пустой результат — сообщение");
  inp.value = "погода";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  await sleep(50);
  doc.getElementById("s-x").click();
  await sleep(400);
  check(inp.value === "" && doc.getElementById("s-x").hidden, "крестик очищает поле");
  check(doc.querySelector("#s-results .sr-empty").textContent.includes("Начните печатать"), "после очистки — снова подсказка");
  /* подвал: версия на месте, поиск не отгрыз ему место */
  check(doc.getElementById("dfoot-info").textContent === win.eval("BUILD"), "подвал списка по-прежнему только версия");
  dom.window.close();
}

async function s74_hidden_tool_chips_reveal_on_wake() {
  console.log("\n74. тулколы пришли пока приложение скрыто: на возврате чипы появляются по очереди (fresh + задержки), возврат не гасит анимацию");
  const srv = makeServer();
  srv.addSession("r74", "Фон-тулколы", { source: "api_server" });
  srv.addMsg("r74", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.resumeFor = (sid) => sid === "r74" ? { running: true,
    pending: [{ admission_id: "adm74", status: "started", display_kind: null }], execution_generation: 5 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "r74", hl_sess: "r74", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  check(win.eval("S.runs.has('r74')") === true, "живой ход есть");
  let hidden = false;
  Object.defineProperty(doc, "visibilityState", { get: () => hidden ? "hidden" : "visible", configurable: true });
  hidden = true;
  doc.dispatchEvent(new win.Event("visibilitychange"));
  await sleep(80);
  /* два инструмента начались, пока приложение скрыто; поток/SSE усыплён */
  for (let i = 1; i <= 2; i++) {
    gw.emit({ session_id: "r74", admission_id: "adm74", execution_generation: 5, seq: i, type: "tool.start",
      payload: { name: "terminal", tool_id: "h" + i, context: "шаг " + i, args: { command: "echo " + i } } });
  }
  await sleep(180);
  hidden = false;
  doc.dispatchEvent(new win.Event("visibilitychange"));
  await sleep(1800);   /* поток переподключается и догоняет оба tool.start */
  const hid = JSON.parse(win.eval(`(() => {
    const chips = [...document.querySelectorAll('#log .msg.agent .chip')];
    return JSON.stringify({ n: chips.length, fresh: chips.filter(c => c.classList.contains("fresh")).length,
      pend: chips.filter(c => c.classList.contains("pend")).length,
      delays: chips.map(c => c.style.animationDelay), animNone: chips.map(c => c.style.animation) });
  })()`));
  check(hid.n === 2, "догнанные чипы созданы в живом пузыре", hid);
  check(hid.fresh === 2, "на возврате чипы с fresh-анимацией", hid);
  check(hid.delays[0] === "0ms" && hid.delays[1] === "70ms", "появляются по очереди: 0мс и 70мс", hid.delays);
  check(hid.animNone.every(a => a !== "none"), "возврат/calmAnimations не погасили свежую анимацию", hid.animNone);
  check(hid.pend === 0, "после проявления .pend снят (чипы видимы)", hid.pend);
  win.eval("window.__chips74 = [...document.querySelectorAll('#log .msg.agent .chip')]; 1");
  /* серия тулколов на виду тоже идёт по очереди */
  for (let i = 3; i <= 4; i++) {
    gw.emit({ session_id: "r74", admission_id: "adm74", execution_generation: 5, seq: i, type: "tool.start",
      payload: { name: "terminal", tool_id: "h" + i, context: "шаг " + i, args: { command: "echo " + i } } });
  }
  await sleep(180);
  const live = JSON.parse(win.eval(`(() => {
    const chips = [...document.querySelectorAll('#log .msg.agent .chip')];
    const last = chips.slice(-2);
    return JSON.stringify({ n: chips.length, oldSame: chips.slice(0, 2).every(c => window.__chips74.includes(c)),
      fresh: last.filter(c => c.classList.contains("fresh")).length,
      delays: last.map(c => c.style.animationDelay) });
  })()`));
  check(live.n === 4 && live.oldSame === true, "старые чипы те же DOM-узлы, добавлены 2 новых", live);
  check(live.fresh === 2, "новые видимые тулколы тоже с fresh", live);
  check(live.delays[0] === "0ms" && live.delays[1] === "70ms", "пачка видимых чипов появляется по очереди", live.delays);
  /* если событие всё же обработалось, пока пузырь не на экране (detached/другой чат),
     чип не анимируется, а ждёт возврата и потом проявляется */
  win.eval("S.runs.get('r74').detached = true; 1");
  gw.emit({ session_id: "r74", admission_id: "adm74", execution_generation: 5, seq: 5, type: "tool.start",
    payload: { name: "terminal", tool_id: "h5", context: "шаг 5", args: { command: "echo 5" } } });
  await sleep(180);
  const away = JSON.parse(win.eval(`(() => {
    const chips = [...document.querySelectorAll('#log .msg.agent .chip')];
    const last = chips[chips.length - 1];
    const ctx = S.runs.get('r74');
    const p = ctx && ctx.parts && ctx.parts.find(x => x && x.id === "h5");
    return JSON.stringify({ n: chips.length, fresh: last && last.classList.contains("fresh"),
      pend: !!(last && last.classList.contains("pend")), pending: !!(p && p._pendingChipReveal) });
  })()`));
  check(away.n === 5 && away.fresh === false && away.pending === true && away.pend === true,
    "пока пузырь не на экране — чип без fresh, скрыт .pend и помечен pending", away);
  win.eval("S.runs.get('r74').detached = false; flushPendingReveals(S.runs.get('r74')); 1");
  await sleep(60);
  const back = JSON.parse(win.eval(`(() => {
    const chips = [...document.querySelectorAll('#log .msg.agent .chip')];
    const last = chips[chips.length - 1];
    return JSON.stringify({ n: chips.length, fresh: last && last.classList.contains("fresh"),
      pend: !!(last && last.classList.contains("pend")), delay: last && last.style.animationDelay });
  })()`));
  check(back.n === 5 && back.fresh === true && back.delay === "0ms" && back.pend === false,
    "после возврата отложенный чип получает fresh-анимацию (.pend снят)", back);
  dom.window.close();
}

async function s75_ws_images_and_files() {
  console.log("\n75. вложения через WS: нативная картинка уходит в image.attach_bytes без пережатия в JPEG, любой файл — через file.attach с @file:-ссылкой");
  const srv = makeServer();
  srv.addSession("att1", "Вложения", { source: "api_server" });
  srv.addMsg("att1", { id: 1, role: "user", content: "старт", timestamp: 1000 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "att1", hl_sess: "att1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  check(win.eval("document.getElementById('file').getAttribute('accept')") === null,
    "выбор файла больше не ограничен image/* (с компа и с телефона можно любой файл)");
  const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1ZkAAAAASUVORK5CYII=";
  win.eval(`attachFile(new File([Uint8Array.from(atob('${pngB64}'), c => c.charCodeAt(0))], "dot.png", { type: "image/png" }))`);
  await sleep(150);
  const p = JSON.parse(win.eval(`JSON.stringify({ kind: pending && pending.kind, mime: pending && pending.mime,
    native: !!(pending && pending.native), url: pending && pending.dataUrl.slice(0, 30),
    box: document.getElementById("attach-preview").hidden, imgHidden: document.getElementById("attach-img").hidden })`));
  check(p.kind === "image" && p.mime === "image/png" && p.native === true
    && p.url === "data:image/png;base64,iVBORw0K", "PNG до 20 МБ остаётся PNG (не пережат в JPEG)", p);
  check(p.box === false && p.imgHidden === false, "превью картинки показано", p);
  win.eval(`document.getElementById("input").textContent = "смотри"; document.getElementById("input").dispatchEvent(new Event("input", { bubbles: true })); 1`);
  win.eval("window.__send75 = send(); 1");
  await sleep(450);
  const imgCall = (gw.images || [])[0];
  const sub1 = gw.sent.filter(m => m.method === "prompt.submit").pop();
  check(!!imgCall && imgCall.session_id === "att1", "вызван image.attach_bytes для сессии", imgCall && imgCall.session_id);
  check(imgCall && imgCall.content_base64 === pngB64 && imgCall.filename === "dot.png" && imgCall.ext === "png",
    "в image.attach_bytes ушли исходные PNG-байты и имя", imgCall && { name: imgCall.filename, ext: imgCall.ext, len: (imgCall.content_base64 || "").length });
  check(sub1 && sub1.params.text === "смотри", "prompt.submit ушёл с текстом и без предупреждения-обрезки", sub1 && sub1.params);
  const ub = JSON.parse(win.eval(`(() => {
    const img = document.querySelector("#log .msg.user .sent-img");
    return JSON.stringify({ hasImg: !!img, src: img ? img.getAttribute("src").slice(0, 30) : "",
      pending: pending });
  })()`));
  check(ub.hasImg === true && ub.src === "data:image/png;base64,iVBORw0K", "в пузыре пользователя сразу видно фото", ub.src);
  check(ub.pending === null, "после отправки вложение очищено");
  /* завершаем первый прогон, чтобы отправить файл */
  const aid1 = gw.lastSubmit && gw.lastSubmit.aid;
  gw.emit({ session_id: "att1", admission_id: aid1, type: "message.complete", payload: { text: "ок", status: "complete" } });
  await sleep(500);
  win.eval(`S.runs.delete("att1"); 1`);
  win.eval(`attachFile(new File(["привет"], "doc.txt", { type: "text/plain" }))`);
  await sleep(150);
  const f = JSON.parse(win.eval(`JSON.stringify({ kind: pending && pending.kind, name: pending && pending.name,
    box: document.getElementById("attach-preview").hidden, fileHidden: document.getElementById("attach-file").hidden,
    fname: document.getElementById("attach-file-name").textContent })`));
  check(f.kind === "file" && f.name === "doc.txt" && f.box === false && f.fileHidden === false
    && f.fname.includes("doc.txt"), "обычный файл показывается в превью с именем", f);
  win.eval(`document.getElementById("input").textContent = "вот файл"; document.getElementById("input").dispatchEvent(new Event("input", { bubbles: true })); 1`);
  win.eval("window.__send75b = send(); 1");
  await sleep(450);
  const fileCall = (gw.files || [])[0];
  const sub2 = gw.sent.filter(m => m.method === "prompt.submit").pop();
  check(!!fileCall && fileCall.session_id === "att1" && fileCall.name === "doc.txt"
    && String(fileCall.data_url || "").startsWith("data:text/plain;base64,"), "файл ушёл в file.attach с data_url и именем", fileCall && { name: fileCall.name, url: String(fileCall.data_url || "").slice(0, 30) });
  check(sub2 && sub2.params.text.includes("вот файл") && sub2.params.text.includes("@file:doc.txt"),
    "к тексту prompt.submit добавлен ref_text @file:doc.txt", sub2 && sub2.params.text);
  const ub2 = JSON.parse(win.eval(`(() => {
    const fl = document.querySelector("#log .msg.user .sent-file");
    return JSON.stringify({ hasFile: !!fl, text: fl ? fl.textContent : "" });
  })()`));
  check(ub2.hasFile === true && ub2.text.includes("doc.txt"), "в пузыре пользователя видна плашка файла", ub2);
  dom.window.close();
}

async function s80k_open_drawer_hides_keyboard() {
  console.log("\n80к. открытие списка сессий снимает фокус с поля ввода (клавиатура уходит)");
  const srv = makeServer();
  srv.addSession("kb1", "Чат клавиатуры", { source: "telegram" });
  srv.addMsg("kb1", { id: 1, role: "user", content: "привет", timestamp: 1000 });
  srv.addMsg("kb1", { id: 2, role: "assistant", content: "ответ", timestamp: 1001 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "kb1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(650);
  const inp = doc.getElementById("input");
  inp.focus();
  check(doc.activeElement === inp, "поле ввода в фокусе перед открытием списка");
  doc.getElementById("btn-menu").click();
  await sleep(200);
  check(doc.getElementById("drawer").classList.contains("open"), "список сессий открыт");
  check(doc.activeElement !== inp, "фокус снят с поля ввода (клавиатура закроется)", doc.activeElement && doc.activeElement.id);
  dom.window.close();
}

async function s77_chip_meta_for_bridge_and_skill_manage() {
  console.log("\n77. чипы tool_call и skill_manage показывают вложенный инструмент и аргументы");
  const srv = makeServer();
  srv.addSession("meta1", "Чат чипов", { source: "telegram" });
  srv.addMsg("meta1", { id: 1, role: "user", content: "го", timestamp: 1000 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "meta1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(650);
  const emit = (ev) => gw.emit(Object.assign({ session_id: "meta1", admission_id: "admMeta", execution_generation: 7 }, ev));
  emit({ type: "message.start", seq: 1, payload: {} });
  emit({ type: "tool.start", seq: 2, payload: { tool_id: "tc1", name: "tool_call",
    args: { calls: [{ name: "mcp__olx__olx_search", arguments: { query: "круиз BMW", limit: 30 } }] } } });
  emit({ type: "tool.start", seq: 3, payload: { tool_id: "tc2", name: "skill_manage",
    args: { operations: [{ action: "patch", name: "bmw-f30-technical" }] } } });
  await sleep(250);
  const chips = [...doc.querySelectorAll("#log .chip")].map(c => c.textContent);
  check(chips.some(t => t.includes("mcp__olx__olx_search") && t.includes("круиз BMW")), "tool_call раскрыт в имя и превью вложенного инструмента", chips);
  check(chips.some(t => t.includes("skill_manage") && t.includes("patch bmw-f30-technical")), "skill_manage показывает action и имя навыка", chips);
  /* та же логика для истории */
  const hist = JSON.parse(win.eval(`JSON.stringify((() => {
    const msgs = [
      { id: 2, role: "assistant", content: "", tool_calls: [{ id: "h1", function: { name: "tool_call",
        arguments: JSON.stringify({ calls: [{ name: "mcp__olx__olx_ad", arguments: { id_or_url: "927137080" } }] }) } }] },
      { id: 3, role: "tool", tool_call_id: "h1", tool_name: "tool_call", content: "ok" },
      { id: 4, role: "assistant", content: "", tool_calls: [{ id: "h2", function: { name: "skill_manage",
        arguments: JSON.stringify({ operations: [{ action: "view", name: "hermes-lite-web-client" }] }) } }] },
      { id: 5, role: "tool", tool_call_id: "h2", tool_name: "skill_manage", content: "ok" }
    ];
    return [...chipsFromHistory(msgs).values()].flat();
  })())`));
  check(hist.some(c => c.name === "mcp__olx__olx_ad" && c.pv === "927137080"), "история: tool_call показывает olx_ad и id объявления", hist);
  check(hist.some(c => c.name === "skill_manage" && c.pv === "view hermes-lite-web-client"), "история: skill_manage показывает действие и имя", hist);
  /* остальные инструменты с массивами/вложенными аргументами тоже с превью */
  const more = JSON.parse(win.eval(`JSON.stringify((() => {
    const msgs = [
      { id: 10, role: "assistant", content: "", tool_calls: [{ id: "m1", function: { name: "web_extract",
        arguments: JSON.stringify({ urls: ["https://allegro.pl/x", "https://example.com/y"], char_limit: 12000 }) } }] },
      { id: 11, role: "tool", tool_call_id: "m1", tool_name: "web_extract", content: "ok" },
      { id: 12, role: "assistant", content: "", tool_calls: [{ id: "m2", function: { name: "tool_search",
        arguments: JSON.stringify({ queries: ["allegro search offers"] }) } }] },
      { id: 13, role: "tool", tool_call_id: "m2", tool_name: "tool_search", content: "ok" },
      { id: 14, role: "assistant", content: "", tool_calls: [{ id: "m3", function: { name: "tool_describe",
        arguments: JSON.stringify({ names: ["mcp__olx__olx_search", "mcp__olx__olx_ad"] }) } }] },
      { id: 15, role: "tool", tool_call_id: "m3", tool_name: "tool_describe", content: "ok" },
      { id: 16, role: "assistant", content: "", tool_calls: [{ id: "m4", function: { name: "clarify",
        arguments: JSON.stringify({ questions: [{ question: "Какой вариант?" }] }) } }] },
      { id: 17, role: "tool", tool_call_id: "m4", tool_name: "clarify", content: "ok" }
    ];
    return [...chipsFromHistory(msgs).values()].flat();
  })())`));
  check(more.some(c => c.name === "web_extract" && c.pv.includes("allegro.pl/x") && c.pv.includes("+1")), "web_extract показывает первый URL и +1", more);
  check(more.some(c => c.name === "tool_search" && c.pv.includes("allegro search offers")), "tool_search показывает запрос", more);
  check(more.some(c => c.name === "tool_describe" && c.pv.includes("mcp__olx__olx_search") && c.pv.includes("+1")), "tool_describe показывает имя инструмента", more);
  check(more.some(c => c.name === "clarify" && c.pv.includes("Какой вариант?")), "clarify показывает текст вопроса", more);
  dom.window.close();
}

async function s76_stop_button_ws() {
  console.log("\n76. кнопка «стоп»: session.interrupt с execution_generation, отмена доходит до UI");
  const srv = makeServer();
  srv.addSession("stop1", "Чат стоп", { source: "telegram" });
  srv.addMsg("stop1", { id: 1, role: "user", content: "работай", timestamp: 1000 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "stop1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  const emit = (ev) => gw.emit(Object.assign({ session_id: "stop1", admission_id: "admStop", execution_generation: 7 }, ev));
  emit({ type: "message.start", seq: 1, payload: {} });
  emit({ type: "message.delta", seq: 2, payload: { text: "работаю" } });
  await sleep(250);
  const sb = doc.getElementById("send");
  check(sb.classList.contains("stop"), "во время хода кнопка красная «стоп»");
  check(/<rect[^>]*width="11"[^>]*height="11"/.test(sb.innerHTML), "иконка стоп — заполненный квадрат, не пустая рамка", sb.innerHTML);
  sb.click();
  await sleep(350);
  const st = gw.sent.filter(m => m.method === "session.interrupt").pop();
  check(!!st && st.params.session_id === "stop1" && st.params.execution_generation === 7,
    "session.interrupt ушёл с execution_generation", st && st.params);
  check((doc.getElementById("toast").textContent || "").includes("Останавливаю"), "тост «Останавливаю…» показан", doc.getElementById("toast").textContent);
  emit({ type: "message.complete", seq: 3, payload: { status: "cancelled", text: "работаю" } });
  await sleep(600);
  check(win.eval("S.runs.has('stop1')") === false, "после отмены живой прогон закрыт");
  check(!doc.getElementById("send").classList.contains("stop"), "кнопка вернулась в «отправить»");
  dom.window.close();
}

async function s78_cache_duplicate_user_and_steer_oob() {
  console.log("\n78. кэш/история не задваивают своё сообщение (local+сервер), а steer-OOB с префиксом не остаётся дублем; сеть после кэша без settle-анимации");
  const srv = makeServer();
  srv.addSession("dup78", "Дубль", { source: "api_server" });
  srv.addMsg("dup78", { id: 1, role: "user", content: "старт", timestamp: 1000 });
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "dup78", hl_sess: "dup78", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom);
  await sleep(600);
  const dedupe = JSON.parse(win.eval(`(() => {
    renderHistory([
      { id: 10, role: "user", content: "Одно и то же сообщение", timestamp: 1000 },
      { id: "local-1", role: "user", content: "Одно и то же сообщение", timestamp: 1001 },
      { id: 11, role: "assistant", content: "ответ", timestamp: 1002 }
    ], false, false, "cache");
    return JSON.stringify({ users: [...document.querySelectorAll("#log .msg.user")].map(e => e.textContent.trim()) });
  })()`));
  check(dedupe.users.length === 1 && dedupe.users[0] === "Одно и то же сообщение",
    "local-пузырь и серверный с тем же текстом показываются одним пузырём", dedupe.users);
  const steer = JSON.parse(win.eval(`(() => {
    localPendingUsers.set("x", [{ id: "local-1", role: "user", content: "Тоже без доп текста показывает", timestamp: 1 }]);
    const raw = "[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered once at this position; not tool output and not a new delivery when replayed from conversation history]\\nskill_manage\\n✓ \\n\\nТоже без доп текста показывает\\n[/OUT-OF-BAND USER MESSAGE]";
    const arr = mergeLocalPendingUsers("x", [{ id: 20, role: "user", display_kind: "steer", content: raw, timestamp: 2 }]);
    return JSON.stringify({ n: arr.length, text: cleanText(arr[0].content), pend: (localPendingUsers.get("x") || []).length });
  })()`));
  check(steer.n === 1 && steer.pend === 0 && steer.text.includes("Тоже без доп текста показывает"),
    "OOB-steer с лишним префиксом матчится со своим local-pending и не задваивается", steer);
  const quiet = JSON.parse(win.eval(`(() => {
    window.__anim78 = 0;
    HTMLElement.prototype.animate = function(){ window.__anim78++; return { cancel(){}, finished: Promise.resolve() }; };
    cachePaintAt.set("dup78", Date.now());
    renderHistory([
      { id: 30, role: "user", content: "вопрос A", timestamp: 1000 },
      { id: 31, role: "assistant", content: "ответ A", timestamp: 1001 }
    ], false, false, "cache");
    window.__anim78 = 0;
    /* сеть сразу после кэша меняет assistant-текст того же пузыря: без fade-моргания */
    renderHistory([
      { id: 30, role: "user", content: "вопрос A", timestamp: 1000 },
      { id: 31, role: "assistant", content: "ответ A исправленный", timestamp: 1001 }
    ], false, false, "open");
    return JSON.stringify({ anim: window.__anim78, user: document.querySelectorAll("#log .msg.user").length,
      has: document.getElementById("log").textContent.includes("исправленный") });
  })()`));
  check(quiet.anim === 0 && quiet.has === true && quiet.user === 1,
    "правка после кэш-рендера применяется без histAnimSettle (не мигает), текст обновлён", quiet);
  dom.window.close();
}

async function s79_return_from_hidden_visible_chat_is_read() {
  console.log("\n79. финал пришёл, пока вкладка была скрыта: на возврате видимый чат сам прочитывается, а фоновый чат получает точку");
  const srv = makeServer();
  srv.addSession("ur1", "Сон", { source: "local" });
  srv.addMsg("ur1", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("ur1", { id: 2, role: "assistant", content: "старый ответ", timestamp: 1005 });
  srv.addSession("oth", "Другой", { source: "local" });
  srv.addMsg("oth", { id: 1, role: "user", content: "другой", timestamp: 1000 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "ur1", hl_sess: "ur1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  const countUnreadPatch = () => srv.requests.filter(r => r.method === "PATCH" && r.path === "/api/sessions/ur1"
    && r.body && r.body.unread === false).length;
  const beforePatches = countUnreadPatch();
  let hidden = false;
  Object.defineProperty(doc, "visibilityState", { get: () => hidden ? "hidden" : "visible", configurable: true });
  hidden = true;
  doc.dispatchEvent(new win.Event("visibilitychange"));
  await sleep(100);
  /* пока приложение скрыто, приходит новый финальный ответ */
  srv.addMsg("ur1", { id: 3, role: "assistant", content: "новый финальный ответ", timestamp: Date.now() / 1000 });
  srv.readUnread = srv.readUnread || {};
  srv.readAt = srv.readAt || {};
  srv.readUnread.ur1 = true;
  srv.readAt.ur1 = 0;
  hidden = false;
  doc.dispatchEvent(new win.Event("visibilitychange"));
  await sleep(1400);
  check(doc.getElementById("log").textContent.includes("новый финальный ответ"), "на возврате лента показала новый финал");
  check(countUnreadPatch() > beforePatches,
    "видимый на экране чат сам дочитан: ушёл PATCH unread:false", countUnreadPatch() - beforePatches);
  check(srv.readUnread.ur1 !== true, "на сервере unread снят — и на другом устройстве точка тоже погаснет", srv.readUnread.ur1);
  check(win.eval("dotClass('ur1')") === "dot", "и в списке точки нет", win.eval("dotClass('ur1')"));
  /* а если чат не на экране (ушли в другой), финиш в фоне даёт точку, и её снимает явное открытие */
  await win.eval("loadSession('oth')"); await sleep(350);
  srv.readUnread.ur1 = true; srv.readAt.ur1 = 0;
  win.eval("finishMark('ur1', false); 1");
  await sleep(400);
  check(win.eval("dotClass('ur1')") === "dot done", "финиш в фоне у невидимого чата → зелёная точка", win.eval("dotClass('ur1')"));
  await win.eval("loadSession('ur1')"); await sleep(600);
  check(srv.readUnread.ur1 !== true && win.eval("dotClass('ur1')") === "dot",
    "явное открытие чата снимает зелёную точку", { unread: srv.readUnread.ur1, dot: win.eval("dotClass('ur1')") });
  dom.window.close();
}

async function s80_open_chat_first_time_after_final_reveals() {
  console.log("\n80. открыл чат из списка впервые после нового финального ответа — текст раскрывается кусками .rw; повторно уже без анимации");
  const srv = makeServer();
  srv.addSession("cur80", "Текущий", { source: "local" });
  srv.addMsg("cur80", { id: 1, role: "user", content: "старый вопрос", timestamp: 1000 });
  srv.addMsg("cur80", { id: 2, role: "assistant", content: "старый ответ", timestamp: 1005 });
  srv.addSession("nw80", "Новый ответ", { source: "local" });
  srv.addMsg("nw80", { id: 1, role: "user", content: "вопрос про климат", timestamp: 1000 });
  srv.addMsg("nw80", { id: 2, role: "assistant", content: "прежний короткий ответ", timestamp: 1005 });
  srv.addMsg("nw80", { id: 3, role: "assistant",
    content: "Коротко: по креплению и разъёму это встанет, но по электрике не болт-он, нужна перепиновка и кодирование блока климата.", timestamp: 2000 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: {
      hl_session: "cur80", hl_sess: "cur80", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey",
      hl_final_seen: JSON.stringify({ cur80: "2", nw80: "2" }),
    },
    beforeParse: gw.install });
  const win = W(dom);
  await sleep(600);
  await win.eval("loadSession('nw80')");
  await sleep(500);
  const first = JSON.parse(win.eval(`JSON.stringify({
    rw: document.querySelectorAll("#log .msg.agent .rw").length,
    text: [...document.querySelectorAll("#log .msg.agent")].map(e => e.textContent).join(" | "),
    seen: JSON.parse(localStorage.getItem("hl_final_seen") || "{}").nw80
  })`));
  check(first.rw > 0, "финал при открытии чата раскрыт кусками .rw", first.rw);
  check(first.text.includes("по креплению и разъёму это встанет"), "текст финала на месте", first.text.slice(-120));
  check(String(first.seen) === "3", "финал помечен просмотренным", first.seen);
  await win.eval("loadSession('cur80')"); await sleep(250);
  await win.eval("loadSession('nw80')"); await sleep(500);
  const second = JSON.parse(win.eval(`JSON.stringify({
    rw: document.querySelectorAll("#log .msg.agent .rw").length,
    text: [...document.querySelectorAll("#log .msg.agent")].map(e => e.textContent).join(" | ")
  })`));
  check(second.rw === 0, "повторное открытие того же финала — без .rw-анимации", second.rw);
  check(second.text.includes("по креплению и разъёму это встанет"), "текст при повторном открытии на месте");
  dom.window.close();
}

async function s81_markdown_cache_no_reparse() {
  console.log("\n81. кэш markdown/чипов: возврат в чат из кэша не парсит сообщения заново");
  const srv = makeServer();
  srv.addSession("ca81", "Чат A");
  srv.addMsg("ca81", { id: 1, role: "user", content: "вопрос **жирный**", timestamp: 1000 });
  srv.addMsg("ca81", { id: 2, role: "assistant", content: "делаю", timestamp: 1005,
    tool_calls: [{ id: "c81", function: { name: "read_file", arguments: '{"path":"/root/кэш.txt"}' } }] });
  srv.addMsg("ca81", { id: 3, role: "tool", tool_call_id: "c81", tool_name: "read_file", content: '{"content":"ok"}', timestamp: 1006 });
  srv.addMsg("ca81", { id: 4, role: "assistant", content: "готово, **итог** и `код`", timestamp: 1007 });
  srv.addSession("cb81", "Чат B");
  srv.addMsg("cb81", { id: 1, role: "user", content: "просто вопрос", timestamp: 1100 });
  srv.addMsg("cb81", { id: 2, role: "assistant", content: "просто ответ", timestamp: 1101 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "ca81", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(600);
  check(doc.getElementById("log").innerHTML.includes("<strong>жирный</strong>"), "markdown в первом открытии отрисован");
  /* считаем вызовы marked.parse после прогрева кэша */
  win.eval("window.__pc = 0; const __mp = marked.parse; marked.parse = function(){ window.__pc++; return __mp.apply(this, arguments); };");
  await win.eval("loadSession('cb81')"); await sleep(500);
  const pcB = win.eval("window.__pc");
  win.eval("window.__pc = 0");
  await win.eval("loadSession('ca81')"); await sleep(500);
  const pcBack = win.eval("window.__pc");
  const state = JSON.parse(win.eval(`JSON.stringify({
    text: document.getElementById("log").textContent,
    strong: document.querySelectorAll("#log .msg strong").length,
    chip: (document.querySelector("#log .msg.agent .chip") || {}).textContent || ""
  })`));
  check(pcB > 0, "чат B при первом открытии парсится как обычно", pcB);
  check(pcBack === 0, "возврат в A из кэша — ноль повторных marked.parse", pcBack);
  check(state.text.includes("готово, итог и код") && state.strong >= 2, "markdown из кэша отрисован (жирный/итог)", state.strong);
  check(state.chip.includes("read_file") && state.chip.includes("/root/кэш.txt"), "чип из истории тоже восстановлен из кэша", state.chip);
  /* mdCached: тот же текст второй раз не парсится */
  win.eval("window.__pc = 0");
  const same = win.eval(`(() => { const a = mdCached("**кэш-тест**"); const b = mdCached("**кэш-тест**"); return a === b && window.__pc >= 1; })()`);
  check(same === true, "mdCached повторно отдаёт тот же html без второго разбора", win.eval("window.__pc"));
  dom.window.close();
}

async function s82_rw_spans_survive_soft_history_update() {
  console.log("\n82. раскрытый .rw финал не считается «изменённым» при следующем обновлении истории (soft-diff по каноническому ключу)");
  const srv = makeServer();
  srv.addSession("cur82", "Текущий");
  srv.addMsg("cur82", { id: 1, role: "user", content: "привет", timestamp: 1000 });
  srv.addMsg("cur82", { id: 2, role: "assistant", content: "текущий ответ", timestamp: 1001 });
  srv.addSession("rw82", "Чат с финалом");
  srv.addMsg("rw82", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("rw82", { id: 2, role: "assistant",
    content: "Это длинный финальный ответ, который должен раскрыться кусками после открытия чата, чтобы проверить сохранение анимации при следующем обновлении истории.",
    timestamp: Date.now() / 1000 - 2 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "cur82", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(600);
  await win.eval("loadSession('rw82')"); await sleep(500);
  win.eval("window.__rwNode = document.querySelector('#log .msg.agent'); window.__rwBefore = window.__rwNode ? window.__rwNode.querySelectorAll('.rw').length : 0;");
  const before = win.eval("window.__rwBefore");
  check(before > 0, "финал раскрыт спанами .rw при открытии чата", before);
  /* в чате появились новые сообщения — история меняется, идёт мягкое обновление */
  srv.addMsg("rw82", { id: 3, role: "user", content: "ещё вопрос", timestamp: Date.now() / 1000 + 1 });
  srv.addMsg("rw82", { id: 4, role: "assistant", content: "ещё ответ", timestamp: Date.now() / 1000 + 2 });
  await win.eval("loadSession('rw82')"); await sleep(500);
  const res = JSON.parse(win.eval(`JSON.stringify({
    sameNode: document.querySelector('#log .msg.agent') === window.__rwNode,
    connected: !!(window.__rwNode && window.__rwNode.isConnected),
    rwAfter: window.__rwNode ? window.__rwNode.querySelectorAll('.rw').length : 0,
    text: document.getElementById('log').textContent,
    last: (window.__hlRenderLog || []).filter(e => !e.full).slice(-1)[0] || null
  })`));
  check(res.sameNode && res.connected, "старый пузырь остался тем же DOM-узлом", res);
  check(res.rwAfter === before, "спаны .rw не затёрты (анимация не оборвана)", res.rwAfter + "/" + before);
  check(res.text.includes("ещё вопрос") && res.text.includes("ещё ответ"), "новые сообщения добавлены в ленту");
  check(!!res.last && res.last.changed && res.last.minus === 0 && res.last.plus === 2,
    "обновление добавило 2 пузыря без удаления старых", res.last);
  dom.window.close();
}

async function s83_details_open_survives_soft_history_update() {
  console.log("\n83. открытый пользователем <details> не пересоздаётся при мягком обновлении истории");
  const srv = makeServer();
  srv.addSession("cur83", "Текущий");
  srv.addMsg("cur83", { id: 1, role: "user", content: "привет", timestamp: 1000 });
  srv.addMsg("cur83", { id: 2, role: "assistant", content: "текущий ответ", timestamp: 1001 });
  srv.addSession("dt83", "Чат со спойлером");
  srv.addMsg("dt83", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("dt83", { id: 2, role: "assistant",
    content: "Вступление.\n\n<details><summary>Спойлер</summary>\n\nСкрытый текст внутри спойлера.\n\n</details>\n\nКонец.",
    timestamp: 1001 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "cur83", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(600);
  await win.eval("loadSession('dt83')"); await sleep(500);
  const has = win.eval("(() => { const d = document.querySelector('#log details'); if (!d) return false; d.open = true; window.__det = d; return true; })()");
  check(has === true, "в истории есть <details> и он открыт пользователем");
  srv.addMsg("dt83", { id: 3, role: "user", content: "дальше", timestamp: 1010 });
  srv.addMsg("dt83", { id: 4, role: "assistant", content: "ответ после", timestamp: 1011 });
  await win.eval("loadSession('dt83')"); await sleep(500);
  const res = JSON.parse(win.eval(`JSON.stringify({
    same: document.querySelector('#log details') === window.__det,
    open: !!(window.__det && window.__det.open),
    text: document.getElementById('log').textContent,
    last: (window.__hlRenderLog || []).filter(e => !e.full).slice(-1)[0] || null
  })`));
  check(res.same, "тот же DOM-узел <details>", res);
  check(res.open === true, "<details> остался открытым", res.open);
  check(res.text.includes("Скрытый текст") && res.text.includes("ответ после"), "текст и новое сообщение на месте");
  check(!!res.last && res.last.minus === 0 && res.last.plus === 2, "добавление без пересоздания старого пузыря", res.last);
  dom.window.close();
}

async function s84_live_answer_deferred_and_revealed_on_finish() {
  console.log("\n84. живой ответ не выводится по дельтам: markdown рисуется один раз в конце и красиво раскрывается (.rw)");
  const srv = makeServer();
  srv.addSession("st84", "Чат стрима", { source: "telegram" });
  srv.addMsg("st84", { id: 1, role: "user", content: "расскажи", timestamp: 1000 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "st84", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  const emit = (ev) => gw.emit(Object.assign({ session_id: "st84", admission_id: "adm84", execution_generation: 5 }, ev));
  win.eval("window.__pc = 0; const __mp84 = marked.parse; marked.parse = function(){ window.__pc++; return __mp84.apply(this, arguments); };");
  const finalMd = "## Итог\n\n**Готово**: проверил все шаги, данные совпали, можно пользоваться дальше спокойно.";
  emit({ type: "message.start", seq: 1, payload: {} });
  const chunks = ["## Итог\n\n", "**Готово**: проверил ", "все шаги, данные совпали, ", "можно пользоваться дальше спокойно."];
  let sq = 2;
  for (const c of chunks){ emit({ type: "message.delta", seq: sq++, payload: { text: c } }); await sleep(70); }
  await sleep(250);
  const mid = JSON.parse(win.eval(`JSON.stringify({
    text: document.getElementById("log").textContent,
    typing: document.querySelectorAll("#log .msg.agent .typing").length,
    parse: window.__pc,
    agents: document.querySelectorAll("#log .msg.agent").length,
    pend: String((S.runs.get("st84") || {}).pendText || "")
  })`));
  check(!mid.text.includes("Готово") && !mid.text.includes("Итог"), "во время генерации текст в ленту не выводится", mid.text.slice(-40));
  check(mid.typing === 1, "«печатает» виден всё время генерации", mid.typing);
  check(mid.parse === 0, "markdown на дельтах не парсится вообще", mid.parse);
  check(mid.pend === chunks.join(""), "текст целиком копится в буфере хода");
  check(mid.agents === 1, "один живой пузырь");
  emit({ type: "message.complete", seq: sq++, payload: { text: finalMd, status: "complete" } });
  await sleep(400);
  const fin = JSON.parse(win.eval(`JSON.stringify({
    text: document.getElementById("log").textContent,
    strong: !!document.querySelector("#log .msg.agent strong"),
    h2: !!document.querySelector("#log .msg.agent h2"),
    rw: document.querySelectorAll("#log .msg.agent .rw").length,
    delays: [...document.querySelectorAll("#log .msg.agent .rw")].map(e => parseFloat(e.style.animationDelay) || 0),
    typing: document.querySelectorAll("#log #log .typing, #log .typing").length,
    parse: window.__pc,
    agents: document.querySelectorAll("#log .msg.agent").length
  })`));
  check(fin.text.includes("Готово") && fin.text.includes("проверил все шаги"), "готовый ответ появился после финала");
  check(fin.strong && fin.h2, "markdown отрисован (жирный и заголовок)", fin);
  check(fin.rw >= 3, "длинный ответ раскрывается кусками .rw", fin.rw);
  check(fin.delays.every((v, i) => i === 0 || v >= fin.delays[i - 1]) && new Set(fin.delays).size >= 2,
    "задержки .rw растут (эффект дописывания)", fin.delays);
  check(fin.parse === 1, "markdown всего ответа распарсен ровно один раз (в конце, из кэша)", fin.parse);
  check(fin.typing === 0, "после финала «печатает» нет");
  check(fin.agents === 1, "один пузырь без дублей");
  dom.window.close();
}

async function s85_ws_final_not_revealed_again_on_return() {
  console.log("\n85. финал, показанный в лайве, при переходе в другой чат и возврате не раскрывается .rw второй раз");
  const srv = makeServer();
  srv.addSession("live85", "Живой чат", { source: "local" });
  srv.addMsg("live85", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addSession("cur85", "Другой", { source: "local" });
  srv.addMsg("cur85", { id: 1, role: "user", content: "привет", timestamp: 1100 });
  srv.addMsg("cur85", { id: 2, role: "assistant", content: "ответ в другом", timestamp: 1101 });
  const finalDir = "Готово: проверил все шаги, данные совпали, можно пользоваться дальше спокойно.";
  const gw = makeGateway(srv);
  gw.afterPrompt = (sub) => {
    const emit = (ev) => gw.emit(Object.assign({ session_id: sub.sid }, ev));
    emit({ type: "message.start", seq: 1, payload: { turn_id: "t1" } });
    emit({ type: "message.delta", seq: 2, payload: { text: "Готово: проверил все шаги, " } });
    emit({ type: "message.delta", seq: 3, payload: { text: "данные совпали, можно пользоваться дальше спокойно." } });
    emit({ type: "message.complete", seq: 4, payload: { text: finalDir, status: "complete" } });
    const nowS = Date.now() / 1000;
    srv.addMsg(sub.sid, { id: 20, role: "user", content: sub.text, timestamp: nowS });
    srv.addMsg(sub.sid, { id: 21, role: "assistant", content: finalDir, timestamp: nowS + 0.1 });
  };
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "live85", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install,
  });
  const win = W(dom), doc = win.document;
  await sleep(600);
  doc.getElementById("input").textContent = "скажи итог";
  doc.getElementById("input").dispatchEvent(new win.Event("input", { bubbles: true }));
  await win.eval("send()");
  await sleep(700);
  check(doc.querySelectorAll("#log .msg.agent .rw").length > 0, "в лайве финал раскрыт кусками .rw", doc.querySelectorAll("#log .msg.agent .rw").length);
  check(doc.getElementById("log").textContent.includes("проверил все шаги"), "финал в ленте");
  await win.eval("loadSession('cur85')"); await sleep(500);
  check(doc.getElementById("log").textContent.includes("ответ в другом"), "перешли в другой чат");
  await win.eval("loadSession('live85')"); await sleep(600);
  const res = JSON.parse(win.eval(`JSON.stringify({
    text: document.getElementById("log").textContent,
    rw: document.querySelectorAll("#log .msg.agent .rw").length,
    seen: (() => { try { return JSON.parse(localStorage.getItem("hl_final_seen") || "{}").live85 || null; } catch { return null; } })()
  })`));
  check(res.text.includes("Готово: проверил все шаги"), "финал из истории на месте");
  check(res.rw === 0, "повторного .rw-раскрытия при возврате нет", res.rw);
  check(res.seen === "21", "финал помечен просмотренным (id из истории)", res.seen);
  dom.window.close();
}

async function s86_snapshot_debounced_unchanged_skipped_bounded() {
  console.log("\n86. снимок в localStorage: тихие перечитки без изменений не пишут диск, запись отложенная, размер ограничен");
  const srv = makeServer();
  srv.addSession("s86", "Чат снимка");
  srv.addMsg("s86", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("s86", { id: 2, role: "assistant", content: "длинный ответ для снимка", timestamp: 1001 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "s86", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(700 + 250);
  const getSnap = () => win.eval('localStorage.getItem("hl_hist_v1") || ""');
  const snap1 = getSnap();
  check(snap1.includes("длинный ответ для снимка"), "снимок сохранён после загрузки", snap1.length);
  await sleep(20);
  await win.eval("loadSession('s86', {silent:true})");
  await sleep(350);
  const snap2 = getSnap();
  check(snap2 === snap1, "повторная тихая перечитка с теми же данными не переписала снимок (t/JSON не менялись)");
  /* snapAppend пишет диск отложенно: сразу после вызова localStorage ещё старый */
  win.eval(`snapAppend("s86", { id: "local-86", role: "user", content: "свежий черновик-сообщение", timestamp: Date.now() / 1000 })`);
  const immediate = getSnap();
  check(immediate === snap1, "запись отложена: сразу после snapAppend диск не трогаем");
  await sleep(300);
  const after = getSnap();
  check(after !== snap1 && after.includes("свежий черновик-сообщение"), "после задержки снимок обновлён");
  const capt = win.eval(`(() => { const big = "а".repeat(20000); return snapCompact([{ id: 1, role: "assistant", content: big, timestamp: 1 }])[0].content.length; })()`);
  check(capt <= 8001, "длинный текст в снимке обрезается до 8000 (+…)", capt);
  const capped = win.eval(`(() => {
    const msgs = []; for (let i = 0; i < 70; i++) msgs.push({ id: i + 1, role: "assistant", content: "б".repeat(7800), timestamp: 1000 + i });
    return JSON.stringify(snapCompact(msgs)).length;
  })()`);
  check(capped < 620000, "снимок одной сессии ограничен ~600К символов, а не мегабайтами", capped);
  dom.window.close();
}

async function s87_history_sig_detects_content_edit() {
  console.log("\n87. подпись истории видит правку текста при тех же id (тихая перечитка обновляет пузырь)");
  const srv = makeServer();
  srv.addSession("s87", "Правка");
  srv.addMsg("s87", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("s87", { id: 2, role: "assistant", content: "старый текст ответа", timestamp: 1001 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "s87", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(600);
  check(doc.getElementById("log").textContent.includes("старый текст ответа"), "исходный текст на экране");
  /* та же строка (id/время те же), но содержимое в базе поменялось */
  srv.messages.s87.find(m => m.id === 2).content = "исправленный текст ответа";
  await win.eval("loadSession('s87', {silent:true})");
  await sleep(400);
  const txt = doc.getElementById("log").textContent;
  check(txt.includes("исправленный текст ответа") && !txt.includes("старый текст ответа"),
    "тихая перечитка применила изменённый текст (подпись не «слепая»)", txt.slice(-80));
  dom.window.close();
}

async function s88_hist_sig_sees_tool_status_change() {
  console.log("\n88. подпись истории видит смену статуса инструмента (✗→✓ в чипе) без смены id/текста сообщений");
  const srv = makeServer();
  srv.addSession("t88", "Статус чипа");
  srv.addMsg("t88", { id: 1, role: "user", content: "запусти", timestamp: 1000 });
  srv.addMsg("t88", { id: 2, role: "assistant", content: "", timestamp: 1001,
    tool_calls: [{ id: "k88", function: { name: "terminal", arguments: '{"command":"ls"}' } }] });
  srv.addMsg("t88", { id: 3, role: "tool", tool_call_id: "k88", tool_name: "terminal", content: '{"status":"error"}', timestamp: 1002 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "t88", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(600);
  check(!!doc.querySelector("#log .msg.agent .chip .err"), "сначала в чипе ✗ (ошибка инструмента)");
  /* строка результата та же по id/времени, но результат стал ok */
  srv.messages.t88.find(m => m.id === 3).content = '{"status":"ok"}';
  await win.eval("loadSession('t88', {silent:true})");
  await sleep(400);
  const res = JSON.parse(win.eval(`JSON.stringify({
    err: document.querySelectorAll("#log .msg.agent .chip .err").length,
    tick: document.querySelectorAll("#log .msg.agent .chip .tick").length,
    agents: document.querySelectorAll("#log .msg.agent").length
  })`));
  check(res.err === 0 && res.tick === 1, "чип обновился на ✓ после тихой перечитки", res);
  check(res.agents === 1, "пузырь остался один (без дублей)", res.agents);
  dom.window.close();
}

async function s89_history_turn_chips_stagger_on_first_open() {
  console.log("\n89. первый вход в чат после финала в фоне: чипы последнего хода появляются по очереди и не сбрасываются soft-diff'ом");
  const srv = makeServer();
  srv.addSession("o89", "Другой");
  srv.addMsg("o89", { id: 1, role: "user", content: "тут", timestamp: 900 });
  srv.addSession("h89", "Фон-финал");
  const t89 = Date.now() / 1000 - 2;
  srv.addMsg("h89", { id: 1, role: "user", content: "сделай", timestamp: t89 });
  for (let i = 1; i <= 3; i++){
    srv.addMsg("h89", { id: 10 + i, role: "assistant", content: "", timestamp: t89 + i,
      tool_calls: [{ id: "k89" + i, function: { name: "terminal", arguments: JSON.stringify({ command: "echo " + i }) } }] });
    srv.addMsg("h89", { id: 20 + i, role: "tool", tool_call_id: "k89" + i, tool_name: "terminal",
      content: '{"status":"ok"}', timestamp: t89 + i + 0.1 });
  }
  srv.addMsg("h89", { id: 30, role: "assistant",
    content: "Готово: все три шага проверены, ответ записан в историю пока чат был закрыт.", timestamp: t89 + 5 });
  srv.resumeFor = () => ({ running: false, pending: [] });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "o89", hl_sess: "o89",
    hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(700);
  await win.eval("loadSession('h89')");
  await sleep(500);
  const o = JSON.parse(win.eval(`(() => {
    const chips = [...document.querySelectorAll('#log .msg.agent[data-hist="1"] .chip')];
    window.__h89 = chips;
    return JSON.stringify({ n: chips.length, fresh: chips.filter(c => c.classList.contains("fresh")).length,
      pend: chips.filter(c => c.classList.contains("pend")).length,
      delays: chips.map(c => c.style.animationDelay),
      rw: document.querySelectorAll('#log .msg.agent[data-hist="1"] .rw').length,
      rwDelays: [...document.querySelectorAll('#log .msg.agent[data-hist="1"] .rw')].map(e => parseFloat(e.style.animationDelay) || 0) });
  })()`));
  check(o.n === 3 && o.rw > 0, "история последнего хода: 3 чипа + раскрытый финал", o);
  check(o.fresh === 3 && o.pend === 0, "чипы последнего хода тоже с fresh (не выскочили разом)", o);
  check(o.delays[0] === "0ms" && o.delays[1] === "70ms" && o.delays[2] === "140ms", "чипы идут по очереди", o.delays);
  check(o.rwDelays.length > 0 && Math.min(...o.rwDelays) >= 140 + 380 + 40,
    "текст начинает раскрываться ПОСЛЕ чипов (сверху вниз), не одновременно", o.rwDelays.slice(0, 5));
  /* тихая перечитка/soft-diff не считает fresh изменением и не сбрасывает анимацию */
  win.eval("renderHistory(histMsgs, false, histMore, 'test'); 1");
  await sleep(120);
  const after = JSON.parse(win.eval(`(() => {
    const chips = [...document.querySelectorAll('#log .msg.agent[data-hist="1"] .chip')];
    return JSON.stringify({ n: chips.length,
      same: chips.length === window.__h89.length && chips.every((c, i) => c === window.__h89[i]),
      fresh: chips.filter(c => c.classList.contains("fresh")).length,
      rw: document.querySelectorAll('#log .msg.agent[data-hist="1"] .rw').length });
  })()`));
  check(after.n === 3 && after.same === true, "soft-diff сохранил те же узлы чипов", after);
  check(after.fresh === 3 && after.rw > 0, "fresh/rw не сброшены (ключ пузыря не зависит от классов анимации)", after);
  dom.window.close();
}

async function s90_stale_resume_no_false_typing_placeholder() {
  console.log("\n90. протухший resumeInfo (ход кончился, пока чат был закрыт) не показывает пустой пузырь с точками");
  const srv = makeServer();
  srv.addSession("cur90", "Текущий");
  srv.addMsg("cur90", { id: 1, role: "user", content: "тут", timestamp: 1000 });
  srv.addSession("old90", "Фон");
  srv.addMsg("old90", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("old90", { id: 2, role: "assistant", content: "Ответ давно готов и лежит в истории, пока чат был закрыт.", timestamp: Date.now() / 1000 - 2 });
  let resumeCalls = 0;
  srv.resumeFor = (sid) => sid === "old90"
    ? (resumeCalls++ === 0
      ? { running: true, pending: [{ admission_id: "adm90", status: "started", display_kind: null }], execution_generation: 3 }
      : { running: false, pending: [] })
    : {};
  const gw = makeGateway(srv);
  gw.resumeDelay = 600;
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "cur90", hl_sess: "cur90", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  await win.eval("wsSub('old90', true)");   /* в кэше resume остался running=true */
  win.eval("WST.resumeAt.set('old90', Date.now() - 120000); 1");  /* а ход давно закончился */
  win.eval("loadSession('old90'); 1");
  await sleep(140);
  check(doc.querySelectorAll("#log .pending-typing").length === 0,
    "по протухшему resume пустой пузырь с точками не появляется", doc.getElementById("log").innerHTML.slice(0, 200));
  await sleep(1000);
  const o = JSON.parse(win.eval(`JSON.stringify({
    ph: document.querySelectorAll('#log .pending-typing, #log .msg.busy.placeholder').length,
    text: document.getElementById('log').textContent.includes('Ответ давно готов'),
    rw: document.querySelectorAll('#log .msg.agent .rw').length
  })`));
  check(o.ph === 0, "временный плейсхолдер не остался", o);
  check(o.text === true && o.rw > 0, "после ответа resume/истории ответ на месте и плавно раскрыт", o);
  dom.window.close();
}


async function s91_bg_finished_new_chat_history_prefetched() {
  console.log("\n91. чат, созданный отправкой и закончившийся в фоне: история префетчится в кэш — возврат без пустого экрана");
  const srv = makeServer();
  srv.addSession("cur91", "Текущий");
  srv.addMsg("cur91", { id: 1, role: "user", content: "тут", timestamp: 900 });
  srv.addSession("bg91", "Фон-новый");
  srv.addMsg("bg91", { id: 1, role: "user", content: "вопрос фоновый", timestamp: 1000 });
  srv.addMsg("bg91", { id: 2, role: "assistant", content: "ответ bg91 из базы: длинный финальный текст для проверки плавного раскрытия при первом открытии.", timestamp: Date.now() / 1000 - 2 });
  srv.resumeFor = () => ({ running: false, pending: [] });
  let slowMsgs = false;
  const orig = srv.fetch;
  srv.fetch = async (u, o) => {
    if (slowMsgs && String(u).includes("/api/sessions/bg91/messages")) await sleep(450);
    return orig(u, o);
  };
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "cur91", hl_sess: "cur91",
    hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(700);
  check(win.eval("histCache.has('cur91')") === true, "исходный чат в кэше");
  check(win.eval("histCache.has('bg91')") === false, "новый чат (не открывался) в кэше отсутствует");
  win.eval("prefetchHistCache('bg91', true); 1");
  await sleep(450);
  check(win.eval("histCache.has('bg91')") === true, "force-префетч положил историю нового чата в кэш");
  /* теперь сеть медленная: открытие должно показать кэш сразу, не пустой экран */
  slowMsgs = true;
  win.eval("loadSession('bg91'); 1");
  await sleep(120);
  const early = JSON.parse(win.eval(`JSON.stringify({
    text: document.getElementById('log').textContent,
    msgs: document.querySelectorAll('#log .msg').length,
    pbar: document.querySelectorAll('#log .pbar').length,
    rw: document.querySelectorAll('#log .msg.agent .rw').length,
    fresh: document.querySelectorAll('#log .msg.agent .chip.fresh').length,
    why: (window.__hlRenderLog && window.__hlRenderLog.length) ? window.__hlRenderLog[window.__hlRenderLog.length-1].full : null
  })`));
  check(early.msgs >= 2 && early.text.includes("ответ bg91 из базы"),
    "через 120 мс (REST ещё грузится) лента уже показывает кэш, а не пустоту", early);
  check(early.rw > 0,
    "невиденный финал из кэша раскрыт сразу (.rw), а не мигнёт после REST", early);
  await sleep(700);
  check(doc.getElementById("log").textContent.includes("ответ bg91 из базы"), "после REST текст тот же, без дублей");
  check((doc.getElementById("log").textContent.match(/ответ bg91 из базы/g) || []).length === 1, "ответ ровно один раз");
  dom.window.close();
}


async function s92_silent_reload_keeps_live_bubble_attached() {
  console.log("\n92. тихая перечитка текущего чата не отцепляет живой пузырь: тулколы и финал анимируются сразу, не .pend");
  const srv = makeServer();
  srv.addSession("r92", "Текущий");
  srv.addMsg("r92", { id: 1, role: "user", content: "старт", timestamp: 1000 });
  srv.resumeFor = (sid) => sid === "r92" ? { running: true,
    pending: [{ admission_id: "adm92", status: "started", text: "старт", display_kind: null }], execution_generation: 2 } : {};
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "r92", hl_sess: "r92", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  let slow = false;
  const orig = srv.fetch;
  srv.fetch = async (u, o) => { if (slow && String(u).includes("/api/sessions/r92/messages")) await sleep(400); return orig(u, o); };
  slow = true;
  win.eval("window.__lp = loadSession('r92', { silent: true }); 1");
  await sleep(60);
  check(win.eval("!!(S.runs.get('r92') && !S.runs.get('r92').detached)") === true,
    "во время silent-перечитки живой ctx текущего чата не помечен detached");
  gw.emit({ session_id: "r92", admission_id: "adm92", execution_generation: 2, seq: 1, type: "tool.start",
    payload: { name: "terminal", tool_id: "t92", context: "echo 92", args: { command: "echo 92" } } });
  await sleep(180);
  const o = JSON.parse(win.eval(`JSON.stringify((() => {
    const c = S.runs.get('r92');
    const chip = c && c.agentEl ? c.agentEl.querySelector('.chip') : null;
    const p = c && c.parts ? c.parts.find(x => x.t === 'tool') : null;
    return { chip: !!chip, fresh: !!(chip && chip.classList.contains('fresh')),
      pend: !!(chip && chip.classList.contains('pend')), pendingFlag: !!(p && p._pendingChipReveal),
      delay: chip ? chip.style.animationDelay : '' };
  })())`));
  check(o.chip && o.fresh && !o.pend && !o.pendingFlag,
    "тулкол, пришедший во время silent-перечитки, сразу fresh (не .pend и не ждёт конца REST)", o);
  await sleep(400);
  dom.window.close();
}


async function s93_history_sync_does_not_cut_live_final_reveal() {
  console.log("\n93. тихая перечитка истории во время раскрытия финала не затирает .rw (анимация не обрывается)");
  const srv = makeServer();
  srv.addSession("h93", "Финал в лайве", { source: "telegram" });
  srv.addMsg("h93", { id: 1, role: "user", content: "расскажи", timestamp: 1000 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "h93", hl_sess: "h93", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  const emit = (ev) => gw.emit(Object.assign({ session_id: "h93", admission_id: "adm93", execution_generation: 5 }, ev));
  const finalMd = "## Итог\n\n**Готово**: проверил все шаги, данные совпали, можно пользоваться дальше спокойно.";
  emit({ type: "message.start", seq: 1, payload: {} });
  emit({ type: "message.delta", seq: 2, payload: { text: finalMd } });
  emit({ type: "message.complete", seq: 3, payload: { text: finalMd, status: "complete" } });
  await sleep(500);
  const live = JSON.parse(win.eval(`JSON.stringify((() => {
    const a = document.querySelector('#log .msg.agent');
    window.__a93 = a;
    return { node: !!a, rw: a ? a.querySelectorAll('.rw').length : 0, hist: !!(a && a.dataset && a.dataset.hist === '1') };
  })())`));
  check(live.node && live.rw >= 3 && live.hist === false, "живой пузырь закончил ход с раскрытым финалом (.rw)", live);
  /* тот же ответ записан в базу; тихая перечитка рисует историю и пытается усыновить пузырь */
  srv.addMsg("h93", { id: 2, role: "assistant", content: finalMd, timestamp: 1001 });
  await win.eval("loadSession('h93', { silent: true, forceResume: true })");
  await sleep(350);
  const after = JSON.parse(win.eval(`JSON.stringify((() => {
    const a = document.querySelector('#log .msg.agent');
    return { same: a === window.__a93, agents: document.querySelectorAll('#log .msg.agent').length,
      rw: a ? a.querySelectorAll('.rw').length : 0,
      revealHost: !!(a && a.querySelector('.revealHost')),
      hist: !!(a && a.dataset && a.dataset.hist === '1'),
      text: document.getElementById('log').textContent };
  })())`));
  check(after.same === true && after.agents === 1, "тот же живой пузырь усыновлён как исторический, без дубля", after);
  check(after.rw >= 3 && after.revealHost === true, "идущее раскрытие .rw не затёрто перечиткой", after);
  check((after.text.match(/Готово/g) || []).length === 1, "ответ в ленте ровно один раз");
  dom.window.close();
}


async function s94_old_history_final_not_reanimated() {
  console.log("\n94. старая сессия без записи в hl_final_seen при первом открытии не «дописывается» заново (только новые после базовой отметки)");
  const srv = makeServer();
  srv.addSession("cur94", "Текущий");
  srv.addMsg("cur94", { id: 1, role: "user", content: "тут", timestamp: 900 });
  srv.addSession("old94", "Старая");
  srv.addMsg("old94", { id: 1, role: "user", content: "старый вопрос", timestamp: 1000 });
  srv.addMsg("old94", { id: 2, role: "assistant", content: "", timestamp: 1001,
    tool_calls: [{ id: "k94", function: { name: "terminal", arguments: '{"command":"ls"}' } }] });
  srv.addMsg("old94", { id: 3, role: "tool", tool_call_id: "k94", tool_name: "terminal", content: '{"status":"ok"}', timestamp: 1002 });
  srv.addMsg("old94", { id: 4, role: "assistant",
    content: "Это старый длинный финальный ответ, который уже был прочитан давно и не должен анимироваться при первом открытии чата в новой версии клиента.", timestamp: 1003 });
  srv.resumeFor = () => ({ running: false, pending: [] });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "cur94", hl_sess: "cur94",
    hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(650);
  check(win.eval("!!localStorage.getItem('hl_anim_since')") === true, "базовая отметка времени создана при запуске");
  await win.eval("loadSession('old94')");
  await sleep(450);
  const o = JSON.parse(win.eval(`JSON.stringify({
    rw: document.querySelectorAll('#log .msg.agent .rw').length,
    fresh: document.querySelectorAll('#log .msg.agent .chip.fresh').length,
    pend: document.querySelectorAll('#log .msg.agent .chip.pend').length,
    chips: document.querySelectorAll('#log .msg.agent .chip').length,
    text: document.getElementById('log').textContent,
    seen: JSON.parse(localStorage.getItem('hl_final_seen') || '{}').old94 || ''
  })`));
  check(o.chips === 1 && o.text.includes("старый длинный финальный ответ"), "старая история и чип на месте", o.chips);
  check(o.rw === 0 && o.fresh === 0 && o.pend === 0, "старый финал/чип показаны сразу, без .rw/fresh-анимации", o);
  check(String(o.seen) === "4", "старый финал помечен виденным (baseline), повторно не анимируется", o.seen);
  dom.window.close();
}

async function s95_reveal_uniform_and_chips_before_text() {
  console.log("\n95. раскрытие текста равномерно по словам (без залёта хвоста в 900 мс) и после чипов");
  const srv = makeServer();
  srv.addSession("t95", "Анимация");
  srv.addMsg("t95", { id: 1, role: "user", content: "старт", timestamp: 1000 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "t95", hl_sess: "t95",
    hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom);
  await sleep(600);
  /* много inline-узлов (раньше номер куска с потолком 900 мс давал «выскочивший» хвост) */
  const uni = JSON.parse(win.eval(`(() => {
    const el = document.createElement('div');
    let html = '';
    for (let i = 1; i <= 40; i++) html += (i % 2 ? '<b>слово' + i + '</b> ' : '<i>ещё' + i + '</i> ');
    el.innerHTML = html + 'конец фразы для длинного ответа проверяем равномерность появления кусков.';
    document.body.appendChild(el);
    revealDoneText(el, 0);
    const ds = [...el.querySelectorAll('.rw')].map(s => parseFloat(s.style.animationDelay) || 0);
    el.remove();
    const max = Math.max(...ds), min = Math.min(...ds);
    return JSON.stringify({ n: ds.length, min, max,
      atMax: ds.filter(x => x === max).length,
      mono: ds.every((v, i) => !i || v >= ds[i - 1]),
      distinct: new Set(ds).size });
  })()`));
  check(uni.n >= 15 && uni.mono === true, "кусков много, задержки идут по возрастанию", uni);
  check(uni.max <= 650 && uni.atMax <= 2, "нет залёта хвоста кусков на 900 мс и пачки одновременно", uni);
  check(uni.distinct >= 14 && uni.max - uni.min >= 250, "появление растянуто равномерно по тексту", uni);
  /* чипы уже появились/появляются — текст стартует после них */
  const seq = JSON.parse(win.eval(`(() => {
    const host = document.createElement('div'); host.className = 'msg agent';
    const tools = document.createElement('div'); tools.className = 'tools';
    const chip = document.createElement('div'); chip.className = 'chip';
    chip.innerHTML = '<span>⚙</span><b>terminal</b><span class="pv">echo</span><span class="tick">✓</span>';
    tools.appendChild(chip); host.appendChild(tools);
    const textEl = document.createElement('div');
    textEl.textContent = 'Готовый ответ после инструмента: сначала должен появиться чип, а уже затем текст ответа кусками.';
    host.appendChild(textEl);
    document.getElementById('log').appendChild(host);
    applyChipFresh(null, chip, 0);
    const ctx = { sid: S.sessionId, agentEl: host };
    const part = { t: 'text', text: textEl.textContent, el: textEl, done: true };
    revealLivePart(ctx, part, 0);
    const rw = [...textEl.querySelectorAll('.rw')].map(s => parseFloat(s.style.animationDelay) || 0);
    const out = { rw: rw.length, first: rw.length ? Math.min(...rw) : -1 };
    host.remove();
    return JSON.stringify(out);
  })()`));
  check(seq.rw > 0 && seq.first >= 400,
    "текст в живом пузыре начинается после появления чипа (не одновременно)", seq);
  dom.window.close();
}


async function s96_history_bubbles_pop_from_sides_on_chat_switch() {
  console.log("\n96. открытие/переключение чата: пузыри истории появляются pop со своих сторон (agent слева, user справа), на boot нет, класс снимается");
  const srv = makeServer();
  srv.addSession("cur96", "Текущий");
  srv.addMsg("cur96", { id: 1, role: "user", content: "тут", timestamp: 1000 });
  srv.addMsg("cur96", { id: 2, role: "assistant", content: "ответ тут", timestamp: 1001 });
  srv.addSession("hist96", "История");
  srv.addMsg("hist96", { id: 1, role: "user", content: "вопрос в истории", timestamp: 1000 });
  srv.addMsg("hist96", { id: 2, role: "assistant", content: "ответ в истории", timestamp: 1001 });
  srv.addMsg("hist96", { id: 3, role: "user", content: "ещё вопрос", timestamp: 1002 });
  srv.addMsg("hist96", { id: 4, role: "assistant", content: "ещё ответ", timestamp: 1003 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "cur96", hl_sess: "cur96",
    hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom), doc = win.document;
  await sleep(650);
  check(doc.querySelectorAll("#log .msg.pop").length === 0, "на boot история не pop-ает");
  await win.eval("loadSession('hist96'); 1");
  await sleep(120);
  const first = JSON.parse(win.eval(`JSON.stringify({
    pops: document.querySelectorAll('#log .msg.pop').length,
    msgs: document.querySelectorAll('#log .msg').length,
    user: document.querySelectorAll('#log .msg.user.pop').length,
    agent: document.querySelectorAll('#log .msg.agent.pop').length,
    origUser: (() => { const u = document.querySelector('#log .msg.user'); return u ? getComputedStyle(u).transformOrigin : ''; })(),
    origAgent: (() => { const a = document.querySelector('#log .msg.agent'); return a ? getComputedStyle(a).transformOrigin : ''; })()
  })`));
  check(first.pops >= 4 && first.msgs >= 4, "при открытии чата с сервера пузыри истории получили .pop", first);
  check(first.user >= 2 && first.agent >= 2, "pop и у user, и у agent", first);
  check(first.origUser !== first.origAgent && !!first.origUser && !!first.origAgent,
    "origin разный: agent слева-снизу, user справа-снизу", [first.origAgent, first.origUser]);
  await sleep(900);
  check(doc.querySelectorAll("#log .msg.pop").length === 0, "класс .pop снят после анимации (не переигрывает при возврате)");
  /* возврат в кэшированный cur96 — без анимаций: показывается сразу */
  await win.eval("loadSession('cur96'); 1");
  await sleep(60);
  const back = JSON.parse(win.eval(`JSON.stringify({ pops: document.querySelectorAll('#log .msg.pop').length,
    msgs: document.querySelectorAll('#log .msg').length })`));
  check(back.msgs >= 2 && back.pops === 0, "кэшированный чат показывается мгновенно и без pop-анимации", back);
  dom.window.close();
}

async function s104_approval_cards_event_and_request() {
  console.log("\n104. approval: карточка в новом чате (logOwner ещё null) и ответ по событию/серверному запросу");
  const srv = makeServer();
  srv.addSession("base104", "База", { source: "local" });
  srv.addMsg("base104", { id: 1, role: "user", content: "старт", timestamp: 1000 });
  const gw = makeGateway(srv);
  gw.afterPrompt = (sub) => {
    const emit = (ev) => gw.emit(Object.assign({ session_id: sub.sid }, ev));
    emit({ type: "message.start", seq: 1, payload: { turn_id: "t1" } });
  };
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "base104", hl_sess: "base104", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(600);
  await ev(dom, "newSession()");
  await sleep(150);
  /* новый чат: сессии ещё нет, отправляем первую фразу */
  const inp = doc.getElementById("input");
  inp.textContent = "сделай правку";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  win.eval("send().catch(()=>{}); 1");
  let sid = ""; for (let i = 0; i < 40 && !sid; i++){ await sleep(100); sid = win.eval("S.sessionId"); }
  check(!!sid, "сессия создана первой отправкой", sid);
  check(win.eval("logOwner") === null, "в новом чате logOwner ещё null (до первой истории)", win.eval("logOwner"));
  /* событийная карточка approval.request (PendingControls) */
  gw.emit({ session_id: sid, type: "approval.request", payload: { kind: "approval", prompt_id: "pr-1",
    execution_generation: 7, command: "<write to SOUL.md>", description: "protected file",
    choices: ["once", "deny"] } });
  await sleep(250);
  let cards = [...doc.querySelectorAll("#log .card")];
  check(cards.length === 1 && cards[0].textContent.includes("SOUL.md"), "карточка approval появилась в новом чате", cards.map(c => c.textContent.slice(0, 60)));
  const denyBtn = cards[0] && cards[0].querySelector('button[data-c="deny"]');
  check(!!denyBtn, "есть кнопка «Запретить»");
  denyBtn.click();
  await sleep(350);
  const resp = gw.sent.filter(m => m.method === "approval.respond").pop();
  check(!!resp && resp.params.choice === "deny" && resp.params.prompt_id === "pr-1"
    && resp.params.execution_generation === 7 && resp.params.session_id === sid,
    "approval.respond ушёл с session_id/execution_generation/prompt_id/choice", resp && resp.params);
  gw.emit({ session_id: sid, type: "approval.settled", payload: { prompt_id: "pr-1", execution_generation: 7 } });
  await sleep(250);
  check(doc.querySelectorAll("#log .card").length === 0, "approval.settled убрал карточку");
  /* серверный JSON-RPC запрос approval (srq): ответ уходит response-кадром */
  const rid = gw.request("approval", { session_id: sid, request_id: "rq-9", command: "rm -rf /tmp/x",
    description: "danger", choices: ["once", "deny"] });
  await sleep(250);
  cards = [...doc.querySelectorAll("#log .card")];
  check(cards.length === 1 && cards[0].textContent.includes("rm -rf"), "карточка серверного approval показана", cards.map(c => c.textContent.slice(0, 60)));
  const allowBtn = cards[0] && cards[0].querySelector('button[data-c="once"]');
  check(!!allowBtn, "есть кнопка «Разрешить»");
  allowBtn.click();
  await sleep(300);
  const frame = gw.resps.filter(r => String(r.id) === String(rid)).pop();
  check(!!frame && frame.result && frame.result.choice === "once", "ответ на серверный approval ушёл кадром с choice=once", frame);
  dom.window.close();
}

async function s105_hidden_run_chips_not_lost() {
  console.log("\n105. чипы тулколов не остаются скрытыми (.pend → пустые строки) под шторкой/в фоне");
  const srv = makeServer();
  srv.addSession("vis1", "Чат", { source: "local" });
  srv.addMsg("vis1", { id: 1, role: "user", content: "старт", timestamp: 1000 });
  const gw = makeGateway(srv);
  let vis = "visible";
  gw.afterPrompt = (sub) => {
    const emit = (ev) => gw.emit(Object.assign({ session_id: sub.sid }, ev));
    emit({ type: "message.start", seq: 1, payload: { turn_id: "t1" } });
    emit({ type: "tool.start", seq: 2, payload: { tool_id: "c1", tool_name: "terminal", preview: "ls" } });
    emit({ type: "tool.start", seq: 3, payload: { tool_id: "c2", tool_name: "read_file", preview: "a.txt" } });
    emit({ type: "tool.start", seq: 4, payload: { tool_id: "c3", tool_name: "grep", preview: "x" } });
  };
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "vis1", hl_sess: "vis1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  Object.defineProperty(doc, "visibilityState", { configurable: true, get: () => vis });
  const setVis = (v) => { vis = v; doc.dispatchEvent(new win.Event("visibilitychange")); };
  await sleep(600);
  const inp = doc.getElementById("input");
  inp.textContent = "делай";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  win.eval("send().catch(()=>{}); 1");
  let sid = ""; for (let i = 0; i < 40 && !sid; i++){ await sleep(100); sid = win.eval("S.sessionId"); }
  await sleep(250);
  let chips = [...doc.querySelectorAll("#log .chip")];
  check(chips.length === 3, "3 чипа на экране в видимом режиме", chips.length);
  /* открыли шторку списка (чат не на экране): пришедшие тулколы скрыты (.pend) */
  win.eval("openDrawer(); 1");
  await sleep(80);
  gw.emit({ session_id: sid, type: "tool.start", seq: 9, payload: { tool_id: "c4", tool_name: "terminal", preview: "pwd" } });
  gw.emit({ session_id: sid, type: "tool.start", seq: 10, payload: { tool_id: "c5", tool_name: "terminal", preview: "whoami" } });
  await sleep(250);
  chips = [...doc.querySelectorAll("#log .chip")];
  const pendHidden = chips.filter(c => c.classList.contains("pend")).length;
  check(chips.length === 5 && pendHidden === 2, "под шторкой 2 новых чипа скрыты (.pend)", { total: chips.length, pend: pendHidden });
  /* ход завершается, пока чат не на экране */
  gw.emit({ session_id: sid, type: "tool.complete", seq: 11, payload: { tool_id: "c4" } });
  gw.emit({ session_id: sid, type: "tool.complete", seq: 12, payload: { tool_id: "c5" } });
  gw.emit({ session_id: sid, type: "message.complete", seq: 13, payload: { text: "готово", status: "complete" } });
  await sleep(400);
  /* вернулись в чат (закрыли шторку) — ВСЕ чипы обязаны стать видимыми */
  win.eval("closeDrawer(); 1");
  await sleep(350);
  chips = [...doc.querySelectorAll("#log .chip")];
  let hiddenNow = chips.filter(c => c.classList.contains("pend")).map(c => c.textContent.trim());
  check(chips.length === 5 && hiddenNow.length === 0, "после возврата в чат все 5 чипов видимы", { total: chips.length, hidden: hiddenNow });
  const emptyRows = [...doc.querySelectorAll("#log .tools")].filter(b => !b.textContent.trim()).length;
  check(emptyRows === 0, "пустых .tools-строк нет", emptyRows);
  /* страховка: застрявший .pend в видимой ленте уходит в течение секунды (и при возврате из фона) */
  const box = doc.querySelector("#log .tools");
  const stuck = doc.createElement("div"); stuck.className = "chip pend"; stuck.textContent = "⚙stuck";
  box.appendChild(stuck);
  await sleep(1300);
  check(!stuck.classList.contains("pend"), "застрявший .pend снят фоновой страховкой", stuck.className);
  const stuck2 = doc.createElement("div"); stuck2.className = "chip pend"; stuck2.textContent = "⚙stuck2";
  box.appendChild(stuck2);
  setVis("hidden"); await sleep(50); setVis("visible"); await sleep(80);
  check(!stuck2.classList.contains("pend"), "при возврате из фона .pend снимается сразу", stuck2.className);
  dom.window.close();
}

async function s103_prompt_suggestion_ghost() {
  console.log("\n103. prompt.suggestion: ghost-подсказка после хода — Tab/→/тап заполняет черновик (не отправляет), Esc скрывает, чужой turn_id игнорируется");
  const srv = makeServer();
  srv.addSession("sg1", "Текущий", { source: "local", last_active: 9000 });
  srv.addMsg("sg1", { id: 1, role: "user", content: "старт", timestamp: 1000 });
  srv.addSession("sg2", "Другой", { source: "local", last_active: 8000 });
  srv.addMsg("sg2", { id: 1, role: "user", content: "другой", timestamp: 900 });
  const gw = makeGateway(srv);
  let holdDone = false;
  gw.afterPrompt = (sub) => {
    const emit = (ev) => gw.emit(Object.assign({ session_id: sub.sid }, ev));
    emit({ type: "message.start", seq: 1, payload: { turn_id: "t1" } });
    emit({ type: "message.delta", seq: 2, payload: { text: "готово" } });
    emit({ type: "message.complete", seq: 3, payload: { text: "готово", status: "complete" } });
    emit({ type: "prompt.suggestion", seq: 4, payload: { text: "Проверь логи", turn_id: "t1" } });
  };
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "sg1", hl_sess: "sg1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(800);
  const ghost = doc.getElementById("ghost");
  const inp = doc.getElementById("input");
  check(!!ghost && ghost.hidden === true, "до хода ghost-подсказки нет");
  inp.textContent = "первый вопрос";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  await win.eval("send()");
  await sleep(600);
  check(ghost.hidden === false && ghost.textContent === "Проверь логи",
    "после message.complete + prompt.suggestion показан ghost с текстом", { hidden: ghost.hidden, t: ghost.textContent });
  check(inp.classList.contains("ghost-on"), "плейсхолдер поля скрыт, пока висит подсказка");
  /* чужой/старый turn_id — игнорируем */
  gw.emit({ session_id: "sg1", type: "prompt.suggestion", seq: 5, payload: { text: "чужое", turn_id: "t-old" } });
  await sleep(120);
  check(ghost.textContent === "Проверь логи", "suggestion с чужим turn_id не перерисовал подсказку", ghost.textContent);
  /* Tab заполняет черновик и ничего не отправляет */
  const submits0 = gw.sent.filter(m => m.method === "prompt.submit").length;
  inp.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  await sleep(150);
  check(inp.textContent === "Проверь логи", "Tab заполнил поле подсказкой", inp.textContent);
  check(ghost.hidden === true, "подсказка исчезла, текст теперь черновик");
  check(gw.sent.filter(m => m.method === "prompt.submit").length === submits0, "Tab ничего не отправил");
  /* очистили черновик — подсказка снова видна; Esc скрывает её до следующего хода */
  win.eval("clearInput(); 1");
  await sleep(80);
  check(ghost.hidden === false, "очистили поле — подсказка снова показана");
  inp.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await sleep(80);
  check(ghost.hidden === true, "Esc скрыл подсказку");
  win.eval("clearInput(); updatePromptSuggestion(); 1");
  await sleep(60);
  check(ghost.hidden === true, "после Esc та же подсказка не возвращается");
  /* новый ход — новая подсказка: message.start(t2) → complete → suggestion(t2) */
  inp.textContent = "второй вопрос";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  gw.afterPrompt = (sub) => {
    const emit = (ev) => gw.emit(Object.assign({ session_id: sub.sid }, ev));
    emit({ type: "message.start", seq: 6, payload: { turn_id: "t2" } });
    emit({ type: "message.complete", seq: 7, payload: { text: "ок", status: "complete" } });
    emit({ type: "prompt.suggestion", seq: 8, payload: { text: "Сделай отчёт", turn_id: "t2" } });
  };
  await win.eval("send()");
  await sleep(600);
  check(ghost.hidden === false && ghost.textContent === "Сделай отчёт", "новый ход — новая подсказка", { h: ghost.hidden, t: ghost.textContent });
  /* черновик/вложение — подсказка не показывается */
  inp.textContent = "черновик";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  await sleep(80);
  check(ghost.hidden === true, "при непустом черновике подсказка скрыта");
  win.eval("clearInput(); 1");
  await sleep(60);
  /* другая сессия: у неё своего трека нет → подсказки нет; вернулись — снова есть */
  await win.eval("loadSession('sg2')"); await sleep(400);
  check(ghost.hidden === true, "в другом чате чужая подсказка не показывается");
  await win.eval("loadSession('sg1')"); await sleep(400);
  check(ghost.hidden === false && ghost.textContent === "Сделай отчёт", "вернулись в чат — подсказка этого чата на месте", { h: ghost.hidden, t: ghost.textContent });
  /* тап по подсказке тоже принимает (заполняет черновик) */
  ghost.click(); await sleep(100);
  check(inp.textContent === "Сделай отчёт" && ghost.hidden === true, "тап по ghost заполнил черновик");
  dom.window.close();
}

async function s102_direct_ws_no_rest_facade() {
  console.log("\n102. прямые вызовы WS: REST-фасада /v1/runs и перехватчика api() больше нет");
  const srv = makeServer();
  srv.addSession("d102", "Прямой", { source: "local" });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "d102", hl_sess: "d102", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(700);
  const gone = JSON.parse(win.eval("JSON.stringify({ wi: typeof wsIntercept, wa: typeof wsApi, jr: typeof jres, api: typeof api })"));
  check(gone.wi === "undefined" && gone.wa === "undefined" && gone.jr === "undefined",
    "wsIntercept/wsApi/jres удалены (api() — обычный fetch)", gone);
  const fns = JSON.parse(win.eval("JSON.stringify({ cr: typeof wsCreateSession, st: typeof wsStartRun, stp: typeof wsStopRun, steer: typeof wsSteerRun, rec: typeof wsRunReceipt, ev: typeof wsRunEvents, resp: typeof wsRespondRequest })"));
  check(Object.values(fns).every(v => v === "function"), "прямые WS-функции на месте", fns);
  /* отправка идёт напрямую prompt.submit + submission_id, никаких /v1/runs */
  doc.getElementById("input").textContent = "прямой тест";
  doc.getElementById("input").dispatchEvent(new win.Event("input", { bubbles: true }));
  gw.afterPrompt = (sub) => {
    gw.emit({ session_id: sub.sid, type: "message.start", seq: 1, payload: { turn_id: "t1" } });
    gw.emit({ session_id: sub.sid, type: "message.complete", seq: 2, payload: { text: "готово", status: "complete" } });
  };
  const before = gw.sent.length;
  await win.eval("send()");
  await sleep(500);
  const sent = gw.sent.slice(before);
  check(sent.some(m => m.method === "prompt.submit" && typeof m.params.submission_id === "string" && m.params.submission_id.length > 0),
    "prompt.submit с submission_id ушёл напрямую", sent.map(m => m.method));
  check(!srv.requests.some(r => String(r.path || "").includes("/v1/runs")), "ни одного обращения к /v1/runs (даже внутри клиента)");
  dom.window.close();
}

async function s101_statuses_and_request_coalescing() {
  console.log("\n101. статусы строк как у официала (needs-input/working/unread/idle) + склейка одинаковых GET истории в полёте");
  const srv = makeServer();
  srv.addSession("st1", "Текущий", { source: "local", last_active: 9000 });
  srv.addMsg("st1", { id: 1, role: "user", content: "тут", timestamp: 1000 });
  srv.addSession("st2", "Ждёт ответа", { source: "local", last_active: 8000 });
  srv.addMsg("st2", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addSession("st3", "Непрочитан", { source: "local", last_active: 7000 });
  srv.addMsg("st3", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.readUnread.st3 = true; srv.readAt.st3 = 0;
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "st1", hl_sess: "st1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(800);
  check(win.eval("sessionStatus('st1')") === "idle", "открытый прочитанный чат — idle", win.eval("sessionStatus('st1')"));
  check(win.eval("sessionStatus('st3')") === "unread" && win.eval("dotClass('st3')") === "dot done", "row.unread → статус unread и зелёная точка");
  /* сервер просит clarify по неоткрытой сессии: строка становится needs-input (янтарная точка) */
  const rid = gw.request("clarify", { session_id: "st2", prompt_id: 900, question: "Продолжать?",
    choices: ["да", "нет"], questions: [{ qid: "q0", question: "Продолжать?", choices: ["да", "нет"] }] });
  await sleep(300);
  check(win.eval("sessionStatus('st2')") === "needs-input" && win.eval("dotClass('st2')") === "dot ask",
    "открытый вопрос clarify → needs-input, янтарная точка", win.eval("[sessionStatus('st2'), dotClass('st2')]"));
  gw.emit({ type: "request.cancel", session_id: "st2", payload: { id: rid } });
  await sleep(300);
  check(win.eval("sessionStatus('st2')") === "idle", "вопрос снят → статус снова idle", win.eval("sessionStatus('st2')"));
  /* «в работе» старше needs-input по ранжированию, busy → working */
  win.eval("S.busy.add('st2'); refreshDots(); 1");
  check(win.eval("sessionStatus('st2')") === "working" && win.eval("dotClass('st2')") === "dot run", "busy → working/жёлтая пульсирующая");
  /* сервер говорит status="waiting" (хода ждёт ответа на запрос) — индикатор должен стать needs-input */
  srv.sessions.find(x => x.id === "st2").status = "waiting";
  await win.eval("wsActiveSync()"); await sleep(120);
  check(win.eval("S.busy.has('st2')") === true && win.eval("S.waiting.has('st2')") === true,
    "active_list status=waiting → S.waiting (но сессия всё ещё занята)", win.eval("[...S.waiting]"));
  check(win.eval("sessionStatus('st2')") === "needs-input" && win.eval("dotClass('st2')") === "dot ask",
    "waiting важнее working: needs-input и статичная янтарная точка", win.eval("[sessionStatus('st2'), dotClass('st2')]"));
  srv.sessions.find(x => x.id === "st2").status = "working";
  await win.eval("wsActiveSync()"); await sleep(120);
  check(win.eval("sessionStatus('st2')") === "working" && win.eval("dotClass('st2')") === "dot run",
    "ответ дан, ход снова working → снова пульсирующая точка", win.eval("[sessionStatus('st2'), dotClass('st2')]"));
  srv.sessions.find(x => x.id === "st2").status = "idle";
  await sleep(20);
  win.eval("S.busy.delete('st2'); S.waiting.delete('st2'); 1");
  /* открытая карточка clarify в текущем чате важнее working (S.busy у сессии ещё есть) */
  win.eval("S.busy.add('st1'); refreshDots(); 1");
  gw.emit({ type: "clarify.request", session_id: "st1", payload: { prompt_id: "cq-1", execution_generation: 1,
    question: "Продолжать?", choices: ["да", "нет"], multi_select: false } });
  await sleep(250);
  check(win.eval("sessionStatus('st1')") === "needs-input" && win.eval("dotClass('st1')") === "dot ask",
    "открытая карточка clarify важнее working", win.eval("[sessionStatus('st1'), dotClass('st1')]"));
  gw.emit({ type: "clarify.settled", session_id: "st1", payload: { prompt_id: "cq-1", execution_generation: 1 } });
  await sleep(250);
  check(win.eval("dotClass('st1')") !== "dot ask", "карточка закрыта — точка ask снята", win.eval("dotClass('st1')"));
  win.eval("S.busy.delete('st1'); refreshDots(); 1");
  check(win.eval("JSON.stringify(STATUS_RANK)") === JSON.stringify({ "needs-input": 0, working: 1, unread: 2, draft: 3, idle: 4 }),
    "порядок статусов как у официала", win.eval("STATUS_RANK"));
  /* coalescing: два одинаковых GET /messages в одном тике → один сетевой запрос */
  const path = "/api/sessions/st1/messages?limit=120&order=latest&include_compacted=1&tool_preview_chars=2048";
  const before = srv.requests.filter(r => r.path === "/api/sessions/st1/messages").length;
  const both = JSON.parse(await win.eval(`(async () => {
    const [a, b] = await Promise.all([fetchMessagesJson(${JSON.stringify("/api/sessions/st1/messages?limit=120&order=latest&include_compacted=1&tool_preview_chars=2048")}), fetchMessagesJson(${JSON.stringify("/api/sessions/st1/messages?limit=120&order=latest&include_compacted=1&tool_preview_chars=2048")})]);
    return JSON.stringify({ a: a.ok, b: b.ok, same: a === b, n: (a.data.messages || []).length });
  })()`));
  await sleep(100);
  const after = srv.requests.filter(r => r.path === "/api/sessions/st1/messages").length;
  check(after - before === 1 && both.a && both.b && both.same && both.n >= 1,
    "два одновременных одинаковых GET истории склеились в один запрос", { before, after, both });
  dom.window.close();
}

async function s100_history_official_params_and_cursor() {
  console.log("\n100. история: limit=120 + tool_preview_chars=2048 как у официала, догрузка старых по before_cursor (не offset)");
  const srv = makeServer();
  srv.addSession("h100", "Длинный", { source: "local", last_active: 5000 });
  for (let i = 1; i <= 250; i++){
    const r = i % 4, role = r === 1 ? "user" : r === 2 ? "assistant" : "tool";
    srv.addMsg("h100", { id: i, role, content: "строка " + i, timestamp: 1000 + i });
  }
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "h100", hl_sess: "h100", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(900);
  const reqs = () => srv.requests.filter(r => r.method === "GET" && r.path === "/api/sessions/h100/messages");
  const first = reqs()[0];
  check(!!first && /limit=120/.test(first.search) && /tool_preview_chars=2048/.test(first.search)
    && /order=latest/.test(first.search) && /include_compacted=1/.test(first.search),
    "первый запрос истории: limit=120&order=latest&include_compacted=1&tool_preview_chars=2048", first && first.search);
  const st1 = JSON.parse(win.eval("JSON.stringify({ n: histMsgs.length, more: histMore, cur: histCursor, lastId: histMsgs[histMsgs.length-1].id })"));
  check(st1.n === 120, "в окне 120 строк (как у официала)", st1);
  check(st1.more === true && !!st1.cur, "есть ещё, курсор next_cursor сохранён", st1);
  check(st1.lastId === 250, "последняя строка — самая свежая", st1.lastId);
  /* догрузка старых: должен уйти before_cursor, без offset */
  const beforeN = reqs().length;
  await win.eval("loadOlder()");
  await sleep(500);
  const olderReqs = reqs().slice(beforeN);
  check(olderReqs.length >= 1 && olderReqs.every(r => /before_cursor=/.test(r.search) && !/offset=/.test(r.search)),
    "догрузка старых идёт по before_cursor, без offset", olderReqs.map(r => r.search));
  const st2 = JSON.parse(win.eval("JSON.stringify({ n: histMsgs.length, cur: histCursor, firstId: histMsgs[0].id, lastId: histMsgs[histMsgs.length-1].id })"));
  check(st2.n > st1.n && st2.lastId === 250, "старые строки добавились сверху, свежие остались", st2);
  check(st2.firstId < 131, "верх ленты ушёл глубже в историю", st2.firstId);
  check(!reqs().some(r => /tool_preview_chars=2048/.test(r.search) === false), "у всех запросов истории есть tool_preview_chars");
  dom.window.close();
}

async function s99_unread_survives_compression_lineage() {
  console.log("\n99. сжатие сессии (новый id, общий корень линии): точка и PATCH остаются на месте");
  const srv = makeServer();
  srv.addSession("tipX", "Сжатый чат", { source: "local", last_active: 5000,
    _lineage_root_id: "rootX", _lineage_ids: ["rootX", "tipX"] });
  srv.addMsg("tipX", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("tipX", { id: 2, role: "assistant", content: "ответ", timestamp: 5000 });
  srv.addSession("curX", "Текущий", { source: "local", last_active: 4000 });
  srv.addMsg("curX", { id: 1, role: "user", content: "тут", timestamp: 1000 });
  srv.readUnread = { tipX: true }; srv.readAt = { tipX: 0 };
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "curX", hl_sess: "curX", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(800);
  check(win.eval("dotClass('tipX')") === "dot done", "строка с lineage_root: unread с сервера → точка", win.eval("dotClass('tipX')"));
  check(win.eval("dotClass('rootX')") === "dot done", "старый id (корень линии) тоже находит строку → точка", win.eval("dotClass('rootX')"));
  /* метка фонового финиша по старому id должна светить строку нового сегмента */
  srv.readUnread.tipX = true; srv.readAt.tipX = 0;
  win.eval("setUnreadMark('rootX', 'rootX'); refreshDots(); 1");
  check(win.eval("dotClass('tipX')") === "dot done", "локальная метка на корне линии → точка на текущем сегменте", win.eval("dotClass('tipX')"));
  /* точечный патч строки по sessions.changed не теряет lineage-поля */
  srv.sessions.find(x => x.id === "tipX").title = "Сжатый чат 2";
  gw.emit({ type: "sessions.changed", payload: { changes: [{ profile: "default", seq: 1, session_ids: ["tipX"] }] } });
  await sleep(700);
  const keep = win.eval("(() => { const r = fullRows.find(x => x.id === 'tipX'); return r && r.lineage_root === 'rootX' && Array.isArray(r.lineage_ids) && r.lineage_ids.includes('rootX'); })()");
  check(keep === true, "после точечного патча lineage_root/lineage_ids сохранены", keep);
  check(win.eval("dotClass('tipX')") === "dot done", "и точка не пропала после патча", win.eval("dotClass('tipX')"));
  /* открытие чата: PATCH уходит по живому id, точка и метка сняты */
  await win.eval("loadSession('tipX')"); await sleep(600);
  check(srv.requests.some(r => r.method === "PATCH" && r.path === "/api/sessions/tipX" && r.body && r.body.unread === false),
    "PATCH unread:false ушёл по текущему id сессии");
  check(!srv.readUnread.tipX && win.eval("dotClass('tipX')") === "dot", "точка снята на сервере и в списке",
    { unread: srv.readUnread.tipX, dot: win.eval("dotClass('tipX')") });
  check(win.eval("Object.keys(loadUnreadMarks()).length") === 0, "локальная метка корня очищена",
    win.eval("loadUnreadMarks()"));
  dom.window.close();
}

async function s98_media_directives_render() {
  console.log("\n98. MEDIA:/путь в ответе агента рисуется картинкой/видео/аудио/файлом, в коде остаётся текстом");
  const srv = makeServer();
  srv.addSession("md1", "Вложения", { source: "telegram", started_at: 1000, last_active: 2000 });
  srv.addMsg("md1", { id: 1, role: "user", content: "покажи схему", timestamp: 1500 });
  srv.addMsg("md1", { id: 2, role: "assistant", timestamp: 1600, content:
    "Вот схема:\n\nMEDIA:/root/.hermes/cache/scratch/mi8_edl_zoom.png\n\n" +
    "Видео:\nMEDIA:/root/.hermes/cache/videos/demo.mp4\n" +
    "Звук:\nMEDIA:/root/.hermes/cache/audio/voice.mp3\n" +
    "Документ:\nMEDIA:/root/.hermes/cache/documents/report.pdf\n\n" +
    "Пример в коде:\n```\nMEDIA:/root/.hermes/cache/scratch/example.png\n```\n" +
    "Относительный путь не трогаем: MEDIA:relative.png" });
  const dom = await boot(srv, { prefillLocalStorage: { hl_sess: "md1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  await ev(dom, "loadSession('md1')");
  await sleep(500);
  const win = W(dom), doc = win.document;
  const bubble = [...doc.querySelectorAll("#log .msg.agent")].pop();
  check(!!bubble, "пузырь агента отрисован");
  const img = bubble && bubble.querySelector("img.md-img");
  const enc = "/media?path=" + encodeURIComponent("/root/.hermes/cache/scratch/mi8_edl_zoom.png");
  check(!!img && img.getAttribute("src") === enc, "MEDIA-картинка стала <img src=/media?path=…>", img && img.getAttribute("src"));
  check(!!img && img.closest("a.md-media-link") && img.closest("a").getAttribute("href") === enc
    && img.getAttribute("alt") === "mi8_edl_zoom.png", "картинка в ссылке на полный размер, alt — имя файла");
  check(!bubble.textContent.includes("MEDIA:/root/.hermes/cache/scratch/mi8_edl_zoom.png"),
    "строка MEDIA с картинкой не осталась текстом");
  const vid = bubble.querySelector("video.md-video");
  check(!!vid && vid.getAttribute("src") === "/media?path=" + encodeURIComponent("/root/.hermes/cache/videos/demo.mp4")
    && vid.hasAttribute("controls"), "MEDIA-видео стало <video controls>");
  const aud = bubble.querySelector("audio.md-audio");
  check(!!aud && aud.getAttribute("src") === "/media?path=" + encodeURIComponent("/root/.hermes/cache/audio/voice.mp3")
    && aud.hasAttribute("controls"), "MEDIA-аудио стало <audio controls>");
  const file = bubble.querySelector("a.sent-file");
  check(!!file && file.getAttribute("href") === "/media?path=" + encodeURIComponent("/root/.hermes/cache/documents/report.pdf")
    && file.getAttribute("download") === "report.pdf" && file.textContent.includes("report.pdf"),
    "прочий файл — карточка-ссылка на скачивание", file && file.outerHTML);
  check(bubble.querySelectorAll("img.md-img").length === 1, "картинка из примера в ``` не превращается в <img> (одна картинка)");
  check(bubble.textContent.includes("MEDIA:/root/.hermes/cache/scratch/example.png"),
    "MEDIA внутри кода осталась текстом (пример)");
  check(bubble.textContent.includes("MEDIA:relative.png"), "MEDIA с относительным путём осталась текстом");
  /* самодостаточность md(): то же в чистом вызове (кэш/живой финал идут через md) */
  const direct = W(dom).eval("md('текст\\n\\nMEDIA:/root/.hermes/cache/images/a.webp\\n')");
  check(/<img class="md-img" src="\/media\?path=[^"]*a\.webp"/.test(direct), "md() сам разворачивает MEDIA-директиву", direct);

  /* MEDIA внутри фразы (симптом из чата: «… — в CSV: MEDIA:/root/work/ga_billing_map.csv») */
  const mdOf = (t) => win.eval(`md(${JSON.stringify(t)})`);
  const csvHtml = mdOf("Полная история по всем аккаунтам — в CSV: MEDIA:/root/work/ga_billing_map.csv");
  check(csvHtml.includes(`<a class="sent-file" href="/media?path=${encodeURIComponent("/root/work/ga_billing_map.csv")}"`)
    && csvHtml.includes(`download="ga_billing_map.csv"`) && csvHtml.includes("📎 ga_billing_map.csv")
    && !csvHtml.includes("MEDIA:"), "MEDIA-файл внутри фразы — карточка-ссылка, а не сырой текст", csvHtml);
  /* вложение вынесено своим абзацем: и текст сверху, и текст снизу — отдельные <p> */
  const inlineSplit = mdOf("До плашки MEDIA:/root/work/ga_billing_map.csv после плашки");
  check(/<p>До плашки\s*<\/p>\s*<p><a class="sent-file"/.test(inlineSplit)
    && /<\/a><\/p>\s*<p>\s*после плашки<\/p>/.test(inlineSplit),
    "карточка из фразы — отдельный абзац между текстом сверху и снизу", inlineSplit);
  const inlineImg = mdOf("Вот график: MEDIA:/root/work/chart.png и всё");
  check(inlineImg.includes(`<img class="md-img" src="/media?path=${encodeURIComponent("/root/work/chart.png")}"`)
    && !inlineImg.includes("MEDIA:"), "MEDIA-картинка внутри фразы становится <img>", inlineImg);
  const codeSpan = mdOf("Пример в строке: `MEDIA:/root/work/x.csv` не трогаем");
  check(codeSpan.includes("MEDIA:/root/work/x.csv") && !codeSpan.includes("sent-file"),
    "MEDIA внутри `инлайн-кода` остаётся текстом", codeSpan);
  const trailed = mdOf("файл: MEDIA:/root/work/a.csv.");
  check(trailed.includes(`download="a.csv"`) && !trailed.includes("MEDIA:"),
    "точка после пути не съедает расширение файла", trailed);
  /* таблица типов: картинки/видео/аудио/файл (в т.ч. новые расширения) */
  const kinds = [
    ["png","img"],["jpg","img"],["jpeg","img"],["gif","img"],["webp","img"],["avif","img"],["bmp","img"],
    ["mp4","video"],["webm","video"],["mov","video"],["m4v","video"],["ogv","video"],
    ["mp3","audio"],["m4a","audio"],["wav","audio"],["ogg","audio"],["oga","audio"],
    ["flac","audio"],["aac","audio"],["opus","audio"],
    ["csv","file"],["pdf","file"],["txt","file"],["md","file"],["xlsx","file"],["docx","file"],["zip","file"],["bin","file"],
  ];
  const wrong = [];
  for (const [ext, kind] of kinds){
    const h = mdOf(`MEDIA:/root/work/test.${ext}`);
    const got = /<img class="md-img"/.test(h) ? "img" : /<video class="md-video"/.test(h) ? "video"
      : /<audio class="md-audio"/.test(h) ? "audio" : /class="sent-file"/.test(h) ? "file" : "none";
    if (got !== kind) wrong.push(ext + ":" + got);
  }
  check(wrong.length === 0, "все расширения разворачиваются в свой тип (img/video/audio/файл)", wrong);
  dom.window.close();
}

async function s107_tools_text_spacing_equal() {
  console.log("\n107. чипы → текст → чипы: одинаковый отступ сверху и снизу от текста");
  const srv = makeServer();
  srv.addSession("k1", "Отступы", { source: "telegram" });
  srv.addMsg("k1", { id: 1, role: "user", content: "привет", timestamp: 1000 });
  srv.addMsg("k1", { id: 2, role: "assistant", content: "готово", timestamp: 1001 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "k1", hl_srv: "http://127.0.0.1:8080", hl_key: "" } });
  const win = W(dom), doc = win.document;
  await sleep(150);
  const o = JSON.parse(win.eval(`(() => {
    const host = document.createElement("div");
    host.className = "msg agent";
    host.innerHTML = '<div class="tools"><div class="chip">a</div></div><div><p>текст</p></div><div class="tools"><div class="chip">b</div></div>';
    document.getElementById("log").appendChild(host);
    const t = host.querySelectorAll(".tools");
    const p = host.querySelector("p");
    const chips = host.querySelectorAll(".chip");
    const cs = (el) => getComputedStyle(el);
    return JSON.stringify({
      first: [cs(t[0]).marginTop, cs(t[0]).marginBottom],
      second: [cs(t[1]).marginTop, cs(t[1]).marginBottom],
      p: [cs(p).marginTop, cs(p).marginBottom],
      chipPad: [cs(chips[0]).paddingTop, cs(chips[0]).paddingBottom],
    });
  })()`));
  const gapAbove = parseFloat(o.first[1]) + parseFloat(o.chipPad[1]);
  const gapBelow = parseFloat(o.second[0]) + parseFloat(o.chipPad[0]);
  check(o.first[0] === "0px" && o.second[1] === "0px", "у крайних чипов внешние отступы нулевые", { first: o.first, second: o.second });
  check(o.p[0] === "0px" && o.p[1] === "0px", "у абзаца текста нет собственных отступов", o.p);
  check(gapAbove === gapBelow && gapAbove > 0, "отступ над текстом равен отступу под ним", { gapAbove, gapBelow });
  /* плашка файла: сверху и снизу одинаково (было margin:0 0 6px — снизу больше) */
  const f = JSON.parse(win.eval(`(() => {
    const host = document.createElement("div"); host.className = "msg agent";
    host.innerHTML = '<div><p><a class="sent-file" href="/x">📎 f.csv</a></p></div>';
    document.getElementById("log").appendChild(host);
    const a = host.querySelector("a.sent-file");
    const cs = getComputedStyle(a);
    const r = { mt: cs.marginTop, mb: cs.marginBottom, pt: cs.paddingTop, pb: cs.paddingBottom };
    host.remove();
    return JSON.stringify(r);
  })()`));
  check(f.mt === "6px" && f.mb === "6px" && f.pt === f.pb, "у файл-плашки отступ сверху равен отступу снизу", f);
  dom.window.close();
}

async function s97_session_list_animations() {
  console.log("\n97. список сессий: новая строка раскрывается, название меняется внутри плашки, удалённая схлопывается");
  const srv = makeServer();
  srv.addSession("q1", "Первый", { source: "telegram", started_at: 1000, last_active: 2000 });
  srv.addMsg("q1", { id: 1, role: "user", content: "раз", timestamp: 1900 });
  srv.addSession("q2", "Второй", { source: "telegram", started_at: 1500, last_active: 3000 });
  srv.addMsg("q2", { id: 2, role: "user", content: "два", timestamp: 2900 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, {
    url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "q1", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" },
    beforeParse: (w) => {
      gw.install(w);
      w.eval(`window.__anim = [];
        Element.prototype.animate = function(kf, opt){
          const d = (opt && opt.duration) || 0;
          const isLeave = !!(kf && kf[1] && kf[1].height === "0px");
          window.__anim.push({ sid: (this.dataset && this.dataset.sid) || "", cls: String(this.className || ""),
            dur: d, from: kf && kf[0], to: kf && kf[1] });
          if (isLeave) return { cancel(){}, finished: new Promise(r => { window.__leaveDone = r; }) };
          return { cancel(){}, finished: Promise.resolve() };
        };
        HTMLElement.prototype.getBoundingClientRect = function(){
          return { height: 53, width: 200, top: 0, left: 0, right: 200, bottom: 53 };
        };`);
    },
  });
  const win = W(dom), doc = win.document;
  await sleep(800);
  check(doc.querySelectorAll("#sessions .srow[data-sid]").length === 2, "boot: 2 строки в списке");
  check(win.__anim.length === 0, "boot: список без анимаций появления", win.__anim.length);
  const q1row = doc.querySelector('#sessions .srow[data-sid="q1"]');
  const titleOf = (sid) => { const r = doc.querySelector(`#sessions .srow[data-sid="${sid}"] .t`); return r ? r.textContent : ""; };
  check(titleOf("q1") === "Первый", "строка q1 с названием", titleOf("q1"));

  /* новая сессия: строка раскрывается (height 0 → 53), чужие узлы не тронуты */
  srv.addSession("q3", "Третий", { source: "telegram", started_at: 4000, last_active: 9999 });
  srv.addMsg("q3", { id: 3, role: "user", content: "три", timestamp: 9990 });
  gw.emit({ type: "sessions.changed", payload: { changes: [{ profile: "default", seq: 1, session_ids: ["q3"] }] } });
  await sleep(900);
  const order1 = [...doc.querySelectorAll("#sessions .srow[data-sid]")].map(r => r.dataset.sid);
  check(order1.join(",") === "q3,q2,q1", "новая сессия встала наверх", order1);
  const a1 = win.__anim.slice();
  check(a1.length === 1 && a1[0].sid === "q3" && a1[0].dur === 380, "новой строке — анимация появления 380 мс", a1.map(x => [x.sid, x.dur]));
  check(a1[0] && a1[0].from && a1[0].from.height === "0px" && a1[0].to && a1[0].to.height === "53px",
    "строка раскрывается по высоте 0→53", a1[0] && [a1[0].from.height, a1[0].to.height]);
  check(doc.querySelector('#sessions .srow[data-sid="q1"]') === q1row, "старая строка — тот же DOM-узел");

  /* переименование («Новый чат» → заголовок): текст меняется внутри той же плашки */
  win.eval("window.__anim.length = 0");
  const oldSpan = doc.querySelector('#sessions .srow[data-sid="q1"] .t .tl');
  srv.sessions.find(x => x.id === "q1").title = "Сгенерированное название";
  gw.emit({ type: "sessions.changed", payload: { changes: [{ profile: "default", seq: 2, session_ids: ["q1"] }] } });
  await sleep(900);
  const a2 = win.__anim.slice();
  check(titleOf("q1") === "Сгенерированное название", "текст строки обновился на новое название", titleOf("q1"));
  check(doc.querySelector('#sessions .srow[data-sid="q1"]') === q1row
    && doc.querySelector('#sessions .srow[data-sid="q1"] .t .tl') === oldSpan,
    "переименование без пересоздания строки и текста");
  check(a2.length === 2 && a2[0].dur === 150 && a2[1].dur === 260 && a2[0].cls === "tl",
    "смена названия: старый текст уезжает (150 мс), новый въезжает (260 мс)", a2.map(x => [x.sid, x.cls, x.dur]));
  check(doc.querySelectorAll("#sessions .srow[data-sid]").length === 3, "число строк не изменилось");

  /* удаление: строка помечена .leaving, схлопывается и исчезает по концу анимации */
  win.eval("window.__anim.length = 0");
  srv.sessions = srv.sessions.filter(x => x.id !== "q3");
  gw.emit({ type: "sessions.changed", payload: { changes: [{ profile: "default", seq: 3, deleted_ids: ["q3"] }] } });
  await sleep(700);
  const leaveRow = doc.querySelector('#sessions .srow[data-sid="q3"]');
  const a3 = win.__anim.slice();
  check(!!leaveRow && leaveRow.classList.contains("leaving"), "удалённая строка сначала схлопывается (.leaving)", !!leaveRow);
  check(a3.length === 1 && a3[0].sid === "q3" && a3[0].dur === 380 && a3[0].to && a3[0].to.height === "0px",
    "анимация исчезновения 380 мс, height→0", a3.map(x => [x.sid, x.dur]));
  /* перерисовка во время схлопывания не двигает уходящую строку и не запускает лишних анимаций */
  const animCountBefore = win.__anim.length;
  win.eval("renderSessions(lastRows); 1");
  await sleep(30);
  check(win.__anim.length === animCountBefore, "перерисовка во время удаления без лишних анимаций", win.__anim.length);
  check(doc.querySelector("#sessions .srow") === leaveRow && leaveRow.classList.contains("leaving"),
    "уходящая строка осталась на месте (не прыгнула в конец списка)");
  win.__leaveDone();
  await sleep(60);
  check(!doc.querySelector('#sessions .srow[data-sid="q3"]'), "после анимации строка удалена из DOM");
  check([...doc.querySelectorAll("#sessions .srow[data-sid]")].map(r => r.dataset.sid).join(",") === "q2,q1",
    "оставшиеся строки на месте");

  /* повторные рендеры без изменений: ни анимаций, ни новых узлов */
  win.eval("window.__anim.length = 0");
  win.eval("renderSessions(lastRows); markCurrent(); 1");
  await sleep(60);
  check(win.__anim.length === 0, "тот же список — без анимаций", win.__anim.length);
  check(doc.querySelector('#sessions .srow[data-sid="q1"]') === q1row, "и без пересоздания строк");
  dom.window.close();
}

async function s106_drawer_swipe_follows_finger() {
  console.log("\n106. шторка списка тянется за пальцем (свайп), отпустил — доезжает или возвращается");
  const srv = makeServer();
  srv.addSession("dr1", "Шторка", { source: "telegram" });
  srv.addMsg("dr1", { id: 1, role: "user", content: "привет", timestamp: 1000 });
  srv.addMsg("dr1", { id: 2, role: "assistant", content: "ответ", timestamp: 1001 });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "dr1", hl_srv: "http://127.0.0.1:8080", hl_key: "" } });
  const win = W(dom), doc = win.document;
  await sleep(150);
  const drawer = doc.getElementById("drawer");
  const WIDTH = win.innerWidth;                    /* 1024 в jsdom */
  let clock = 1000;
  Object.defineProperty(win.performance, "now", { configurable: true, value: () => clock });
  const tev = (type, x, y = 400) => {
    const e = new win.Event(type, { bubbles: true, cancelable: true });
    const t = { clientX: x, clientY: y, identifier: 1 };
    Object.defineProperty(e, "touches", { value: (type === "touchend" || type === "touchcancel") ? [] : [t] });
    Object.defineProperty(e, "changedTouches", { value: [t] });
    win.dispatchEvent(e);
    return e;
  };
  const state = () => ({ open: drawer.classList.contains("open"),
    transform: drawer.style.transform, transition: drawer.style.transition });

  /* закрыто → тянем от края вправо: шторка едет ровно за пальцем (без CSS-перехода) */
  clock = 1000;
  tev("touchstart", 10);
  clock = 1020;
  tev("touchmove", 60);
  let st = state();
  check(st.open === false && st.transform === `translateX(${-(WIDTH - 50)}px)` && st.transition === "none",
    "шторка идёт за пальцем: сдвиг = палец (50 px)", st);
  check(drawer.classList.contains("dragging") && /#drawer\.dragging\{box-shadow/.test(html),
    "во время протягивания у шторки есть тень (.dragging)");
  clock = 1040;
  tev("touchmove", 300);
  st = state();
  check(st.transform === `translateX(${-(WIDTH - 290)}px)`, "движение продолжает следовать за пальцем (290 px)", st);
  clock = 1080;
  tev("touchmove", 600);                           /* 590 px — больше половины */
  clock = 1400;                                    /* палец замер перед отпусканием — не флик */
  tev("touchend", 600);
  st = state();
  check(st.open === true && st.transform === "translateX(0px)" && /^transform \d+ms /.test(st.transition),
    "отпустил за половиной — шторка доезжает и открывается", st);
  const ms1 = parseInt((st.transition.match(/(\d+)ms/) || [])[1] || "0", 10);
  check(ms1 >= 260, "докатывание не короче 260 мс (плавно)", ms1);
  await sleep(420);
  st = state();
  check(st.open === true && st.transform === "" && st.transition === ""
    && !drawer.classList.contains("dragging"),
    "после докатывания инлайн-стили сняты, класс open остался", st);

  /* резкий короткий флик открывает, даже не доходя до половины */
  win.eval("closeDrawer(); 1");
  clock = 2000;
  tev("touchstart", 10);
  clock = 2020;
  tev("touchmove", 20);
  clock = 2040;
  tev("touchmove", 80);
  clock = 2050;
  tev("touchend", 100);                            /* 90 px, скорость 2 px/мс */
  st = state();
  check(st.open === true && st.transform === "translateX(0px)", "короткий резкий флик открывает шторку", st);
  await sleep(420);
  win.eval("closeDrawer(); 1");

  /* слишком короткий быстрый мазок (<8% ширины) не считается фликом */
  clock = 2500;
  tev("touchstart", 10);
  clock = 2520;
  tev("touchmove", 30);
  clock = 2540;
  tev("touchend", 55);                             /* 45 px = 4.4% ширины, но быстро */
  st = state();
  check(st.open === false && st.transform === `translateX(${-WIDTH}px)`,
    "мазок меньше 8% ширины фликом не считается — шторка возвращается", st);
  await sleep(420);

  /* открыто → тянем влево: едет за пальцем; меньше половины и без флика — возвращается */
  win.eval("openDrawer(); 1");
  clock = 3000;
  tev("touchstart", 500);
  clock = 3020;
  const mv = tev("touchmove", 450);
  st = state();
  check(st.open === true && st.transform === "translateX(-50px)", "открытая шторка едет влево за пальцем", st);
  check(mv.defaultPrevented === true, "горизонтальное движение пальца гасит прокрутку", mv.defaultPrevented);
  clock = 3040;
  tev("touchmove", 380);                           /* 120 px из 1024 */
  clock = 3300;
  tev("touchend", 380);
  st = state();
  check(st.open === true && st.transform === "translateX(0px)", "меньше половины и без флика — шторка возвращается", st);
  await sleep(420);

  /* протянул влево больше половины — закрывается */
  clock = 4000;
  tev("touchstart", 700);
  clock = 4020;
  tev("touchmove", 600);
  clock = 4040;
  tev("touchmove", 50);                            /* 650 px из 1024 */
  clock = 4300;
  tev("touchend", 50);
  st = state();
  check(st.open === false && st.transform === `translateX(${-WIDTH}px)`,
    "протянул влево больше половины — шторка закрывается", st);
  await sleep(420);
  st = state();
  check(st.open === false && st.transform === "" && st.transition === "",
    "после закрытия инлайн-стили сняты", st);

  /* из середины экрана закрытая шторка не выезжает */
  clock = 5000;
  tev("touchstart", 400);
  clock = 5020;
  tev("touchmove", 700);
  clock = 5040;
  tev("touchend", 700);
  st = state();
  check(st.open === false && st.transform === "", "из середины экрана закрытая шторка не выезжает", st);

  /* от края, но вертикально — не свайп, прокрутку не гасим */
  clock = 6000;
  tev("touchstart", 10, 400);
  clock = 6020;
  const vm = tev("touchmove", 14, 480);
  clock = 6040;
  tev("touchend", 14, 480);
  st = state();
  check(st.open === false && st.transform === "" && vm.defaultPrevented === false,
    "вертикальный жест не тянет шторку и не гасит прокрутку", { ...st, prevented: vm.defaultPrevented });

  /* touchcancel возвращает шторку туда, где она была */
  clock = 7000;
  tev("touchstart", 10);
  clock = 7020;
  tev("touchmove", 50);
  clock = 7040;
  tev("touchmove", 300);
  tev("touchcancel", 300);
  st = state();
  check(st.open === false && st.transform === `translateX(${-WIDTH}px)`,
    "отмена жеста (touchcancel) возвращает шторку на место", st);
  await sleep(420);

  /* click, случайно прилетевший по строке под пальцем после свайпа, гасится один раз */
  const row = doc.querySelector('#sessions .srow[data-sid="dr1"]');
  let rowClicks = 0;
  row.addEventListener("click", () => { rowClicks++; });
  clock = 8000;
  tev("touchstart", 10);
  clock = 8020;
  tev("touchmove", 60);
  clock = 8040;
  tev("touchmove", 400);
  clock = 8060;
  tev("touchmove", 700);
  tev("touchend", 700);
  const clickEv = new win.MouseEvent("click", { bubbles: true, cancelable: true });
  row.dispatchEvent(clickEv);
  check(rowClicks === 0 && clickEv.defaultPrevented === true,
    "click сразу после свайпа погашен", { rowClicks, prevented: clickEv.defaultPrevented });
  await sleep(160);
  row.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }));
  check(rowClicks === 1, "обычный клик после свайпа работает", rowClicks);
  await sleep(350);
  dom.window.close();
}

/* v182: ошибка создания нового чата видна и после ухода в другой чат (тост + diag sendFail) */
async function s108_new_chat_failure_toast_after_switch() {
  console.log("\n108. сбой создания новой сессии виден тостом и после ухода в другой чат (+ sendFail в diag)");
  const srv = makeServer();
  srv.addSession("oldchat", "Старый чат", { source: "telegram" });
  srv.addMsg("oldchat", { id: 1, role: "user", content: "старый вопрос", timestamp: 1000 });
  srv.addMsg("oldchat", { id: 2, role: "assistant", content: "старый ответ", timestamp: 1001 });
  const gw = makeGateway(srv);
  const dom = await boot(srv, { url: "http://127.0.0.1:8080/",
    prefillLocalStorage: { hl_session: "oldchat", hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" }, beforeParse: gw.install });
  const win = W(dom), doc = win.document;
  await sleep(900);
  check(doc.getElementById("h-title").textContent === "Старый чат", "открыт старый чат");
  /* создание сессии «висит» и отвечает ошибкой уже после того, как человек переключился */
  gw.createFail = "timeout: session.create";
  gw.createFailDelay = 350;
  win.eval("newSession(); 1");
  await sleep(80);
  const inp = doc.getElementById("input");
  inp.textContent = "потеряшка";
  inp.dispatchEvent(new win.Event("input", { bubbles: true }));
  await sleep(40);
  doc.getElementById("send").click();
  await sleep(60);
  check((doc.getElementById("log").textContent.match(/потеряшка/g) || []).length === 1,
    "в новом чате пузырь сообщения показан сразу");
  check(gw.sent.some(m => m.method === "session.create"), "session.create ушёл");
  await win.eval("loadSession('oldchat')");          /* человек ушёл в другой чат, не дождавшись */
  await sleep(500);
  const toastText = doc.getElementById("toast").textContent || "";
  check(toastText.includes("Не удалось создать сессию") && toastText.includes("timeout: session.create"),
    "тост с причиной показан, хотя мы уже в другом чате", toastText);
  const diag = (win.eval("window.__hlDiag || []") || []).filter(e => e.kind === "sendFail");
  check(diag.length === 1 && diag[0].step === "session.create" &&
    /timeout: session.create/.test(String(diag[0].err || "")) && diag[0].current === false,
    "в diag записан sendFail (шаг, текст ошибки, что уже не в новом окне)", JSON.stringify(diag));
  check(win.eval("S.sessionId") === "oldchat", "остались в старом чате", win.eval("S.sessionId"));
  check(doc.getElementById("log").textContent.includes("старый ответ"), "лента старого чата на месте");
  check(!(doc.getElementById("input").textContent || "").includes("потеряшка"),
    "текст не улетел в поле другого чата", doc.getElementById("input").textContent);
  check(!gw.sent.some(m => m.method === "prompt.submit"), "prompt.submit не уходил");
  /* тот же сбой, но мы всё ещё в новом окне: текст возвращается в поле (как раньше) */
  gw.createFailDelay = 0;
  win.eval("newSession(); 1");
  await sleep(80);
  const inp2 = doc.getElementById("input");
  inp2.textContent = "верни меня";
  inp2.dispatchEvent(new win.Event("input", { bubbles: true }));
  await sleep(40);
  doc.getElementById("send").click();
  await sleep(180);
  check((doc.getElementById("input").textContent || "").includes("верни меня"),
    "в новом окне текст вернулся в поле", doc.getElementById("input").textContent);
  const diag2 = (win.eval("window.__hlDiag || []") || []).filter(e => e.kind === "sendFail");
  check(diag2.length === 2 && diag2[1].step === "session.create" && diag2[1].current === true,
    "второй сбой тоже в diag, уже с current:true", JSON.stringify(diag2));
  dom.window.close();
}

async function s109_unseen_animate_seen_instant() {
  console.log("\n109. правило «видел → сразу, не видел → плавно»: чипы и текст истории по hl_tool_seen/hl_text_seen");
  const tsHash = (t) => {
    const s = String(t || "").replace(/\s+/g, " ").trim();
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    return h.toString(36) + ":" + s.length;
  };
  const finalText = "Готово: все три шага проверены, ответ записан в историю пока чат был закрыт.";
  const mkSrv = () => {
    const srv = makeServer();
    srv.addSession("o109", "Другой");
    srv.addMsg("o109", { id: 1, role: "user", content: "тут", timestamp: 900 });
    srv.addSession("h109", "Фон-финал");
    const t109 = Date.now() / 1000 - 2;
    srv.addMsg("h109", { id: 1, role: "user", content: "сделай", timestamp: t109 });
    for (let i = 1; i <= 3; i++){
      srv.addMsg("h109", { id: 10 + i, role: "assistant", content: "", timestamp: t109 + i,
        tool_calls: [{ id: "k109" + i, function: { name: "terminal", arguments: JSON.stringify({ command: "echo " + i }) } }] });
      srv.addMsg("h109", { id: 20 + i, role: "tool", tool_call_id: "k109" + i, tool_name: "terminal",
        content: '{"status":"ok"}', timestamp: t109 + i + 0.1 });
    }
    srv.addMsg("h109", { id: 30, role: "assistant", content: finalText, timestamp: t109 + 5 });
    srv.resumeFor = () => ({ running: false, pending: [] });
    return srv;
  };
  /* (а) всё уже видел: чипы и текст сразу, без fresh/.rw */
  {
    const srv = mkSrv();
    const dom = await boot(srv, { prefillLocalStorage: { hl_session: "o109", hl_sess: "o109",
      hl_srv: "http://127.0.0.1:8642", hl_key: "testkey",
      hl_tool_seen: JSON.stringify({ h109: ["k1091", "k1092", "k1093"] }),
      hl_text_seen: JSON.stringify({ h109: [tsHash(finalText)] }) } });
    const win = W(dom);
    await sleep(700);
    await win.eval("loadSession('h109')");
    await sleep(450);
    const o = JSON.parse(win.eval(`JSON.stringify((() => {
      const chips = [...document.querySelectorAll('#log .msg.agent[data-hist="1"] .chip')];
      return { n: chips.length, fresh: chips.filter(c => c.classList.contains("fresh")).length,
        delays: chips.map(c => c.style.animationDelay || ""),
        rw: document.querySelectorAll('#log .msg.agent[data-hist="1"] .rw').length };
    })())`));
    check(o.n === 3 && o.fresh === 0 && o.rw === 0, "виденные чипы и текст показаны сразу (без fresh/.rw)", o);
    check(o.delays.every(d => !d), "у виденных чипов нет задержек-каскада", o.delays);
    dom.window.close();
  }
  /* (б) видел только первый чип: он сразу, два других — волной; текст — кусками после них */
  {
    const srv = mkSrv();
    const dom = await boot(srv, { prefillLocalStorage: { hl_session: "o109", hl_sess: "o109",
      hl_srv: "http://127.0.0.1:8642", hl_key: "testkey",
      hl_tool_seen: JSON.stringify({ h109: ["k1091"] }) } });
    const win = W(dom);
    await sleep(700);
    await win.eval("loadSession('h109')");
    await sleep(450);
    const o = JSON.parse(win.eval(`JSON.stringify((() => {
      const chips = [...document.querySelectorAll('#log .msg.agent[data-hist="1"] .chip')];
      const rws = [...document.querySelectorAll('#log .msg.agent[data-hist="1"] .rw')];
      return { n: chips.length,
        seenFresh: chips[0].classList.contains("fresh"),
        unseenFresh: chips.slice(1).map(c => c.classList.contains("fresh")),
        d1: chips[1].style.animationDelay, d2: chips[2].style.animationDelay,
        rw: rws.length, rwMin: rws.length ? Math.min(...rws.map(e => parseFloat(e.style.animationDelay) || 0)) : -1,
        seenTools: JSON.parse(localStorage.getItem("hl_tool_seen") || "{}").h109 || [] };
    })())`));
    check(o.n === 3 && o.seenFresh === false && o.unseenFresh.every(Boolean),
      "виденный чип сразу, невиденные — с fresh-волной", o);
    check(o.d1 === "0ms" && o.d2 === "70ms", "невиденные чипы идут по очереди (0, 70 мс)", [o.d1, o.d2]);
    check(o.rw > 0 && o.rwMin >= 490, "текст раскрывается кусками .rw после чипов", { rw: o.rw, rwMin: o.rwMin });
    check(o.seenTools.includes("k1092") && o.seenTools.includes("k1093"),
      "показанные чипы помечены увиденными (повторно не анимируются)", o.seenTools);
    dom.window.close();
  }
}

async function s110_hidden_compaction_row_not_rendered() {
  console.log("\n110. display_kind=hidden (сводка компактизации в конце выдачи истории) не рисуется как сообщение");
  const srv = makeServer();
  srv.addSession("hid1", "Чат со сводкой компактизации");
  srv.addMsg("hid1", { id: 1, role: "user", content: "вопрос", timestamp: 1000 });
  srv.addMsg("hid1", { id: 2, role: "assistant", content: "нормальный ответ", timestamp: 1010 });
  /* как отдаёт гейтвей: hidden-строка приходит после обычных сообщений, роль assistant */
  srv.addMsg("hid1", { id: 3, role: "assistant", timestamp: 1050, display_kind: "hidden",
    content: "[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted...\nмного служебных строк" });
  srv.addMsg("hid1", { id: 4, role: "user", timestamp: 1060, display_kind: "hidden", content: "скрытый служебный промпт" });
  srv.resumeFor = () => ({ running: false, pending: [] });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "hid1", hl_sess: "hid1",
    hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom);
  await sleep(700);
  await win.eval("loadSession('hid1')");
  await sleep(450);
  const logText = win.document.getElementById("log").textContent || "";
  check(logText.includes("нормальный ответ"), "обычный ответ на месте");
  check(!logText.includes("CONTEXT COMPACTION") && !logText.includes("много служебных строк"),
    "сводка компактизации (hidden) не показана в ленте");
  check(!logText.includes("скрытый служебный промпт"), "hidden-строка пользователя тоже скрыта");
  check(win.document.querySelectorAll("#log .msg.agent").length === 1, "в ленте один пузырь ассистента");
  dom.window.close();
}

async function s111_late_history_response_does_not_yank_scroll() {
  console.log("\n111. открытие чата из кэша: поздний ответ REST не швыряет читающего вниз");
  const srv = makeServer();
  srv.addSession("cur186", "Текущий");
  srv.addMsg("cur186", { id: 1, role: "user", content: "тут", timestamp: 900 });
  srv.addSession("slow186", "Медленный");
  for (let i = 1; i <= 4; i++) srv.addMsg("slow186", { id: i, role: i % 2 ? "user" : "assistant", content: "сообщение " + i, timestamp: 1000 + i * 10 });
  srv.resumeFor = () => ({ running: false, pending: [] });
  const dom = await boot(srv, { prefillLocalStorage: { hl_session: "cur186", hl_sess: "cur186",
    hl_srv: "http://127.0.0.1:8642", hl_key: "testkey" } });
  const win = W(dom);
  await sleep(700);
  await win.eval("loadSession('slow186')"); await sleep(300);
  await win.eval("loadSession('cur186')"); await sleep(300);
  const origFetch = srv.fetch;
  srv.fetch = async (url, opts) => {
    if (String(url).includes("/api/sessions/slow186/messages")) await sleep(400);
    return origFetch(url, opts);
  };
  win.eval(`window.__st111 = 0;
    try {
      Object.defineProperty(document.getElementById('log'), 'scrollHeight', { get(){ return 3000; }, configurable: true });
      Object.defineProperty(document.getElementById('log'), 'clientHeight', { get(){ return 600; }, configurable: true });
      Object.defineProperty(document.getElementById('log'), 'scrollTop', { get(){ return window.__st111; }, set(v){ window.__st111 = v; }, configurable: true });
    } catch {}
    window.__hlScrollLog = []; 1`);
  win.eval("loadSession('slow186'); 1");
  await sleep(40);
  const afterOpen = JSON.parse(win.eval("JSON.stringify({ st: window.__st111, jumps: (window.__hlScrollLog||[]).filter(e=>e.kind==='jumpBottom').length, msgs: document.querySelectorAll('#log .msg').length })"));
  check(afterOpen.st === 3000 && afterOpen.jumps >= 1 && afterOpen.msgs >= 3,
    "открытие прокручивает вниз сразу, из кэша, не дожидаясь REST", afterOpen);
  win.eval("window.__st111 = 300; S.stick = false; window.__hlScrollLog = []; 1");
  await sleep(650);
  const afterRest = JSON.parse(win.eval("JSON.stringify({ st: window.__st111, stick: S.stick, jumps: (window.__hlScrollLog||[]).filter(e=>e.kind==='jumpBottom').length, msgs: document.querySelectorAll('#log .msg').length })"));
  check(afterRest.msgs >= 3, "история с сервера подставилась");
  check(afterRest.st === 300, "поздний ответ REST не сдвинул позицию чтения (scrollTop остался 300)", afterRest);
  check(afterRest.jumps === 0 && afterRest.stick === false, "скролл к низу не дёргается, свойство чтения сохранено", afterRest);
  dom.window.close();
}

(async () => {
  await s98_media_directives_render();
  await s97_session_list_animations();
  await s96_history_bubbles_pop_from_sides_on_chat_switch();
  await s94_old_history_final_not_reanimated();
  await s95_reveal_uniform_and_chips_before_text();
  await s91_bg_finished_new_chat_history_prefetched();
  await s93_history_sync_does_not_cut_live_final_reveal();
  await s92_silent_reload_keeps_live_bubble_attached();
  await s89_history_turn_chips_stagger_on_first_open();
  await s90_stale_resume_no_false_typing_placeholder();
  await s80_open_chat_first_time_after_final_reveals();
  await s88_hist_sig_sees_tool_status_change();
  await s87_history_sig_detects_content_edit();
  await s86_snapshot_debounced_unchanged_skipped_bounded();
  await s84_live_answer_deferred_and_revealed_on_finish();
  await s85_ws_final_not_revealed_again_on_return();
  await s81_markdown_cache_no_reparse();
  await s82_rw_spans_survive_soft_history_update();
  await s83_details_open_survives_soft_history_update();
  await s79_return_from_hidden_visible_chat_is_read();
  await s78_cache_duplicate_user_and_steer_oob();
  await s75_ws_images_and_files();
  await s74_hidden_tool_chips_reveal_on_wake();
  await s1_boot_and_chips();
  await s2_ws_run_and_steer();
  await s4_busy_dots();
  await s5_sorting();
  await s6_midrun_rerender();
  await s8_ws_run();
  await s9_ws_clarify();
  await s10_telegram_session_goes_ws();
  await s12_steer_passes_generation();
  await s13_history_opens_with_100_rows();
  await s14_autoload_older_on_scroll_top();
  await s15_chatty_session_trims_to_60_bubbles();
  await s16_archived_rows_load_with_include_compacted();
  await s17_list_via_ws();
  await s18_projects_view_and_tags();
  await s19_project_edit_name_and_color();
  await s20_foreign_turn_streams();
  await s21_machinery_hidden_steer_labeled();
  await s22_chips_history_and_live_sync();
  await s23_live_parts_and_segment_sync();
  await s24_chip_previews_and_final_no_dup();
  await s25_resume_adopt_single_turn_bubble();
  await s26_switch_cache_and_live_reattach();
  await s27_wake_and_click_same_session_no_flicker();
  await s28_typing_in_tool_only_chain();
  await s29_final_persisted_while_live_no_duplicate();
  await s30_rename_and_footer_version();
  await s31_sort_by_last_user_message();
  await s32_drafts_per_session_and_switch_no_rerender();
  await s33_streaming_trim_and_wheel_unstick();
  await s34_cache_prefetch_after_background_finish();
  await s35_reopen_same_chat_no_wipe_or_rerender();
  await s37_catchup_missed_events_and_typing();
  await s38_wsync_closes_stale_open_text_and_typing();
  await s39_boot_running_one_paint_with_typing();
  await s40_busy_cached_stale_skipped_one_paint();
  await s41_title_switches_immediately();
  await s42_new_chat_opens_instantly();
  await s43_wake_catchup_animates_without_rebuild();
  await s44_typing_after_missed_tool_event_with_open_text();
  await s45_finish_race_no_duplicate_message_and_chips();
  await s46_visibility_refreshes_chat_when_run_started_while_hidden();
  await s47_background_final_text_reveals_chunk_by_chunk();
  await s48_optimistic_steer_survives_history_refresh();
  await s49_history_page_includes_user_message_despite_many_tool_rows();
  await s50_history_refresh_patches_dom_instead_of_full_redraw();
  await s51_same_message_new_id_not_duplicated();
  await s52_answer_persisted_before_stream_end_no_duplicate();
  await s53_silent_refresh_does_not_jump_to_bottom_while_reading();
  await s54_unread_shared_between_devices();
  await s55_returning_to_chat_does_not_replay_chip_animations();
  await s56_live_bubble_smooth_growth();
  await s57_hidden_final_history_reveals_on_return();
  await s58_hidden_final_live_ctx_reveals_on_return();
  await s59_event_clarify_card_from_local_session();
  await s60_resume_prompts_restore_clarify_card();
  await s61_server_request_clarify_without_live_run();
  await s62_foreign_run_does_not_yank_reader_to_bottom();
  await s63_slow_resume_does_not_hold_blank_history();
  await s64_switch_clears_and_fades_new_chat();
  await s65_rapid_tool_chips_growth_not_frozen();
  await s66_search_spotlight();
  await s67_stale_runs_and_passive_unread_do_not_lie();
  await s68_switch_to_busy_chat_shows_typing_immediately();
  await s69_silent_history_update_while_typing_is_smooth();
  await s70_history_update_reuses_live_bubble_and_animates_new();
  await s71_read_dot_self_heals_on_open_chat();
  await s72_old_history_insert_is_silent_and_window_fixed();
  await s73_hidden_answer_arrived_after_wake_reveals_live();
  await s76_stop_button_ws();
  await s77_chip_meta_for_bridge_and_skill_manage();
  await s80k_open_drawer_hides_keyboard();
  await s99_unread_survives_compression_lineage();
  await s100_history_official_params_and_cursor();
  await s101_statuses_and_request_coalescing();
  await s102_direct_ws_no_rest_facade();
  await s103_prompt_suggestion_ghost();
  await s104_approval_cards_event_and_request();
  await s105_hidden_run_chips_not_lost();
  await s106_drawer_swipe_follows_finger();
  await s107_tools_text_spacing_equal();
  await s108_new_chat_failure_toast_after_switch();
  await s109_unseen_animate_seen_instant();
  await s110_hidden_compaction_row_not_rendered();
  await s111_late_history_response_does_not_yank_scroll();
  console.log(`\nитого: ok ${passed}, fail ${failed}`);
  if (failed) { console.log("провалено: " + fails.join("; ")); process.exit(1); }
})();
