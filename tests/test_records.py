# -*- coding: utf-8 -*-
"""完整对局记录 / 回放 API 测试：录制帧、历史列表、导出、回放语音与原声缓存。"""

from __future__ import annotations

import asyncio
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
from test_api import make_action


class RecordApiTestCase(AioHTTPTestCase):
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

    async def _play_full_game(self, ui="v1"):
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia", "ui": ui})
        self.assertEqual(r.status, 200)
        data = await r.json()
        sid = data["sid"]
        event_ids = []
        for ev in data["events"]:
            event_ids.append(ev["id"])
        cur = data
        steps = 0
        while not cur["state"]["finished"]:
            steps += 1
            self.assertLess(steps, 500)
            st = cur["state"]
            need = cur["need"]
            if need is None:
                r = await self.client.post(f"/api/game/{sid}/advance", json={})
            else:
                r = await self.client.post(f"/api/game/{sid}/action",
                                           json={"version": st["version"], **make_action(need, steps)})
            self.assertEqual(r.status, 200, await r.text())
            cur = await r.json()
            for ev in cur["events"]:
                event_ids.append(ev["id"])
        return sid, data, cur, event_ids

    async def test_01_full_record_list_get_download(self):
        # 开局即有进行中记录文件，但尚未结束 → 不出现在历史回放列表
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia"})
        sid = (await r.json())["sid"]
        rec_path = Path(self.tmpdir.name) / "records" / f"{sid}.json"
        self.assertTrue(rec_path.is_file())
        rec0 = json.loads(rec_path.read_text(encoding="utf-8"))
        self.assertFalse(rec0["finished"])
        self.assertEqual(rec0["frames"][0]["kind"], "new")
        self.assertEqual(rec0["initial_state"]["log"], [])
        self.assertEqual(rec0["initial_state"]["round"], 1)
        self.assertTrue(rec0["frames"][0]["events"])
        self.assertEqual(rec0["frames"][0]["events"][0]["type"], "narrator")
        self.assertEqual(rec0["ui"], "v1")  # 未传 ui 时默认经典版，兼容旧客户端
        r = await self.client.get("/api/records")
        self.assertEqual(r.status, 200)
        self.assertEqual((await r.json())["records"], [])
        # 未结束不能通过历史回放直接播（记录可读，但列表只列已结束）
        r = await self.client.get(f"/api/records/{sid}")
        self.assertEqual(r.status, 200)

        # 打完一整局
        sid, _first, final, event_ids = await self._play_full_game(ui="xr")
        self.assertTrue(final["state"]["finished"])
        rec_path = Path(self.tmpdir.name) / "records" / f"{sid}.json"
        rec = json.loads(rec_path.read_text(encoding="utf-8"))
        self.assertTrue(rec["finished"])
        self.assertIsNotNone(rec["finished_at"])
        self.assertEqual(rec["winner"]["side"], final["state"]["winner"]["side"])
        self.assertEqual(rec["ui"], "xr")
        self.assertEqual(rec["player_count"], 9)
        self.assertEqual(len(rec["players"]), 9)
        self.assertTrue(all(p.get("role") for p in rec["players"]))
        self.assertEqual(rec["frames"][-1]["state"]["finished"], True)
        # 所有 API 响应里的事件都按顺序录进 frames，无重复无遗漏
        rec_ids = [ev["id"] for f in rec["frames"] for ev in f["events"]]
        self.assertEqual(rec_ids, event_ids)
        self.assertEqual(rec_ids, sorted(set(rec_ids)))
        self.assertEqual(rec["last_event_id"], max(event_ids))
        # 每条旁白/发言都在音频索引中
        spoken = [ev for f in rec["frames"] for ev in f["events"]
                  if ev["type"] in ("narrator", "speech") and ev.get("text")]
        self.assertTrue(spoken)
        for ev in spoken:
            meta = rec["audio"].get(str(ev["id"]))
            self.assertIsNotNone(meta, f"缺少音频索引 ev{ev['id']}")
            self.assertEqual(meta["text"], ev["text"])
            if ev["type"] == "narrator":
                self.assertEqual(meta["char"], "__narrator__")
            else:
                self.assertEqual(meta["char"], ev["char"])
        # frames 里的 state 是公开视图，不包含记录本体
        for f in rec["frames"]:
            self.assertNotIn("record", f["state"])
            self.assertIn("seats", f["state"])

        # 历史列表
        r = await self.client.get("/api/records?limit=10")
        self.assertEqual(r.status, 200)
        items = (await r.json())["records"]
        self.assertEqual(len(items), 1)
        it = items[0]
        self.assertEqual(it["sid"], sid)
        self.assertEqual(it["board"], rec["board"])
        self.assertEqual(it["player_count"], 9)
        self.assertEqual(it["winner"]["side"], rec["winner"]["side"])
        self.assertGreater(it["event_count"], 5)
        self.assertGreater(it["frame_count"], 2)
        self.assertFalse(it["vip_done"])  # 该测试未提交人类 VIP 票，vip 仍 voting
        self.assertEqual(it["human"]["char"], "linzhixia")
        self.assertEqual(it["ui"], "xr")

        # 详情接口与导出
        r = await self.client.get(f"/api/records/{sid}")
        self.assertEqual(r.status, 200)
        got = await r.json()
        self.assertEqual(got["sid"], sid)
        self.assertEqual(len(got["frames"]), len(rec["frames"]))
        self.assertIn("initial_state", got)
        r = await self.client.get(f"/api/records/{sid}/download")
        self.assertEqual(r.status, 200)
        self.assertIn("attachment", r.headers.get("Content-Disposition", ""))
        self.assertIn(f"werewolf-{sid}.json", r.headers.get("Content-Disposition", ""))
        exported = json.loads(await r.text())
        self.assertEqual(exported["sid"], sid)
        self.assertEqual(exported["event_count"], rec["event_count"])

        # 不存在 / 非法 sid
        r = await self.client.get("/api/records/abcdef1234567890")
        self.assertEqual(r.status, 404)
        r = await self.client.get("/api/records/../etc/passwd")
        self.assertIn(r.status, (404, 403))
        # TTS 关闭时回放音频接口 503
        r = await self.client.post(f"/api/records/{sid}/audio", json={"event": "1"})
        self.assertEqual(r.status, 503)

    async def test_02_record_audio_cache_and_resynth(self):
        """真实对局音频落盘后回放直接命中；没有实时缓存的事件回放时补合成并缓存。"""
        from aiohttp import web
        from aiohttp.test_utils import TestClient, TestServer

        calls = []

        async def speak(request):
            body = await request.json()
            calls.append(body)
            resp = web.StreamResponse(status=200, headers={"Content-Type": "audio/L16; rate=24000"})
            await resp.prepare(request)
            await resp.write(b"\x01\x00" * 2400)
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
        old = srv.SESSIONS_DIR
        srv.SESSIONS_DIR = Path(self.tmpdir.name)
        try:
            app2 = srv.build_app(llm_client=None, tts_enabled=True, face_enabled=False, audio_cache=True)
            async with TestClient(TestServer(app2)) as client2:
                r = await client2.post("/api/game/new", json={"avatar": "zhouyu"})
                data = await r.json()
                sid = data["sid"]
                ev = next(e for e in data["events"] if e["type"] == "narrator")
                # 实时播放：触发合成并落盘原声
                r = await client2.post(f"/api/game/{sid}/audio", json={"event": str(ev["id"])})
                self.assertEqual(r.status, 200)
                live_pcm = await r.read()
                self.assertEqual(len(live_pcm), 4800)
                cache_path = Path(self.tmpdir.name) / "records" / "audio" / sid / f"{ev['id']}.pcm"
                self.assertTrue(cache_path.is_file())
                self.assertEqual(cache_path.read_bytes(), live_pcm)

                n_before = len(calls)
                # 回放直接命中磁盘原声，不再调用 TTS
                r = await client2.post(f"/api/records/{sid}/audio", json={"event": str(ev["id"])})
                self.assertEqual(r.status, 200)
                self.assertTrue(r.headers["Content-Type"].startswith("audio/L16"))
                self.assertEqual(await r.read(), live_pcm)
                self.assertEqual(len(calls), n_before)

                # 删除缓存模拟“实时被跳过、没合成过”：回放补合成并写缓存
                cache_path.unlink()
                r = await client2.post(f"/api/records/{sid}/audio", json={"event": str(ev["id"])})
                self.assertEqual(r.status, 200)
                self.assertEqual(len(await r.read()), 4800)
                self.assertTrue(cache_path.is_file())
                n_after = len(calls)
                self.assertGreater(n_after, n_before)
                r = await client2.post(f"/api/records/{sid}/audio", json={"event": str(ev["id"])})
                self.assertEqual(r.status, 200)
                self.assertEqual(await r.read(), live_pcm)
                self.assertEqual(len(calls), n_after)  # 第二次命中缓存
                # 旧 stub 遗留的 1.2s 固定占位音（无 sidecar）：按语速校验判无效，丢弃并重新合成真实语音
                cache_path.write_bytes(b"\x11\x22" * 28800)
                cache_path.with_suffix(".json").unlink(missing_ok=True)
                r = await client2.post(f"/api/records/{sid}/audio", json={"event": str(ev["id"])})
                self.assertEqual(r.status, 200)
                self.assertEqual(await r.read(), live_pcm)
                self.assertGreater(len(calls), n_after)
                self.assertTrue(cache_path.with_suffix(".json").is_file())
                n_fixed = len(calls)
                # 新缓存带 sidecar（文本哈希+字节数）：即使 TTS 返回短测试音频也按 sidecar 命中
                r = await client2.post(f"/api/records/{sid}/audio", json={"event": str(ev["id"])})
                self.assertEqual(r.status, 200)
                self.assertEqual(await r.read(), live_pcm)
                self.assertEqual(len(calls), n_fixed)
                # sidecar 文本哈希不匹配（例如缓存被其他台词覆盖）：同样判定无效并重新合成
                meta_path = cache_path.with_suffix(".json")
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
                meta["text_sha1"] = "0" * 40
                meta_path.write_text(json.dumps(meta), encoding="utf-8")
                r = await client2.post(f"/api/records/{sid}/audio", json={"event": str(ev["id"])})
                self.assertEqual(r.status, 200)
                self.assertEqual(await r.read(), live_pcm)
                self.assertGreater(len(calls), n_fixed)
                # 回放补合成的单飞任务完成后释放内存条目，不随回放次数累积
                self.assertFalse([k for k in app2["audio_jobs"]._jobs if k.startswith("rec:")])

                # 参数校验
                r = await client2.post(f"/api/records/{sid}/audio", json={"event": "999999"})
                self.assertEqual(r.status, 404)
                r = await client2.post(f"/api/records/{sid}/audio", data=b"xx",
                                       headers={"Content-Type": "application/json"})
                self.assertEqual(r.status, 400)
                r = await client2.post("/api/records/abcdef1234567890/audio", json={"event": "1"})
                self.assertEqual(r.status, 404)
        finally:
            srv.TtsClient = orig_cls
            srv.SESSIONS_DIR = old
            await runner.cleanup()


if __name__ == "__main__":
    unittest.main()
