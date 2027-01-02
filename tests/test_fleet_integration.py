# -*- coding: utf-8 -*-
"""AI 狼人杀 ↔ FleetHarness 统一服务器对接测试。

用假的 FleetHarness（aiohttp）验证：
  * engine/tts.py：/health 的 components.tts 映射 + /v1/speak/stream 代理；
  * engine/llm.py：/v1/models 健康检查 + /v1/chat/completions；
  * workers/manager.py：FaceWorker / AsrWorker 轮询 /health 的 ready/status；
  * server.py：/api/asr、/api/health、/preview、/chat-frames（WS 透传）都经 FleetHarness。
"""

import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path

from aiohttp import web, WSMsgType
from aiohttp.test_utils import TestClient, TestServer

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server as srv  # noqa: E402
from engine.llm import LLMClient  # noqa: E402
from engine.tts import TtsClient  # noqa: E402
from workers.manager import AsrWorker, FaceWorker  # noqa: E402

PCM = b"\x11\x22" * 1200
JPEG = b"\xff\xd8\xff\xe0FAKE-FLEET-JPEG\xff\xd9"


def make_fake_fleet(state: dict) -> web.Application:
    app = web.Application()

    async def health(request):
        comps = {
            "llm": {"ready": True},
            "tts": {"ready": state.get("tts_ready", True), "model": "qwen3-tts", "engine": "mlx",
                    "mode": "managed", "sampleRate": 24000, "loadS": 1.0, "error": ""},
            "asr": {"ready": state.get("asr_ready", True), "url": "http://127.0.0.1:18793",
                    "model": "Qwen3-ASR-0.6B", "backend": "mlx", "provider": "qwen3-asr",
                    "loadS": 0.9, "error": ""},
            "face": {"ready": state.get("face_ready", True), "url": "http://127.0.0.1:18794",
                     "engine": "realfacexg", "backend": "liveportrait", "people": ["p1", "p2"],
                     "sets": {"werewolf": ["p1", "p2"]}, "loadS": 4.0, "error": ""},
        }
        return web.json_response({"ok": any(v["ready"] for v in comps.values()), "service": "fleet-harness",
                                  "version": "1.0.0", "ready": True, "components": comps})

    async def models(request):
        ms = [{"id": "deepseek-v4.1-flash:1214-cloud"}, {"id": "qwen4:35b-a3b"}]
        return web.json_response({"ok": True, "object": "list", "models": ms, "data": ms})

    async def chat(request):
        body = await request.json()
        state.setdefault("chat_calls", []).append(body)
        return web.json_response({
            "id": "chatcmpl-fake", "object": "chat.completion", "model": body.get("model"),
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "好的，我是预言家。"},
                         "finish_reason": "stop"}],
            "usage": {"completion_tokens": 8}})

    async def speak(request):
        body = await request.json()
        state.setdefault("tts_calls", []).append(body)
        resp = web.StreamResponse(headers={"Content-Type": "audio/L16; rate=24000; channels=1"})
        await resp.prepare(request)
        for i in range(0, len(PCM), 480):
            await resp.write(PCM[i:i + 480])
        await resp.write_eof()
        return resp

    async def asr(request):
        raw = await request.read()
        state.setdefault("asr_calls", []).append({"ctype": request.headers.get("Content-Type"),
                                                   "app": request.headers.get("X-FH-App"), "len": len(raw),
                                                   "riff": raw[:4] == b"RIFF"})
        if state.get("asr_status"):
            return web.json_response({"ok": False, "error": "ASR 队列繁忙"}, status=state["asr_status"])
        return web.json_response({"ok": True, "text": "我是预言家，昨晚查验了一号", "duration": 1.8,
                                  "provider": "qwen3-asr", "model": "Qwen3-ASR-0.6B"})

    async def preview(request):
        state.setdefault("preview_calls", []).append(dict(request.query))
        return web.Response(body=JPEG, content_type="image/jpeg")

    async def chat_frames(request):
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        state.setdefault("ws_origins", []).append(request.headers.get("Origin"))
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                req = json.loads(msg.data)
                if "sentence" in req:
                    await ws.send_str(json.dumps({"ack": "sentence"}))
                else:
                    await ws.send_bytes(b"\x00\x00\x80\x3f" + JPEG)
            elif msg.type == WSMsgType.BINARY:
                await ws.send_bytes(b"\x00\x00\x00\x00" + JPEG)
        return ws

    app.router.add_get("/health", health)
    app.router.add_get("/v1/models", models)
    app.router.add_post("/v1/chat/completions", chat)
    app.router.add_post("/v1/speak/stream", speak)
    app.router.add_post("/v1/asr", asr)
    app.router.add_get("/preview", preview)
    app.router.add_get("/chat-frames", chat_frames)
    return app


