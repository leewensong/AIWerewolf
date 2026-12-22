# -*- coding: utf-8 -*-
"""本轮修复/新增逻辑的单元测试：
- 规则：开枪前先判胜负（最后一个神/狼出局时立即结束，猎人/狼王不再开枪）
- AI 引擎选择：engine_specs / DeepSeek reasoning_effort / 会话绑定 engine
"""

from __future__ import annotations

import unittest

from helpers import STD_ROLES, ScriptedAI, drive, make_game, submit
from test_boards_review import WOLFKING_ROLES, drive_to_need

from engine import llm as llm_mod
from engine.game import Game


class TestWinBeforeShot(unittest.TestCase):
    def test_last_god_hunter_killed_at_night(self):
        ai = ScriptedAI()
        ai.wolf_target = 4                                  # 第1夜刀预言家(4)
        ai.votes = {s: 5 for s in range(1, 10) if s != 9}   # 第1天放逐女巫(5)
        ai.hunter = {"target": 1, "words": "我是猎人，带走 1 号。"}
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        g.advance()
        drive_to_need(g, "vote", round_no=1)
        ai.wolf_target = 6                                  # 第2夜刀最后一个神——猎人(6)
        submit(g, {"target": 5})                            # 放逐女巫 → 进入第2夜
        # 提交后服务端一路推进到下一个人类操作点：第2夜猎人出局即应直接终局
        self.assertTrue(g.s["finished"])
        self.assertEqual(g.s["winner"]["side"], "wolf")
        self.assertIn("屠神", g.s["winner"]["reason"])
        self.assertIsNone(g.s["need"])
        self.assertIsNone(g.s["hunter_shot"])
        self.assertEqual(g.s["hunter_shots"], [])
        self.assertTrue(g.player(1)["alive"])               # 猎人没有机会开枪带走 1 号
        self.assertFalse(any(ev["type"] == "hunter_shot" for ev in g.events))

    def test_last_god_hunter_banished_ends_immediately(self):
        """第2天：只剩猎人一个神，被投票放逐 → 狼人屠神立即结束，不开枪。"""
        ai = ScriptedAI()
        ai.wolf_target = 5                                  # 第1夜刀女巫(5)
        ai.votes = {s: 4 for s in range(1, 10) if s != 9}   # 第1天放逐预言家(4)
        ai.hunter = {"target": 1, "words": "我是猎人，带走 1 号。"}
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        g.advance()
        drive_to_need(g, "vote", round_no=1)
        ai.wolf_target = 7                                  # 第2夜刀平民(7)
        submit(g, {"target": 4})                            # 放逐预言家 → 第2夜刀 7 号 → 第2天发言
        self.assertEqual(g.alive_seats(), [1, 2, 3, 6, 8, 9])
        ai.votes = {s: 6 for s in range(1, 10) if s not in (6, 7, 9)}
        drive_to_need(g, "vote", round_no=2)
        submit(g, {"target": 6})                            # 放逐猎人（最后一个神）
        self.assertTrue(g.s["finished"])
        self.assertEqual(g.s["winner"]["side"], "wolf")
        self.assertIsNone(g.s["hunter_shot"])
        self.assertEqual(g.s["hunter_shots"], [])
        self.assertTrue(g.player(1)["alive"])
        self.assertFalse(any(ev["type"] == "hunter_shot" for ev in g.events))

    def test_hunter_still_shoots_when_gods_remain(self):
        """对照：还有别的神在场时，猎人夜里被刀照常开枪。"""
        ai = ScriptedAI()
        ai.wolf_target = 6                                  # 第1夜刀猎人(6)，预言家/女巫都活着
        ai.hunter = {"target": 1, "words": "我是猎人，带走 1 号。"}
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        g.advance()
        drive(g, until=lambda x: len(x.s["hunter_shots"]) >= 1 or x.s["finished"], max_steps=80)
        self.assertEqual(len(g.s["hunter_shots"]), 1)
        self.assertFalse(g.player(1)["alive"])
        self.assertEqual(g.player(1)["death"]["causes"], ["hunter"])

    def test_wolfking_last_wolf_banished_no_shot(self):
        """12 人狼王守卫局：狼队友全出局后，狼王被放逐 → 好人胜利立即结束，狼王不能开枪。"""
        ai = ScriptedAI()
        ai.hunter = {"target": 5, "words": "我是狼王，带走 5 号。"}
        g = make_game(WOLFKING_ROLES, human_seat=12, ai=ai)
        for s in (1, 2, 3):
            p = g.player(s)
            p["alive"] = False
            p["death"] = {"round": 1, "phase": "day", "causes": ["vote"]}
        g.s["day_state"] = {"banished": None}
        g._banish(4)
        self.assertTrue(g.s["finished"])
        self.assertEqual(g.s["winner"]["side"], "good")
        self.assertIsNone(g.s["hunter_shot"])
        self.assertEqual(g.s["hunter_shots"], [])
        self.assertTrue(g.player(5)["alive"])


