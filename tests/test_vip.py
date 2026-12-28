# -*- coding: utf-8 -*-
"""赛后评选单元测试：本局 VIP（玩得最好）+ 本局背锅侠（玩得最差）。

规则：每局结束之后全体玩家（人类 + 全部 AI）再投一次票——
- 「本局 VIP」：你认为这局谁玩得最好，得票最多者当选（最高票并列则并列者同为本局 VIP）；
- 「本局背锅侠」：你认为这局谁玩得最差，得票最多者当选（最高票并列则并列者同为本局背锅侠）。
两票同时投出：不能投自己，且 VIP 与背锅侠不能是同一位玩家。

时序（第13轮）：对局一结束（_finish）全体 AI 就在后台线程池并发投票，与人类在结算页挑人同时进行；
voting 视图带 voted / total / human_voted 进度（不泄漏具体票型）；人类提交两票不阻塞——
若 AI 还没投完先返回 status=voting，后台最后一张票落定时自动结算为 done。
"""

from __future__ import annotations

import json
import threading
import time
import unittest

from helpers import STD_ROLES, ScriptedAI, auto_play, make_game
from test_boards_review import WOLFKING_ROLES

from engine.ai import LocalAI
from engine.game import ConflictError, Game, GameError


def _wait_until(cond, timeout=5.0, msg="等待超时"):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if cond():
            return
        time.sleep(0.01)
    raise AssertionError(msg)


def _wait_vip(g, timeout=5.0):
    """等待赛后评选落定 done（AI 票在后台线程池投出），返回最新 vip 视图。"""
    _wait_until(lambda: g.view()["vip"]["status"] == "done", timeout,
                f"赛后评选超时未完成：{g.view()['vip']}")
    return g.view()["vip"]


def _wait_ai_voted(g, n=None, timeout=5.0):
    """等待后台 AI 票全部/达到 n 张落进 votes（仅测试用；不改变 human_voted）。"""
    n = len(g.s["players"]) - 1 if n is None else n
    _wait_until(lambda: len(g.s["vip"].get("votes") or []) >= n, timeout,
                f"AI 预投票超时：已投 {len(g.s['vip'].get('votes') or [])}/{n}")


def _finished_game(roles=None, human_seat=9, vip_votes=None, scapegoat_votes=None, ai=None):
    ai = ai or ScriptedAI()
    ai.vip_votes = dict(vip_votes or {})
    ai.scapegoat_votes = dict(scapegoat_votes or {})
    g = make_game(roles or STD_ROLES, human_seat=human_seat, ai=ai)
    auto_play(g)
    assert g.s["finished"], "测试前提：对局应已结束"
    return g, ai


class _GateAI(ScriptedAI):
    """vote_vip 被闸门挡住：用来验证「对局结束即后台开投、与人类投票并行、进度实时递增」。"""

    def __init__(self):
        super().__init__()
        self.gate = threading.Event()
        self.started: set[int] = set()
        self.lock = threading.Lock()

    def vote_vip(self, ctx, candidates):
        with self.lock:
            self.started.add(ctx["me"]["seat"])
        self.gate.wait(5)
        return super().vote_vip(ctx, candidates)