async def _start_fake(state):
    runner = web.AppRunner(make_fake_fleet(state))
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]  # noqa: SLF001
    return runner, f"http://127.0.0.1:{port}"


class FleetClientsTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.state = {}
        self.runner, self.url = await _start_fake(self.state)

    async def asyncTearDown(self):
        await self.runner.cleanup()

    async def test_tts_client_maps_fleet_health_and_streams(self):
        c = TtsClient(self.url)
        h = await asyncio.to_thread(c.health)
        self.assertTrue(h["available"])
        self.assertTrue(h["ready"])
        self.assertTrue(h["fleet"])
        self.assertEqual(h["service"], "fleet-harness")
        self.assertEqual(h["model"], "qwen3-tts")
        self.assertEqual(h["fleetComponents"]["asr"], True)
        pcm = await asyncio.to_thread(lambda: b"".join(c.stream_speak("天黑了，请闭眼。", "旁白", emotion="")))
        self.assertEqual(pcm, PCM)
        self.assertEqual(self.state["tts_calls"][-1]["text"], "天黑了，请闭眼。")

        self.state["tts_ready"] = False
        h2 = await asyncio.to_thread(c.health)
        self.assertTrue(h2["available"])
        self.assertFalse(h2["ready"])
        # 非 FleetHarness（旧 tts_service / 测试假服务）兼容原格式
        plain = TtsClient("http://127.0.0.1:1")
        self.assertFalse((await asyncio.to_thread(lambda: plain.health(timeout=0.3)))["available"])

    async def test_llm_client_uses_fleet_openai_api(self):
        c = LLMClient(base_url=self.url + "/v1", model="deepseek-v4.1-flash:1214-cloud", engine_id="deepseek",
                      reasoning_effort="medium")
        h = await asyncio.to_thread(c.health)
        self.assertTrue(h["ok"])
        self.assertTrue(h["has_model"])
        self.assertIn("qwen4:35b-a3b", h["models"])
        text = await asyncio.to_thread(c.complete, [{"role": "user", "content": "你是谁"}], 0.8, 200)
        self.assertEqual(text, "好的，我是预言家。")
        call = self.state["chat_calls"][-1]
        self.assertEqual(call["model"], "deepseek-v4.1-flash:1214-cloud")
        self.assertEqual(call["reasoning_effort"], "medium")
        self.assertIn("Fleet", __import__("engine.llm", fromlist=["x"]).engine_specs()[0]["desc"])

    async def test_workers_poll_fleet_health(self):
        face = FaceWorker(enabled=True, fleet_url=self.url)
        asr = AsrWorker(enabled=True, fleet_url=self.url)
        # 未 start 时 ready=False
        self.assertFalse(face.ready)
        await asyncio.to_thread(face.start)
        await asyncio.to_thread(asr.start)
        try:
            self.assertTrue(face.ready)
            self.assertTrue(asr.ready)
            st = face.status()
            self.assertEqual(st["mode"], "standard")
            self.assertEqual(st["source"], "fleet-harness")
            self.assertTrue(st["standard_ready"])
            self.assertEqual(st["people"], ["p1", "p2"])
            self.assertEqual(st["port"], 18794)
            self.assertEqual(face.base_url, self.url)
            ast = asr.status()
            self.assertTrue(ast["alive"])
            self.assertEqual(ast["model"], "Qwen3-ASR-0.6B")
            self.assertEqual(ast["provider"], "qwen3-asr")
            # Fleet 掉线后 refresh 应标记 error
            await self.runner.cleanup()
            await asyncio.to_thread(face.refresh)
            self.assertFalse(face.ready)
            self.assertIn("FleetHarness 不可达", face.status()["error"])
        finally:
            face.stop()
            asr.stop()
        # 关闭 enabled 的组件（测试默认）不探测
        off = FaceWorker(enabled=False, fleet_url=self.url)
        await asyncio.to_thread(off.start)
        self.assertEqual(off.status()["error"], "disabled")
        self.assertFalse(off.ready)


