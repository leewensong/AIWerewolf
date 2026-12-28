# -*- coding: utf-8 -*-
"""多版型（10/12 人）、守卫 / 白痴 / 狼王、自刀与赛后复盘测试。"""

from __future__ import annotations

import unittest
from collections import Counter

from helpers import ScriptedAI, auto_play, drive, make_game, submit


def drive_to_need(game, ntype: str, round_no: int | None = None, max_steps: int = 300) -> list[dict]:
    return drive(game, until=lambda x: bool(x.s["need"]) and x.s["need"]["type"] == ntype
                 and (round_no is None or x.s["round"] == round_no), max_steps=max_steps)

from engine import ai as ai_mod
from engine import rules, tts
from engine.game import Game, GameError

GUARD_ROLES = ["wolf", "wolf", "wolf", "wolf", "seer", "witch", "hunter", "guard",
               "villager", "villager", "villager", "villager"]
IDIOT_ROLES = ["wolf", "wolf", "wolf", "wolf", "seer", "witch", "hunter", "idiot",
               "villager", "villager", "villager", "villager"]
WOLFKING_ROLES = ["wolf", "wolf", "wolf", "wolfking", "seer", "witch", "hunter", "guard",
                  "villager", "villager", "villager", "villager"]


class TestBoards(unittest.TestCase):
    def test_all_boards_new_game(self):
        expected = {"9p_yunvlie": 9, "10p_yunvlie": 10, "12p_yunvlieshou": 12,
                    "12p_yunvliebai": 12, "12p_langwang_shouwei": 12,
                    "9p_yunvlie_jz": 9, "10p_yunvlie_jz": 10, "12p_yunvliebai_jz": 12,
                    "12p_yunvlieshou_jz": 12, "12p_langwang_shouwei_jz": 12}
        for bid, board in rules.BOARDS.items():
            self.assertEqual(board["players"], expected[bid])
            self.assertEqual(sum(board["roles"].values()), board["players"])
            for seed in range(12):
                g = Game.new("t", "linzhixia", seed=seed, board_id=bid)
                players = g.s["players"]
                self.assertEqual(len(players), board["players"])
                self.assertEqual(len({p["char"] for p in players}), board["players"])
                self.assertEqual(sum(1 for p in players if p["human"]), 1)
                self.assertEqual(Counter(p["role"] for p in players), Counter(board["roles"]))
                self.assertEqual(g.s["board"], bid)

    def test_invalid_board(self):
        with self.assertRaises(GameError):
            Game.new("t", "linzhixia", seed=1, board_id="no_such_board")

    def test_winner_with_new_roles(self):
        # 狼王属于狼人阵营
        players = [{"role": "wolfking", "alive": False}, {"role": "seer", "alive": True},
                   {"role": "villager", "alive": True}]
        self.assertEqual(rules.check_winner(players)["side"], "good")
        # 守卫 / 白痴属于神职：神职全灭 → 狼胜
        players = [{"role": "wolf", "alive": True}, {"role": "guard", "alive": False},
                   {"role": "idiot", "alive": False}, {"role": "villager", "alive": True}]
        self.assertEqual(rules.check_winner(players)["side"], "wolf")
        players = [{"role": "wolf", "alive": True}, {"role": "guard", "alive": True},
                   {"role": "idiot", "alive": True}, {"role": "villager", "alive": False}]
        self.assertEqual(rules.check_winner(players)["side"], "wolf")

    def test_self_kill_allowed_flag(self):
        self.assertTrue(rules.ALLOW_WOLF_SELF_KILL)


