"""Пробник 3: клиентская метка при создании, видимость в списках, resume чужой сессии, history."""
import asyncio
import json
import os
import subprocess
import sys
import uuid

import websockets.asyncio.client as ws_client

PROBE_TITLE = "probe ws 2"
FOREIGN_ID = "api_1796477716_9b86e37c"


async def main():
    raw = subprocess.run(["hermes", "gateway", "attach", "--json"], cwd=os.path.expanduser("~"),
                         capture_output=True, text=True, timeout=60)
    a = json.loads(raw.stdout)
    async with ws_client.connect(a["url"], subprotocols=a["protocols"], open_timeout=15, max_size=None) as ws:
        pending = {}
        state = {"n": 0}

        async def pump(sec):
            end = asyncio.get_running_loop().time() + sec
            while asyncio.get_running_loop().time() < end:
                try:
                    msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=0.5))
                except asyncio.TimeoutError:
                    continue
                if msg.get("method") == "event":
                    ev = msg.get("params") or {}
                    if ev.get("type") in ("sessions.changed", "platforms.changed"):
                        continue
                    print("  ev:", ev.get("type"), json.dumps(ev.get("payload"), ensure_ascii=False)[:160])
                else:
                    pending[msg.get("id")] = msg

        async def call(method, params, wait=20.0):
            state["n"] += 1
            rid = state["n"]
            await ws.send(json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}))
            end = asyncio.get_running_loop().time() + wait
            while asyncio.get_running_loop().time() < end:
                if rid in pending:
                    return pending.pop(rid)
                await pump(0.4)
            return None

        await pump(1.5)

        print("== create с client-меткой ==")
        r = await call("session.create", {"source": "gui", "title": PROBE_TITLE,
                                          "client": {"name": "hermes-lite", "version": "0.1.0", "kind": "desktop"}})
        print("  ->", json.dumps((r or {}).get("result", {}).get("session_id") if r and r.get("result") else (r or {}).get("error"), ensure_ascii=False)[:200])
        sid = (r or {}).get("result", {}).get("session_id")
        if not sid:
            return
        await pump(0.5)

        print("== submit ==")
        r = await call("prompt.submit", {"session_id": sid, "text": "ответь одним словом: да", "submission_id": uuid.uuid4().hex})
        print("  ->", json.dumps((r or {}).get("result") or (r or {}).get("error"), ensure_ascii=False)[:200])
        await pump(30)

        for scope in ("stored", "live"):
            params = {"limit": 200}
            if scope == "stored":
                params = {"scope": "stored", "limit": 200, "picker": True}
            r = await call("session.list", params)
            rows = ((r or {}).get("result") or {}).get("sessions") or []
            mine = [x for x in rows if x.get("id") == sid or x.get("session_id") == sid]
            print(f"== list({scope}): всего {len(rows)}, наша: {bool(mine)}")
            if mine:
                print("   наша строка:", json.dumps(mine[0], ensure_ascii=False)[:400])

        print("== resume чужой (telegram) сессии ==")
        r = await call("session.resume", {"session_id": FOREIGN_ID})
        res = (r or {}).get("result") or {}
        print("  err:", (r or {}).get("error"), "| keys:", list(res)[:12])
        print("  session_id:", res.get("session_id"), "| msg_count:", res.get("message_count"))
        rt = res.get("session_id") or FOREIGN_ID

        print("== history ==")
        r = await call("session.history", {"session_id": rt, "limit": 3})
        res = (r or {}).get("result") or {}
        msgs = res.get("messages") or res.get("rows") or []
        print("  keys:", list(res)[:10], "| msgs:", len(msgs))
        if msgs:
            m = msgs[-1]
            print("  последняя:", json.dumps({k: m.get(k) for k in ("role", "text", "content", "row_id", "id") if k in m}, ensure_ascii=False)[:240])

        print("== delete probe-сессий ==")
        r = await call("session.list", {"limit": 200})
        rows = ((r or {}).get("result") or {}).get("sessions") or []
        for x in rows:
            if (x.get("title") or "").lower().startswith("probe ws"):
                d = await call("session.delete", {"session_id": x.get("id") or x.get("session_id")})
                print("  delete", (x.get("id") or "")[:28], "->", json.dumps((d or {}).get("result") or (d or {}).get("error"), ensure_ascii=False)[:120])


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as exc:
        print("ERR", type(exc).__name__, exc)
        sys.exit(1)