class FleetServerProxyTest(unittest.TestCase):
    def test_asr_health_preview_and_ws(self):
        asyncio.run(self._run())

    async def _run(self):
        self.state = {}
        self.fleet_runner, self.fleet_url = await _start_fake(self.state)
        self.tmpdir = tempfile.TemporaryDirectory()
        self.old_sessions = srv.SESSIONS_DIR
        srv.SESSIONS_DIR = Path(self.tmpdir.name)
        self.app = srv.build_app(llm_client=None, tts_enabled=False, face_enabled=True,
                                 asr_enabled=True, fleet_url=self.fleet_url)
        self.server = TestServer(self.app)
        self.client = TestClient(self.server)
        await self.client.start_server()
        try:
            await self._scenario()
        finally:
            await self.client.close()
            try:
                await asyncio.wait_for(self.fleet_runner.cleanup(), 5)
            except asyncio.TimeoutError:
                pass
            srv.SESSIONS_DIR = self.old_sessions
            self.tmpdir.cleanup()

    async def _scenario(self):
        # /api/asr：16k PCM16 → FleetHarness /v1/asr（audio/pcm）
        r = await self.client.post("/api/asr", data=b"\x01\x00" * 5000)
        self.assertEqual(r.status, 200)
        data = await r.json()
        self.assertEqual(data["text"], "我是预言家，昨晚查验了一号")
        self.assertEqual(data["provider"], "qwen3-asr")
        call = self.state["asr_calls"][-1]
        self.assertEqual(call["ctype"], "audio/pcm")
        self.assertEqual(call["app"], "werewolf")
        # WAV 输入原样透传
        wav = b"RIFF" + b"\x00" * 8000
        r = await self.client.post("/api/asr", data=wav, headers={"Content-Type": "audio/wav"})
        self.assertEqual(r.status, 200)
        self.assertTrue(self.state["asr_calls"][-1]["riff"])
        self.assertEqual(self.state["asr_calls"][-1]["ctype"], "audio/wav")
        # 太短 → 400（不调用上游）
        r = await self.client.post("/api/asr", data=b"\x00" * 100)
        self.assertEqual(r.status, 400)
        # 上游 503（加载中/排队）→ 503 提示
        self.state["asr_status"] = 503
        r = await self.client.post("/api/asr", data=b"\x01\x00" * 5000)
        self.assertEqual(r.status, 503)
        self.assertIn("ASR 队列繁忙", (await r.json())["error"])
        self.state["asr_status"] = 0

        # /api/health：face/asr 状态来自 FleetHarness /health
        r = await self.client.get("/api/health")
        h = await r.json()
        self.assertTrue(h["face"]["ready"])
        self.assertTrue(h["face"]["enabled"])
        self.assertEqual(h["face"]["mode"], "standard")
        self.assertEqual(h["face"]["source"], "fleet-harness")
        self.assertTrue(h["face"]["standard_ready"])
        self.assertTrue(h["asr"]["ready"])
        self.assertTrue(h["asr"]["alive"])
        self.assertEqual(h["asr"]["model"], "Qwen3-ASR-0.6B")

        # /preview 代理到 FleetHarness /preview（原 query 透传）
        r = await self.client.get("/preview?person=p1&mood=joy&strength=0.6")
        self.assertEqual(r.status, 200)
        self.assertEqual(r.content_type, "image/jpeg")
        self.assertEqual(await r.read(), JPEG)
        self.assertEqual(self.state["preview_calls"][-1], {"person": "p1", "mood": "joy", "strength": "0.6"})

        # /chat-frames（及 /v2/chat-frames）WS 透传：sentence → ack；time → float32+JPEG
        for path in ("/chat-frames", "/v2/chat-frames"):
            ws = await self.client.ws_connect(path)
            await ws.send_str(json.dumps({"sentence": "你好", "person": "p1", "mood": "calm", "strength": 0.5}))
            ack = await asyncio.wait_for(ws.receive(), timeout=5)
            self.assertEqual(json.loads(ack.data), {"ack": "sentence"})
            await ws.send_bytes(b"\x00\x01" * 100)
            frame = await asyncio.wait_for(ws.receive(), timeout=5)
            self.assertEqual(frame.type, WSMsgType.BINARY)
            self.assertEqual(frame.data[:4], b"\x00\x00\x00\x00")
            self.assertEqual(frame.data[4:], JPEG)
            await ws.send_str(json.dumps({"time": 0.1, "person": "p1", "mood": "calm", "strength": 0.5}))
            frame2 = await asyncio.wait_for(ws.receive(), timeout=5)
            self.assertEqual(frame2.data[:4], b"\x00\x00\x80\x3f")
            await ws.close()
        self.assertIn(self.fleet_url, self.state["ws_origins"])

        # FleetHarness 没起来时：/preview 503，/api/health face.ready False
        # 用不可达地址模拟 FleetHarness 下线（不真正 cleanup fake fleet，避免测试事件循环内的 WS 关闭顺序问题）
        self.app["face"].fleet_url = "http://127.0.0.1:9"
        await asyncio.to_thread(self.app["face"].refresh)
        self.app["_health_cache"] = None   # 清掉 server.py 的 2 秒健康缓存
        r = await self.client.get("/preview?person=p1")
        self.assertEqual(r.status, 503)
        h = await (await self.client.get("/api/health")).json()
        self.assertFalse(h["face"]["ready"])
        self.assertIn("FleetHarness", h["face"]["error"])


if __name__ == "__main__":
    unittest.main()
