# -*- coding: utf-8 -*-
"""9 人局规则引擎单元测试。"""

from __future__ import annotations

import unittest

from helpers import STD_ROLES, ScriptedAI, drive, make_game, submit

from engine import rules
from engine.ai import LocalAI
from engine.game import ConflictError, Game, GameError
from engine.roster import CHARACTERS


class TestBoard(unittest.TestCase):
    def test_new_game_distribution(self):
        for seed in range(1, 31):
            avatar = CHARACTERS[seed % len(CHARACTERS)]["id"]
            g = Game.new(f"s{seed}", avatar, seed=seed)
            players = g.s["players"]
            self.assertEqual(len(players), 9)
            self.assertEqual(sum(p["human"] for p in players), 1)
            self.assertEqual(g.human()["char"], avatar)
            self.assertEqual(len({p["char"] for p in players}), 9)
            roles = sorted(p["role"] for p in players)
            self.assertEqual(roles, sorted(STD_ROLES))
            ai_chars = [p for p in players if not p["human"]]
            self.assertEqual(sum(1 for p in ai_chars if p["char"] in
                                 {c["id"] for c in CHARACTERS if c["gender"] == "女"}), 4)
            self.assertEqual(sum(1 for p in ai_chars if p["char"] in
                                 {c["id"] for c in CHARACTERS if c["gender"] == "男"}), 4)

    def test_invalid_avatar(self):
        with self.assertRaises(GameError):
            Game.new("x", "nobody")

    def test_winner_conditions(self):
        def players(roles):
            return [{"role": r, "alive": True} for r in roles]

        # 3 狼 3 神 3 民 → 继续
        self.assertIsNone(rules.check_winner(players(STD_ROLES)))
        # 狼全灭 → 好人胜
        ps = players(STD_ROLES)
        for i in (0, 1, 2):
            ps[i]["alive"] = False
        w = rules.check_winner(ps)
        self.assertEqual((w["side"], w["reason"]), ("good", "所有狼人已出局"))
        # 神全灭 → 狼胜（屠神）
        ps = players(STD_ROLES)
        for i in (3, 4, 5):
            ps[i]["alive"] = False
        w = rules.check_winner(ps)
        self.assertEqual((w["side"], w["reason"]), ("wolf", "所有神职已出局（屠神）"))
        # 民全灭 → 狼胜（屠民）
        ps = players(STD_ROLES)
        for i in (6, 7, 8):
            ps[i]["alive"] = False
        w = rules.check_winner(ps)
        self.assertEqual((w["side"], w["reason"]), ("wolf", "所有平民已出局（屠民）"))
        # 最后狼与最后民同归于尽（狼全灭 + 民全灭）→ 先判好人胜
        ps = players(["wolf", "wolf", "wolf", "seer", "witch", "hunter", "villager", "villager", "villager"])
        for i in (0, 1, 2, 6, 7, 8):
            ps[i]["alive"] = False
        w = rules.check_winner(ps)
        self.assertEqual(w["side"], "good")