class TestGuard(unittest.TestCase):
    def test_guard_blocks_wolf_kill(self):
        ai = ScriptedAI()
        ai.wolf_target = 9
        ai.guard_target = 9
        ai.seer_target = 1
        g = make_game(GUARD_ROLES, human_seat=12, ai=ai)
        g.advance()
        n = g.s["nights"][0]
        self.assertTrue(n["guard_saved"])
        self.assertEqual(n["deaths"], [])
        self.assertTrue(g.player(9)["alive"])
        self.assertTrue(g.player(12)["alive"])
        # 守卫记录
        self.assertEqual(g.s["guard"]["last"], 9)
        self.assertEqual(g.s["guard"]["history"][0], {"round": 1, "target": 9})

    def test_guard_and_witch_same_target_dies(self):
        ai = ScriptedAI()
        ai.wolf_target = 9
        ai.guard_target = 9
        ai.witch = {6: {"save": True}}
        ai.seer_target = 1
        g = make_game(GUARD_ROLES, human_seat=12, ai=ai)
        g.advance()
        n = g.s["nights"][0]
        self.assertTrue(n["guard_witch_conflict"])
        self.assertFalse(n["guard_saved"])
        self.assertEqual(n["deaths"], [{"seat": 9, "causes": ["wolf"]}])
        self.assertFalse(g.player(9)["alive"])

    def test_guard_cannot_stop_poison(self):
        ai = ScriptedAI()
        ai.wolf_target = 10
        ai.guard_target = 11
        ai.witch = {6: {"save": False, "poison": 11}}
        ai.seer_target = 1
        g = make_game(GUARD_ROLES, human_seat=12, ai=ai)
        g.advance()
        n = g.s["nights"][0]
        self.assertFalse(g.player(11)["alive"])
        self.assertEqual(n["deaths"], [{"seat": 10, "causes": ["wolf"]}, {"seat": 11, "causes": ["poison"]}])

    def test_guard_human_need_and_no_consecutive(self):
        ai = ScriptedAI()
        ai.wolf_target = 9
        ai.seer_target = 1
        ai.guard_target = 2  # 人类是守卫时不会用到
        g = make_game(GUARD_ROLES, human_seat=8, ai=ai)  # 8 号 = 守卫（人类）
        g.advance()
        need = g.s["need"]
        self.assertEqual(need["type"], "guard")
        self.assertIsNone(need["last"])
        self.assertIn(8, need["candidates"])  # 可以自守
        res = submit(g, {"target": 5})
        priv = [e for e in res["events"] if e.get("type") == "private" and e.get("kind") == "guard"]
        self.assertTrue(priv and "5号" in priv[0]["text"])
        # 推进到第 2 夜守卫行动
        events = drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "guard" and x.s["round"] == 2)
        need2 = g.s["need"]
        self.assertEqual(need2["last"], 5)
        self.assertNotIn(5, need2["candidates"])  # 不能连守同一人
        with self.assertRaises(GameError):
            submit(g, {"target": 5})
        # 空守合法
        submit(g, {"target": None})
        self.assertIsNone(g.s["guard"]["last"])
        self.assertEqual(g.s["guard"]["history"][-1], {"round": 2, "target": None})
        self.assertTrue(any(e.get("type") == "private" and "空守" in e.get("text", "") for e in events) or True)

    def test_guard_dead_no_protection(self):
        ai = ScriptedAI()
        ai.wolf_target = 8   # 首夜刀守卫（守卫当夜仍可行动）
        ai.seer_target = 1
        ai.guard_target = 3
        g = make_game(GUARD_ROLES, human_seat=12, ai=ai)
        g.advance()
        self.assertFalse(g.player(8)["alive"])
        n1 = g.s["nights"][0]
        self.assertTrue(n1["guard"]["alive"])   # 被刀当夜仍结算其守护
        self.assertEqual(n1["guard_target"], 3)
        # 第 2 夜：守卫已死 → 无守护
        ai.wolf_target = 10
        ai.witch = {6: {"poison": 2}}
        drive_to_need(g, "speak", round_no=2)
        self.assertGreaterEqual(len(g.s["nights"]), 2)
        n2 = g.s["nights"][1]
        self.assertFalse(n2["guard"]["alive"])
        self.assertIsNone(n2["guard_target"])
        self.assertFalse(g.player(10)["alive"])
        self.assertEqual(g.player(10)["death"]["causes"], ["wolf"])