class TestLLMEngines(unittest.TestCase):
    def test_engine_specs(self):
        specs = llm_mod.engine_specs()
        self.assertEqual([s["id"] for s in specs], ["qwen", "deepseek"])
        self.assertEqual(llm_mod.DEFAULT_ENGINE, "deepseek")
        ds = llm_mod.get_engine("deepseek")
        self.assertEqual(ds["reasoning_effort"], "medium")    # 缺省开 thinking，思考强度「中」
        self.assertEqual(ds["model"], "deepseek-v4.1-flash:1214-cloud")
        self.assertIn("Medium", ds["desc"])
        self.assertGreaterEqual(ds["timeout"], 60)
        self.assertIsNone(llm_mod.get_engine("nope"))

    def test_complete_retries_once_on_502(self):
        """云端偶发 502：complete 应等待后重试一次；两次都失败才抛 LLMError。"""
        import io
        import json
        import urllib.error
        from unittest import mock

        c = llm_mod.LLMClient.for_engine("deepseek")
        good = json.dumps({"choices": [{"message": {"content": "好的"}, "finish_reason": "stop"}]}).encode()
        calls = {"n": 0}

        def fake_urlopen(req, timeout=None):
            calls["n"] += 1
            if calls["n"] == 1:
                raise urllib.error.HTTPError(req.full_url, 502, "Bad Gateway", {}, None)
            return io.BytesIO(good)

        with mock.patch.object(llm_mod.urllib.request, "urlopen", side_effect=fake_urlopen), \
                mock.patch.object(llm_mod.time, "sleep") as sl:
            out = c.complete([{"role": "user", "content": "hi"}], temperature=0.1, max_tokens=10)
        self.assertEqual(out, "好的")
        self.assertEqual(calls["n"], 2)
        self.assertTrue(sl.called)

        def always_502(req, timeout=None):
            raise urllib.error.HTTPError(req.full_url, 502, "Bad Gateway", {}, None)

        with mock.patch.object(llm_mod.urllib.request, "urlopen", side_effect=always_502), \
                mock.patch.object(llm_mod.time, "sleep"):
            with self.assertRaises(llm_mod.LLMError):
                c.complete([{"role": "user", "content": "hi"}], temperature=0.1, max_tokens=10)

    def test_deepseek_payload_thinking_default_medium(self):
        c = llm_mod.LLMClient.for_engine("deepseek")
        p = c._payload([{"role": "user", "content": "hi"}], 0.8, 100)
        self.assertEqual(p["reasoning_effort"], "medium")
        self.assertEqual(p["model"], c.model)
        self.assertIn("1214", p["model"])
        # 开 thinking 时要在正文预算上追加思考预算，否则思考吃光 token 正文为空
        self.assertEqual(p["max_tokens"], 100 + llm_mod.THINKING_EXTRA_TOKENS["medium"])
        q = llm_mod.LLMClient.for_engine("qwen")
        self.assertNotIn("reasoning_effort", q._payload([], 0.8, 100))
        self.assertEqual(q._payload([], 0.8, 100)["max_tokens"], 100)

    def test_deepseek_reasoning_env_override(self):
        import os
        from unittest import mock
        with mock.patch.dict(os.environ, {"WEREWOLF_DEEPSEEK_REASONING": "none"}):
            ds = llm_mod.get_engine("deepseek")
            self.assertEqual(ds["reasoning_effort"], "none")
        with mock.patch.dict(os.environ, {"WEREWOLF_DEEPSEEK_REASONING": "high"}):
            ds = llm_mod.get_engine("deepseek")
            self.assertEqual(ds["reasoning_effort"], "high")
            p = llm_mod.LLMClient.for_engine("deepseek")._payload([], 0.8, 100)
            self.assertEqual(p["max_tokens"], 100 + llm_mod.THINKING_EXTRA_TOKENS["high"])

    def test_game_binds_engine(self):
        g = Game.new("eng1", "linzhixia", seed=3, engine="deepseek")
        self.assertEqual(g.view()["engine"], "deepseek")
        self.assertEqual(Game.restore(g.snapshot()).view()["engine"], "deepseek")
        g2 = Game.new("eng2", "linzhixia", seed=3)
        self.assertEqual(g2.view()["engine"], "deepseek")     # 缺省引擎 = DeepSeek 1214
        g3 = Game.new("eng3", "linzhixia", seed=3, engine="qwen")
        self.assertEqual(g3.view()["engine"], "qwen")


if __name__ == "__main__":
    unittest.main()