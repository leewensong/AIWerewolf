# -*- coding: utf-8 -*-
"""API 集成测试：使用 aiohttp TestServer 在进程内启动完整服务（stub LLM、关闭 TTS/RealFaceXG）。

运行：
  cd tests && /Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python -m unittest test_api -v
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from aiohttp.test_utils import AioHTTPTestCase

import server as srv
from engine import roster


def make_action(need: dict, step: int = 0) -> dict:
    """根据 need 生成一个合法的提交 action（不依赖 LLM）。"""
    t = need["type"]
    if t == "wolf_kill":
        sug = need.get("suggestions") or {}
        target = max(set(sug.values()), key=list(sug.values()).count) if sug else need["candidates"][0]
        return {"target": target}
    if t == "witch":
        if need.get("can_save") and need.get("victim") is not None:
            return {"save": True, "poison": None}
        if need.get("can_poison") and need.get("candidates"):
            return {"save": False, "poison": need["candidates"][step % len(need["candidates"])]}
        return {"save": False, "poison": None}
    if t == "seer_check":
        checked = set(need.get("checked") or [])
        pool = [c for c in need["candidates"] if c not in checked] or need["candidates"]
        return {"target": pool[step % len(pool)]}
    if t == "speak":
        return {"text": f"我是 {need.get('seat')} 号，我的判断是：先听完整轮发言，再结合票型谨慎投票。{step}"}
    if t == "vote":
        return {"target": need["candidates"][step % len(need["candidates"])]}
    if t == "hunter_shoot":
        if step % 2 == 0 and need.get("candidates"):
            return {"target": need["candidates"][0], "words": "我是猎人，带走我怀疑的人。"}
        return {"target": None, "words": "我是猎人，这枪我先不开。"}
    raise AssertionError(f"unknown need type: {t}")


class ApiTestCase(AioHTTPTestCase):
    async def get_application(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.old_sessions = srv.SESSIONS_DIR
        srv.SESSIONS_DIR = Path(self.tmpdir.name)
        app = srv.build_app(llm_client=None, tts_enabled=False, face_enabled=False)
        return app

    async def tearDownAsync(self):
        await super().tearDownAsync()
        srv.SESSIONS_DIR = self.old_sessions
        self.tmpdir.cleanup()

    # ------------------------------------------------------------------ 基础接口
    async def test_01_static_and_meta(self):
        r = await self.client.get("/")
        self.assertEqual(r.status, 200)
        html = await r.text()
        self.assertIn("AI 狼人杀", html)
        # 页面必须使用相对路径引用静态资源，才能挂在公用 web 服务的子路径（/webharness_jubensha/werewolf/）下
        self.assertIn('href="static/style.css"', html)
        self.assertIn('src="static/app.js"', html)
        self.assertNotIn('"/static/', html)
        self.assertNotIn("'/static/", html)
        self.assertIn('id="stage-face"', html)

        r = await self.client.get("/static/app.js")
        self.assertEqual(r.status, 200)
        js = await r.text()
        for needle in ("../rf/frames.js", "api/game/new", "api/health", "assets/thumbs/", "assets/portraits/"):
            self.assertIn(needle, js)
        for bad in ("'/api/", "`/api/", '"/api/', "`/assets/", '"/assets/', "'/rf/"):
            self.assertNotIn(bad, js.replace("fetch('api/health'", ""), f"app.js 仍含绝对路径 {bad}")

        r = await self.client.get("/static/style.css")
        self.assertEqual(r.status, 200)
        css = await r.text()
        self.assertIn(".char-grid", css)
        self.assertNotIn("url('/assets/", css)
        self.assertIn("url('../assets/table-bg.jpg')", css)

        r = await self.client.get("/rf/frames.js")
        self.assertEqual(r.status, 200)
        self.assertIn("portrait", await r.text())

        r = await self.client.get("/assets/table-bg.jpg")
        self.assertEqual(r.status, 200)
        self.assertGreater(len(await r.read()), 1000)

        rid = roster.CHARACTERS[0]["id"]
        for p in (f"/assets/portraits/{rid}.png", f"/assets/thumbs/{rid}.jpg"):
            r = await self.client.get(p)
            self.assertEqual(r.status, 200, p)
            self.assertGreater(len(await r.read()), 500)

        # 路径穿越被拒
        r = await self.client.get("/static/../server.py")
        self.assertIn(r.status, (403, 404))
        r = await self.client.get("/assets/../server.py")
        self.assertIn(r.status, (403, 404))

        r = await self.client.get("/api/meta")
        self.assertEqual(r.status, 200)
        meta = await r.json()
        self.assertEqual(len(meta["characters"]), 12)
        self.assertEqual(meta["board"]["players"], 9)
        self.assertEqual(meta["ai_mode"], "stub")
        self.assertTrue(meta["rules_md"])
        c = meta["characters"][0]
        for key in ("id", "name", "age", "gender", "job", "tagline", "persona", "style", "portrait", "thumb"):
            self.assertIn(key, c)
            self.assertTrue(c[key] not in (None, ""), key)
        # 角色素材地址也必须是相对路径（随页面挂在任意子路径下都能取到）
        self.assertTrue(c["portrait"].startswith("assets/portraits/"), c["portrait"])
        self.assertTrue(c["thumb"].startswith("assets/thumbs/"), c["thumb"])
        roles = {s["role"]: s for s in meta["board"]["seats"]}
        self.assertEqual(set(roles), {"wolf", "seer", "witch", "hunter", "villager"})
        self.assertEqual(sum(s["count"] for s in roles.values()), 9)

        r = await self.client.get("/api/health")
        self.assertEqual(r.status, 200)
        h = await r.json()
        self.assertTrue(h["ok"])
        self.assertFalse(h["llm"]["enabled"])
        self.assertFalse(h["tts"]["enabled"])
        self.assertFalse(h["tts"]["available"])
        self.assertFalse(h["face"]["enabled"])

        # RealFaceXG 被禁用时预览代理返回 503
        r = await self.client.get("/preview?person=linzhixia")
        self.assertEqual(r.status, 503)

    # ------------------------------------------------------------------ 参数校验
    async def test_02_new_game_validation(self):
        r = await self.client.post("/api/game/new", data=b"not-json", headers={"Content-Type": "application/json"})
        self.assertEqual(r.status, 400)
        r = await self.client.post("/api/game/new", json={"avatar": "no-such-char"})
        self.assertEqual(r.status, 400)
        self.assertIn("error", await r.json())
        r = await self.client.post("/api/game/new", json={})
        self.assertEqual(r.status, 400)
        # 不存在的对局
        r = await self.client.get("/api/game/doesnotexist/state")
        self.assertEqual(r.status, 404)
        r = await self.client.post("/api/game/doesnotexist/advance", json={})
        self.assertEqual(r.status, 404)
        r = await self.client.post("/api/game/doesnotexist/action", json={"version": 0})
        self.assertEqual(r.status, 404)

    # ------------------------------------------------------------------ 完整对局（含冲突 / 存档 / 音频关闭）
    async def test_03_full_game_via_api(self):
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia"})
        self.assertEqual(r.status, 200)
        data = await r.json()
        sid = data["sid"]
        self.assertRegex(sid, r"^[a-f0-9]{16}$")
        self.assertIn("events", data)
        self.assertIn("state", data)
        self.assertIn("need", data)
        st = data["state"]
        self.assertEqual(st["sid"], sid)
        self.assertEqual(len(st["seats"]), 9)
        self.assertIn(st["human"]["seat"], range(1, 10))
        self.assertTrue(any(s["seat"] == st["human"]["seat"] and s["human"] for s in st["seats"]))
        self.assertEqual(st["human"]["char"], "linzhixia")
        self.assertIn(st["human"]["role"], ("wolf", "seer", "witch", "hunter", "villager"))
        self.assertGreaterEqual(len(st["alive_seats"]), 7)
        self.assertLessEqual(len(st["alive_seats"]), 9)
        self.assertFalse(st["finished"])
        # 存档已落盘
        self.assertTrue((Path(self.tmpdir.name) / f"{sid}.json").exists())

        # 冲突：过期 version → 409 且带最新 state
        need = data["need"]
        if need is not None:
            r = await self.client.post(f"/api/game/{sid}/action", json={"version": -1, **make_action(need)})
            self.assertEqual(r.status, 409)
            body = await r.json()
            self.assertEqual(body["code"], "conflict")
            self.assertIn("state", body)
            self.assertEqual(body["need"]["type"], need["type"])

        # 非法动作（按 need 类型构造必然非法的载荷）→ 400，且不改变对局状态
        if need is not None:
            if need["type"] == "speak":
                bad = {}
            elif need["type"] == "witch":
                bad = {"poison": 999}
            else:
                bad = {"target": 999}
            r = await self.client.post(f"/api/game/{sid}/action",
                                       json={"version": st["version"], **bad})
            self.assertEqual(r.status, 400, f"need={need['type']}")
            # 状态未变：need 仍然是同一个
            r = await self.client.get(f"/api/game/{sid}/state")
            self.assertEqual((await r.json())["need"]["type"], need["type"])

        # 自动打完整局
        events = list(data["events"])
        event_types = set()
        for ev in events:
            event_types.add(ev["type"])
        steps = 0
        cur = data
        seen_needs = set()
        seen_speakers_mine = 0
        human_steps = 0
        while not cur["state"]["finished"]:
            steps += 1
            self.assertLess(steps, 400, "对局步数异常")
            st = cur["state"]
            need = cur["need"]
            if need is None:
                r = await self.client.post(f"/api/game/{sid}/advance", json={})
            else:
                human_steps += 1
                seen_needs.add(need["type"])
                body = {"version": st["version"], **make_action(need, steps)}
                r = await self.client.post(f"/api/game/{sid}/action", json=body)
                if r.status != 200:
                    self.fail(f"action failed {r.status}: {await r.text()}")
            self.assertEqual(r.status, 200, f"step {steps}")
            cur = await r.json()
            self.assertEqual(cur["sid"], sid)
            self.assertIn("events", cur)
            self.assertIn("state", cur)
            self.assertIn("need", cur)
            for ev in cur["events"]:
                event_types.add(ev["type"])
                self.assertIn("id", ev)
                self.assertIn("round", ev)
                if ev["type"] == "speech":
                    self.assertIn("mine", ev)
                    if ev["mine"]:
                        seen_speakers_mine += 1

        final = cur["state"]
        self.assertTrue(final["finished"])
        self.assertIsNotNone(final["winner"])
        self.assertIn(final["winner"]["side"], ("good", "wolf"))
        self.assertIsNone(cur["need"])
        self.assertIn("game_over", event_types)
        # 终局视图揭示所有人身份
        roles = [s.get("role") for s in final["seats"]]
        self.assertNotIn(None, roles)
        self.assertEqual(roles.count("wolf"), 3)
        self.assertEqual(roles.count("seer"), 1)
        self.assertEqual(roles.count("witch"), 1)
        self.assertEqual(roles.count("hunter"), 1)
        self.assertEqual(roles.count("villager"), 3)
        # 人类玩家若参与过操作，则应至少发过一次声（发言/遗言/宣言均会以 mine=True 回传）
        if human_steps > 0:
            self.assertGreaterEqual(seen_speakers_mine, 1)
            self.assertTrue(seen_needs)
        # 对局事件中应覆盖到夜晚/白天/发言/投票等类型
        self.assertIn("narrator", event_types)
        self.assertIn("vote", event_types)
        self.assertIn("death", event_types)

        # 结束后再提交 → 409
        r = await self.client.post(f"/api/game/{sid}/action", json={"version": final["version"]})
        self.assertEqual(r.status, 409)

        # state 接口与最终视图一致；清掉内存缓存后从磁盘恢复一致
        r = await self.client.get(f"/api/game/{sid}/state")
        self.assertEqual(r.status, 200)
        s1 = (await r.json())["state"]
        self.assertEqual(s1["finished"], True)
        self.assertEqual(s1["winner"], final["winner"])
        self.client.app["store"].games.clear()
        r = await self.client.get(f"/api/game/{sid}/state")
        self.assertEqual(r.status, 200)
        s2 = (await r.json())["state"]
        self.assertEqual(s2["winner"], final["winner"])
        self.assertEqual(s2["seats"], final["seats"])

        # TTS 关闭时音频接口返回 503
        ev_id = str(events[0]["id"]) if events else "1"
        r = await self.client.post(f"/api/game/{sid}/audio", json={"event": ev_id})
        self.assertEqual(r.status, 503)

    # ------------------------------------------------------------------ 事件存储与音频参数校验
    async def test_04_audio_lookup(self):
        r = await self.client.post("/api/game/new", json={"avatar": roster.CHARACTERS[3]["id"]})
        self.assertEqual(r.status, 200)
        data = await r.json()
        sid = data["sid"]
        self.assertIsNotNone(data["need"])  # 开局必然停在等待人类的某个 need 或已完成
        # 关闭 tts 情况下先校验 404/400 的参数顺序：接口先检查 tts_enabled → 503
        r = await self.client.post(f"/api/game/{sid}/audio", json={"event": "999999"})
        self.assertEqual(r.status, 503)

    # ------------------------------------------------------------------ 独立 TTS 代理（假上游）
    async def test_05_audio_stream_with_fake_tts(self):
        """起一个假 TTS 服务，验证 /audio 以 audio/L16 流式回传 PCM 并校验事件/角色。"""
        from aiohttp import web

        calls = []

        async def speak(request):
            body = await request.json()
            calls.append(body)
            resp = web.StreamResponse(status=200, headers={"Content-Type": "audio/L16; rate=24000"})
            await resp.prepare(request)
            await resp.write(b"\x01\x00" * 2400)  # 0.1s
            await resp.write(b"\xff\x7f" * 2400)
            await resp.write_eof()
            return resp

        async def health(request):
            return web.json_response({"ok": True, "ready": True})

        fake = web.Application()
        fake.router.add_post("/v1/speak/stream", speak)
        fake.router.add_get("/health", health)
        runner = web.AppRunner(fake)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]  # noqa: SLF001
        try:
            import engine.tts as tts_mod
            orig_cls = srv.TtsClient
            srv.TtsClient = lambda url=None: orig_cls(f"http://127.0.0.1:{port}")
            try:
                old = srv.SESSIONS_DIR
                app2 = srv.build_app(llm_client=None, tts_enabled=True, face_enabled=False)
                from aiohttp.test_utils import TestClient, TestServer
                async with TestClient(TestServer(app2)) as client2:
                    r = await client2.post("/api/game/new", json={"avatar": "zhouyu"})
                    self.assertEqual(r.status, 200)
                    data = await r.json()
                    sid = data["sid"]
                    spoken = [e for e in data["events"] if e["type"] in ("narrator", "speech")]
                    self.assertTrue(spoken)
                    ev = spoken[0]
                    r = await client2.post(f"/api/game/{sid}/audio", json={"event": str(ev["id"])})
                    self.assertEqual(r.status, 200)
                    self.assertTrue(r.headers["Content-Type"].startswith("audio/L16"))
                    self.assertIn("rate=24000", r.headers["Content-Type"])
                    pcm = await r.read()
                    self.assertEqual(len(pcm), 9600)
                    self.assertTrue(calls and calls[-1]["text"] == ev["text"])
                    if ev["type"] == "narrator":
                        self.assertEqual(calls[-1]["voice_desc"], roster.NARRATOR_VOICE)
                    else:
                        self.assertEqual(calls[-1]["voice_desc"], roster.BY_ID[ev["char"]]["voice"])

                    # 未知事件 → 404；未知角色事件 → 400；坏 JSON → 400
                    r = await client2.post(f"/api/game/{sid}/audio", json={"event": "999999"})
                    self.assertEqual(r.status, 404)
                    r = await client2.post(f"/api/game/{sid}/audio", data=b"xx",
                                           headers={"Content-Type": "application/json"})
                    self.assertEqual(r.status, 400)
                    # 健康检查透传
                    r = await client2.get("/api/health")
                    h = await r.json()
                    self.assertTrue(h["tts"]["enabled"])
                    self.assertTrue(h["tts"]["available"])
                srv.SESSIONS_DIR = old
            finally:
                srv.TtsClient = orig_cls
        finally:
            await runner.cleanup()

    # ------------------------------------------------------------------ 客户端中止：必须切断上游 TTS 连接
    async def test_06_audio_abort_closes_upstream(self):
        """客户端读完一部分后断开：/audio 必须尽快关闭到 TTS 的连接，避免 TTS 服务端卡在写循环里。"""
        import asyncio
        import time
        from aiohttp import web

        state = {"closed": None, "chunks": 0}

        async def speak(request):
            await request.json()
            resp = web.StreamResponse(status=200, headers={"Content-Type": "audio/L16; rate=24000"})
            await resp.prepare(request)
            try:
                for _ in range(600):  # 最多 60s 的慢流
                    await resp.write(b"\x01\x00" * 2400)  # 0.1s
                    state["chunks"] += 1
                    await asyncio.sleep(0.05)
            except (ConnectionResetError, BrokenPipeError, ConnectionError, asyncio.CancelledError):
                state["closed"] = time.time()
                raise
            return resp

        async def health(request):
            return web.json_response({"ok": True, "ready": True})

        fake = web.Application()
        fake.router.add_post("/v1/speak/stream", speak)
        fake.router.add_get("/health", health)
        runner = web.AppRunner(fake)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]  # noqa: SLF001
        orig_cls = srv.TtsClient
        srv.TtsClient = lambda url=None: orig_cls(f"http://127.0.0.1:{port}")
        try:
            from aiohttp.test_utils import TestClient, TestServer
            app2 = srv.build_app(llm_client=None, tts_enabled=True, face_enabled=False)
            async with TestClient(TestServer(app2)) as client2:
                r = await client2.post("/api/game/new", json={"avatar": "zhouyu"})
                self.assertEqual(r.status, 200)
                data = await r.json()
                sid = data["sid"]
                ev = next(e for e in data["events"] if e["type"] in ("narrator", "speech"))
                # 直接建立一个原始连接读取前几块后断开
                import aiohttp as _aiohttp
                url = str(client2.make_url(f"/api/game/{sid}/audio"))
                async with _aiohttp.ClientSession() as raw:
                    resp = await raw.post(url, json={"event": str(ev["id"])})
                    self.assertEqual(resp.status, 200)
                    first = await resp.content.readany()
                    self.assertTrue(first)
                    resp.close()  # 模拟客户端中止（如点击“跳过本句”）
                # 等待上游连接被关闭（最多 3 秒）
                deadline = time.time() + 3.0
                while state["closed"] is None and time.time() < deadline:
                    await asyncio.sleep(0.05)
                self.assertIsNotNone(state["closed"], "客户端断开后，/audio 未及时关闭上游 TTS 连接")
                self.assertLess(state["chunks"], 600)
        finally:
            srv.TtsClient = orig_cls
            await runner.cleanup()


if __name__ == "__main__":
    unittest.main()