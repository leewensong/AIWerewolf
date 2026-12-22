# -*- coding: utf-8 -*-
"""赛后「本局 VIP」评选单元测试（第 5 轮需求 ①）。

规则：每局结束之后全体玩家（人类 + 全部 AI）再投一次票，选出这一局玩得最好的一名玩家，
票数最多者为本局 VIP；最高票并列时并列者同为 VIP。
"""

from __future__ import annotations

import unittest

from helpers import STD_ROLES, ScriptedAI, auto_play, make_game
from test_boards_review import WOLFKING_ROLES

from engine.ai import LocalAI
from engine.game import ConflictError, Game, GameError


def _finished_game(roles=None, human_seat=9, vip_votes=None):
    ai = ScriptedAI()
    ai.vip_votes = dict(vip_votes or {})
    g = make_game(roles or STD_ROLES, human_seat=human_seat, ai=ai)
    auto_play(g)
    assert g.s["finished"], "测试前提：对局应已结束"
    return g, ai


class _FakeLLM:
    def __init__(self, reply):
        self.reply = reply
        self.calls = []

    def complete(self, messages, temperature=0.8, max_tokens=300):
        self.calls.append(messages)
        return self.reply


class TestVipVote(unittest.TestCase):
    def test_not_available_before_finish(self):
        ai = ScriptedAI()
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        g.advance()
        self.assertFalse(g.s["finished"])
        self.assertIsNone(g.view()["vip"])
        with self.assertRaises(GameError):
            g.vip_vote(1)

    def test_voting_state_after_finish(self):
        g, _ = _finished_game()
        self.assertEqual(g.s["vip"]["status"], "voting")
        v = g.view()["vip"]
        self.assertEqual(v["status"], "voting")
        cand_seats = [c["seat"] for c in v["candidates"]]
        self.assertEqual(len(cand_seats), len(g.s["players"]) - 1)
        self.assertNotIn(g.s["human_seat"], cand_seats)          # 不能投自己
        self.assertNotIn("votes", v)                             # 未投票前不公布 AI 票
        self.assertEqual(g.s["vip"]["votes"], [])
        for c in v["candidates"]:
            self.assertTrue(c["name"] and c["char"] and c["role_name"])

    def test_invalid_target(self):
        g, _ = _finished_game()
        human_seat = g.s["human_seat"]
        before = g.s["version"]
        for bad in (human_seat, 0, 999, None, True, "abc"):
            with self.assertRaises(GameError):
                g.vip_vote(bad)
        self.assertEqual(g.s["vip"]["status"], "voting")
        self.assertEqual(g.s["version"], before)

    def test_vote_done_and_tally(self):
        # 9 人局（人类 9 号）：除 5 号自己外，1~8 号 AI 全投 5 号（5 号投 2 号），人类投 3 号 → 5 号 7 票当选 VIP
        votes = {s: 5 for s in range(1, 9) if s != 5}
        votes[5] = 2
        g, _ = _finished_game(vip_votes=votes)
        human = g.s["human_seat"]
        v = g.vip_vote(3)["vip"]
        self.assertEqual(v["status"], "done")
        votes_list = v["votes"]
        self.assertEqual(len(votes_list), 9)
        by_seat = {x["seat"]: x for x in votes_list}
        self.assertEqual(by_seat[human]["target"], 3)
        self.assertTrue(by_seat[human]["human"])
        self.assertEqual(by_seat[human]["target_name"], g.player(3)["name"])
        for s, x in by_seat.items():
            self.assertNotEqual(x["target"], s)                  # 每人 target ≠ 自己
            self.assertTrue(x["reason"])
        for s in range(1, 9):
            self.assertFalse(by_seat[s]["human"])
            self.assertEqual(by_seat[s]["target"], 2 if s == 5 else 5)
        self.assertEqual(v["winners"], [5])
        self.assertEqual(sum(t["votes"] for t in v["tally"]), 9)
        self.assertEqual(v["tally"][0], {"seat": 5, "name": g.player(5)["name"], "votes": 7})
        self.assertIn("本局 VIP：5号", v["text"])
        self.assertIn("7 票", v["text"])
        self.assertTrue(any("【本局 VIP】" in line for line in g.s["log"]))
        # 重复投票 → 冲突
        with self.assertRaises(ConflictError):
            g.vip_vote(1)
        # 视图/快照保持一致
        snap = g.snapshot()
        self.assertEqual(snap["vip"]["status"], "done")

    def test_tie_winners(self):
        # 人类 9 号投 2 号；AI：1/3/4 投 2 号（2 号共 4 票），2/5/7/8 投 6 号（6 号共 4 票），6 号投 1 号
        votes = {1: 2, 2: 6, 3: 2, 4: 2, 5: 6, 6: 1, 7: 6, 8: 6}
        g, _ = _finished_game(vip_votes=votes)
        v = g.vip_vote(2)["vip"]
        self.assertEqual(v["winners"], [2, 6])
        self.assertIn("并列", v["text"])
        self.assertEqual(v["tally"][0]["votes"], 4)
        self.assertEqual(v["tally"][1]["votes"], 4)
        self.assertEqual(sum(t["votes"] for t in v["tally"]), 9)

    def test_restore_keeps_vip(self):
        g, _ = _finished_game()
        g2 = Game.restore(g.snapshot())
        self.assertEqual(g2.view()["vip"]["status"], "voting")
        g2.vip_vote(4)
        g3 = Game.restore(g2.snapshot())
        v = g3.view()["vip"]
        self.assertEqual(v["status"], "done")
        self.assertEqual(len(v["votes"]), 9)
        self.assertTrue(v["winners"])
        with self.assertRaises(ConflictError):
            g3.vip_vote(1)

    def test_12p_board(self):
        g, _ = _finished_game(roles=WOLFKING_ROLES, human_seat=12)
        v = g.view()["vip"]
        self.assertEqual(len(v["candidates"]), 11)
        res = g.vip_vote(1)["vip"]
        self.assertEqual(res["status"], "done")
        self.assertEqual(len(res["votes"]), 12)
        self.assertEqual(sum(t["votes"] for t in res["tally"]), 12)
        self.assertTrue(res["winners"])

    def test_ai_fallback_and_public_context(self):
        """没有 LLM 时启发式也能投出合法票；赛后公开信息（身份/夜晚行动/表现数据）进入上下文。"""
        g, _ = _finished_game()
        ai = LocalAI(llm=None)
        cands = [s for s in range(1, 10) if s != 3]
        ctx = g._vip_ctx(3)
        self.assertIn("vip_roles", ctx)
        self.assertIn("vip_winner", ctx)
        self.assertTrue(ctx["vip_reveal"])
        self.assertEqual(len(ctx["vip_stats"]), 9)
        for i in range(20):
            res = ai.vote_vip(ctx, cands)
            self.assertIn(res["target"], cands)
            self.assertTrue(res["reason"])

    def test_vote_vip_uses_llm_json(self):
        g, _ = _finished_game()
        fake = _FakeLLM('```json\n{"target": 4, "reason": "预言家带飞全场"}\n```')
        ai = LocalAI(llm=fake)
        ctx = g._vip_ctx(2)
        res = ai.vote_vip(ctx, [1, 3, 4, 5, 6, 7, 8, 9])
        self.assertEqual(res["target"], 4)
        self.assertEqual(res["reason"], "预言家带飞全场")
        prompt = fake.calls[0][1]["content"]
        self.assertIn("本局 VIP", prompt)
        self.assertIn("赛后公开 · 全场身份", prompt)
        self.assertIn("赛后公开 · 夜晚行动", prompt)
        self.assertIn("赛后公开 · 各玩家本局表现数据", prompt)

    def test_vote_vip_llm_bad_output_falls_back(self):
        g, _ = _finished_game()
        fake = _FakeLLM("我觉得是 4 号吧，不给你 JSON")
        ai = LocalAI(llm=fake)
        ctx = g._vip_ctx(2)
        cands = [1, 3, 4, 5, 6, 7, 8, 9]
        res = ai.vote_vip(ctx, cands)
        self.assertIn(res["target"], cands)
        self.assertTrue(res["reason"])

    def test_ai_vote_exception_falls_back_in_game(self):
        """某个 AI 的 vote_vip 抛异常时由 Game 兜底补一张合法票，票数恒等于人数。"""
        g, _ = _finished_game()

        def boom(ctx, candidates):
            raise RuntimeError("模拟云端限流")

        g.ai.vip_votes = {s: boom for s in range(1, 9)}
        v = g.vip_vote(2)["vip"]
        self.assertEqual(v["status"], "done")
        self.assertEqual(len(v["votes"]), 9)
        for x in v["votes"]:
            self.assertNotEqual(x["target"], x["seat"])
            self.assertIsNotNone(x["target"])
        self.assertEqual(sum(t["votes"] for t in v["tally"]), 9)


if __name__ == "__main__":
    unittest.main()