class TestWitch(unittest.TestCase):
    def test_save_and_single_potion_rules(self):
        ai = ScriptedAI()
        ai.wolf_target = 4  # 刀预言家
        g = make_game(STD_ROLES, human_seat=5, ai=ai)
        g.advance()
        need = g.s["need"]
        self.assertEqual(need["type"], "witch")
        self.assertEqual(need["victim"], 4)
        self.assertTrue(need["can_save"])
        self.assertTrue(need["can_poison"])
        self.assertNotIn(5, need["candidates"])

        # 同一夜解药+毒药 → 非法，need 保留
        with self.assertRaises(GameError):
            submit(g, {"save": True, "poison": 4})
        self.assertIsNotNone(g.s["need"])
        # 毒自己 → 非法
        with self.assertRaises(GameError):
            submit(g, {"save": False, "poison": 5})
        # 解药救下：平安夜
        res = submit(g, {"save": True})
        self.assertIn("平安夜", " ".join(e.get("text", "") for e in res["events"] if e["type"] == "narrator"))
        self.assertFalse(g.s["witch"]["antidote"])
        self.assertTrue(g.s["witch"]["poison"])
        self.assertTrue(all(p["alive"] for p in g.s["players"]))

        # 推进到第二夜：解药已用 → 看不到刀口，也不能救
        drive(g, until=lambda x: x.s["round"] == 2 and x.s["need"] and x.s["need"]["type"] == "witch")
        need2 = g.s["need"]
        self.assertEqual(need2["type"], "witch")
        self.assertIsNone(need2["victim"])
        self.assertFalse(need2["can_save"])
        self.assertFalse(need2["knows_victim"])
        # 第二夜毒药仍在
        self.assertTrue(need2["can_poison"])

    def test_self_save_only_first_night(self):
        ai = ScriptedAI()
        # 第1夜刀预言家，女巫不救；第2夜刀女巫
        ai.wolf_target = lambda ctx, cands: 4 if ctx["round"] == 1 else 5
        g = make_game(STD_ROLES, human_seat=5, ai=ai)
        g.advance()
        self.assertEqual(g.s["need"]["type"], "witch")
        self.assertTrue(g.s["need"]["can_save"])  # 首夜可救别人
        submit(g, {"save": False, "poison": None})
        # 第1夜预言家 4 号出局；推进到第2夜女巫行动
        drive(g, until=lambda x: x.s["round"] == 2 and x.s["need"] and x.s["need"]["type"] == "witch")
        need = g.s["need"]
        self.assertEqual(need["victim"], 5)
        self.assertFalse(need["can_save"])  # 第二夜不能自救
        with self.assertRaises(GameError):
            submit(g, {"save": True, "poison": None})
        submit(g, {"save": False, "poison": None})
        self.assertFalse(g.player(5)["alive"])
        self.assertTrue(g.s["witch"]["antidote"])  # 解药没用掉

    def test_first_night_self_save(self):
        ai = ScriptedAI()
        ai.wolf_target = 5
        g = make_game(STD_ROLES, human_seat=5, ai=ai)
        g.advance()
        need = g.s["need"]
        self.assertEqual(need["type"], "witch")
        self.assertEqual(need["victim"], 5)
        self.assertTrue(need["can_save"])
        res = submit(g, {"save": True})
        self.assertTrue(g.player(5)["alive"])
        texts = " ".join(e.get("text", "") for e in res["events"] if e["type"] == "narrator")
        self.assertIn("平安夜", texts)
        self.assertFalse(g.s["witch"]["antidote"])

    def test_poison_hunter_cannot_shoot(self):
        ai = ScriptedAI()
        ai.wolf_target = 7  # 刀平民 7
        ai.hunter = {"target": 1, "words": "我是猎人，带走1号。"}
        g = make_game(STD_ROLES, human_seat=5, ai=ai)
        g.advance()
        res = submit(g, {"save": False, "poison": 6})  # 毒猎人
        self.assertFalse(g.player(6)["alive"])
        self.assertFalse(g.player(7)["alive"])
        shot_events = [e for e in res["events"] if e["type"] == "hunter_shot"]
        self.assertEqual(shot_events, [])
        self.assertTrue(g.player(1)["alive"])
        self.assertNotIn("开枪", "\n".join(g.s["log"]))
        # 首夜遗言只属于 7 号（猎人被毒，不参与遗言）
        drive(g, until=lambda x: x.s["stage"] == "day_speech" and x.s["need"] and x.s["need"]["type"] == "speak")
        lw = [t for t in g.s["talks"] if t["kind"] == "last_words"]
        self.assertEqual([t["seat"] for t in lw], [7])