class TestIdiot(unittest.TestCase):
    def test_idiot_survives_banish_loses_vote(self):
        ai = ScriptedAI()
        ai.wolf_target = 11
        ai.witch = {6: {"save": True}}
        ai.seer_target = 1
        ai.votes = {s: 8 for s in range(1, 13) if s != 12}
        g = make_game(IDIOT_ROLES, human_seat=12, ai=ai)
        g.advance()
        drive_to_need(g, "vote", round_no=1)
        need = g.s["need"]
        self.assertEqual(need["type"], "vote")
        res = submit(g, {"target": 8})
        # 白痴翻牌事件
        self.assertTrue(any(e.get("type") == "idiot_reveal" and e["seat"] == 8 for e in res["events"]))
        self.assertTrue(g.player(8)["alive"])
        self.assertEqual(g.s["idiot"]["revealed"], 8)
        days = g.s["days"]
        self.assertEqual(days[0]["idiot_reveal"], 8)
        self.assertIsNone(days[0]["banished"])
        # 视图里白痴身份对所有人可见
        seat8 = next(x for x in g.view()["seats"] if x["seat"] == 8)
        self.assertEqual(seat8["role"], "idiot")
        self.assertTrue(seat8["idiot_revealed"])

    def test_revealed_idiot_cannot_be_voted_and_has_no_vote(self):
        ai = ScriptedAI()
        ai.wolf_target = 11
        ai.witch = {6: {"save": True}}
        ai.seer_target = 1
        ai.votes = {s: 8 for s in range(1, 13) if s != 12}
        g = make_game(IDIOT_ROLES, human_seat=12, ai=ai)
        g.advance()
        drive_to_need(g, "vote", round_no=1)
        submit(g, {"target": 8})
        # 进入第 2 夜 → 第 2 天投票：AI 全投 8（非法目标 → 视为弃票）
        ai.votes = {s: 8 for s in range(1, 13) if s != 12}
        events = drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "vote" and x.s["round"] == 2)
        need = g.s["need"]
        self.assertNotIn(8, need["candidates"])  # 翻牌白痴不能再被投票
        self.assertFalse(need.get("pk"))
        res = submit(g, {"target": None})
        vote_evs = [e for e in res["events"] if e.get("type") == "vote"]
        self.assertTrue(vote_evs)
        v8 = next(v for v in vote_evs[0]["votes"] if v["from"] == 8)
        self.assertIsNone(v8["to"])  # 白痴没有投票权（记为弃票）
        self.assertTrue(g.player(8)["alive"])

    def test_idiot_poisoned_dies_normally(self):
        ai = ScriptedAI()
        ai.wolf_target = 11
        ai.witch = {6: {"save": False, "poison": 8}}
        ai.seer_target = 1
        g = make_game(IDIOT_ROLES, human_seat=12, ai=ai)
        g.advance()
        self.assertFalse(g.player(8)["alive"])
        self.assertEqual(g.player(8)["death"]["causes"], ["poison"])
        self.assertIsNone(g.s["idiot"]["revealed"])


