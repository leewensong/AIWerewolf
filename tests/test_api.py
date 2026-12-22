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
            return {"target": need["candidates"][0], "words": f"我是{need.get('role_name', '猎人')}，带走我怀疑的人。"}
        return {"target": None, "words": f"我是{need.get('role_name', '猎人')}，这枪我先不开。"}
    if t == "guard":
        cands = need["candidates"]
        return {"target": cands[step % len(cands)] if step % 3 else None}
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
        # 多版型列表
        self.assertEqual(meta["default_board"], "9p_yunvlie")
        self.assertEqual(len(meta["boards"]), 5)
        ids = [b["id"] for b in meta["boards"]]
        self.assertEqual(ids[0], "9p_yunvlie")
        self.assertIn("12p_langwang_shouwei", ids)
        for b in meta["boards"]:
            for key in ("id", "name", "subtitle", "eyebrow", "players", "chips", "seats", "rules_text"):
                self.assertIn(key, b)
            self.assertEqual(sum(x["count"] for x in b["seats"]), b["players"])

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
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia", "board": "not_a_board"})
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
        self.assertIsNone(st.get("vip"))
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

        # ---------------- 赛后「本局 VIP」评选 ----------------
        self.assertEqual(final["vip"]["status"], "voting")
        vip_cands = [c["seat"] for c in final["vip"]["candidates"]]
        self.assertEqual(len(vip_cands), 9 - 1)
        human_seat = final["human"]["seat"]
        self.assertNotIn(human_seat, vip_cands)
        # 非法目标（自己 / 不存在的座位）→ 400，状态不变
        for bad in (human_seat, 999, None):
            r = await self.client.post(f"/api/game/{sid}/vip-vote", json={"target": bad})
            self.assertEqual(r.status, 400, f"bad={bad}")
        r = await self.client.get(f"/api/game/{sid}/state")
        self.assertEqual((await r.json())["state"]["vip"]["status"], "voting")
        # 正常投票 → 200，票数 = 人数，winners 非空
        r = await self.client.post(f"/api/game/{sid}/vip-vote", json={"target": vip_cands[0]})
        self.assertEqual(r.status, 200)
        vd = await r.json()
        self.assertEqual(vd["sid"], sid)
        vip = vd["state"]["vip"]
        self.assertEqual(vip["status"], "done")
        self.assertEqual(len(vip["votes"]), 9)
        self.assertTrue(vip["winners"])
        self.assertEqual(sum(t["votes"] for t in vip["tally"]), 9)
        by_seat = {x["seat"]: x for x in vip["votes"]}
        self.assertTrue(by_seat[human_seat]["human"])
        self.assertEqual(by_seat[human_seat]["target"], vip_cands[0])
        for s, x in by_seat.items():
            self.assertNotEqual(x["target"], s)
        self.assertTrue(vip["text"].startswith("本局 VIP"))
        # 再投 → 409（带最新 state）
        r = await self.client.post(f"/api/game/{sid}/vip-vote", json={"target": vip_cands[1]})
        self.assertEqual(r.status, 409)
        body = await r.json()
        self.assertEqual(body["code"], "conflict")
        self.assertEqual(body["state"]["vip"]["status"], "done")
        # 落盘恢复后 VIP 结果保持
        self.client.app["store"].games.clear()
        r = await self.client.get(f"/api/game/{sid}/state")
        self.assertEqual((await r.json())["state"]["vip"]["text"], vip["text"])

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
        # 切片协议：开局只生成「第 1 夜，天黑请闭眼」一步就返回（more=True），此时还没有 need
        self.assertIsNone(data["need"])
        self.assertTrue(data["more"])
        cur = data
        for _ in range(80):
            if cur["need"] or cur["state"]["finished"]:
                break
            r = await self.client.post(f"/api/game/{sid}/advance", json={})
            self.assertEqual(r.status, 200)
            cur = await r.json()
        self.assertTrue(cur["need"] or cur["state"]["finished"])  # 推进有限片后必然停在人类的 need 或已结束
        # 关闭 tts 情况下先校验 404/400 的参数顺序：接口先检查 tts_enabled → 503
        r = await self.client.post(f"/api/game/{sid}/audio", json={"event": "999999"})
        self.assertEqual(r.status, 503)

    # ------------------------------------------------------------------ 独立 TTS 代理（假上游）
    async def test_05_audio_stream_with_fake_tts(self):
        """起一个假 TTS 服务，验证 /audio 返回 audio/L16 PCM、单飞缓存与参数校验。"""
        import asyncio
        from aiohttp import web
        from engine.tts import tts_text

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
            import engine.tts as tts_mod  # noqa: F401
            orig_cls = srv.TtsClient
            srv.TtsClient = lambda url=None: orig_cls(f"http://127.0.0.1:{port}")
            try:
                old = srv.SESSIONS_DIR
                srv.SESSIONS_DIR = Path(self.tmpdir.name)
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
                    self.assertIn("X-TTS-Bytes", r.headers)
                    want_text = tts_text(ev["text"])
                    mine = [c for c in calls if c["text"] == want_text]
                    self.assertTrue(mine, f"假 TTS 未收到事件文本：{calls}")
                    if ev["type"] == "narrator":
                        self.assertEqual(mine[0]["voice_desc"], roster.NARRATOR_VOICE)
                    else:
                        self.assertEqual(mine[0]["voice_desc"], roster.BY_ID[ev["char"]]["voice"])
                    # 再请求同一事件：命中内存单飞结果，不重复调用 TTS
                    n_before = len([c for c in calls if c["text"] == want_text])
                    r = await client2.post(f"/api/game/{sid}/audio", json={"event": str(ev["id"])})
                    self.assertEqual(r.status, 200)
                    self.assertEqual(len(await r.read()), 9600)
                    self.assertEqual(len([c for c in calls if c["text"] == want_text]), n_before)

                    # 预取：后台 worker 会为后续事件自动合成（等待最多 3 秒，至少 2 个事件被调用）
                    deadline = asyncio.get_event_loop().time() + 3.0
                    want_ids = {str(e["id"]) for e in data["events"] if e["type"] in ("narrator", "speech")
                                and e.get("kind") != "wolf_chat"}
                    while asyncio.get_event_loop().time() < deadline and len(calls) < min(2, len(want_ids)):
                        await asyncio.sleep(0.05)
                    self.assertGreaterEqual(len(calls), 1)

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

    # ------------------------------------------------------------------ 客户端中止：后台任务继续，命中内存单飞
    async def test_06_audio_abort_keeps_job_and_caches(self):
        """客户端读一半断开：不再打断上游合成；后台任务照常完成，再次请求直接命中内存不重复调用 TTS。"""
        import asyncio
        import time
        import aiohttp as _aiohttp
        from aiohttp import web
        from engine.tts import tts_text

        calls = []

        async def speak(request):
            body = await request.json()
            calls.append(body["text"])
            resp = web.StreamResponse(status=200, headers={"Content-Type": "audio/L16; rate=24000"})
            await resp.prepare(request)
            for _ in range(10):  # 0.5s 的慢流
                await resp.write(b"\x01\x00" * 2400)  # 0.1s
                await asyncio.sleep(0.05)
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
                want = tts_text(ev["text"])
                url = str(client2.make_url(f"/api/game/{sid}/audio"))
                async with _aiohttp.ClientSession() as raw:
                    resp = await raw.post(url, json={"event": str(ev["id"])})
                    self.assertEqual(resp.status, 200)
                    first = await resp.content.readany()
                    self.assertTrue(first)
                    resp.close()  # 模拟客户端中止（如点击“跳过本句”）
                # 再次请求同一事件：应拿到完整 10 块音频（48000 字节），且上游只合成了一次
                r = await client2.post(f"/api/game/{sid}/audio", json={"event": str(ev["id"])})
                self.assertEqual(r.status, 200)
                pcm = await r.read()
                self.assertEqual(len(pcm), 48000)
                self.assertEqual(calls.count(want), 1, f"同一事件应只合成一次：{calls}")
        finally:
            srv.TtsClient = orig_cls
            await runner.cleanup()

    # ------------------------------------------------------------------ 新版型通过 API 开局
    async def test_07_new_game_with_board(self):
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia", "board": "12p_langwang_shouwei"})
        self.assertEqual(r.status, 200)
        data = await r.json()
        st = data["state"]
        self.assertEqual(st["board"], "12p_langwang_shouwei")
        self.assertEqual(st["board_info"]["players"], 12)
        self.assertEqual(len(st["seats"]), 12)
        self.assertEqual(st["board_info"]["roles"].get("wolfking"), 1)
        # 通过 API 自动打完整局（含守卫 need）
        sid = data["sid"]
        cur = data
        steps = 0
        seen_needs = set()
        while not cur["state"]["finished"]:
            steps += 1
            self.assertLess(steps, 900)
            need = cur["need"]
            if need is None:
                r = await self.client.post(f"/api/game/{sid}/advance", json={})
            else:
                seen_needs.add(need["type"])
                r = await self.client.post(f"/api/game/{sid}/action",
                                           json={"version": cur["state"]["version"], **make_action(need, steps)})
            self.assertEqual(r.status, 200, await r.text())
            cur = await r.json()
        final = cur["state"]
        self.assertTrue(final["finished"])
        self.assertIsNotNone(final["review"])
        self.assertIn("第 1 夜", final["review"]["text"])
        roles = [s.get("role") for s in final["seats"]]
        self.assertEqual(roles.count("wolf") + roles.count("wolfking"), 4)
        self.assertEqual(roles.count("guard"), 1)
        self.assertEqual(roles.count("villager"), 4)


    async def test_08_meta_llms_and_engine_binding(self):
        r = await self.client.get("/api/meta")
        meta = await r.json()
        ids = [x["id"] for x in meta["llms"]]
        self.assertEqual(ids, ["qwen", "deepseek"])
        self.assertEqual(meta["default_llm"], "deepseek")
        ds = next(x for x in meta["llms"] if x["id"] == "deepseek")
        self.assertEqual(ds["model"], "deepseek-v4.1-flash:1214-cloud")
        self.assertTrue(ds["default"])
        self.assertIn("1214", ds["name"])
        self.assertIn("Medium", ds["desc"])
        self.assertFalse(meta["asr_enabled"])
        # 选择 DeepSeek 引擎开局
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia", "engine": "deepseek"})
        self.assertEqual(r.status, 200)
        data = await r.json()
        self.assertEqual(data["state"]["engine"], "deepseek")
        sid = data["sid"]
        r = await self.client.get(f"/api/game/{sid}/state")
        self.assertEqual((await r.json())["state"]["engine"], "deepseek")
        # 未结束不能进行 VIP 评选 → 400
        r = await self.client.post(f"/api/game/{sid}/vip-vote", json={"target": 1})
        self.assertEqual(r.status, 400)
        self.assertIn("结束", (await r.json())["error"])
        # 缺省引擎（不传 engine）= deepseek（1214 · thinking medium 默认）
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia"})
        self.assertEqual(r.status, 200)
        self.assertEqual((await r.json())["state"]["engine"], "deepseek")
        # 非法引擎
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia", "engine": "gpt-99"})
        self.assertEqual(r.status, 400)
        self.assertIn("引擎", (await r.json())["error"])

    async def test_08b_thinking_level_option(self):
        """思考强度档位：meta 暴露选项、默认 max；/api/game/new 可指定并绑定到对局；非法值 400。"""
        r = await self.client.get("/api/meta")
        meta = await r.json()
        self.assertEqual([x["id"] for x in meta["thinking_options"]], ["max", "high", "medium", "low"])
        self.assertEqual(meta["default_thinking"], "medium")
        self.assertEqual(next(x for x in meta["thinking_options"] if x["id"] == "medium")["desc"][:2], "默认")
        self.assertTrue(next(x for x in meta["llms"] if x["id"] == "deepseek")["thinking"])
        self.assertFalse(next(x for x in meta["llms"] if x["id"] == "qwen")["thinking"])
        # 缺省 → medium（中）
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia"})
        self.assertEqual(r.status, 200)
        self.assertEqual((await r.json())["state"]["thinking"], "medium")
        # 显式 max 仍可选
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia", "thinking": "max"})
        self.assertEqual(r.status, 200)
        self.assertEqual((await r.json())["state"]["thinking"], "max")
        # 显式 low → 绑定到对局，存档再读回仍是 low
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia", "thinking": "low"})
        self.assertEqual(r.status, 200)
        d = await r.json()
        self.assertEqual(d["state"]["thinking"], "low")
        sid = d["sid"]
        r = await self.client.get(f"/api/game/{sid}/state")
        self.assertEqual((await r.json())["state"]["thinking"], "low")
        # 非法档位 → 400
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia", "thinking": "ultra"})
        self.assertEqual(r.status, 400)
        self.assertIn("思考强度", (await r.json())["error"])
        # qwen 不思考：忽略 thinking
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia", "engine": "qwen", "thinking": "low"})
        self.assertEqual(r.status, 200)
        self.assertIsNone((await r.json())["state"]["thinking"])

    async def test_09_asr_disabled_and_frontend_hooks(self):
        r = await self.client.post("/api/asr", data=b"\x00" * 10000)
        self.assertEqual(r.status, 503)
        self.assertIn("语音识别", (await r.json())["error"])
        html = await (await self.client.get("/")).text()
        for needle in ('id="llm-row"', 'id="think-row"', 'id="draft-input"', 'id="draft-wrap"', 'id="end-vip"',
                       'id="btn-explode"'):
            self.assertIn(needle, html)
        js = await (await self.client.get("/static/app.js")).text()
        for needle in ("api/asr", "btn-mic", "speakDraft", "draft-input", "renderLlmRow", "eventBusyLabel",
                       "vip-vote", "renderVip", "submitVipVote", "renderThinkRow", "selectedThinking",
                       "explodeNow", "can_explode", "playEpoch", "handleExplode", "api/game/${sid}/explode"):
            self.assertIn(needle, js)
        css = await (await self.client.get("/static/style.css")).text()
        self.assertIn(".end-vip", css)
        self.assertIn(".think-pill", css)
        self.assertIn(".icon-btn.danger", css)

    async def test_10_explode_api(self):
        """狼人自爆 API：存活狼人白天发言阶段 POST /explode → 出局、终止当天发言与投票、进入黑夜。"""
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia"})
        data = await r.json()
        sid = data["sid"]
        store = self.client.app["store"]
        game = store.games[sid]
        # 把身份固定成标准 9 人局，并保证人类座位是狼人
        std = ["wolf", "wolf", "wolf", "seer", "witch", "hunter", "villager", "villager", "villager"]
        players = game.s["players"]
        for i, p in enumerate(players):
            p["role"] = std[i]
        hs = game.s["human_seat"]
        if players[hs - 1]["role"] != "wolf":
            w = next(p for p in players if p["role"] == "wolf")
            w["role"], players[hs - 1]["role"] = players[hs - 1]["role"], "wolf"

        # 用真实 API 推进到白天发言阶段（人类存活狼人 → can_explode=True）
        cur = data
        steps = 0
        while not (cur["state"]["stage"] == "day_speech" and cur["state"].get("can_explode")):
            steps += 1
            self.assertLess(steps, 200)
            st = cur["state"]
            need = cur["need"]
            if need is None:
                r = await self.client.post(f"/api/game/{sid}/advance", json={})
            else:
                r = await self.client.post(f"/api/game/{sid}/action",
                                           json={"version": st["version"], **make_action(need, steps)})
            self.assertEqual(r.status, 200, f"step {steps}: {await r.text()}")
            cur = await r.json()
        before = cur["state"]
        self.assertEqual(before["human"]["role"], "wolf")
        self.assertTrue(before["human"]["alive"])
        self.assertTrue(before["can_explode"])

        # 自爆：200 → 事件含 explode，进入下一夜、无当天投票
        r = await self.client.post(f"/api/game/{sid}/explode", json={})
        self.assertEqual(r.status, 200, await r.text())
        ex = await r.json()
        self.assertEqual(ex["sid"], sid)
        self.assertFalse(ex["busy"])
        types = [e["type"] for e in ex["events"]]
        self.assertIn("explode", types)
        self.assertNotIn("vote", types)
        ev = [e for e in ex["events"] if e["type"] == "explode"][0]
        self.assertEqual(ev["seat"], hs)
        self.assertEqual(ev["role"], "wolf")
        self.assertTrue(ev["human"])
        st = ex["state"]
        self.assertEqual(st["round"], before["round"] + 1)
        self.assertEqual(st["phase"], "night")
        self.assertIn(st["stage"], ("night_start", "night_wolf"))
        self.assertFalse(st["human"]["alive"])
        self.assertFalse(st["can_explode"])
        self.assertIsNone(ex["need"])
        self.assertTrue(ex["more"])
        seat = [s for s in st["seats"] if s["seat"] == hs][0]
        self.assertEqual(seat["role"], "wolf")            # 自爆者身份公开
        self.assertEqual(seat["death"]["phase"], "day")
        day = game.s["days"][0]
        self.assertEqual(day["explode"]["seat"], hs)
        self.assertIsNone(day["vote"])
        # /state?since=0 增量补发里能看到 explode 事件
        r = await self.client.get(f"/api/game/{sid}/state?since=0")
        evs = (await r.json())["events"]
        self.assertTrue(any(e["type"] == "explode" and e["seat"] == hs for e in evs))

        # 人类已出局：后面全是 AI 推演，用 /advance 打到结束；复盘含自爆
        cur = ex
        steps = 0
        while not cur["state"]["finished"]:
            steps += 1
            self.assertLess(steps, 300)
            r = await self.client.post(f"/api/game/{sid}/advance", json={})
            self.assertEqual(r.status, 200)
            cur = await r.json()
        final = cur["state"]
        self.assertTrue(final["finished"])
        self.assertIn("自爆", final["review"]["text"])
        day_items = [it for rr in final["review"]["rounds"] for b in rr["blocks"]
                     if b["kind"] == "day" for it in b["items"]]
        self.assertTrue(any("自爆" in it["text"] and it["icon"] == "💥" for it in day_items))
        # 对局已结束再自爆 → 409 conflict
        r = await self.client.post(f"/api/game/{sid}/explode", json={})
        self.assertEqual(r.status, 409)
        self.assertEqual((await r.json())["code"], "conflict")

        # 新局错误路径：非狼人 → 400；狼人但夜晚阶段 → 409（带最新 state）
        r2 = await self.client.post("/api/game/new", json={"avatar": "linzhixia"})
        d2 = await r2.json()
        sid2 = d2["sid"]
        g2 = store.games[sid2]
        hs2 = g2.s["human_seat"]
        g2.player(hs2)["role"] = "villager"
        r = await self.client.post(f"/api/game/{sid2}/explode", json={})
        self.assertEqual(r.status, 400)
        self.assertIn("狼人", (await r.json())["error"])
        g2.player(hs2)["role"] = "wolf"
        r = await self.client.post(f"/api/game/{sid2}/explode", json={})
        self.assertEqual(r.status, 409)
        body = await r.json()
        self.assertEqual(body["code"], "conflict")
        self.assertIn("白天", body["error"])
        self.assertIn("state", body)
        # 未知对局 → 404
        r = await self.client.post("/api/game/0000000000000000/explode", json={})
        self.assertEqual(r.status, 404)


if __name__ == "__main__":
    unittest.main()