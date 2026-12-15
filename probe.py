import asyncio, base64, json, aiohttp

URL = "http://127.0.0.1:8080/?probe=1"
W, H = 1280, 900
EVALS = [
    "JSON.stringify({cur: (document.querySelector('#sessions .srow.cur .t')||{}).textContent||'-', headTitle: document.getElementById('h-title').textContent, sid: S.sessionId, padB: getComputedStyle(document.getElementById('composer')).paddingBottom, rows: document.querySelectorAll('#sessions .srow').length})",
    "(()=>{const rows=[...document.querySelectorAll('#sessions .srow')].filter(r=>r.dataset.sid); const target=rows.find(r=>!r.classList.contains('cur')); if(!target) return 'нет другой строки'; target.querySelector('.meta').click(); return 'клик по: '+target.dataset.sid})()",
    "JSON.stringify({cur: (document.querySelector('#sessions .srow.cur .t')||{}).textContent||'-', sid: S.sessionId, curId: (document.querySelector('#sessions .srow.cur')||{dataset:{}}).dataset.sid||'-'})",
]

async def main():
    async with aiohttp.ClientSession() as s:
        v = await (await s.get("http://127.0.0.1:9222/json/version")).json()
        ws = await s.ws_connect(v["webSocketDebuggerUrl"], max_msg_size=64 * 1024 * 1024)
        n = 0
        async def cmd(method, params=None, session=None):
            nonlocal n
            n += 1
            m = {"id": n, "method": method, "params": params or {}}
            if session: m["sessionId"] = session
            await ws.send_json(m)
            while True:
                r = json.loads((await ws.receive()).data)
                if r.get("id") == n: return r
        t = await cmd("Target.createTarget", {"url": "about:blank"})
        tid = t["result"]["targetId"]
        sid = (await cmd("Target.attachToTarget", {"targetId": tid, "flatten": True}))["result"]["sessionId"]
        await cmd("Emulation.setDeviceMetricsOverride", {"width": W, "height": H, "deviceScaleFactor": 1, "mobile": False}, sid)
        await cmd("Page.navigate", {"url": URL}, sid)
        await asyncio.sleep(16)
        for expr in EVALS:
            r = await cmd("Runtime.evaluate", {"expression": expr, "returnByValue": True, "awaitPromise": True}, sid)
            print("→", r.get("result", {}).get("result", {}).get("value"))
            await asyncio.sleep(6)
        sh = await cmd("Page.captureScreenshot", {"format": "png"}, sid)
        open("/tmp/desk10.png", "wb").write(base64.b64decode(sh["result"]["data"]))
        print("saved /tmp/desk10.png")
        await cmd("Target.closeTarget", {"targetId": tid})

asyncio.run(main())