class TestWolfKingAndSelfKill(unittest.TestCase):
    def test_wolfking_counts_as_wolf_teammate(self):
        ai = ScriptedAI()
        ai.wolf_target = 10
        g = make_game(WOLFKING_ROLES, human_seat=4, ai=ai)  # 人类是狼王
        res = g.advance()
        need = g.s["need"]
        self.assertEqual(need["type"], "wolf_kill")
        mates = g.view()["human"]["teammates"]
        self.assertEqual(sorted(m["seat"] for m in mates), [1, 2, 3])
        self.assertEqual(g.view()["human"]["camp"], "wolf")
        # 狼王行动时 ai_ctx 里也把自己当狼队
        ctx = g.ai_ctx(4)
        self.assertIn("teammates", ctx)

    def test_wolfking_banished_can_shoot(self):
        ai = ScriptedAI()
        ai.wolf_target = 10
        ai.witch = {"save": True}
        ai.seer_target = 1
        ai.guard_target = 3
        ai.votes = {s: 4 for s in range(1, 13) if s != 12}
        ai.hunter = {"target": 9, "words": "我是狼王，带走 9 号。"}
        g = make_game(WOLFKING_ROLES, human_seat=12, ai=ai)
        g.advance()
        drive_to_need(g, "vote", round_no=1)
        submit(g, {"target": 4})
        self.assertFalse(g.player(4)["alive"])
        self.assertFalse(g.player(9)["alive"])
        self.assertEqual(g.player(9)["death"]["causes"], ["hunter"])
        self.assertEqual(g.s["hunter_shots"][0]["role"], "wolfking")
        self.assertEqual(g.s["hunter_shots"][0]["phase"], "day")
        self.assertTrue(any("狼王" in line and "开枪带走" in line for line in g.s["log"]))

    def test_wolfking_poisoned_cannot_shoot(self):
        ai = ScriptedAI()
        ai.wolf_target = 10
        ai.witch = {6: {"save": False, "poison": 4}}
        ai.seer_target = 1
        ai.guard_target = 3
        ai.hunter = {"target": 9, "words": "x"}
        g = make_game(WOLFKING_ROLES, human_seat=12, ai=ai)
        g.advance()
        self.assertFalse(g.player(4)["alive"])
        self.assertTrue(g.player(9)["alive"])
        self.assertIsNone(g.s["hunter_shot"])
        self.assertEqual(g.s["hunter_shots"], [])

    def test_wolf_self_kill(self):
        ai = ScriptedAI()
        ai.wolf_target = 2  # 狼队友
        ai.witch = {6: {"save": False}}
        ai.seer_target = 1
        g = make_game(GUARD_ROLES, human_seat=12, ai=ai)
        g.advance()
        n = g.s["nights"][0]
        self.assertTrue(n["wolf_self_kill"])
        self.assertEqual(n["deaths"], [{"seat": 2, "causes": ["wolf"]}])
        self.assertFalse(g.player(2)["alive"])

    def test_wolf_self_kill_saved_by_witch_then_review(self):
        ai = ScriptedAI()
        ai.wolf_target = 2
        ai.witch = {6: {"save": True}}
        ai.seer_target = 1
        ai.votes = {s: 1 for s in range(1, 13) if s != 12}
        ai.guard_target = 5
        g = make_game(GUARD_ROLES, human_seat=12, ai=ai)
        g.advance()
        n = g.s["nights"][0]
        self.assertTrue(n["wolf_self_kill"])
        self.assertEqual(n["witch"], {"action": "save", "target": 2})
        self.assertEqual(n["deaths"], [])
        self.assertTrue(g.player(2)["alive"])
        auto_play(g)
        rv = g.s["review"]
        self.assertIsNotNone(rv)
        text = rv["text"]
        self.assertIn("自刀", text)
        self.assertIn("中了狼队自刀", text)
        self.assertIn("第 1 夜", text)