class TestSeerAndHunter(unittest.TestCase):
    def test_seer_human_private_result(self):
        ai = ScriptedAI()
        ai.wolf_target = 9
        g = make_game(STD_ROLES, human_seat=4, ai=ai)
        g.advance()
        need = g.s["need"]
        self.assertEqual(need["type"], "seer_check")
        self.assertNotIn(4, need["candidates"])
        self.assertEqual(sorted(need["candidates"]), [1, 2, 3, 5, 6, 7, 8, 9])
        res = submit(g, {"target": 1})
        priv = [e for e in res["events"] if e["type"] == "private"]
        self.assertEqual(len(priv), 1)
        self.assertIn("狼人", priv[0]["text"])
        self.assertEqual(res["state"]["human"]["checks"][0]["target"], 1)
        self.assertTrue(res["state"]["human"]["checks"][0]["wolf"])
        self.assertNotIn("查验结果", "\n".join(g.s["log"]))
        self.assertNotIn("查验结果", "\n".join(t["text"] for t in g.s["talks"]))
        # 下一夜 checked 记录保留
        drive(g, until=lambda x: x.s["round"] == 2 and x.s["need"] and x.s["need"]["type"] == "seer_check")
        self.assertIn(1, g.s["need"]["checked"])

    def test_hunter_shoot_on_wolf_kill(self):
        ai = ScriptedAI()
        ai.wolf_target = 6  # 猎人被刀
        ai.witch = {5: {"save": False}}
        ai.hunter = {"target": 1, "words": "我是猎人，这一枪带走1号。"}
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        g.advance()
        self.assertFalse(g.player(6)["alive"])
        self.assertFalse(g.player(1)["alive"])
        self.assertEqual(g.player(1)["death"]["causes"], ["hunter"])
        self.assertEqual(g.s["hunter_shot"], None)
        self.assertIn("开枪带走了 1号", "\n".join(g.s["log"]))
        hunter_lines = [t for t in g.s["talks"] if t["kind"] == "hunter_shot"]
        self.assertEqual(len(hunter_lines), 1)
        self.assertEqual(hunter_lines[0]["seat"], 6)
        # 首夜猎人开枪后不再有猎人遗言；进入白天发言
        self.assertEqual(g.s["stage"], "day_speech")
        order = g.view()["talk_order"]
        self.assertNotIn(6, order)
        self.assertNotIn(1, order)

    def test_hunter_shoot_triggered_events(self):
        ai = ScriptedAI()
        ai.wolf_target = 6
        ai.hunter = {"target": 2, "words": "带走2号。"}
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        res = g.advance()
        types = [e["type"] for e in res["events"]]
        self.assertIn("hunter_shot", types)
        self.assertIn("death", types)
        # 被猎人带走的目标有 death 事件
        deaths = [e["seat"] for e in res["events"] if e["type"] == "death"]
        self.assertIn(6, deaths)
        self.assertIn(2, deaths)
        self.assertFalse(g.player(2)["alive"])

    def test_hunter_shoot_on_banish(self):
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.witch = {5: {"save": True}}
        ai.hunter = {"target": 1, "words": "我是猎人，带走1号。"}
        # 所有人投猎人 6 号
        ai.votes = {s: 6 for s in range(1, 9)}
        ai.speech_text = "我是好人，过。"
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "vote")
        submit(g, {"target": 6})  # 人类也投 6
        self.assertFalse(g.player(6)["alive"])
        self.assertFalse(g.player(1)["alive"])
        self.assertIn("开枪带走了 1号", "\n".join(g.s["log"]))
        # 白天被放逐的猎人开枪后仍可留遗言（AI）
        drive(g, until=lambda x: x.s["round"] == 2 or x.s["finished"])
        lw = [t for t in g.s["talks"] if t["kind"] == "last_words" and t["seat"] == 6]
        self.assertEqual(len(lw), 1)

    def test_hunter_can_skip(self):
        ai = ScriptedAI()
        ai.wolf_target = 6
        ai.hunter = {"target": None, "words": "我选择不开枪。"}
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        g.advance()
        self.assertFalse(g.player(6)["alive"])
        self.assertTrue(all(p["alive"] for p in g.s["players"] if p["role"] != "hunter"))
        self.assertIn("选择不开枪", "\n".join(g.s["log"]))