class _BadAI(ScriptedAI):
    """故意返回非法票：VIP 与背锅侠同一人（Game 层必须改写为合法且不同的两张票）。"""

    def vote_vip(self, ctx, candidates):
        seat = ctx["me"]["seat"]
        t = 5 if seat != 5 else 2
        return {"target": t, "reason": "带飞", "scapegoat": t, "scapegoat_reason": "同人"}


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
            g.vip_vote(1, 2)

    def test_voting_state_after_finish(self):
        g, _ = _finished_game()
        self.assertEqual(g.s["vip"]["status"], "voting")
        v = g.view()["vip"]
        self.assertEqual(v["status"], "voting")
        cand_seats = [c["seat"] for c in v["candidates"]]
        self.assertEqual(len(cand_seats), len(g.s["players"]) - 1)
        self.assertNotIn(g.s["human_seat"], cand_seats)          # 不能投自己
        self.assertNotIn("votes", v)                             # 未投票前不公布 AI 票
        # 进度字段：已投出两票的玩家数 / 总人数 / 人类是否已提交（AI 在后台同时投票，人数会从 0 涨到 8）
        self.assertIsInstance(v["voted"], int)
        self.assertGreaterEqual(v["voted"], 0)
        self.assertLessEqual(v["voted"], len(g.s["players"]) - 1)
        self.assertEqual(v["total"], len(g.s["players"]))
        self.assertIs(v["human_voted"], False)
        self.assertFalse(g.s["vip"].get("human_voted"))
        for c in v["candidates"]:
            self.assertTrue(c["name"] and c["char"] and c["role_name"])

    def test_ai_votes_start_at_finish_and_progress_updates(self):
        """对局一结束 AI 就在后台开投（不需要人类先提交）：进度 voted 0→8，全部投完后人类一提交立即出结果。"""
        ai = _GateAI()
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        auto_play(g)
        self.assertTrue(g.s["finished"])
        _wait_until(lambda: len(ai.started) >= 1, msg="对局结束后 AI 没有立即开始后台投票")
        # 闸门未放开：票还未落定，进度为 0；视图只有人数不泄漏票型
        v = g.view()["vip"]
        self.assertEqual(v["status"], "voting")
        self.assertEqual(v["voted"], 0)
        self.assertEqual(v["total"], 9)
        self.assertIs(v["human_voted"], False)
        self.assertNotIn("votes", v)
        self.assertNotIn("tally", v)
        self.assertEqual(g.start_vip_votes(), 0, "预投票已在进行，重复调用不应重复提交任务")
        # 放开闸门 → 8 张 AI 票在后台陆续落定，无需人类投票
        ai.gate.set()
        _wait_ai_voted(g, 8)
        v = g.view()["vip"]
        self.assertEqual(v["voted"], 8)
        self.assertEqual(v["status"], "voting")
        self.assertIs(v["human_voted"], False)
        self.assertNotIn("votes", v)
        # AI 全部投完后人类再提交：立即 done（不用等）
        out = g.vip_vote(3, 8)["vip"]
        self.assertEqual(out["status"], "done")
        self.assertEqual(len(out["votes"]), 9)
        self.assertTrue(out["winners"])
        self.assertTrue(out["scapegoat_winners"])

    def test_human_vote_while_ai_pending_returns_voting_then_done(self):
        """AI 还没投完时人类提交：不阻塞，先返回 human_voted=True 的 voting 视图；后台票齐自动结算 done。"""
        ai = _GateAI()
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        auto_play(g)
        _wait_until(lambda: len(ai.started) >= 1, msg="AI 后台投票未开始")
        done_calls = []
        g.on_vip_done = lambda: done_calls.append(1)
        out = g.vip_vote(3, 8)["vip"]
        self.assertEqual(out["status"], "voting")
        self.assertIs(out["human_voted"], True)
        self.assertEqual(out["voted"], 1)                       # 人类 1 票 + 后台 AI 尚未落定
        self.assertEqual(out["total"], 9)
        self.assertNotIn("votes", out)
        self.assertEqual(len(g.s["vip"]["votes"]), 1)
        self.assertTrue(g.s["vip"]["votes"][0]["human"])
        self.assertEqual(done_calls, [])
        # 等待中再次提交 → 冲突（不改变票数）
        with self.assertRaises(ConflictError):
            g.vip_vote(2, 1)
        self.assertEqual(len(g.s["vip"]["votes"]), 1)
        # 放开闸门 → 最后一张 AI 票落定时由后台线程自动结算，并触发落盘回调
        ai.gate.set()
        v = _wait_vip(g)
        self.assertEqual(v["status"], "done")
        self.assertEqual(len(v["votes"]), 9)
        self.assertEqual(done_calls, [1])
        by_seat = {x["seat"]: x for x in v["votes"]}
        self.assertEqual(by_seat[9]["target"], 3)
        self.assertEqual(by_seat[9]["scapegoat"], 8)
        self.assertTrue(by_seat[9]["human"])
        for x in v["votes"]:
            self.assertNotEqual(x["target"], x["seat"])
            self.assertNotEqual(x["scapegoat"], x["seat"])
            self.assertNotEqual(x["target"], x["scapegoat"])
        self.assertTrue(any("【本局 VIP】" in line for line in g.s["log"]))
        self.assertTrue(any("【本局背锅侠】" in line for line in g.s["log"]))
        self.assertEqual(sum(t["votes"] for t in v["tally"]), 9)
        self.assertEqual(sum(t["votes"] for t in v["scapegoat_tally"]), 9)

    def test_invalid_votes(self):
        g, _ = _finished_game()
        human_seat = g.s["human_seat"]
        before = g.s["version"]
        ok_target = 1 if human_seat != 1 else 2
        # VIP 非法（自己 / 不存在的座位 / 空 / 布尔 / 非数字）
        for bad in (human_seat, 0, 999, None, True, "abc"):
            with self.assertRaises(GameError):
                g.vip_vote(bad, 7 if human_seat != 7 and ok_target != 7 else 8)
        # 背锅侠非法（含缺失 None）
        for bad in (human_seat, 0, 999, None, True, "abc"):
            with self.assertRaises(GameError):
                g.vip_vote(ok_target, bad)
        # VIP 和背锅侠是同一人 → 拒绝
        with self.assertRaises(GameError) as cm:
            g.vip_vote(ok_target, ok_target)
        self.assertIn("同一", str(cm.exception))
        # 非法提交不会改变状态 / 版本号 / 不写入人类票
        self.assertEqual(g.s["vip"]["status"], "voting")
        self.assertEqual(g.s["version"], before)
        self.assertFalse(g.s["vip"].get("human_voted"))
        self.assertFalse(any(x.get("human") for x in g.s["vip"]["votes"]))

    def test_vote_done_and_tally(self):
        # 9 人局（人类 9 号）：VIP 票——除 5 号自己外，1~8 号 AI 全投 5 号（5 号投 2 号），人类投 3 号 → 5 号 7 票当选 VIP
        # 背锅侠票——1/2/3/5/6/7/8 号投 4 号，4 号投 8 号，人类投 8 号 → 4 号 7 票当选背锅侠
        votes = {s: 5 for s in range(1, 9) if s != 5}
        votes[5] = 2
        sg_votes = {1: 4, 2: 4, 3: 4, 4: 8, 5: 4, 6: 4, 7: 4, 8: 4}
        g, _ = _finished_game(vip_votes=votes, scapegoat_votes=sg_votes)
        human = g.s["human_seat"]
        g.vip_vote(3, 8)
        v = _wait_vip(g)
        self.assertEqual(v["status"], "done")
        votes_list = v["votes"]
        self.assertEqual(len(votes_list), 9)
        by_seat = {x["seat"]: x for x in votes_list}
        self.assertEqual(by_seat[human]["target"], 3)
        self.assertEqual(by_seat[human]["scapegoat"], 8)
        self.assertEqual(by_seat[human]["scapegoat_name"], g.player(8)["name"])
        self.assertTrue(by_seat[human]["human"])
        self.assertEqual(by_seat[human]["target_name"], g.player(3)["name"])
        for s, x in by_seat.items():
            self.assertNotEqual(x["target"], s)                  # 每人 VIP target ≠ 自己
            self.assertNotEqual(x["scapegoat"], s)               # 每人背锅侠 target ≠ 自己
            self.assertNotEqual(x["target"], x["scapegoat"])     # VIP 与背锅侠不同人
            self.assertTrue(x["reason"])
            self.assertTrue(x["scapegoat_reason"])
        for s in range(1, 9):
            self.assertFalse(by_seat[s]["human"])
            self.assertEqual(by_seat[s]["target"], 2 if s == 5 else 5)
            self.assertEqual(by_seat[s]["scapegoat"], 8 if s == 4 else 4)
        # VIP 统计
        self.assertEqual(v["winners"], [5])
        self.assertEqual(sum(t["votes"] for t in v["tally"]), 9)
        self.assertEqual(v["tally"][0], {"seat": 5, "name": g.player(5)["name"], "votes": 7})
        self.assertIn("本局 VIP：5号", v["text"])
        self.assertIn("7 票", v["text"])
        # 背锅侠统计
        self.assertEqual(v["scapegoat_winners"], [4])
        self.assertEqual(v["scapegoat_tally"][0], {"seat": 4, "name": g.player(4)["name"], "votes": 7})
        self.assertEqual(sum(t["votes"] for t in v["scapegoat_tally"]), 9)
        self.assertIn("本局背锅侠：4号", v["scapegoat_text"])
        self.assertIn("7 票", v["scapegoat_text"])
        self.assertTrue(any("【本局 VIP】" in line for line in g.s["log"]))
        self.assertTrue(any("【本局背锅侠】" in line for line in g.s["log"]))
        # 重复投票 → 冲突
        with self.assertRaises(ConflictError):
            g.vip_vote(1, 2)
        # 视图/快照保持一致
        snap = g.snapshot()
        self.assertEqual(snap["vip"]["status"], "done")
        self.assertEqual(snap["vip"]["scapegoat_winners"], [4])

    def test_tie_winners(self):
        # VIP：人类 9 号投 2 号；AI：1/3/4 投 2 号（2 号共 4 票），2/5/7/8 投 6 号（6 号共 4 票），6 号投 1 号
        votes = {1: 2, 2: 6, 3: 2, 4: 2, 5: 6, 6: 1, 7: 6, 8: 6}
        g, _ = _finished_game(vip_votes=votes)
        g.vip_vote(2, 1)
        v = _wait_vip(g)
        self.assertEqual(v["winners"], [2, 6])
        self.assertIn("并列", v["text"])
        self.assertEqual(v["tally"][0]["votes"], 4)
        self.assertEqual(v["tally"][1]["votes"], 4)
        self.assertEqual(sum(t["votes"] for t in v["tally"]), 9)
        # 未指定 scapegoat_votes 时脚本 AI 默认背锅给 9 号（人类），8 票当选
        self.assertEqual(v["scapegoat_winners"], [9])
        self.assertEqual(sum(t["votes"] for t in v["scapegoat_tally"]), 9)

    def test_scapegoat_tie_winners(self):
        # 背锅侠：人类 9 号投 5 号；AI 1/2/6 投 5 号（5 号共 4 票），3/4/7/8 投 6 号（6 号共 4 票），5 号投 1 号 → 5、6 并列
        vip = {1: 2, 2: 3, 3: 2, 4: 2, 5: 2, 6: 2, 7: 2, 8: 2}
        sg = {1: 5, 2: 5, 3: 6, 4: 6, 5: 1, 6: 5, 7: 6, 8: 6}
        g, _ = _finished_game(vip_votes=vip, scapegoat_votes=sg)
        g.vip_vote(4, 5)
        v = _wait_vip(g)
        self.assertEqual(v["winners"], [2])
        self.assertEqual(v["scapegoat_winners"], [5, 6])
        self.assertIn("背锅侠 并列", v["scapegoat_text"])
        self.assertEqual(v["scapegoat_tally"][0]["votes"], 4)
        self.assertEqual(v["scapegoat_tally"][1]["votes"], 4)
        self.assertEqual(sum(t["votes"] for t in v["scapegoat_tally"]), 9)

    def test_restore_keeps_vip(self):
        g, _ = _finished_game()
        _wait_ai_voted(g)                       # AI 票已全部在后台落定（还没 go 人类票）
        saved = json.loads(json.dumps(g.snapshot()))
        g2 = Game.restore(saved)
        self.assertEqual(g2.view()["vip"]["status"], "voting")
        self.assertEqual(g2.view()["vip"]["voted"], 8)
        self.assertIs(g2.view()["vip"]["human_voted"], False)
        # 已保存的 8 张 AI 票恢复后无需重投：人类一提交立即 done
        self.assertEqual(g2.start_vip_votes(), 0, "恢复时 AI 票已齐，不应再提交任务")
        out = g2.vip_vote(4, 1)["vip"]
        self.assertEqual(out["status"], "done")
        g3 = Game.restore(g2.snapshot())
        v = g3.view()["vip"]
        self.assertEqual(v["status"], "done")
        self.assertEqual(len(v["votes"]), 9)
        self.assertTrue(v["winners"])
        self.assertTrue(v["scapegoat_winners"])
        self.assertTrue(v["scapegoat_text"])
        self.assertTrue(all("scapegoat" in x for x in v["votes"]))
        with self.assertRaises(ConflictError):
            g3.vip_vote(2, 3)

    def test_restore_resumes_pending_ai_votes(self):
        """旧存档 / 重启恢复：voting 态只有一部分 AI 票（甚至 0 张）→ start_vip_votes 续投缺的座位，票齐可结算。"""
        g, _ = _finished_game()
        _wait_ai_voted(g, 8)
        saved = json.loads(json.dumps(g.snapshot()))
        saved["vip"]["votes"] = saved["vip"]["votes"][:3]     # 只保留 3 张 AI 票（模拟旧存档/重启丢进度）
        saved["vip"]["human_voted"] = False
        saved["vip"]["status"] = "voting"
        g2 = Game.restore(saved)
        self.assertEqual(g2.view()["vip"]["voted"], 3)
        n = g2.start_vip_votes()                             # 续投缺的 5 个 AI 座位（LocalAI 启发式）
        self.assertEqual(n, 5)
        _wait_ai_voted(g2, 8)
        self.assertEqual(g2.start_vip_votes(), 0, "补齐后再次调用不应重复提交")
        out = g2.vip_vote(1, 2)["vip"]
        self.assertEqual(out["status"], "done")
        self.assertEqual(len(out["votes"]), 9)
        for x in out["votes"]:
            self.assertNotEqual(x["target"], x["seat"])
            self.assertNotEqual(x["scapegoat"], x["seat"])
            self.assertNotEqual(x["target"], x["scapegoat"])
        self.assertEqual(sum(t["votes"] for t in out["tally"]), 9)
        self.assertEqual(sum(t["votes"] for t in out["scapegoat_tally"]), 9)

    def test_old_save_voting_without_human_voted_field(self):
        """兼容上一轮存档：voting 态缺 human_voted 字段、票列表为空 → 视图字段正常、可按默认 False 展示与续投。"""
        g, _ = _finished_game()
        _wait_ai_voted(g, 8)
        saved = json.loads(json.dumps(g.snapshot()))
        saved["vip"].pop("human_voted", None)
        saved["vip"]["votes"] = []
        g2 = Game.restore(saved)
        v = g2.view()["vip"]
        self.assertEqual(v["status"], "voting")
        self.assertEqual(v["voted"], 0)
        self.assertEqual(v["total"], 9)
        self.assertIs(v["human_voted"], False)
        self.assertEqual(g2.start_vip_votes(), 8)

    def test_12p_board(self):
        g, _ = _finished_game(roles=WOLFKING_ROLES, human_seat=12)
        v = g.view()["vip"]
        self.assertEqual(len(v["candidates"]), 11)
        self.assertEqual(v["total"], 12)
        g.vip_vote(1, 2)
        res = _wait_vip(g)
        self.assertEqual(res["status"], "done")
        self.assertEqual(len(res["votes"]), 12)
        self.assertEqual(sum(t["votes"] for t in res["tally"]), 12)
        self.assertEqual(sum(t["votes"] for t in res["scapegoat_tally"]), 12)
        self.assertTrue(res["winners"])
        self.assertTrue(res["scapegoat_winners"])
        for x in res["votes"]:
            self.assertNotEqual(x["target"], x["scapegoat"])

    def test_ai_fallback_and_public_context(self):
        """没有 LLM 时启发式也能投出合法的 VIP + 背锅侠两票；赛后公开信息（身份/夜晚行动/表现数据）进入上下文。"""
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
            self.assertIn(res["scapegoat"], cands)
            self.assertNotEqual(res["target"], res["scapegoat"])
            self.assertTrue(res["reason"])
            self.assertTrue(res["scapegoat_reason"])

    def test_fallback_scapegoat_prefers_losers(self):
        """背锅侠兜底优先从落败方中选，且排除 VIP。"""
        g, _ = _finished_game()
        ai = LocalAI(llm=None)
        ctx = g._vip_ctx(3)
        cands = [s for s in range(1, 10) if s != 3]
        side = ctx.get("vip_winner_side")
        losers = {x["seat"] for x in ctx["vip_roles_list"] if x["camp"] != side}
        for _ in range(20):
            sc = ai._fallback_scapegoat(ctx, cands, exclude=1)
            self.assertIn(sc, cands)
            self.assertNotEqual(sc, 1)
            if losers & set(cands) - {1}:
                self.assertIn(sc, losers)

    def test_vote_vip_uses_llm_json(self):
        g, _ = _finished_game()
        fake = _FakeLLM('```json\n{"target": 4, "reason": "预言家带飞全场", '
                        '"scapegoat": 6, "scapegoat_reason": "关键一票投错好人"}\n```')
        ai = LocalAI(llm=fake)
        ctx = g._vip_ctx(2)
        res = ai.vote_vip(ctx, [1, 3, 4, 5, 6, 7, 8, 9])
        self.assertEqual(res["target"], 4)
        self.assertEqual(res["reason"], "预言家带飞全场")
        self.assertEqual(res["scapegoat"], 6)
        self.assertEqual(res["scapegoat_reason"], "关键一票投错好人")
        prompt = fake.calls[0][1]["content"]
        self.assertIn("本局 VIP", prompt)
        self.assertIn("背锅侠", prompt)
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
        self.assertIn(res["scapegoat"], cands)
        self.assertNotEqual(res["target"], res["scapegoat"])
        self.assertTrue(res["reason"])
        self.assertTrue(res["scapegoat_reason"])

    def test_vote_vip_llm_same_or_invalid_scapegoat_falls_back(self):
        """LLM 把背锅侠投成和 VIP 同一人 / 投给自己 / 投给不存在的座位 → 背锅侠走兜底，VIP 保留。"""
        g, _ = _finished_game()
        cands = [1, 3, 4, 5, 6, 7, 8, 9]
        ctx = g._vip_ctx(2)   # 2 号视角：不能投 2 号自己
        for bad in (4, 2, 999, None, "x"):
            fake = _FakeLLM('{"target": 4, "reason": "带飞", "scapegoat": %s, "scapegoat_reason": "x"}'
                            % (f'"{bad}"' if isinstance(bad, str) else ("null" if bad is None else bad)))
            ai = LocalAI(llm=fake)
            res = ai.vote_vip(ctx, cands)
            self.assertEqual(res["target"], 4)
            self.assertIn(res["scapegoat"], cands, f"bad={bad!r}")
            self.assertNotEqual(res["scapegoat"], 4, f"bad={bad!r}")
            self.assertTrue(res["scapegoat_reason"])

    def test_ai_vote_exception_falls_back_in_game(self):
        """某个 AI 的 vote_vip 抛异常时由 Game 兜底补一张合法的 VIP + 背锅侠票，票数恒等于人数。"""
        def boom(ctx, candidates):
            raise RuntimeError("模拟云端限流")

        g, _ = _finished_game(vip_votes={s: boom for s in range(1, 9)})
        g.vip_vote(2, 3)
        v = _wait_vip(g)
        self.assertEqual(v["status"], "done")
        self.assertEqual(len(v["votes"]), 9)
        for x in v["votes"]:
            self.assertNotEqual(x["target"], x["seat"])
            self.assertIsNotNone(x["target"])
            self.assertNotEqual(x["scapegoat"], x["seat"])
            self.assertIsNotNone(x["scapegoat"])
            self.assertNotEqual(x["target"], x["scapegoat"])
            self.assertTrue(x["scapegoat_reason"])
        self.assertEqual(sum(t["votes"] for t in v["tally"]), 9)
        self.assertEqual(sum(t["votes"] for t in v["scapegoat_tally"]), 9)
        self.assertTrue(v["scapegoat_winners"])

    def test_game_rejects_ai_same_vip_and_scapegoat(self):
        """AI 返回的背锅侠和 VIP 同一人（或非法）时，Game 层改写为合法且不同的座位。"""
        g, _ = _finished_game(ai=_BadAI())
        g.vip_vote(3, 4)
        v = _wait_vip(g)
        self.assertEqual(v["status"], "done")
        ai_votes = [x for x in v["votes"] if not x["human"]]
        self.assertEqual(len(ai_votes), 8)
        for x in ai_votes:
            self.assertNotEqual(x["target"], x["scapegoat"], "Game 层必须拆开同人双票")
            self.assertIn(x["target"], [2, 5])
            self.assertIsNotNone(x["scapegoat"])
            self.assertNotEqual(x["scapegoat"], x["seat"])
            self.assertNotEqual(x["scapegoat"], x["target"])
        self.assertEqual(sum(t["votes"] for t in v["scapegoat_tally"]), 9)

    def test_old_done_vip_view_without_scapegoat_fields(self):
        """兼容旧存档：已完成的 VIP 评选若没有背锅侠字段，视图仍正常返回（背锅侠为空）。"""
        g, _ = _finished_game()
        _wait_ai_voted(g)
        g.s["vip"] = {
            "status": "done",
            "votes": [{"seat": 1, "name": "甲", "char": "x", "target": 2, "target_name": "乙",
                       "reason": "r", "human": False}],
            "tally": {"2": 1}, "winners": [2], "text": "本局 VIP：2号 乙（1 票）",
        }
        v = g.view()["vip"]
        self.assertEqual(v["status"], "done")
        self.assertEqual(v["winners"], [2])
        self.assertEqual(v["scapegoat_winners"], [])
        self.assertEqual(v["scapegoat_tally"], [])
        self.assertEqual(v["scapegoat_text"], "")


if __name__ == "__main__":
    unittest.main()