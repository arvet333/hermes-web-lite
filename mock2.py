"""Заглушка api_server на стандартной библиотеке — для проверки HTML-клиента.

Ничего из hermes не импортирует (иначе подхватывается рантайм-обёртка и всё ломается).
Формат событий скопирован из gateway/platforms/api_server_runs.py:
  id: N / data: {"event": "...", "run_id": ..., "timestamp": ..., "seq": N, ...}
"""
from __future__ import annotations

import json
import sys
import urllib.parse
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

KEY = "mock-key-0123456789abcdef"
SESSIONS: dict[str, dict] = {}
MESSAGES: dict[str, list] = {}
RUNS: dict[str, list] = {}
RUN_STATUS: dict[str, str] = {}
import os
DELAY = float(os.environ.get("MOCK_DELAY", "1"))
SEED = int(os.environ.get("MOCK_SEED", "0"))   # сколько сообщений насыпать в новую сессию

REPLY = ("Привет! Это **тестовый** ответ, который приходит кусками через SSE.\n\n"
         "Вот код:\n```\nprint('hi')\n```\nИ ещё строка, чтобы было видно стриминг.")
TOOL = {"tool": "terminal", "preview": "bash -lc 'ls -la'"}


def frames(run_id: str, session_id: str):
    seq = 0

    def ev(name, **fields):
        nonlocal seq
        seq += 1
        return seq, {"event": name, "run_id": run_id, "timestamp": time.time(), "seq": seq, **fields}

    yield ev("run.started", user_message={"role": "user", "content": "привет"})
    yield ev("message.started", message={"id": "msg_1", "role": "assistant"})
    yield ev("tool.started", **TOOL, tool_call_id="c1")
    time.sleep(0.3 * DELAY)
    yield ev("tool.completed", tool="terminal", duration=0.31, error=False, tool_call_id="c1")
    for i in range(0, len(REPLY), 14):
        yield ev("message.delta", delta=REPLY[i:i + 14])
        time.sleep(0.06 * DELAY)
    yield ev("run.completed", session_id=session_id, message_id="msg_1", completed=True,
             partial=False, interrupted=False, output=REPLY, usage={"total_tokens": 42})


def build_run(run_id: str, session_id: str):
    out = []
    RUN_STATUS[run_id] = "running"
    for seq, payload in frames(run_id, session_id):
        out.append((seq, payload))
        RUNS[run_id] = list(out)
    RUN_STATUS[run_id] = "completed"


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _cors(self):
        origin = self.headers.get("Origin")
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Headers", "authorization,content-type")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,DELETE,PATCH,OPTIONS")

    def _json(self, code: int, payload):
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _auth(self) -> bool:
        if self.headers.get("Authorization", "") == f"Bearer {KEY}":
            return True
        self._json(401, {"error": {"message": "invalid api key", "code": "invalid_api_key"}})
        return False

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self._cors()
        self.end_headers()

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/health":
            return self._json(200, {"status": "ok"})
        if not self._auth():
            return
        if path == "/api/sessions":
            data = sorted(SESSIONS.values(), key=lambda s: -s["started_at"])
            return self._json(200, {"object": "list", "data": data, "has_more": False})
        if path.startswith("/api/sessions/") and path.endswith("/messages"):
            sid = path[len("/api/sessions/"):-len("/messages")]
            qs = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            limit = int((qs.get("limit") or ["500"])[0])
            offset = int((qs.get("offset") or ["0"])[0])
            order = (qs.get("order") or [None])[0]
            allm = MESSAGES.get(sid, [])
            if order == "latest":
                page = allm[::-1][offset:offset + limit][::-1]
            else:
                page = allm[offset:offset + limit]
            return self._json(200, {"object": "list", "session_id": sid, "data": page,
                                    "pagination": {"limit": limit, "offset": offset,
                                                   "order": order or "oldest", "returned": len(page)}})
        if path.startswith("/api/sessions/"):
            sid = path[len("/api/sessions/"):]
            s = SESSIONS.get(sid)
            if not s:
                return self._json(404, {"error": {"message": "session not found"}})
            s = dict(s, message_count=len(MESSAGES.get(sid, [])))
            return self._json(200, {"object": "hermes.session", "session": s})
        if path.startswith("/v1/runs/") and not path.endswith("/events"):
            run_id = path[len("/v1/runs/"):]
            st = RUN_STATUS.get(run_id, "completed")
            return self._json(200, {"run_id": run_id, "status": st, "object": "hermes.run"})
        if path.startswith("/v1/runs/") and path.endswith("/events"):
            run_id = path[len("/v1/runs/"):-len("/events")]
            self._stream(run_id)
            return
        self._json(404, {"error": {"message": "not found"}})

    def _stream(self, run_id: str):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self._cors()
        self.end_headers()
        last = self.headers.get("Last-Event-ID")
        start_seq = int(last) + 1 if last and last.isdigit() else 1
        deadline = time.time() + 30
        sent = start_seq - 1
        while time.time() < deadline:
            batch = list(RUNS.get(run_id, []))
            for seq, payload in batch:
                if seq <= sent:
                    continue
                frame = f"id: {seq}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"
                self.wfile.write(frame.encode())
                self.wfile.flush()
                sent = seq
            if batch and str(batch[-1][1].get("event", "")).startswith("run.") \
                    and batch[-1][1]["event"] != "run.started":
                break
            time.sleep(0.05)

    def do_POST(self):
        path = self.path.split("?")[0]
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length) or b"{}")
        if not self._auth():
            return
        if path == "/api/sessions":
            sid = body.get("id") or f"api_{int(time.time())}_{uuid.uuid4().hex[:8]}"
            SESSIONS[sid] = {"id": sid, "title": body.get("title") or "Новая", "source": "api_server",
                             "started_at": time.time(), "message_count": 0}
            msgs = MESSAGES.setdefault(sid, [])
            for i in range(SEED):
                msgs.append({"id": i + 1, "role": "user" if i % 2 == 0 else "assistant",
                             "content": REPLY if i % 2 else f"Сообщение номер {i // 2 + 1}",
                             "timestamp": time.time() - (SEED - i)})
            SESSIONS[sid]["message_count"] = len(msgs)
            return self._json(201, {"object": "hermes.session", "session": SESSIONS[sid]})
        if path == "/v1/runs":
            run_id = f"run_{uuid.uuid4().hex}"
            sid = body.get("session_id") or run_id
            RUNS[run_id] = []
            threading.Thread(target=build_run, args=(run_id, sid), daemon=True).start()
            msgs = MESSAGES.setdefault(sid, [])
            msgs.append({"id": "u1", "role": "user", "content": body.get("input", ""), "timestamp": time.time()})
            msgs.append({"id": "a1", "role": "assistant", "content": REPLY, "timestamp": time.time()})
            return self._json(202, {"run_id": run_id, "status": "started"})
        if path.endswith("/approval") or path.endswith("/stop"):
            return self._json(200, {"ok": True})
        self._json(404, {"error": {"message": "not found"}})

    def do_DELETE(self):
        if not self._auth():
            return
        sid = self.path.split("?")[0][len("/api/sessions/"):]
        SESSIONS.pop(sid, None)
        MESSAGES.pop(sid, None)
        self._json(200, {"ok": True})


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8643
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
