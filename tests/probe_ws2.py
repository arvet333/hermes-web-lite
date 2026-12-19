"""Пробник 2: список сессий, создание локальной сессии, prompt + поток событий."""
import asyncio
import json
import os
import subprocess
import sys
import time
import uuid

import websockets.asyncio.client as ws_client

cwd_proc = os.path.expanduser("~")


def attach():
    raw = subprocess.run(["hermes", "gateway", "attach", "--json"], cwd=cwd_proc,
                         capture_output=True, text=True, timeout=60)
    return json.loads(raw.stdout)


async def main():
    a = attach()
    async with ws_client.connect(a["url"], subprotocols=a["protocols"],
                                 open_timeout=15, max_size=None) as ws:
        state = {"id": 0, "pending": {}}

        async def pump(seconds, until=None):
            end = time.monotonic() + seconds
            while time.monotonic() < end:
                try:
                    raw = await asyncio.wait_for(ws.recv(), timeout=min(1.0, max(0.05, end - time.monotonic())))
                except asyncio.TimeoutError:
                    continue
                msg = json.loads(raw)
                if msg.get("method") == "event":
                    ev = msg.get("params") or {}
                    t = ev.get("type")
                    print(f"  ev: {t} :: {json.dumps(ev.get('payload'), ensure_ascii=False)[:220]}")
                    if until and until(t, ev):
                        return
                else:
                    state["pending"][msg.get("id")] = msg
                    print("  rpc-resp id=", msg.get("id"), "err=", str(msg.get("error"))[:200])

        async def call(method, params):
            state["id"] += 1
            rid = state["id"]
            print(f"\n== {method} {json.dumps(params, ensure_ascii=False)[:120]}")
            await ws.send(json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}))
            for _ in range(60):
                if rid in state["pending"]:
                    return state["pending"].pop(rid)
                await pump(0.5)
            return None

        await pump(2.0)  # gateway.ready

        r = await call("session.list", {"scope": "stored", "limit": 50, "picker": True})
        if r:
            res = r.get("result") or {}
            rows = res.get("sessions") or []
            print("  sessions:", len(rows), "| scope:", res.get("scope"), "| row keys:", sorted(rows[0]) if rows else None)
            for row in rows[:3]:
                print("   *", json.dumps({k: row.get(k) for k in ("id", "title", "source", "message_count", "last_active_at", "pinned") if k in row}, ensure_ascii=False)[:240])

        r = await call("session.create", {"source": "gui", "title": "probe ws"})
        if not r or r.get("error"):
            print("create failed:", r)
            return
        sid = r["result"]["session_id"]
        stored = r["result"]["stored_session_id"]
        print("  created:", sid, "| stored:", stored, "| info:", json.dumps(r['result'].get('info'), ensure_ascii=False)[:200])
        await pump(1.0)

        t0 = time.monotonic()
        r = await call("prompt.submit", {"session_id": sid, "text": "Скажи ровно одно слово: ок", "submission_id": uuid.uuid4().hex})
        print("  submit result:", json.dumps(r.get("result") if r else None, ensure_ascii=False)[:300])
        print("  --- поток событий ---")
        await pump(75.0)
        print(f"  (прошло {time.monotonic()-t0:.0f}с)")

        print("\n== session.list после ==")
        r = await call("session.list", {"scope": "stored", "limit": 50, "picker": True})
        rows = ((r or {}).get("result") or {}).get("sessions") or []
        for row in rows[:4]:
            print("   *", json.dumps({k: row.get(k) for k in ("id", "title", "source", "live", "active", "last_active_at") if k in row}, ensure_ascii=False)[:220])


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as exc:
        print("ERR", type(exc).__name__, exc)
        sys.exit(1)
