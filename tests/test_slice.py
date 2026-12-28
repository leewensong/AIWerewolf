# -*- coding: utf-8 -*-
"""切片推进协议（快发慢推）测试。

背景：老实现把「人类动作 + 之后所有 AI 推演」塞进同一个 HTTP 请求（DeepSeek thinking=max
每步 10~25 s；人类出局后更是把整局推演都跑完，>4 分钟，还会撞代理 180 s 超时）→ 玩家看到
「正在发送你的发言…」卡很久。现在改为切片协议：
  - /api/game/new、/api/game/{sid}/action 用 advance/submit(budget=0)：只做本动作、立即返回，带 more=True；
  - /api/game/{sid}/advance 用 advance(budget=1)：每次最多 1 批 LLM（一次 AI 发言 / 一次夜间行动 / 一波 ≤4 张票）；
  - /api/game/{sid}/state 带 ev_seq，并支持 ?since=N 增量补发事件（轮询 / 刷新不丢事件）。

运行：
  cd tests && /Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python -m unittest test_slice -v
"""

from __future__ import annotations

import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from aiohttp.test_utils import AioHTTPTestCase

import server as srv
from engine.ai import LocalAI
from engine.game import Game
from helpers import auto_action


def _count_ai_calls(ai) -> dict:
    """包一层计数：统计 AI 被调用次数（= 切片消耗的 LLM 批次里的一发）。"""
    cnt = {"n": 0}
    for name in ("wolf_chat", "decide_guard", "decide_witch", "decide_seer_check",
                 "choose_hunter", "speak", "decide_vote"):
        orig = getattr(ai, name)

        def wrap(*a, _orig=orig, **k):
            cnt["n"] += 1
            return _orig(*a, **k)

        setattr(ai, name, wrap)
    return cnt


class SliceEngineTest(unittest.TestCase):
    def test_sliced_full_game_and_budget(self):
        for seed in (11, 23, 37):
            g = Game.new(f"slice{seed}", "linzhixia", seed=seed, ai=LocalAI(llm=None))
            cnt = _count_ai_calls(g.ai)
            res = g.advance(0)
            self.assertEqual(cnt["n"], 0, "budget=0 不应调 LLM")
            self.assertTrue(res["more"])
            self.assertIsNone(res["need"])
            self.assertTrue(any(e["type"] == "narrator" for e in res["events"]))

            slices = 0
            max_calls = 0
            while not g.s["finished"]:
                slices += 1
                self.assertLess(slices, 600, "切片数异常")
                if g.s["need"]:
                    act = auto_action(g)
                    act["version"] = g.s["version"]
                    before = cnt["n"]
                    res = g.submit(act, 0)
                    self.assertEqual(cnt["n"] - before, 0, "submit(budget=0) 不应调 LLM")
                else:
                    before = cnt["n"]
                    res = g.advance(1)
                    used = cnt["n"] - before
                    max_calls = max(max_calls, used)
                    self.assertLessEqual(used, Game.VOTE_WAVE, "单切片最多一波投票（≤4 次 AI 调用）")
                if g.s["finished"] or g.s["need"]:
                    self.assertFalse(res["more"])
                else:
                    self.assertTrue(res["more"])
            self.assertTrue(g.s["finished"])
            self.assertGreater(slices, 10)
            self.assertGreater(max_calls, 0)
            # events_log 保序且与 events_seq 对齐（供 /state?since 增量补发）
            ids = [e["id"] for e in g.events_log]
            self.assertEqual(ids, sorted(set(ids)))
            self.assertEqual(ids[-1], g.s["events_seq"])
            self.assertLessEqual(len(g.events_log), Game.EVENT_LOG_MAX)

    def test_vote_wave_slicing(self):
        """投票切片：8 个 AI 投票要分 2 片（每片 ≤4 并发），而不是一片里全收。"""
        from helpers import ScriptedAI, make_game
        roles = ["wolf", "wolf", "wolf", "seer", "witch", "hunter", "villager", "villager", "villager"]
        g = make_game(roles, human_seat=9, human_role="villager", ai=ScriptedAI())
        cnt = _count_ai_calls(g.ai)
        # 直接推进到人类投票的 need
        guard = 0
        while not (g.s["need"] and g.s["need"]["type"] == "vote"):
            guard += 1
            self.assertLess(guard, 80)
            if g.s["need"]:
                act = auto_action(g)
                act["version"] = g.s["version"]
                g.submit(act, 0)
            else:
                g.advance(1)
        # 人类投票：budget=0 只记录这一票，不触发 AI 收票
        before = cnt["n"]
        cand = g.s["need"]["candidates"][0]
        n_voters = len(g.alive_seats()) - 1  # 除人类外的存活玩家（9p 无白痴）
        res = g.submit({"target": cand, "version": g.s["version"]}, 0)
        self.assertEqual(cnt["n"] - before, 0)
        self.assertTrue(res["more"])
        # 第一片：一波 min(4, 存活 AI 数) 票
        before = cnt["n"]
        res = g.advance(1)
        used1 = cnt["n"] - before
        self.assertEqual(used1, min(4, n_voters), "投票应按 VOTE_WAVE=4 分波收集")
        self.assertTrue(res["more"])
        # 第二片：收完剩下的票并出结果
        before = cnt["n"]
        res = g.advance(1)
        used2 = cnt["n"] - before
        self.assertEqual(used1 + used2, n_voters)
        self.assertTrue(any(e["type"] == "vote" for e in res["events"]))