class TestVoting(unittest.TestCase):
    def test_vote_tie_pk_double_tie(self):
        ai = ScriptedAI()
        ai.wolf_target = 7

        def vote_fn(ctx, cands):
            seat = ctx["me"]["seat"]
            if len(cands) == 3 and set(cands) == {1, 6, 7}:
                if seat in (2, 3, 4):
                    return 1
                if seat in (5, 8):
                    return 6
                return 1
            if len(cands) == 2:
                return 1
            mapping = {1: 6, 2: 6, 3: 7, 4: 7, 5: 1, 6: 1, 7: 1, 8: 6}
            return mapping.get(seat, cands[0])

        ai.votes = {s: vote_fn for s in range(1, 9)}
        # 女巫首夜救下 7 号 → 平安夜；所有人存活
        ai.witch = {5: {"save": True}}
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "vote")
        res = submit(g, {"target": 7})  # 人类投 7：1、6、7 各 3 票
        vote_ev = [e for e in res["events"] if e["type"] == "vote"][0]
        self.assertEqual(vote_ev["tally"], {6: 3, 7: 3, 1: 3})
        self.assertEqual(g.s["day_state"]["pk"]["candidates"], [1, 6, 7])
        # 三个 AI PK 发言后，停在人类的 PK 投票
        self.assertTrue(any(e["type"] == "speech" and e.get("kind") == "pk" for e in res["events"]))
        need = g.s["need"]
        self.assertEqual(need["type"], "vote")
        self.assertTrue(need.get("pk"))
        self.assertEqual(sorted(need["candidates"]), [1, 6, 7])
        self.assertFalse(need["allow_abstain"])
        submit(g, {"target": 6})  # 人类 9 号投 6 → 1:3, 6:3 再次平票
        self.assertIn("PK 再次平票", "\n".join(g.s["log"]))
        self.assertIn("本轮无人出局", "\n".join(g.s["log"]))
        self.assertEqual(g.s["round"], 2)

    def test_vote_unique_banish_then_next_night(self):
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.witch = {5: {"save": True}}
        ai.votes = {s: 3 for s in range(1, 9)}
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "vote")
        res = submit(g, {"target": 3})
        self.assertFalse(g.player(3)["alive"])
        self.assertIn("3号", "".join(e.get("text", "") for e in res["events"] if e["type"] == "narrator"))
        # 被放逐者有遗言；随后进入第 2 夜
        drive(g, until=lambda x: x.s["round"] == 2 and x.s["stage"] != "night_start")
        lw = [t for t in g.s["talks"] if t["kind"] == "last_words" and t["seat"] == 3]
        self.assertEqual(len(lw), 1)
        self.assertEqual(g.s["round"], 2)

    def test_abstain_all_votes_no_banish(self):
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.witch = {5: {"save": True}}
        ai.votes = {s: "abstain" for s in range(1, 9)}
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "vote")
        res = submit(g, {"target": None})
        self.assertIn("本轮无人出局", "\n".join(g.s["log"]))
        self.assertEqual(g.s["round"], 2)
        self.assertTrue(g.player(9)["alive"])

    def test_vote_validation_and_version_conflict(self):
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.witch = {5: {"save": True}}
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "vote")
        # 错目标
        with self.assertRaises(GameError):
            submit(g, {"target": 9})
        # 过期 version
        with self.assertRaises(ConflictError):
            g.submit({"target": 1, "version": g.s["version"] - 1})
        # 合法提交后人类 1 号被放逐，进度推进到下一处需要人类操作
        res = submit(g, {"target": 1})
        self.assertIn("1号", "\n".join(g.s["log"]))
        self.assertFalse(g.player(1)["alive"])
        with self.assertRaises(ConflictError):
            g.submit({"target": 1, "version": res["state"]["version"] - 1})  # version 已过期
        g.s["need"] = None
        with self.assertRaises(ConflictError):
            submit(g, {"target": 1})  # 当前不需要操作


