# -*- coding: utf-8 -*-
"""第14轮：玩家当狼时先指刀、AI 狼队友再发表意见。

覆盖：
  - 玩家指刀是第一步（AI 不抢跑）；AI 队友收到 nominee 并按顺序表态，能读到指刀与前面队友的密聊
  - 队友一致同意 → 直接按指刀结算；有分歧 → 人类最终确认（默认预选人类指刀目标）
  - 单狼（只剩人类一只狼）保持一步选择；纯 AI 狼队流程不变（不传 nominee）
  - 切片预算：submit 指刀不调 LLM；advance(1) 一批收完队友意见
  - 恢复存档（指刀后/AI 意见后/旧版存档兼容）
  - LocalAI.wolf_chat 的 prompt 包含指刀信息；LLM 同意/反对/非法输出兜底

运行：
  cd tests && /Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python -m unittest test_wolf_nominate -v
"""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from engine.ai import LocalAI
from engine.game import Game
from helpers import STD_ROLES, ScriptedAI, make_game, submit
from test_slice import _count_ai_calls


class RecordingAI(ScriptedAI):
    """记录每次 wolf_chat 的座位、nominee 以及当时的 ctx（含 wolf_log）。"""

    def __init__(self):
        super().__init__()
        self.calls = []
        self.ctx_logs = []

    def wolf_chat(self, ctx, candidates, nominee=None):
        self.calls.append((ctx["me"]["seat"], nominee))
        self.ctx_logs.append({
            "seat": ctx["me"]["seat"],
            "wolf_log": list(ctx.get("wolf_log") or []),
        })
        return super().wolf_chat(ctx, candidates, nominee=nominee)


class FakeLLM:
    def __init__(self, responses):
        self.responses = list(responses)
        self.messages = []

    def complete(self, messages, **kwargs):
        self.messages.append(messages)
        return self.responses.pop(0) if self.responses else ""