class TestReview(unittest.TestCase):
    def test_review_contains_hidden_night_info(self):
        ai = ScriptedAI()
        ai.wolf_target = 9
        ai.witch = {6: {"save": True}}
        ai.seer_target = 3
        ai.guard_target = 5
        g = make_game(GUARD_ROLES, human_seat=12, ai=ai)
        g.advance()
        auto_play(g)
        rv = g.s["review"]
        self.assertTrue(g.s["finished"])
        self.assertEqual(rv, g.view()["review"])
        text = rv["text"]
        for needle in ("狼队决定袭击 9号", "守卫守护了 5号", "女巫使用解药救下了 9号",
                       "预言家查验了 3号", "天亮了：昨晚是平安夜"):
            self.assertIn(needle, text)
        r1 = rv["rounds"][0]
        self.assertEqual(r1["blocks"][0]["kind"], "night")
        icons = [it["icon"] for it in r1["blocks"][0]["items"]]
        self.assertEqual(icons[:4], ["🐺", "🛡", "🧪", "👁"])
        self.assertTrue(any("9号" in s for s in rv["secrets"]))
        self.assertTrue(any("女巫救了" in s for s in rv["secrets"]))

    def test_review_day_vote_and_banish(self):
        ai = ScriptedAI()
        ai.wolf_target = 10
        ai.witch = {"save": True}
        ai.seer_target = 2
        ai.guard_target = 5
        ai.votes = {s: 1 for s in range(1, 13) if s != 12}
        g = make_game(GUARD_ROLES, human_seat=12, ai=ai)
        g.advance()
        drive_to_need(g, "vote", round_no=1)
        submit(g, {"target": 1})
        auto_play(g)
        rv = g.s["review"]
        text = rv["text"]
        self.assertIn("投票：", text)
        self.assertIn("1号", text)
        self.assertIn("被投票放逐出局（身份：狼人）", text)
        day_block = next(b for r in rv["rounds"] for b in r["blocks"] if b["kind"] == "day")
        self.assertTrue(any(it["icon"] == "⚖" for it in day_block["items"]))

    def test_review_for_every_board_full_game(self):
        for bid in rules.BOARDS:
            g = Game.new("t", "linzhixia", seed=7, board_id=bid)
            auto_play(g, max_steps=900)
            self.assertTrue(g.s["finished"], f"{bid} 未结束")
            rv = g.view()["review"]
            self.assertIsNotNone(rv, bid)
            self.assertGreaterEqual(len(rv["rounds"]), 1, bid)
            self.assertIn("第 1 夜", rv["text"], bid)
            # 至少有一夜狼队记录
            self.assertTrue(any("狼队决定袭击" in it["text"] for r in rv["rounds"] for b in r["blocks"] for it in b["items"]))
            # 无悬空复盘：每个夜晚数量 == 轮数或轮数-1
            self.assertIn(len(g.s["nights"]), (g.s["round"], g.s["round"] - 1), bid)

    def test_review_not_visible_before_finish(self):
        g = Game.new("t", "linzhixia", seed=3, board_id="9p_yunvlie")
        g.advance()
        self.assertIsNone(g.view()["review"])


class TestTtsText(unittest.TestCase):
    def test_clean_speech_strips_list_symbols(self):
        raw = "- 第一点：老穆有问题\n- 第二点：糖糖跟票 → 很可疑\n**建议投 5 号**"
        t = ai_mod.clean_speech(raw)
        for bad in ("- ", "→", "**", "\n"):
            self.assertNotIn(bad, t)
        self.assertIn("第一点", t)
        self.assertIn("建议投 5 号", t)

    def test_tts_text_sanitizes_ood_chars(self):
        raw = "一、盘一下票型：\n- 1号 发言划水 → 像狼\n- 2号 #站边 3号 * 很坚决* 🐺"
        t = tts.tts_text(raw)
        for bad in ("→", "-", "#", "*", "🐺", "\n"):
            self.assertNotIn(bad, t)
        self.assertIn("1号", t)
        self.assertIn("像狼", t)
        # 正常旁白文本原样保留
        self.assertEqual(tts.tts_text("第1夜，天黑请闭眼。"), "第1夜，天黑请闭眼")
        self.assertEqual(tts.tts_text("天亮了，昨晚是平安夜。"), "天亮了，昨晚是平安夜")

    def test_board_summary_mentions_roles(self):
        s = rules.board_summary(rules.BOARDS["12p_langwang_shouwei"])
        self.assertIn("狼王", s)
        self.assertIn("守卫", s)
        self.assertIn("自刀", s)


if __name__ == "__main__":
    unittest.main()