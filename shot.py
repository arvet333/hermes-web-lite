import asyncio, base64, json, sys, aiohttp

URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8080/?shot=1"
W, H = (int(sys.argv[2]), int(sys.argv[3])) if len(sys.argv) > 3 else (1280, 900)
OUT = sys.argv[4] if len(sys.argv) > 4 else "/tmp/shot.png"
EVAL = sys.argv[5] if len(sys.argv) > 5 else ""
if EVAL.startswith("@"): EVAL = open(EVAL[1:], encoding="utf-8").read()

async def main():
    async with aiohttp.ClientSession() as s:
        v = await (await s.get("http://127.0.0.1:9222/json/version")).json()
        ws = await s.ws_connect(v["webSocketDebuggerUrl"], max_msg_size=64 * 1024 * 1024)
        n = 0
        async def cmd(method, params=None, session=None):
            nonlocal n
            n += 1
            msg = {"id": n, "method": method, "params": params or {}}
            if session: msg["sessionId"] = session
            await ws.send_json(msg)
            while True:
                m = json.loads((await ws.receive()).data)
                if m.get("id") == n:
                    return m
        t = await cmd("Target.createTarget", {"url": "about:blank"})
        if "result" not in t:
            print("createTarget:", json.dumps(t)[:300]); return
        tid = t["result"]["targetId"]
        a = await cmd("Target.attachToTarget", {"targetId": tid, "flatten": True})
        sid = a["result"]["sessionId"]
        await cmd("Emulation.setDeviceMetricsOverride", {"width": W, "height": H, "deviceScaleFactor": 1, "mobile": W < 640}, sid)
        await cmd("Page.navigate", {"url": URL}, sid)
        await asyncio.sleep(float(sys.argv[6]) if len(sys.argv) > 6 else 8)
        if EVAL:
            r = await cmd("Runtime.evaluate", {"expression": EVAL, "returnByValue": True, "awaitPromise": True}, sid)
            print("EVAL:", json.dumps(r.get("result", {}).get("result", {}).get("value"), ensure_ascii=False))
        sh = await cmd("Page.captureScreenshot", {"format": "png"}, sid)
        data = sh.get("result", {}).get("data")
        if not data:
            print("нет данных скриншота:", json.dumps(sh)[:300]); return
        open(OUT, "wb").write(base64.b64decode(data))
        print("saved", OUT, len(base64.b64decode(data)), "bytes")
        await cmd("Target.closeTarget", {"targetId": tid})

asyncio.run(main())