class WolfNominateEngineTest(unittest.TestCase):
    def test_ai_teammates_receive_nominee_in_order_and_see_chat(self):
        ai = RecordingAI()
        ai.wolf_target = 4      # 与玩家指刀一致
        ai.witch = {5: {"save": False}}
        g = make_game(STD_ROLES, human_seat=1, ai=ai)
        res = g.advance()
        self.assertEqual(g.s["need"]["step"], "nominate")
        self.assertEqual(ai.calls, [])        # 玩家没指刀前 AI 不调用
        self.assertEqual([e for e in res["events"] if e.get("kind") == "wolf_chat"], [])
        res = submit(g, {"target": 4})
        self.assertEqual(ai.calls, [(2, 4), (3, 4)])
        # 第二只 AI 狼的 ctx 里已经能看到人类指刀与第一位队友的密聊
        log2 = "\n".join(ai.ctx_logs[1]["wolf_log"])
        self.assertIn("1号", log2)
        self.assertIn("指刀", log2)
        self.assertIn("2号", log2)
        self.assertIn("我同意刀 4 号", log2)
        chatters = [e for e in res["events"] if e.get("kind") == "wolf_chat"]
        self.assertEqual([e["seat"] for e in chatters], [2, 3])

    def test_ai_only_wolves_unchanged_no_nominee(self):
        ai = RecordingAI()
        ai.wolf_target = 4
        ai.witch = {5: {"save": False}}
        g = make_game(STD_ROLES, human_seat=9, ai=ai)   # 人类平民，纯 AI 狼队
        g.advance()
        self.assertEqual([s for s, _ in ai.calls], [1, 2, 3])
        self.assertTrue(all(n is None for _, n in ai.calls))
        self.assertIsNone(g.s["nights"][0]["wolf_nominee"])
        self.assertEqual(g.s["nights"][0]["wolf_target"], 4)
        self.assertEqual(len(g.s["nights"][0]["wolf_votes"]), 3)

    def test_slice_budget_nominate_then_respond(self):
        ai = ScriptedAI()
        ai.wolf_target = 4
        ai.witch = {5: {"save": False}}
        g = make_game(STD_ROLES, human_seat=1, ai=ai)
        cnt = _count_ai_calls(g.ai)
        res = g.advance(0)      # 第一片只推进夜晚开场（night_start → night_wolf）
        self.assertEqual(cnt["n"], 0)
        self.assertTrue(res["more"])
        res = g.advance(0)      # 第二片给出「请先指刀」的 need，同样不调 LLM
        self.assertEqual(g.s["need"]["step"], "nominate")
        self.assertEqual(cnt["n"], 0)
        self.assertFalse(res["more"])
        # 提交指刀（budget=0）：只记录，不调 LLM
        res = g.submit({"target": 4, "version": g.s["version"]}, 0)
        self.assertIsNone(res["need"])
        self.assertEqual(cnt["n"], 0)
        self.assertTrue(res["more"])
        # 下一片：一次 AI 批次收完 2 个队友意见（一致同意）→ 直接按指刀进入下一阶段
        res = g.advance(1)
        self.assertEqual(cnt["n"], 2)
        self.assertEqual(g.s["night_state"]["wolf_target"], 4)
        self.assertTrue(any(e.get("kind") == "wolf_chat" for e in res["events"]))
        self.assertTrue(res["more"])

    def test_slice_budget_disagree_returns_final_need(self):
        ai = ScriptedAI()
        ai.wolf_target = 5      # 队友反对，想刀 5 号
        ai.witch = {5: {"save": False}}
        g = make_game(STD_ROLES, human_seat=1, ai=ai)
        cnt = _count_ai_calls(g.ai)
        g.advance()
        self.assertEqual(g.s["need"]["step"], "nominate")
        g.submit({"target": 4, "version": g.s["version"]}, 0)
        res = g.advance(1)
        self.assertEqual(cnt["n"], 2)
        self.assertFalse(res["more"])
        need = g.s["need"]
        self.assertEqual((need["step"], need["nominee"], need["suggestions"]),
                         ("final", 4, {2: 5, 3: 5}))
        self.assertIsNone(g.s["night_state"]["wolf_target"])
        # 最终确认（budget=0）：不调 LLM，按玩家最终选择落刀
        res = g.submit({"target": 4, "version": g.s["version"]}, 0)
        self.assertEqual(cnt["n"], 2)
        self.assertEqual(g.s["night_state"]["wolf_target"], 4)
        self.assertIsNone(res["need"])
        self.assertTrue(res["more"])

    def test_restore_after_nominate_before_ai_respond(self):
        ai = ScriptedAI()
        ai.wolf_target = 4
        g = make_game(STD_ROLES, human_seat=1, ai=ai)
        g.advance()
        g.submit({"target": 4, "version": g.s["version"]}, 0)
        saved = json.loads(json.dumps(g.snapshot()))
        self.assertIsNone(saved["need"])
        self.assertEqual(saved["night_state"]["wolf_nominee"], 4)
        g2 = Game.restore(saved, llm=None)
        self.assertEqual(g2.s["stage"], "night_wolf")
        res = g2.advance()
        self.assertEqual([e["seat"] for e in res["events"] if e.get("kind") == "wolf_chat"], [2, 3])
        self.assertEqual(g2.s["nights"][0]["wolf_target"], 4)
        self.assertEqual(sum("指刀" in line for line in g2.s["wolf_log"]), 1)   # 恢复后不重复记录指刀

    def test_restore_at_nominate_need(self):
        ai = ScriptedAI()
        ai.wolf_target = 4
        ai.witch = {5: {"save": False}}
        g = make_game(STD_ROLES, human_seat=1, ai=ai)
        g.advance()
        saved = json.loads(json.dumps(g.snapshot()))
        g2 = Game.restore(saved, llm=None)
        self.assertEqual(g2.s["need"]["step"], "nominate")
        res = submit(g2, {"target": 4})
        self.assertEqual(g2.s["nights"][0]["wolf_target"], 4)
        self.assertTrue(any(e.get("kind") == "wolf_chat" for e in res["events"]))

    def test_legacy_save_need_without_step_still_works(self):
        """旧版存档：夜晚 need 没有 step 字段、night_state 没有新字段 → 提交后仍按最终目标结算。"""
        ai = ScriptedAI()
        ai.wolf_target = 4
        ai.witch = {5: {"save": False}}
        g = make_game(STD_ROLES, human_seat=1, ai=ai)
        g.advance()
        saved = json.loads(json.dumps(g.snapshot()))
        saved["night_state"].pop("wolf_nominee", None)
        saved["night_state"].pop("wolf_responded", None)
        need = saved["need"]
        need.pop("step", None)
        need["suggestions"] = {2: 4, 3: 4}
        saved["night_state"]["wolf_votes"] = {2: 4, 3: 4}
        g2 = Game.restore(saved, llm=None)
        submit(g2, {"target": 4})
        self.assertEqual(g2.s["nights"][0]["wolf_target"], 4)
        self.assertEqual(g2.s["nights"][0]["wolf_votes"], [{"from": 2, "to": 4}, {"from": 3, "to": 4}])

    def test_legacy_save_mid_night_without_need_shows_nominate(self):
        ai = ScriptedAI()
        ai.wolf_target = 4
        g = make_game(STD_ROLES, human_seat=1, ai=ai)
        g.advance()
        saved = json.loads(json.dumps(g.snapshot()))
        saved["need"] = None
        saved["night_state"].pop("wolf_nominee", None)
        saved["night_state"].pop("wolf_responded", None)
        g2 = Game.restore(saved, llm=None)
        g2.advance(0)
        self.assertEqual(g2.s["need"]["step"], "nominate")