class SliceApiTest(AioHTTPTestCase):
    async def get_application(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.old_sessions = srv.SESSIONS_DIR
        srv.SESSIONS_DIR = Path(self.tmpdir.name)
        return srv.build_app(llm_client=None, tts_enabled=False, face_enabled=False)

    async def tearDownAsync(self):
        await super().tearDownAsync()
        srv.SESSIONS_DIR = self.old_sessions
        self.tmpdir.cleanup()

    async def test_new_returns_immediately_with_more(self):
        t0 = time.time()
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia"})
        self.assertEqual(r.status, 200)
        self.assertLess(time.time() - t0, 2.0, "开局请求应立即返回（只生成第 1 夜旁白）")
        data = await r.json()
        self.assertTrue(data["more"])
        self.assertIsNone(data["need"])
        self.assertEqual([e["type"] for e in data["events"]], ["narrator"])
        self.assertFalse(data["busy"])

    async def test_state_since_returns_incremental_events(self):
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia"})
        data = await r.json()
        sid = data["sid"]
        last_id = data["events"][-1]["id"]
        # 不带 since：events 恒为空，带 ev_seq / busy
        r = await self.client.get(f"/api/game/{sid}/state")
        st = await r.json()
        self.assertEqual(st["events"], [])
        self.assertEqual(st["ev_seq"], last_id)
        self.assertFalse(st["busy"])
        # 推进到出现事件为止（夜晚 AI 行动阶段可能连续几片都没有公开事件），收集新事件；
        # 若人类抽到夜间角色（狼/预言家/女巫）会先停在人类 need：自动提交合法动作后继续（避免随机角色导致偶发失败）
        from test_api import make_action
        seen = []
        cur = data
        for _ in range(60):
            if cur.get("need"):
                body = {"version": cur["state"]["version"], **make_action(cur["need"], 0)}
                r = await self.client.post(f"/api/game/{sid}/action", json=body)
                self.assertEqual(r.status, 200)
                d = await r.json()
                seen += [e["id"] for e in d["events"]]
                cur = d
                if seen:
                    break
                continue
            r = await self.client.post(f"/api/game/{sid}/advance", json={})
            self.assertEqual(r.status, 200)
            d = await r.json()
            self.assertIn("more", d)
            seen += [e["id"] for e in d["events"]]
            cur = d
            if seen:
                break
        self.assertTrue(seen)
        self.assertEqual(seen, sorted(set(seen)))
        # ?since=<last_id>：只补发之后的事件
        r = await self.client.get(f"/api/game/{sid}/state?since={last_id}")
        st = await r.json()
        self.assertEqual([e["id"] for e in st["events"]], seen)
        # ?since=<最新>：没有新事件
        r = await self.client.get(f"/api/game/{sid}/state?since={seen[-1]}")
        st = await r.json()
        self.assertEqual(st["events"], [])
        # 非法 since 不报错（按 0 处理 → 全部内存事件）
        r = await self.client.get(f"/api/game/{sid}/state?since=abc")
        self.assertEqual(r.status, 200)
        st = await r.json()
        self.assertEqual([e["id"] for e in st["events"]][-1], seen[-1])

    async def test_advance_until_human_need_then_action_more(self):
        r = await self.client.post("/api/game/new", json={"avatar": "linzhixia"})
        cur = await r.json()
        sid = cur["sid"]
        slices = 0
        while not cur["need"] and not cur["state"]["finished"]:
            slices += 1
            self.assertLess(slices, 80)
            self.assertTrue(cur["more"])
            r = await self.client.post(f"/api/game/{sid}/advance", json={})
            self.assertEqual(r.status, 200)
            cur = await r.json()
        self.assertLess(slices, 80)
        if cur["state"]["finished"]:
            self.skipTest("stub 对局开局即结束（极端随机）")
        self.assertFalse(cur["more"])
        need = cur["need"]
        # 构造一个合法动作
        from test_api import make_action
        body = {"version": cur["state"]["version"], **make_action(need, 0)}
        t0 = time.time()
        r = await self.client.post(f"/api/game/{sid}/action", json=body)
        self.assertEqual(r.status, 200)
        self.assertLess(time.time() - t0, 2.0, "/action 应立即返回（只含本动作结果）")
        d = await r.json()
        self.assertIn("more", d)
        if not d["state"]["finished"] and not d["need"]:
            self.assertTrue(d["more"])
        # 之后继续切片推进：每次 ≤1 片，直到再出现 need / 结束
        cur = d
        for _ in range(80):
            if cur["need"] or cur["state"]["finished"]:
                break
            r = await self.client.post(f"/api/game/{sid}/advance", json={})
            self.assertEqual(r.status, 200)
            cur = await r.json()
        self.assertTrue(cur["need"] or cur["state"]["finished"])


if __name__ == "__main__":
    unittest.main()