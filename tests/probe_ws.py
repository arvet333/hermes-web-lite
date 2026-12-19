"""Пробник: тикет -> /api/ws -> JSON-RPC -> дамп первых событий.

Запуск: venv-Hermes python. Смотреть: что приходит на runtime.describe и session.list.
"""
import asyncio
import json
import os
import subprocess
import sys

import websockets.asyncio.client as ws_client


async def main():
    raw = subprocess.run(
        ["hermes", "gateway", "attach", "--json"],
        cwd=os.path.expanduser("~"), capture_output=True, text=True, timeout=60,
    )
    if raw.returncode != 0:
        print("attach failed:", raw.returncode, raw.stderr[-500:], raw.stdout[-500:])
        return
    attach = json.loads(raw.stdout)
    url = attach["url"]
    protocols = attach["protocols"]
    print("url:", url)
    print("protocols:", [p[:28] + ("…" if len(p) > 28 else "") for p in protocols])
    print("endpoint caps:", attach.get("endpoint", {}).get("capabilities"))

    async with ws_client.connect(
        url, subprotocols=protocols, open_timeout=15, max_size=None,
    ) as ws:
        print("subprotocol negotiated:", ws.subprotocol)

        async def reader(seconds: float, stop_on: set[int] | None = None):
            got = {}
            end = asyncio.get_running_loop().time() + seconds
            while asyncio.get_running_loop().time() < end:
                left = end - asyncio.get_running_loop().time()
                try:
                    frame = await asyncio.wait_for(ws.recv(), timeout=min(left, 2.0))
                except asyncio.TimeoutError:
                    continue
                try:
                    msg = json.loads(frame)
                except Exception:
                    print("! не JSON:", frame[:200])
                    continue
                if isinstance(msg, dict) and msg.get("method"):
                    print("  <- notify:", msg.get("method"), "|", json.dumps(msg.get("params"), ensure_ascii=False)[:200])
                else:
                    rid = msg.get("id") if isinstance(msg, dict) else None
                    print("  <- resp id=", rid, "| err=", (msg or {}).get("error"))
                    if rid is not None:
                        got[rid] = msg
                        if stop_on and rid in stop_on and len(stop_on) <= len(got):
                            return got
            return got

        # 1. что приходит само после подключения
        print("\n== тишина после коннекта (3с) ==")
        await reader(3.0)

        async def call(rid, method, params=None):
            print(f"\n== {method} ==")
            await ws.send(json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params or {}}))
            return await reader(6.0, stop_on={rid})

        res = await call(1, "runtime.describe", {})
        if 1 in res:
            print("  result:", json.dumps(res[1].get("result"), ensure_ascii=False)[:1200])

        res = await call(2, "session.list", {})
        if 2 in res:
            result = res[2].get("result")
            if isinstance(result, dict):
                rows = result.get("sessions") or result.get("rows") or []
                print("  result keys:", list(result)[:10], "| rows:", len(rows))
                for r in rows[:5]:
                    print("   *", json.dumps({k: r.get(k) for k in ("id", "title", "source", "active", "live", "last_active_at") if k in r}, ensure_ascii=False)[:260])
            else:
                print("  result:", json.dumps(result, ensure_ascii=False)[:800])


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as exc:
        print("ERR", type(exc).__name__, exc)
        sys.exit(1)