class TestFlowBasics(unittest.TestCase):
    def test_day_one_order_and_first_night_last_words(self):
        ai = ScriptedAI()
        ai.wolf_target = 7
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        g.advance()
        self.assertFalse(g.player(7)["alive"])
        # 首夜死者有遗言，然后第 1 天从 1 号开始、跳过 7 号
        drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "speak")
        self.assertTrue(any("请发表遗言" in t for t in g.s["log"]))
        lw = [t for t in g.s["talks"] if t["kind"] == "last_words"]
        self.assertEqual([t["seat"] for t in lw], [7])
        self.assertEqual(g.view()["talk_order"], [1, 2, 3, 4, 5, 6, 8, 9])
        self.assertIn("从 1 号开始发言", "\n".join(g.s["log"]))

    def test_round2_order_starts_after_death_and_no_last_words(self):
        ai = ScriptedAI()
        ai.wolf_target = lambda ctx, c: 9 if ctx["round"] == 1 else 8
        ai.witch = {5: {"save": True}}
        # 第 1 天把 2 号投出去 → 第 2 夜刀 8 → 第 2 天从 8 下一位存活 1 号开始? 8→9(活着? 9=human) 先看 9
        ai.votes = {s: 2 for s in range(1, 9)}
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "vote")
        submit(g, {"target": 2})
        drive(g, until=lambda x: x.s["round"] == 2 and x.s["need"] and x.s["need"]["type"] == "speak")
        # 第 2 夜 8 号出局：没有遗言；第 2 天从 9 号开始（8 的下一位）
        self.assertFalse(g.player(8)["alive"])
        self.assertEqual(g.view()["talk_order"][0], 9)
        lw8 = [t for t in g.s["talks"] if t["kind"] == "last_words" and t["seat"] == 8]
        self.assertEqual(lw8, [])
        self.assertIn("从 9 号开始发言", "\n".join(g.s["log"]))

    def test_human_wolf_flow(self):
        """玩家当狼：先由玩家指刀，AI 狼队友再针对指刀发表意见；一致同意则直接按指刀结算。"""
        ai = ScriptedAI()
        ai.wolf_target = 4
        ai.witch = {5: {"save": False}}
        g = make_game(STD_ROLES, human_seat=1, ai=ai)
        res = g.advance()
        need = g.s["need"]
        self.assertEqual(need["type"], "wolf_kill")
        self.assertEqual(need["step"], "nominate")
        self.assertEqual(need["seat"], 1)
        self.assertEqual(sorted(need["candidates"]), [1, 2, 3, 4, 5, 6, 7, 8, 9])  # 含自己与狼队友：允许自刀
        self.assertEqual(need["mates"], [2, 3])
        self.assertTrue(need["self_kill_allowed"])
        self.assertEqual(need["suggestions"], {})
        # 玩家还没指刀：AI 队友不抢跑，没有密聊、也没有定下刀口
        self.assertEqual([e for e in res["events"] if e.get("kind") == "wolf_chat"], [])
        self.assertIsNone(g.s["night_state"]["wolf_target"])
        self.assertEqual(res["state"]["human"]["teammates"][0]["seat"], 2)
        # 非法：目标不在候选里
        with self.assertRaises(GameError):
            submit(g, {"target": 99})
        # 玩家指刀 4 号 → AI 队友们针对指刀表态（2、3 号都同意）→ 直接按指刀结算
        res = submit(g, {"target": 4})
        chat_events = [e for e in res["events"] if e.get("kind") == "wolf_chat"]
        self.assertEqual([e["seat"] for e in chat_events], [2, 3])
        self.assertTrue(all("同意" in e["text"] and "4" in e["text"] for e in chat_events))
        self.assertFalse(g.player(4)["alive"])
        log = "\n".join(g.s["wolf_log"])
        self.assertIn("1号", log)
        self.assertIn("指刀", log)
        self.assertIn("狼队最终决定", log)
        rec = g.s["nights"][0]
        self.assertEqual(rec["wolf_nominee"], 4)
        self.assertEqual(rec["wolf_target"], 4)
        self.assertEqual(rec["wolf_votes"], [{"from": 2, "to": 4}, {"from": 3, "to": 4}])
        self.assertIn("你的指刀：1号→4号", g._build_review()["text"])

    def test_human_wolf_nominate_then_ai_disagree_requires_final_confirm(self):
        """玩家指刀后 AI 队友有不同意见：回到最终决定卡片（预选玩家的指刀目标），由玩家拍板。"""
        ai = ScriptedAI()
        ai.wolf_target = 5      # 队友想刀 5 号，与玩家的指刀不同
        ai.witch = {5: {"save": False}}
        g = make_game(STD_ROLES, human_seat=1, ai=ai)
        g.advance()
        self.assertEqual(g.s["need"]["step"], "nominate")
        res = submit(g, {"target": 4})
        chat_events = [e for e in res["events"] if e.get("kind") == "wolf_chat"]
        self.assertEqual([e["seat"] for e in chat_events], [2, 3])
        need = g.s["need"]
        self.assertEqual(need["type"], "wolf_kill")
        self.assertEqual(need["step"], "final")
        self.assertEqual(need["seat"], 1)
        self.assertEqual(need["nominee"], 4)             # 前端据此预选玩家的指刀
        self.assertEqual(need["suggestions"], {2: 5, 3: 5})
        self.assertTrue(g.player(4)["alive"])
        self.assertTrue(g.player(5)["alive"])
        self.assertIsNone(g.s["night_state"]["wolf_target"])
        # 玩家坚持指刀：最终仍刀 4 号
        submit(g, {"target": 4})
        self.assertFalse(g.player(4)["alive"])
        rec = g.s["nights"][0]
        self.assertEqual(rec["wolf_nominee"], 4)
        self.assertEqual(rec["wolf_target"], 4)
        self.assertEqual(rec["wolf_votes"], [{"from": 2, "to": 5}, {"from": 3, "to": 5}])
        self.assertIn("你的指刀：1号→4号", g._build_review()["text"])

    def test_human_wolf_disagree_override(self):
        """分歧时玩家可以在最终卡片改选 AI 队友建议的目标。"""
        ai = ScriptedAI()
        ai.wolf_target = 5
        ai.witch = {5: {"save": False}}
        g = make_game(STD_ROLES, human_seat=1, ai=ai)
        g.advance()
        submit(g, {"target": 4})
        need = g.s["need"]
        self.assertEqual((need["step"], need["nominee"]), ("final", 4))
        submit(g, {"target": 5})
        self.assertFalse(g.player(5)["alive"])
        self.assertTrue(g.player(4)["alive"])
        rec = g.s["nights"][0]
        self.assertEqual((rec["wolf_nominee"], rec["wolf_target"]), (4, 5))
        self.assertEqual(rec["wolf_votes"], [{"from": 2, "to": 5}, {"from": 3, "to": 5}])

    def test_human_last_wolf_single_step(self):
        """只剩人类一只狼（狼队友全出局）：没有队友可表态，保持一步选择。"""
        ai = ScriptedAI()
        ai.wolf_target = 4
        ai.witch = {5: {"save": False}}
        g = make_game(STD_ROLES, human_seat=1, ai=ai)
        for seat in (2, 3):
            p = g.player(seat)
            p["alive"] = False
            p["death"] = {"round": 0, "phase": "night", "causes": ["wolf"]}
        res = g.advance()
        need = g.s["need"]
        self.assertEqual((need["type"], need["step"], need["seat"]), ("wolf_kill", "final", 1))
        self.assertEqual(need["mates"], [])
        self.assertIsNone(need["nominee"])
        self.assertEqual(need["suggestions"], {})
        submit(g, {"target": 4})
        self.assertFalse(g.player(4)["alive"])

    def test_human_speak_and_validation(self):
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.witch = {5: {"save": True}}
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "speak")
        need = g.s["need"]
        self.assertEqual((need["kind"], need["seat"]), ("speech", 9))
        with self.assertRaises(GameError):
            submit(g, {"text": "   "})
        with self.assertRaises(GameError):
            submit(g, {"text": "啊" * 500})
        res = submit(g, {"text": "9号：我是好人，我怀疑 1 号。"})
        mine = [e for e in res["events"] if e["type"] == "speech" and e["mine"]]
        self.assertEqual(len(mine), 1)
        self.assertEqual(mine[0]["text"], "我是好人，我怀疑 1 号。")  # 去前缀
        self.assertTrue(any("9号" in t and "我是好人" in t for t in g.s["log"]))

    def test_human_hunter_need(self):
        ai = ScriptedAI()
        ai.wolf_target = 6  # 人类猎人被刀
        ai.witch = {5: {"save": False}}
        g = make_game(STD_ROLES, human_seat=6, ai=ai)
        g.advance()
        need = g.s["need"]
        self.assertEqual(need["type"], "hunter_shoot")
        self.assertEqual(sorted(need["candidates"]), [1, 2, 3, 4, 5, 7, 8, 9])
        with self.assertRaises(GameError):
            submit(g, {"target": 6})
        res = submit(g, {"target": 1, "words": "我是猎人，带走 1 号。"})
        self.assertFalse(g.player(1)["alive"])
        shot = [e for e in res["events"] if e["type"] == "hunter_shot"]
        self.assertEqual(shot[0]["target"], 1)

    def test_ai_seer_does_not_leak_events(self):
        # 人类是平民，预言家是 AI：查验结果不应出现在事件/日志中
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.seer_target = 1
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        res = g.advance()
        self.assertFalse(any(e["type"] == "private" for e in res["events"]))
        self.assertNotIn("查验结果", "\n".join(g.s["log"]))
        self.assertTrue(any(c["target"] == 1 and c["wolf"] for c in g.s["seer"]["checks"]))


if __name__ == "__main__":
    unittest.main(verbosity=2)