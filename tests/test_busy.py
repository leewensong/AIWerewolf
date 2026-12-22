# -*- coding: utf-8 -*-
"""「动作在途」期间的并发行为测试（修复：玩家提前发言 / 刷新页面导致服务卡死）。

背景：人类提交动作后，后端要同步跑完 AI 推演（数秒~数十秒，DeepSeek thinking=max 更久）。
在这段窗口里若玩家刷新页面或重复点击：
  - 旧逻辑：/state 里 need=None → 前端误以为要推进 → 发 /advance → 在锁上排队几十秒~几分钟；
    反复刷新还会叠加多个排队请求，表现为“服务卡死”。
  - 现在：/state 带 busy=True，前端进入轮询；/advance 不排队直接返回 busy=True；
    /action 立即返回 409 + code=busy；动作完成后 busy=False。

运行：
  cd tests && /Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python -m unittest test_busy -v
"""

from __future__ import annotations

import asyncio
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from aiohttp.test_utils import AioHTTPTestCase

import server as srv
from test_api import make_action


class BusyConcurrencyTest(AioHTTPTestCase):
    async def get_application(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.old_sessions = srv.SESSIONS_DIR
        srv.SESSIONS_DIR = Path(self.tmpdir.name)
        return srv.build_app(llm_client=None, tts_enabled=False, face_enabled=False)

    async def tearDownAsync(self):
        await super().tearDownAsync()
        srv.SESSIONS_DIR = self.old_sessions
        self.tmpdir.cleanup()

    async def _new_game_until_human_need(self):
        """开一局，并推进到出现人类操作（need 非空）。"""
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia"})
        self.assertEqual(r.status, 200)
        cur = await r.json()
        sid = cur["sid"]
        for _ in range(60):
            if cur.get("need"):
                return sid, cur
            r = await self.client.post(f"/api/game/{sid}/advance", json={})
            self.assertEqual(r.status, 200)
            cur = await r.json()
        self.fail("未能推进到人类操作")

    async def test_busy_flag_during_inflight_action(self):
        sid, cur = await self._new_game_until_human_need()
        store = self.app["store"]
        game = store.games[sid]
        self.assertFalse(store.is_busy(sid))
        r = await self.client.get(f"/api/game/{sid}/state")
        self.assertFalse((await r.json())["busy"])

        # 用“闸门”把 game.submit 卡住，模拟 AI 思考中的长请求
        orig_submit = game.submit
        gate = threading.Event()
        started = threading.Event()

        def slow_submit(action, budget=None):
            started.set()
            gate.wait(10.0)
            return orig_submit(action, budget)

        game.submit = slow_submit
        need = cur["need"]
        body = {"version": cur["state"]["version"], **make_action(need, 0)}
        act_task = asyncio.create_task(self.client.post(f"/api/game/{sid}/action", json=body))
        for _ in range(200):
            if started.is_set():
                break
            await asyncio.sleep(0.01)
        self.assertTrue(started.is_set(), "动作应已进入后端处理")
        self.assertTrue(store.is_busy(sid))

        # 1) /state 在动作在途期间：立刻返回且 busy=True（前端据此进入轮询）
        t0 = time.time()
        r = await self.client.get(f"/api/game/{sid}/state")
        self.assertLess(time.time() - t0, 1.0)
        st = await r.json()
        self.assertEqual(r.status, 200)
        self.assertTrue(st["busy"])
        self.assertIn("state", st)
        self.assertIn("need", st)

        # 2) /advance 不排队等锁：立刻返回 busy=True、无事件
        t0 = time.time()
        r = await self.client.post(f"/api/game/{sid}/advance", json={})
        self.assertLess(time.time() - t0, 1.0, "/advance 在 busy 期间不应阻塞排队")
        self.assertEqual(r.status, 200)
        adv = await r.json()
        self.assertTrue(adv["busy"])
        self.assertEqual(adv["events"], [])

        # 3) /action 在 busy 期间：立刻 409 + code=busy（重复点击 / 提前抢发都不会叠加请求）
        t0 = time.time()
        r = await self.client.post(f"/api/game/{sid}/action", json=body)
        self.assertLess(time.time() - t0, 1.0)
        self.assertEqual(r.status, 409)
        err = await r.json()
        self.assertEqual(err["code"], "busy")
        self.assertTrue(err["busy"])
        self.assertIn("error", err)

        # 4) 放行闸门：原动作照常完成，响应 busy=False，并带切片协议标记
        gate.set()
        r = await asyncio.wait_for(act_task, timeout=15)
        self.assertEqual(r.status, 200)
        done = await r.json()
        self.assertFalse(done["busy"])
        self.assertIn("events", done)
        self.assertIn("state", done)
        self.assertIn("more", done)
        self.assertTrue(done["more"], "人类动作只立即返回本动作结果，AI 推演应由后续 /advance 分片拉取")
        # 5) busy 已清除；/state 带 ev_seq（供 ?since= 增量补发）
        self.assertFalse(store.is_busy(sid))
        r = await self.client.get(f"/api/game/{sid}/state")
        st = await r.json()
        self.assertFalse(st["busy"])
        self.assertIn("ev_seq", st)

    async def test_conflict_still_reports_state_when_idle(self):
        """非 busy 的普通冲突（过期 version）仍返回 409 conflict + 最新 state + busy=False。"""
        sid, cur = await self._new_game_until_human_need()
        need = cur["need"]
        r = await self.client.post(f"/api/game/{sid}/action",
                                   json={"version": -1, **make_action(need, 0)})
        self.assertEqual(r.status, 409)
        body = await r.json()
        self.assertEqual(body["code"], "conflict")
        self.assertFalse(body["busy"])
        self.assertIn("state", body)


if __name__ == "__main__":
    unittest.main()