class WolfChatPromptTest(unittest.TestCase):
    def _night_ctx(self):
        g = make_game(STD_ROLES, human_seat=1, ai=ScriptedAI())
        g.advance()
        return g.ai_ctx(2), list(g.s["need"]["candidates"])

    def test_prompt_includes_nominee_and_accepts_agreement(self):
        ctx, cands = self._night_ctx()
        llm = FakeLLM(['{"target": 4, "line": "同意刀4号，先处理预言家。"}'])
        ai = LocalAI(llm=llm)
        res = ai.wolf_chat(ctx, cands, nominee=4)
        self.assertEqual(res, {"target": 4, "line": "同意刀4号，先处理预言家。"})
        user_msg = llm.messages[0][1]["content"]
        self.assertIn("指刀", user_msg)
        self.assertIn("4号", user_msg)
        self.assertIn("表态", user_msg)

    def test_prompt_allows_alternative_target(self):
        ctx, cands = self._night_ctx()
        llm = FakeLLM(['{"target": 5, "line": "我觉得5号女巫更该先刀。"}'])
        ai = LocalAI(llm=llm)
        res = ai.wolf_chat(ctx, cands, nominee=4)
        self.assertEqual(res["target"], 5)

    def test_invalid_llm_output_falls_back_to_nominee(self):
        ctx, cands = self._night_ctx()
        for raw in ("", "不是 JSON", '{"target": 99, "line": ""}'):
            llm = FakeLLM([raw])
            ai = LocalAI(llm=llm)
            res = ai.wolf_chat(ctx, cands, nominee=4)
            self.assertEqual(res["target"], 4)
            self.assertTrue(res["line"])
            self.assertIn("4", res["line"])

    def test_without_nominee_keeps_original_prompt(self):
        ctx, cands = self._night_ctx()
        llm = FakeLLM(['{"target": 4, "line": "建议刀4号。"}'])
        ai = LocalAI(llm=llm)
        ai.wolf_chat(ctx, cands)
        user_msg = llm.messages[0][1]["content"]
        self.assertNotIn("刚刚指刀", user_msg)
        self.assertIn("建议袭击谁", user_msg)


if __name__ == "__main__":
    unittest.main()
