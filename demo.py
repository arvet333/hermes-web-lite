#!/usr/bin/env python3
"""Demo stand for hermes-web-lite: fake English chats + the real client, no Hermes needed.

    python3 demo.py [port]            # default 8081
    open http://127.0.0.1:8081/?api=1

Everything is in memory: sessions, messages, canned replies. Nothing from a real
Hermes install is touched. Used for README screenshots and UI experiments.
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get("DEMO_PORT", "8081"))
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CLIENT_DIR = os.path.join(BASE_DIR, "client")
KEY = "demo-key-0123456789abcdef"

MIME = {
    ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8", ".png": "image/png", ".ico": "image/x-icon",
    ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml",
}

NOW = time.time()


def row(sid, title, started, last_user, unread=False):
    return {"id": sid, "title": title, "source": "api_server", "started_at": started,
            "last_active": last_user + 40, "last_user_at": last_user, "unread": unread}


SESSIONS = [
    row("demo_refactor", "Refactor CSV import script", NOW - 7200, NOW - 7100),
    row("demo_lisbon", "Lisbon trip: 4-day itinerary", NOW - 18000, NOW - 17900),
    row("demo_sql", "Explain SQL window functions", NOW - 90000, NOW - 89900),
    row("demo_meals", "Weekly meal plan for two", NOW - 200000, NOW - 199900, unread=True),
    row("demo_changelog", "Draft changelog for v2.3", NOW - 400000, NOW - 399900),
]

MESSAGES = {
    "demo_refactor": [
        {"id": 1, "role": "user", "timestamp": NOW - 7190,
         "content": "Refactor the CSV import script so it streams rows instead of loading the whole file into memory."},
        {"id": 2, "role": "assistant", "timestamp": NOW - 7185,
         "content": "Let me look at the current implementation first.",
         "tool_calls": [{"id": "c1", "function": {"name": "read_file", "arguments": '{"path":"src/importer.py"}'}}]},
        {"id": 3, "role": "tool", "tool_call_id": "c1", "tool_name": "read_file", "timestamp": NOW - 7183,
         "content": '{"content":"..."}'},
        {"id": 4, "role": "assistant", "timestamp": NOW - 7170, "content": (
            "Here is the streaming version:\n\n"
            "```python\n"
            "import csv\n\n"
            "def import_rows(path, sink):\n"
            "    with open(path, newline=\"\") as fh:\n"
            "        for n, row in enumerate(csv.DictReader(fh), 1):\n"
            "            sink(row)\n"
            "            yield row\n"
            "```\n\n"
            "**What changed**\n\n"
            "- `DictReader` reads one row at a time, so memory stays flat even for multi-GB files.\n"
            "- The caller controls batching through `sink` — commit every 500 rows if you like.\n"
            "- Row numbers are included in errors, which makes broken exports much easier to debug.\n\n"
            "Want me to update the CLI entry point to use it?")},
    ],
    "demo_lisbon": [
        {"id": 1, "role": "user", "timestamp": NOW - 17990,
         "content": "Plan a 4-day Lisbon trip for late May — food first, not too many museums."},
        {"id": 2, "role": "assistant", "timestamp": NOW - 17960, "content": (
            "Here is a relaxed 4-day plan built around food.\n\n"
            "### Day 1 — Alfama\n"
            "- Walk up to Miradouro das Portas do Sol.\n"
            "- Seafood dinner in Madragoa — book ahead.\n\n"
            "### Day 2 — Almada\n"
            "- Ferry across the river, lunch with a view.\n\n"
            "### Day 3 — Sintra\n"
            "- Early train, Quinta da Regaleira, travesseiro pastry.\n\n"
            "### Day 4 — Belém\n"
            "- Pastéis de Belém early, then the riverside walk.\n\n"
            "**Tip:** most places open for dinner at 20:00.")},
    ],
    "demo_sql": [
        {"id": 1, "role": "user", "timestamp": NOW - 89990,
         "content": "Explain SQL window functions in one example I can paste into psql."},
        {"id": 2, "role": "assistant", "timestamp": NOW - 89950, "content": (
            "```sql\n"
            "SELECT id, team, salary,\n"
            "       ROW_NUMBER() OVER (PARTITION BY team ORDER BY salary DESC) AS rank_in_team,\n"
            "       AVG(salary) OVER (PARTITION BY team) AS team_avg\n"
            "FROM employees;\n"
            "```\n\n"
            "A window function computes a value across a group of rows **without collapsing them** — "
            "every employee keeps their own row and additionally gets the team rank and the team average.")},
    ],
    "demo_meals": [
        {"id": 1, "role": "user", "timestamp": NOW - 199990,
         "content": "Make a simple weekly dinner plan for two people with one grocery run."},
        {"id": 2, "role": "assistant", "timestamp": NOW - 199950, "content": (
            "Here is a seven-day plan that shares ingredients across dinners:\n\n"
            "- **Mon:** sheet-pan chicken with roasted vegetables\n"
            "- **Tue:** lemon pasta with the leftover chicken\n"
            "- **Wed:** veggie stir-fry with rice\n"
            "- **Thu:** bean and tomato stew with bread\n"
            "- **Fri:** tacos with the rest of the beans and a quick slaw\n"
            "- **Sat:** pizza night (use the extra mozzarella)\n"
            "- **Sun:** roasted salmon with potatoes and greens")},
    ],
    "demo_changelog": [
        {"id": 1, "role": "user", "timestamp": NOW - 399990,
         "content": "Turn these notes into a short changelog entry for v2.3."},
        {"id": 2, "role": "assistant", "timestamp": NOW - 399950, "content": (
            "## v2.3\n\n"
            "### Added\n"
            "- Bulk export to CSV, available from the table toolbar.\n\n"
            "### Fixed\n"
            "- Date filters no longer shift by a day in negative time zones.\n"
            "- Retried uploads keep their original filename.\n\n"
            "### Changed\n"
            "- Search index rebuilds run in the background and no longer block the UI.")},
    ],
}

_project_titles = {s["id"]: s["title"] for s in SESSIONS}
_statuses = {}       # run_id -> {"session_id", "input", "frames_seen": bool}


def session_row(s):
    r = dict(s)
    r["message_count"] = len(MESSAGES.get(s["id"], []))
    return r


def sessions_payload():
    return {"object": "list", "data": [session_row(s) for s in SESSIONS], "has_more": False}


def search_payload(q, limit=20):
    q = (q or "").strip()
    ql = q.lower()
    out = []
    if len(ql) >= 3:
        for s in SESSIONS:
            snippet = None
            role = ""
            if ql in (s["title"] or "").lower():
                snippet = ""
            else:
                for m in MESSAGES.get(s["id"], []):
                    c = str(m.get("content") or "")
                    i = c.lower().find(ql)
                    if i >= 0:
                        snippet = (c[max(0, i - 20):i] + "\x01" + c[i:i + len(ql)] + "\x02"
                                   + c[i + len(ql):i + len(ql) + 30])
                        role = m.get("role", "")
                        break
            if snippet is not None:
                out.append({"id": s["id"], "title": s["title"], "snippet": snippet, "role": role,
                            "started_at": s["started_at"], "last_active": s["last_active"]})
    return {"q": q, "results": out[:limit]}


def run_frames(run_id, sid, text):
    """Canned reply streamed the same way the real api_server streams events."""
    reply = ("This is the demo stand: replies are pre-recorded and nothing leaves this page. "
             "Start the real client with serve.py to talk to your agent.")
    seq = 0

    def ev(name, **fields):
        nonlocal seq
        seq += 1
        return seq, {"event": name, "run_id": run_id, "timestamp": time.time(), "seq": seq, **fields}

    out = [ev("run.started", user_message={"role": "user", "content": text})]
    for i in range(0, len(reply), 24):
        out.append(ev("message.delta", delta=reply[i:i + 24]))
        time.sleep(0.03)
    out.append(ev("run.completed", session_id=sid, completed=True, partial=False,
                  interrupted=False, output=reply))
    return out


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        pass

    def _cors(self):
        origin = self.headers.get("Origin")
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Headers", "authorization,content-type,idempotency-key")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS")

    def _json(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _auth(self):
        got = self.headers.get("Authorization", "")
        if got == f"Bearer {KEY}":
            return True
        self._json(401, {"error": {"message": "invalid api key", "code": "invalid_api_key"}})
        return False

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self._cors()
        self.end_headers()

    # ---- GET ----
    def do_GET(self):
        path = self.path.split("?")[0]

        # client static files
        if path in ("/", "/index.html") or path.startswith("/client/"):
            rel = "index.html" if path in ("/", "/index.html") else path[len("/client/"):]
            return self._serve_file(rel)

        if path == "/session.json":
            return self._json(200, {"key": KEY, "port": PORT})
        if path == "/live":
            return self._json(200, {"runs": [], "busy": []})
        if path == "/read-state":
            return self._json(200, {"unread": {s["id"]: True for s in SESSIONS if s.get("unread")},
                                    "last_read_at": {}})
        if path == "/user-times":
            return self._json(200, {"times": {s["id"]: s["last_user_at"] for s in SESSIONS}})
        if path == "/projects":
            return self._json(200, {"projects": [], "membership": {}})
        if path == "/projects/sessions":
            return self._json(404, {"error": "unknown project"})
        if path == "/sessions/search":
            q = (urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query).get("q") or [""])[0]
            return self._json(200, search_payload(q))
        if path == "/sessions":
            return self._json(200, sessions_payload())

        if not path.startswith(("/api/", "/v1/")):
            return self._serve_file(path.lstrip("/") or "index.html")

        if path == "/health":
            return self._json(200, {"status": "ok"})
        if not self._auth():
            return
        if path == "/api/sessions":
            return self._json(200, sessions_payload())
        if path.startswith("/api/sessions/") and path.endswith("/messages"):
            sid = urllib.parse.unquote(path[len("/api/sessions/"):-len("/messages")])
            qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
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
                                                   "order": order or "oldest", "returned": len(page),
                                                   "has_more": len(allm) > offset + limit}})
        if path.startswith("/api/sessions/"):
            sid = urllib.parse.unquote(path[len("/api/sessions/"):])
            s = next((x for x in SESSIONS if x["id"] == sid), None)
            if not s:
                return self._json(404, {"error": {"message": "session not found"}})
            return self._json(200, {"object": "hermes.session", "session": session_row(s)})
        if path.startswith("/v1/runs/") and path.endswith("/events"):
            run_id = path[len("/v1/runs/"):-len("/events")]
            return self._stream(run_id)
        if path.startswith("/v1/runs/"):
            run_id = path[len("/v1/runs/"):]
            return self._json(200, {"run_id": run_id, "status": "completed", "object": "hermes.run"})
        return self._json(404, {"error": {"message": "not found"}})

    def _serve_file(self, rel):
        safe = os.path.normpath(rel).lstrip("/")
        fp = os.path.join(CLIENT_DIR, safe)
        if not fp.startswith(CLIENT_DIR + os.sep) and fp != CLIENT_DIR:
            return self._json(404, {"error": "not found"})
        if not os.path.isfile(fp):
            return self._json(404, {"error": "not found"})
        ext = os.path.splitext(fp)[1].lower()
        with open(fp, "rb") as fh:
            data = fh.read()
        self.send_response(200)
        self.send_header("Content-Type", MIME.get(ext, "application/octet-stream"))
        cache = "no-store" if ext in (".html", ".js") else "no-cache"
        self.send_header("Cache-Control", cache)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _stream(self, run_id):
        st = _statuses.get(run_id) or {"session_id": "", "input": "", "frames": []}
        frames = st.get("frames") or run_frames(run_id, st.get("session_id", ""), st.get("input", ""))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self._cors()
        self.end_headers()
        last = self.headers.get("Last-Event-ID")
        start = int(last) + 1 if last and last.isdigit() else 1
        for seq, payload in frames:
            if seq < start:
                continue
            self.wfile.write(f"id: {seq}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n".encode())
            self.wfile.flush()
        self.close_connection = True

    # ---- POST / PATCH / DELETE ----
    def do_POST(self):
        path = self.path.split("?")[0]
        length = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            body = {}
        if path == "/live/claim":
            return self._json(200, {"ok": True})
        if not self._auth():
            return
        if path == "/api/sessions":
            sid = "demo_" + uuid.uuid4().hex[:8]
            now = time.time()
            SESSIONS.insert(0, row(sid, body.get("title") or "New chat", now, now))
            MESSAGES[sid] = []
            return self._json(201, {"object": "hermes.session", "session": session_row(SESSIONS[0])})
        if path == "/v1/runs":
            run_id = "run_" + uuid.uuid4().hex
            sid = body.get("session_id") or ""
            _statuses[run_id] = {"session_id": sid, "input": str(body.get("input") or ""), "frames": None}
            return self._json(202, {"run_id": run_id, "status": "started", "replayed": False})
        if path.endswith(("/stop", "/approval", "/clarify", "/steer")):
            return self._json(200, {"ok": True})
        return self._json(404, {"error": {"message": "not found"}})

    def do_PATCH(self):
        path = self.path.split("?")[0]
        if not path.startswith("/api/sessions/"):
            return self._json(404, {"error": "not found"})
        if not self._auth():
            return
        sid = urllib.parse.unquote(path[len("/api/sessions/"):])
        s = next((x for x in SESSIONS if x["id"] == sid), None)
        if not s:
            return self._json(404, {"error": {"message": "not found"}})
        length = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            body = {}
        if "title" in body and str(body["title"]).strip():
            s["title"] = str(body["title"]).strip()
        if "unread" in body:
            s["unread"] = bool(body["unread"])
        return self._json(200, {"object": "hermes.session", "session": session_row(s)})

    def do_DELETE(self):
        path = self.path.split("?")[0]
        if not self._auth():
            return
        if path.startswith("/api/sessions/"):
            sid = urllib.parse.unquote(path[len("/api/sessions/"):])
            SESSIONS[:] = [x for x in SESSIONS if x["id"] != sid]
            MESSAGES.pop(sid, None)
            return self._json(200, {"ok": True})
        return self._json(404, {"error": "not found"})


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"demo client: http://127.0.0.1:{PORT}/?api=1", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
