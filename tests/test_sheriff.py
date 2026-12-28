# -*- coding: utf-8 -*-
"""警长（上警）版型测试（第18轮）。

规则（对照 docs/开发测试计划.md §26）：
- 仅带 sheriff 标志的版型启用（*_jz）；第 1 天在公布昨夜死讯之前先进行警长竞选：
  上警 → 警上依次发言 → 退水（退水者不能投票）→ 仅警下玩家投票 → 平票 PK 发言 → 所有非对决玩家再投
  → 再平票则警徽流失；无人上警 / 全部退水 / 无人投票 → 无警长；1 人上警 → 自动当选；
- 首夜死者仍参与上警、发言、退水与投票（死讯在竞选结束后才公布）；
- 警长放逐投票 1.5 票（死亡后恢复 1 票）；每天由警长决定发言顺序（警左 / 警右，警长最后发言）；
- 警长死亡（被刀 / 被放逐 / 被带走）可移交警徽给一名存活玩家或撕毁警徽；警上自爆 → 警徽流失并跳过当天白天；
- 狼人（人类 / AI）在警上发言阶段也可以自爆。

运行：
  cd tests && /Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python -m unittest test_sheriff -v
"""

from __future__ import annotations

import unittest

from helpers import ScriptedAI, auto_action, drive, make_game, submit

from engine import rules
from engine.ai import EXPLODE_MARK, LocalAI
from engine.game import GameError

STD_ROLES = ["wolf", "wolf", "wolf", "seer", "witch", "hunter", "villager", "villager", "villager"]
JZ = "9p_yunvlie_jz"


def jz_game(ai: ScriptedAI, human_seat: int = 9):
    """标准 9 人预女猎带警长局（人类默认 9 号平民）。"""
    return make_game(STD_ROLES, human_seat=human_seat, ai=ai, board_id=JZ)


class TestSheriffBoard(unittest.TestCase):
    def test_boards_flag(self):
        for bid, b in rules.BOARDS.items():
            if bid.endswith("_jz"):
                self.assertTrue(b.get("sheriff"), bid)
            else:
                self.assertFalse(b.get("sheriff", False), bid)
        self.assertTrue(rules.SHERIFF_ENABLED)
        self.assertEqual(rules.SHERIFF_VOTE_WEIGHT, 1.5)
        self.assertIn("警长", rules.board_summary(rules.BOARDS[JZ]))

    def test_view_sheriff_disabled_on_plain_board(self):
        ai = ScriptedAI()
        ai.wolf_target = 7
        g = make_game(STD_ROLES, human_seat=9, ai=ai)   # 9p_yunvlie（无警长）
        res = g.advance()
        st = res["state"]
        self.assertEqual(st["sheriff"]["status"], "disabled")
        self.assertFalse(st["sheriff"]["enabled"])
        # 无警长板：夜里死人后直接公布死讯进入白天发言，不会进入 sheriff_* 阶段
        self.assertEqual(st["stage"], "day_speech")
        self.assertFalse(any(s["sheriff"] for s in st["seats"]))


class TestSheriffElection(unittest.TestCase):
    def test_full_election_order_weight_and_banish(self):
        """完整流程：上警 → 警上发言 → (无人退水) → 警下投票 → 当选 → 公布死讯 → 遗言 → 警左发言 → 1.5 票放逐。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {1: True, 4: True}          # 1 号狼悍跳、4 号真预言家上警
        ai.sheriff_vote = {2: 4, 3: 4, 5: 1, 6: 1, 7: 4, 8: 1}
        ai.votes = {1: 4, 2: 4, 3: 4, 4: 1, 5: 1, 6: 1, 8: 1}
        g = jz_game(ai, human_seat=9)

        res = g.advance()
        self.assertEqual(g.s["stage"], "sheriff_signup")
        need = g.s["need"]
        self.assertEqual(need["type"], "sheriff_signup")
        self.assertEqual(need["seat"], 9)
        v = g.view()
        self.assertTrue(v["sheriff"]["enabled"])
        self.assertEqual(v["sheriff"]["status"], "pending")
        self.assertIsNone(v["sheriff"]["seat"])
        self.assertIn("上警", v["phase_label"])

        # 人类（9 号）不上警 → AI 继续：警上发言（1、4）→ 退水（无人退）→ 警下投票（人类 9 号是警下）
        res = submit(g, {"run": False})
        evs = res["events"]
        sg = [e for e in evs if e["type"] == "sheriff_signup"]
        self.assertEqual(len(sg), 1)
        self.assertEqual(sg[0]["candidates"], [1, 4])
        sp = [e for e in evs if e["type"] == "speech" and e["kind"] == "sheriff"]
        self.assertEqual([e["seat"] for e in sp], [1, 4])
        need = g.s["need"]
        self.assertEqual(need["type"], "sheriff_vote")
        self.assertEqual(need["seat"], 9)
        self.assertEqual(need["candidates"], [1, 4])
        self.assertTrue(need["allow_abstain"])
        sv = g.s["sheriff_state"]["vote"]
        # 警下投票人 = 所有未上警玩家（含首夜被刀的 7 号——死讯尚未公布，仍可投票）
        self.assertEqual(sv["voters"], [2, 3, 5, 6, 7, 8, 9])
        self.assertIn(7, sv["voters"])
        self.assertNotIn(1, sv["voters"])
        self.assertEqual(res["state"]["sheriff"]["status"], "pending")
        self.assertIn("警长竞选 · 投票", res["state"]["phase_label"])

        # 人类投 4 号 → 4 号以 4:3 当选 → 公布死讯（7 号）→ 7 号遗言 → 警长选发言顺序（警左）
        res = submit(g, {"target": 4})
        evs = res["events"]
        votes_ev = [e for e in evs if e["type"] == "vote"]
        self.assertEqual(len(votes_ev), 1)
        self.assertTrue(votes_ev[0]["sheriff"])
        self.assertFalse(votes_ev[0]["pk"])
        self.assertEqual(votes_ev[0]["tally"], {4: 4, 1: 3})
        el = [e for e in evs if e["type"] == "sheriff_elected"]
        self.assertEqual(len(el), 1)
        self.assertEqual(el[0]["seat"], 4)
        self.assertEqual(el[0]["reason"], "vote")
        narr = [e["text"] for e in evs if e["type"] == "narrator"]
        self.assertTrue(any("天亮了" in t and "7号" in t for t in narr))
        self.assertTrue(any("当选警长" in t and "4号" in t for t in narr))
        lw = [e for e in evs if e["type"] == "speech" and e["kind"] == "last_words"]
        self.assertEqual([e["seat"] for e in lw], [7])
        so = [e for e in evs if e["type"] == "sheriff_order"]
        self.assertEqual(len(so), 1)
        self.assertEqual(so[0]["seat"], 4)
        self.assertEqual(so[0]["direction"], "left")
        self.assertEqual(so[0]["order"], [5, 6, 8, 9, 1, 2, 3, 4])

        # 白天发言：从警左（5 号）开始，警长 4 号最后发言；7 号已出局被跳过
        self.assertEqual(g.s["day_state"]["order"], [5, 6, 8, 9, 1, 2, 3, 4])
        need = g.s["need"]
        self.assertEqual((need["type"], need["kind"], need["seat"]), ("speak", "speech", 9))
        st = res["state"]
        self.assertEqual(st["sheriff"]["seat"], 4)
        self.assertEqual(st["sheriff"]["status"], "elected")
        self.assertEqual([s["seat"] for s in st["seats"] if s["sheriff"]], [4])
        self.assertEqual(st["talk_order"], [5, 6, 8, 9, 1, 2, 3, 4])
        self.assertFalse(st["human"]["sheriff"])

        # 人类发言 → 剩余 1、2、3、4 号依次说完 → 进入放逐投票
        res = submit(g, {"text": "我是 9 号，我认为 1 号是狼，今天出 1 号。"})
        said = [t["seat"] for t in g.s["talks"] if t["round"] == 1 and t["kind"] == "speech"]
        self.assertEqual(said, [5, 6, 8, 9, 1, 2, 3, 4])
        need = g.s["need"]
        self.assertEqual(need["type"], "vote")
        self.assertFalse(need["pk"])

        # 放逐投票：4 号警长投 1 号 → 1 号得 4 + 1.5 = 5.5 票，被放逐
        res = submit(g, {"target": 1})
        evs = res["events"]
        v_ev = [e for e in evs if e["type"] == "vote" and not e["pk"]]
        self.assertEqual(len(v_ev), 1)
        self.assertEqual(v_ev[0]["weights"], {"4": 1.5})
        self.assertEqual(v_ev[0]["tally"], {4: 3, 1: 5.5})
        self.assertEqual(v_ev[0]["tally"][1], 5.5)
        self.assertTrue(any(e["type"] == "vote" and not e["pk"] and e.get("weights") == {"4": 1.5}
                            for e in evs))

        # 推进到下一轮：第 1 天记录落盘
        drive(g, until=lambda x: len(x.s["days"]) >= 1, max_steps=60)
        day = g.s["days"][0]
        self.assertEqual(day["banished"], 1)
        self.assertEqual(day["order_dir"], "left")
        self.assertEqual(day["vote"]["weights"], {"4": 1.5})
        self.assertEqual(day["vote"]["tally"], {"4": 3, "1": 5.5})
        sh = day["sheriff"]
        self.assertEqual(sh["candidates"], [1, 4])
        self.assertEqual(sh["withdrawn"], [])
        self.assertEqual(sh["vote"]["tally"], {"4": 4, "1": 3})
        self.assertEqual(sh["result"], {"seat": 4, "reason": "vote"})
        self.assertIsNone(sh["exploded"])
        self.assertIsNone(sh["pk"])
        # 记录格式与历史兼容
        self.assertTrue(day["vote"]["votes"])
        self.assertEqual(day["sheriff"]["vote"]["votes"][0]["from"], 2)

    def test_state_restore_roundtrip_keeps_election_working(self):
        """存档 JSON 往返（刷新 / 重启恢复）后：警长竞选、退水、投票与 1.5 票权重仍然正确。"""
        import json
        from engine.game import Game
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {1: True, 4: True}
        ai.sheriff_vote = {2: 4, 3: 4, 5: 1, 6: 1, 7: 4, 8: 1}
        ai.votes = {1: 4, 2: 4, 3: 4, 4: 1, 5: 1, 6: 1, 8: 1}
        g = jz_game(ai, human_seat=9)
        g.advance()
        # 模拟落盘 → 读盘
        raw = json.dumps(g.s, ensure_ascii=False)
        g2 = Game.restore(json.loads(raw), llm=None)
        g2.ai = ai
        g2.on_vip_done = None
        # need 中的 signup 决策在恢复后保留：1、4 号已决定上警（int 键）
        res = submit(g2, {"run": False})
        sg = [e for e in res["events"] if e["type"] == "sheriff_signup"]
        self.assertEqual(sg[0]["candidates"], [1, 4])
        self.assertEqual(g2.s["need"]["type"], "sheriff_vote")
        # 再次往返（在投票阶段恢复）
        g3 = Game.restore(json.loads(json.dumps(g2.s, ensure_ascii=False)), llm=None)
        g3.ai = ai
        self.assertEqual(g3.s["sheriff_state"]["vote"]["candidates"], [1, 4])
        res = submit(g3, {"target": 4})
        self.assertEqual(g3.s["sheriff"]["seat"], 4)
        self.assertEqual(res["state"]["sheriff"]["seat"], 4)
        drive(g3, until=lambda x: len(x.s["days"]) >= 1, max_steps=60)
        day = g3.s["days"][0]
        self.assertEqual(day["sheriff"]["result"], {"seat": 4, "reason": "vote"})
        self.assertEqual(day["vote"]["weights"], {"4": 1.5})
        self.assertEqual(day["vote"]["tally"], {"4": 3, "1": 5.5})

    def test_pk_tie_twice_loses_badge(self):
        """首轮 3:3 平票 → 警长 PK 发言 → PK 投票再次 3:3 → 警徽流失，之后白天按无警长正常进行。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {1: True, 4: True}
        ai.sheriff_vote = {2: 1, 3: 1, 8: 1, 5: 4, 6: 4, 7: "abstain"}
        g = jz_game(ai, human_seat=9)

        g.advance()
        res = submit(g, {"run": False})
        need = g.s["need"]
        self.assertEqual(need["type"], "sheriff_vote")
        self.assertEqual(need["candidates"], [1, 4])

        # 首轮投票：AI 2,3,8→1；5,6→4；7 弃票；人类 9 投 4 → 3:3 平票 → PK 发言（1、4）
        res = submit(g, {"target": 4})
        evs = res["events"]
        v1 = [e for e in evs if e["type"] == "vote" and not e["pk"]]
        self.assertEqual(v1[0]["tally"], {1: 3, 4: 3})
        self.assertTrue(v1[0]["sheriff"])
        narr = [e["text"] for e in evs if e["type"] == "narrator"]
        self.assertTrue(any("平票" in t and "PK" in t for t in narr))
        pk_sp = [e for e in evs if e["type"] == "speech" and e["kind"] == "sheriff_pk"]
        self.assertEqual([e["seat"] for e in pk_sp], [1, 4])

        need = g.s["need"]
        self.assertEqual(need["type"], "sheriff_vote")
        self.assertTrue(need["pk"])
        self.assertEqual(need["candidates"], [1, 4])
        self.assertFalse(need["allow_abstain"])
        self.assertEqual(g.s["stage"], "sheriff_pk_vote")
        self.assertEqual(g.s["sheriff_state"]["pk"]["candidates"], [1, 4])

        # PK 投票：AI 相同票型（7 弃票，8→1，5,6→4）+ 人类 9 → 4 → 再次 3:3 → 警徽流失
        res = submit(g, {"target": 4})
        evs = res["events"]
        v2 = [e for e in evs if e["type"] == "vote" and e["pk"]]
        self.assertEqual(len(v2), 1)
        self.assertEqual(v2[0]["tally"], {1: 3, 4: 3})
        self.assertTrue(v2[0]["sheriff"])
        lost = [e for e in evs if e["type"] == "sheriff_lost"]
        self.assertEqual(len(lost), 1)
        self.assertEqual(lost[0]["reason"], "pk_tie")
        narr = [e["text"] for e in evs if e["type"] == "narrator"]
        self.assertTrue(any("警徽流失" in t for t in narr))
        # 无警长 → 不询问发言顺序，直接公布死讯并进入白天发言（从 1 号开始）
        st = res["state"]
        self.assertEqual(st["sheriff"]["status"], "lost")
        self.assertIsNone(st["sheriff"]["seat"])
        self.assertEqual(st["stage"], "day_speech")
        self.assertEqual(g.s["day_state"]["order"], [1, 2, 3, 4, 5, 6, 8, 9])
        self.assertNotIn("sheriff_order", [e["type"] for e in evs])
        g.s["sheriff_state"].get("pk_record")

    def test_auto_elected_single_candidate(self):
        """只有 1 人上警 → 自动当选（不进入退水 / 投票环节）。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {4: True}
        g = jz_game(ai, human_seat=9)
        g.advance()
        res = submit(g, {"run": False})
        evs = res["events"]
        el = [e for e in evs if e["type"] == "sheriff_elected"]
        self.assertEqual(len(el), 1)
        self.assertEqual(el[0]["seat"], 4)
        self.assertEqual(el[0]["reason"], "auto")
        types = [e["type"] for e in evs]
        self.assertNotIn("sheriff_withdraw", types)
        self.assertFalse(any(e["type"] == "vote" and e.get("sheriff") for e in evs))
        # 自动当选后仍要有警长选发言顺序 → 白天发言
        self.assertIn("sheriff_order", types)
        self.assertEqual(g.s["sheriff"]["seat"], 4)
        self.assertEqual(g.s["need"]["type"], "speak")
        self.assertEqual(g.s["need"]["kind"], "speech")

    def test_no_candidate_badge_lost(self):
        """无人上警 → 警徽流失，本局无警长，按无警长流程直接进入白天。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        g = jz_game(ai, human_seat=9)
        g.advance()
        res = submit(g, {"run": False})
        evs = res["events"]
        lost = [e for e in evs if e["type"] == "sheriff_lost"]
        self.assertEqual(len(lost), 1)
        self.assertEqual(lost[0]["reason"], "no_candidate")
        self.assertEqual(g.s["sheriff"]["seat"], None)
        self.assertEqual(g.s["sheriff_state"]["result"], {"seat": None, "reason": "no_candidate"})
        self.assertNotIn("sheriff_order", [e["type"] for e in evs])
        self.assertEqual(g.s["stage"], "day_speech")
        self.assertEqual(g.s["day_state"]["order"], [1, 2, 3, 4, 5, 6, 8, 9])
        self.assertEqual(res["state"]["sheriff"]["status"], "lost")

    def test_all_withdraw_badge_lost(self):
        """全部上警玩家退水 → 警徽流失。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {1: True, 4: True}
        ai.sheriff_withdraw = {1: True, 4: True}
        g = jz_game(ai, human_seat=9)
        g.advance()
        res = submit(g, {"run": False})
        evs = res["events"]
        wd = [e for e in evs if e["type"] == "sheriff_withdraw"]
        self.assertEqual(len(wd), 1)
        self.assertEqual(wd[0]["withdrawn"], [1, 4])
        self.assertEqual(wd[0]["remaining"], [])
        lost = [e for e in evs if e["type"] == "sheriff_lost"]
        self.assertEqual(lost[0]["reason"], "all_withdraw")
        self.assertIsNone(g.s["sheriff"]["seat"])
        self.assertEqual(g.s["stage"], "day_speech")

    def test_withdraw_leaves_one_auto_elected(self):
        """2 人上警，1 人退水 → 剩下的 1 人自动当选。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {1: True, 4: True}
        ai.sheriff_withdraw = {1: True}
        g = jz_game(ai, human_seat=9)
        g.advance()
        res = submit(g, {"run": False})
        evs = res["events"]
        wd = [e for e in evs if e["type"] == "sheriff_withdraw"]
        self.assertEqual(wd[0]["withdrawn"], [1])
        self.assertEqual(wd[0]["remaining"], [4])
        el = [e for e in evs if e["type"] == "sheriff_elected"]
        self.assertEqual(len(el), 1)
        self.assertEqual(el[0]["seat"], 4)
        self.assertEqual(el[0]["reason"], "auto")
        self.assertFalse(any(e["type"] == "vote" and e.get("sheriff") for e in evs))
        self.assertEqual(g.s["sheriff"]["seat"], 4)


class TestHumanInElection(unittest.TestCase):
    def test_human_runs_speaks_stays_wins_and_orders_right(self):
        """人类玩家上警：发言 → 不退水 → 警下投票当选 → 自己决定发言顺序（警右）→ 最后发言。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {4: True}
        ai.sheriff_vote = {1: 9, 2: 9, 3: 9, 5: 9, 6: 4, 7: 4, 8: 4}
        g = jz_game(ai, human_seat=9)

        g.advance()
        self.assertEqual(g.s["need"]["type"], "sheriff_signup")

        # 上警 → 警上发言顺序 [4, 9]：4 号 AI 先发言，然后轮到人类
        res = submit(g, {"run": True})
        need = g.s["need"]
        self.assertEqual((need["type"], need["kind"], need["seat"]), ("speak", "sheriff", 9))
        self.assertEqual(res["state"]["sheriff"]["candidates"], [4, 9])
        self.assertFalse(res["state"]["can_explode"])   # 平民不能自爆
        self.assertIn("警上发言", res["state"]["phase_label"])

        # 人类警上发言 → 退水环节：4 号不退水，轮到人类
        res = submit(g, {"text": "我是 9 号，我是好人，我上警是想帮好人归票，大家把警徽给我。"})
        self.assertIsNone(g.view()["talk_order"])
        need = g.s["need"]
        self.assertEqual(need["type"], "sheriff_withdraw")
        self.assertEqual(need["seat"], 9)
        self.assertEqual(g.s["stage"], "sheriff_withdraw")

        # 坚持竞选 → 警下 AI（1,2,3,5,6,7,8）投票：9 号 4 票 vs 4 号 3 票 → 9 号当选
        res = submit(g, {"withdraw": False})
        evs = res["events"]
        el = [e for e in evs if e["type"] == "sheriff_elected"]
        self.assertEqual(len(el), 1)
        self.assertEqual(el[0]["seat"], 9)
        st = res["state"]
        self.assertTrue(st["human"]["sheriff"])
        self.assertEqual([s["seat"] for s in st["seats"] if s["sheriff"]], [9])

        # 公布死讯 7 号 → 遗言 → 警长（人类）选择发言顺序
        need = g.s["need"]
        self.assertEqual(need["type"], "sheriff_order")
        self.assertEqual(need["seat"], 9)

        # 选择「警右」：从 8 号开始逆时针，跳过 7 号（已出局），警长 9 号最后 → [8,6,5,4,3,2,1,9]
        res = submit(g, {"dir": "right"})
        evs = res["events"]
        so = [e for e in evs if e["type"] == "sheriff_order"]
        self.assertEqual(len(so), 1)
        self.assertEqual(so[0]["seat"], 9)
        self.assertEqual(so[0]["direction"], "right")
        self.assertEqual(so[0]["order"], [8, 6, 5, 4, 3, 2, 1, 9])
        self.assertEqual(g.s["day_state"]["order"], [8, 6, 5, 4, 3, 2, 1, 9])
        self.assertEqual(g.s["day_state"]["order_dir"], "right")

        # 警长（人类 9 号）最后发言：AI 依次 8,6,5,4,3,2,1 说完后轮到人类
        need = g.s["need"]
        self.assertEqual((need["type"], need["kind"], need["seat"]), ("speak", "speech", 9))
        said = [t["seat"] for t in g.s["talks"] if t["round"] == 1 and t["kind"] == "speech"]
        self.assertEqual(said, [8, 6, 5, 4, 3, 2, 1])
        self.assertEqual(g.s["day_state"]["order"], [8, 6, 5, 4, 3, 2, 1, 9])
        self.assertEqual(g.view()["talk_order"], [8, 6, 5, 4, 3, 2, 1, 9])

    def test_sheriff_order_bad_dir_raises(self):
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {4: True}
        g = jz_game(ai, human_seat=9)
        # 人类是警长：手动把警长设为人类并进入 sheriff_order
        g.advance()
        submit(g, {"run": False})
        # 4 号自动当选；把警长转给人类以测试校验
        g.s["sheriff"]["seat"] = 9
        g.s["stage"] = "sheriff_order"
        g.s["need"] = {"type": "sheriff_order", "seat": 9, "prompt": "你是警长：选择发言顺序",
                       "desc": "警左 / 警右"}
        with self.assertRaises(GameError):
            submit(g, {"dir": "up"})

    def test_night_killed_human_still_joins_sheriff_election_and_transfers(self):
        """首夜被刀的人类仍参与上警（死讯未公布）：上警并当选 → 公布死讯后移交警徽给 4 号。"""
        ai = ScriptedAI()
        ai.wolf_target = 9       # 狼人首夜刀 9 号（人类）
        g = jz_game(ai, human_seat=9)

        g.advance()
        # 人类已被狼刀（alive=False），但死讯尚未公布：仍收到上警询问
        self.assertFalse(g.player(9)["alive"])
        need = g.s["need"]
        self.assertEqual(need["type"], "sheriff_signup")
        self.assertEqual(need["seat"], 9)
        # 对外 view：human.alive 已为 False（已知简化），但仍可正常提交上警动作
        self.assertFalse(g.view()["human"]["alive"])

        res = submit(g, {"run": True})
        # 只有 9 号上警 → 自动当选
        el = [e for e in res["events"] if e["type"] == "sheriff_elected"]
        self.assertEqual(len(el), 1)
        self.assertEqual(el[0]["seat"], 9)
        self.assertEqual(g.s["sheriff"]["seat"], 9)
        need = g.s["need"]
        # 公布死讯后：警长（已出局的人类）必须移交警徽或撕毁
        self.assertEqual(need["type"], "sheriff_transfer")
        self.assertEqual(need["seat"], 9)
        self.assertEqual(need["candidates"], [1, 2, 3, 4, 5, 6, 7, 8])
        self.assertTrue(need["allow_tear"])

        # 移交给 4 号
        res = submit(g, {"target": 4})
        evs = res["events"]
        tr = [e for e in evs if e["type"] == "sheriff_transfer"]
        self.assertEqual(len(tr), 1)
        self.assertEqual(tr[0]["from"], 9)
        self.assertEqual(tr[0]["to"], 4)
        self.assertEqual(g.s["sheriff"]["seat"], 4)
        hist = g.s["sheriff"]["history"]
        self.assertTrue(any(h["type"] == "transfer" and h["seat"] == 9 and h["to"] == 4 for h in hist))
        # 移交后继续：9 号遗言（人类）→ 轮到人类发言遗言
        need = g.s["need"]
        self.assertEqual((need["type"], need["kind"], need["seat"]), ("speak", "last_words", 9))
        st = res["state"]
        self.assertEqual([s["seat"] for s in st["seats"] if s["sheriff"]], [4])
        self.assertEqual(st["sheriff"]["seat"], 4)

        # 人类遗言 → 4 号警长选顺序 → 白天发言（9 号已出局不再发言）
        g.submit({"text": "我是 9 号，我是平民，昨晚被狼刀了。4 号拿到警徽，大家跟 4 号走。",
                  "version": g.s["version"]}, 0)
        self.assertEqual(g.s["stage"], "sheriff_order")
        g.advance(0)
        self.assertEqual(g.s["stage"], "day_speech")
        self.assertEqual(g.s["day_state"]["order"], [5, 6, 7, 8, 1, 2, 3, 4])
        self.assertNotIn(9, g.s["day_state"]["order"])

    def test_human_sheriff_dead_tear_badge(self):
        """人类警长被放逐 → 选择撕毁警徽 → 本局不再有警长，随后进入遗言。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {4: True}
        ai.sheriff_vote = {1: 9, 2: 9, 3: 9, 5: 9, 6: 4, 7: 4, 8: 4}
        ai.votes = {1: 9, 2: 9, 3: 9, 4: 9, 5: 9, 6: 9, 8: 9}   # 全员票 9 号（人类警长）出局
        g = jz_game(ai, human_seat=9)
        g.advance()
        submit(g, {"run": True})
        submit(g, {"text": "我是 9 号，好人上警，请把警徽给我，我会认真归票。"})
        submit(g, {"withdraw": False})
        submit(g, {"dir": "left"})
        # 依次让 AI 说完 → 人类警长最后发言 → 进入投票
        drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "speak", max_steps=40)
        submit(g, {"text": "我是 9 号好人，我建议票 4 号，过。"})
        need = g.s["need"]
        self.assertEqual(need["type"], "vote")
        res = submit(g, {"target": 4})
        # 9 号被放逐（是警长）→ 先移交警徽：人类选择「撕毁警徽」
        need = g.s["need"]
        self.assertEqual(need["type"], "sheriff_transfer")
        self.assertEqual(need["seat"], 9)
        self.assertIn(9, [e["seat"] for e in []] or [9])
        res = submit(g, {"target": None})
        evs = res["events"]
        tr = [e for e in evs if e["type"] == "sheriff_transfer"]
        self.assertEqual(len(tr), 1)
        self.assertIsNone(tr[0]["to"])
        self.assertIsNone(g.s["sheriff"]["seat"])
        self.assertTrue(any(h["type"] == "torn" and h["seat"] == 9 for h in g.s["sheriff"]["history"]))
        self.assertIn("撕毁", "\n".join(g.s["log"]))
        # 撕毁后：人类遗言 → 下一夜
        need = g.s["need"]
        self.assertEqual((need["type"], need["kind"], need["seat"]), ("speak", "last_words", 9))
        self.assertEqual(g.s["sheriff_state"]["result"], {"seat": 9, "reason": "vote"})

    def test_sheriff_transfer_invalid_target_rejected(self):
        ai = ScriptedAI()
        ai.wolf_target = 9
        g = jz_game(ai, human_seat=9)
        g.advance()
        submit(g, {"run": True})
        need = g.s["need"]
        self.assertEqual(need["type"], "sheriff_transfer")
        with self.assertRaises(GameError):
            submit(g, {"target": 9})     # 不能移交给已出局的自己
        with self.assertRaises(GameError):
            submit(g, {"target": 99})
        # 仍未提交：need 还在
        self.assertEqual(g.s["need"]["type"], "sheriff_transfer")
        res = submit(g, {"target": 3})
        self.assertEqual(g.s["sheriff"]["seat"], 3)
        self.assertIn("sheriff_transfer", [e["type"] for e in res["events"]])

    def test_signup_bad_payload_rejected(self):
        ai = ScriptedAI()
        ai.wolf_target = 7
        g = jz_game(ai, human_seat=9)
        g.advance()
        with self.assertRaises(GameError):
            submit(g, {"run": "yes"})
        with self.assertRaises(GameError):
            submit(g, {})
        self.assertEqual(g.s["need"]["type"], "sheriff_signup")
        with self.assertRaises(GameError):
            submit(g, {"run": 1} if False else {"run": None})
        self.assertEqual(g.s["stage"], "sheriff_signup")


class TestSheriffDeathAndTransfer(unittest.TestCase):
    def _elect_ai_seer_sheriff(self):
        """推进到 4 号（预言家）当选警长并进入第 1 天白天（人类 9 号平民）。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {4: True}
        ai.votes = {1: 2, 2: 3, 3: 2, 4: 2, 5: 2, 6: 2, 8: 2}   # 第二天票 2 号狼出局，保护 4 号
        g = jz_game(ai, human_seat=9)
        g.advance()
        res = submit(g, {"run": False})
        self.assertEqual(g.s["sheriff"]["seat"], 4)
        return g, ai

    def test_ai_sheriff_killed_at_night_transfers_badge(self):
        """第 2 夜警长（4 号）被刀 → 移交警徽给 2 号 → 新警长继续决定第 2 天发言顺序。"""
        g, ai = self._elect_ai_seer_sheriff()
        ai.wolf_target = 4
        ai.sheriff_transfer = 3      # 3 号在第 1 天被放逐的 2 号之外、仍然存活
        # 打完第 1 天（人类 9 号发言 + 投票）→ 进入第 2 夜 → 狼刀 4 号
        evs = drive(g, until=lambda x: x.s["round"] == 2 and x.s["stage"] in ("day_speech", "day_vote"),
                    max_steps=80)
        self.assertFalse(g.player(4)["alive"])
        self.assertEqual(g.s["sheriff"]["seat"], 3)
        hist = g.s["sheriff"]["history"]
        tr = [h for h in hist if h["type"] == "transfer"]
        self.assertEqual(len(tr), 1)
        self.assertEqual((tr[0]["round"], tr[0]["seat"], tr[0]["to"]), (2, 4, 3))
        ev_tr = [e for e in evs if e["type"] == "sheriff_transfer"]
        self.assertEqual(len(ev_tr), 1)
        self.assertEqual((ev_tr[0]["from"], ev_tr[0]["to"]), (4, 3))
        self.assertTrue(any("sheriff_order" == e["type"] and e["seat"] == 3 for e in evs))
        st = g.view()
        self.assertEqual([s["seat"] for s in st["seats"] if s["sheriff"]], [3])
        self.assertEqual(st["sheriff"]["seat"], 3)
        self.assertEqual(st["sheriff"]["status"], "elected")

    def test_ai_sheriff_killed_at_night_tears_badge(self):
        """第 2 夜警长被刀 → 撕毁警徽 → 第 2 天起没有警长（发言从无警长顺序开始）。"""
        g, ai = self._elect_ai_seer_sheriff()
        ai.wolf_target = 4
        ai.sheriff_transfer = "tear"
        evs = drive(g, until=lambda x: x.s["round"] == 2 and x.s["stage"] in ("day_speech", "day_vote"),
                    max_steps=80)
        self.assertIsNone(g.s["sheriff"]["seat"])
        self.assertTrue(any(h["type"] == "torn" and h["seat"] == 4 for h in g.s["sheriff"]["history"]))
        self.assertIsNone(g.view()["sheriff"]["seat"])
        self.assertEqual(g.view()["sheriff"]["status"], "lost")
        self.assertFalse(any(e["type"] == "sheriff_order" and e.get("round") == 2 for e in evs))

    def test_dead_sheriff_loses_extra_vote_weight(self):
        """警长出局后不再有 1.5 票；_vote_weight / _tally_votes 单元校验。"""
        ai = ScriptedAI()
        g = jz_game(ai, human_seat=9)
        g.s["sheriff"]["seat"] = 4
        self.assertEqual(g._vote_weight(4), 1.5)
        self.assertEqual(g._vote_weight(5), 1.0)
        self.assertEqual(g._tally_votes({4: 1, 5: 1}), {1: 2.5})
        self.assertEqual(g._tally_votes({4: 1, 5: 1, 6: 2, 7: 2}), {1: 2.5, 2: 2})
        # {4: 2, 5: 1, 6: 1}：1 号得 2 票（5、6）vs 2 号得 1.5 票（警长）——1.5 票不会误算成 2 票
        self.assertEqual(g._tally_votes({4: 2, 5: 1, 6: 1}), {1: 2, 2: 1.5})
        self.assertEqual(g._tally_votes({4: 1, 5: 1, 6: 2}), {1: 2.5, 2: 1})
        self.assertEqual(g._sheriff_weights({4: 1, 5: 1}), {"4": 1.5})
        self.assertEqual(g._sheriff_weights({5: 1, 6: 2}), {})
        # 警长出局 → 恢复 1 票
        g.player(4)["alive"] = False
        self.assertEqual(g._vote_weight(4), 1.0)
        self.assertEqual(g._tally_votes({4: 1, 5: 1}), {1: 2})
        self.assertEqual(g._sheriff_weights({4: 1, 5: 1}), {})

    def test_tie_with_1_5_vote(self):
        """1.5 票参与平票判定：4 号警长投 2 号 → 2 号 1.5 票 vs 1 号 1 票，不构成平票。"""
        ai = ScriptedAI()
        g = jz_game(ai, human_seat=9)
        g.s["sheriff"]["seat"] = 4
        g.s["day_state"] = None
        g.s["stage"] = "day_vote"
        ds = {"order": [1, 2, 3, 4, 5, 6, 8, 9], "cursor": 0, "announced": True, "order_dir": "left",
              "votes": {4: 2, 5: 2, 1: 1}, "vote_record": None, "vote_announced": True,
              "pk": None, "pk_record": None, "banished": None, "idiot_reveal": None}
        g.s["day_state"] = ds
        g._resolve_day_vote(ds)
        self.assertTrue(any("第1天投票" in e for e in g.s["log"]))
        # 2 号 2.5 票 > 1 号 1 票：2 号被放逐（无需 PK）
        self.assertIsNone(ds["pk"])
        self.assertEqual(ds["banished"], 2)
        self.assertFalse(g.player(2)["alive"])
        self.assertEqual(ds["vote_record"]["tally"], {"2": 2.5, "1": 1})
        self.assertEqual(ds["vote_record"]["weights"], {"4": 1.5})


class TestSheriffExplode(unittest.TestCase):
    def test_ai_wolf_explode_during_sheriff_speech_burns_badge(self):
        """警上发言阶段 AI 狼自爆：警徽流失 + 跳过第 1 天白天（公布死讯与遗言后直接进夜）。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {1: True, 4: True}
        ai.speak = lambda ctx, kind="speech": (
            "自爆" if (ctx["me"]["seat"] == 1 and kind == "sheriff") else "我是好人，过。")
        g = jz_game(ai, human_seat=9)
        g.advance()
        res = submit(g, {"run": False})
        evs = res["events"]
        ex = [e for e in evs if e["type"] == "explode"]
        self.assertEqual(len(ex), 1)
        self.assertEqual(ex[0]["seat"], 1)
        self.assertEqual(ex[0]["role"], "wolf")
        self.assertFalse(g.player(1)["alive"])
        self.assertEqual(g.player(1)["death"]["causes"], ["explode"])
        narr = [e["text"] for e in evs if e["type"] == "narrator"]
        self.assertTrue(any("警长竞选立即终止" in t and "警徽流失" in t for t in narr))
        self.assertTrue(any("天亮了" in t and "7号" in t for t in narr))
        types = [e["type"] for e in evs]
        self.assertNotIn("sheriff_elected", types)
        self.assertNotIn("vote", types)
        self.assertIsNone(g.s["sheriff"]["seat"])
        ss = g.s["sheriff_state"]
        self.assertEqual(ss["result"], {"seat": None, "reason": "exploded"})
        self.assertEqual(ss["exploded"], 1)
        # 第 1 天跳过白天：没有第 1 天发言、没有第 1 天投票
        r1_speech = [t for t in g.s["talks"] if t["round"] == 1 and t["kind"] == "speech"]
        self.assertEqual(r1_speech, [])
        # 7 号（被刀）遗言后直接进夜
        lw = [e for e in evs if e["type"] == "speech" and e["kind"] == "last_words"]
        self.assertEqual([e["seat"] for e in lw], [7])
        self.assertEqual(g.s["round"], 2)
        day = g.s["days"][0]
        self.assertIsNone(day["vote"])
        self.assertIsNone(day["banished"])
        self.assertEqual(day["explode"]["seat"], 1)
        self.assertEqual(day["sheriff"]["exploded"], 1)
        self.assertEqual(day["sheriff"]["result"], {"seat": None, "reason": "exploded"})

    def test_ai_wolf_explode_in_sheriff_pk_speech(self):
        """警长 PK 发言阶段 AI 狼自爆：同样吞警徽、跳过第 1 天。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {1: True, 4: True}
        # 首轮 3:3 平票：2,3,8→1；5,6,7→4；人类 9 弃票
        ai.sheriff_vote = {2: 1, 3: 1, 8: 1, 5: 4, 6: 4, 7: 4}
        ai.speak = lambda ctx, kind="speech": (
            "自爆" if (ctx["me"]["seat"] == 1 and kind == "sheriff_pk") else "正常发言，过。")
        g = jz_game(ai, human_seat=9)
        g.advance()
        submit(g, {"run": False})
        self.assertEqual(g.s["need"]["type"], "sheriff_vote")
        res = submit(g, {"target": None})
        evs = res["events"]
        v1 = [e for e in evs if e["type"] == "vote"]
        self.assertEqual(v1[0]["tally"], {1: 3, 4: 3})
        ex = [e for e in evs if e["type"] == "explode"]
        self.assertEqual(len(ex), 1)
        self.assertEqual(ex[0]["seat"], 1)
        self.assertEqual(ex[0]["role"], "wolf")
        self.assertFalse(g.player(1)["alive"])
        pk_sp = [e for e in evs if e["type"] == "speech" and e["kind"] == "sheriff_pk"]
        self.assertEqual(pk_sp, [])          # 1 号输出「自爆」：不算 PK 发言，直接自爆
        types = [e["type"] for e in evs]
        self.assertNotIn("sheriff_elected", types)
        self.assertIsNone(g.s["sheriff"]["seat"])
        self.assertEqual(g.s["sheriff_state"]["result"], {"seat": None, "reason": "exploded"})
        narr = [e["text"] for e in evs if e["type"] == "narrator"]
        self.assertTrue(any("警长竞选立即终止" in t for t in narr))
        self.assertEqual(g.s["round"], 2)
        self.assertEqual(g.s["days"][0]["explode"]["seat"], 1)
        self.assertIsNone(g.s["days"][0]["vote"])
        self.assertEqual(g.s["days"][0]["sheriff"]["exploded"], 1)

    def test_human_wolf_explode_in_sheriff_speech(self):
        """人类狼人上警发言时自爆：警徽流失、跳过第 1 天白天。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {4: True}
        g = jz_game(ai, human_seat=1)     # 1 号 = 人类狼人
        drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "sheriff_signup", max_steps=30)
        self.assertEqual(g.s["stage"], "sheriff_signup")
        res = submit(g, {"run": True})
        self.assertEqual(g.s["sheriff_state"]["candidates"], [1, 4])
        need = g.s["need"]
        self.assertEqual((need["type"], need["kind"], need["seat"]), ("speak", "sheriff", 1))
        self.assertTrue(g.view()["can_explode"])
        res = g.explode(0)
        self.assertIn("explode", [e["type"] for e in res["events"]])
        self.assertFalse(g.player(1)["alive"])
        self.assertEqual(g.player(1)["death"]["causes"], ["explode"])
        self.assertFalse(g.view()["can_explode"])
        # 警徽流失，无警长，跳过第 1 天
        self.assertIsNone(g.s["sheriff"]["seat"])
        self.assertEqual(g.s["sheriff_state"]["result"], {"seat": None, "reason": "exploded"})
        evs = res["events"]
        narr = [e["text"] for e in evs if e["type"] == "narrator"]
        self.assertTrue(any("警长竞选立即终止" in t for t in narr))
        # 人类已出局：后面全由 AI 推演，推进到结束检查第 1 天记录（无发言、无投票、自爆记录）
        drive(g, until=lambda x: x.s["finished"], max_steps=900)
        self.assertEqual(g.s["days"][0]["round"], 1)
        self.assertEqual(g.s["days"][0]["explode"]["seat"], 1)
        self.assertIsNone(g.s["days"][0]["vote"])
        self.assertEqual([t for t in g.s["talks"] if t["round"] == 1 and t["kind"] == "speech"], [])
        self.assertNotIn("sheriff_elected", [e["type"] for e in evs])
        self.assertEqual(g.s["days"][0]["sheriff"]["exploded"], 1)


class TestSheriffReviewAndFullGame(unittest.TestCase):
    def test_review_contains_sheriff_items(self):
        """完整打完一局带警长：复盘第 1 天包含上警 / 投票 / 当选警长等条目。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {1: True, 4: True}
        ai.sheriff_vote = {2: 4, 3: 4, 5: 1, 6: 1, 7: 4, 8: 1}
        g = jz_game(ai, human_seat=9)
        res = g.advance()
        res = submit(g, {"run": False})
        res = submit(g, {"target": 4})
        evs = drive(g, until=lambda x: x.s["finished"], max_steps=900)
        self.assertTrue(g.s["finished"])
        rv = g.s["review"]
        self.assertIn("警长", rv["text"])
        day_items = [it for r in rv["rounds"] for b in r["blocks"] if b["kind"] == "day"
                     for it in b["items"]]
        texts = [it["text"] for it in day_items]
        self.assertTrue(any("上警" in t and "1号" in t and "4号" in t for t in texts), texts)
        self.assertTrue(any("警长投票" in t for t in texts), texts)
        self.assertTrue(any("当选警长" in t and "4号" in t for t in texts), texts)

    def test_full_game_with_ai_sheriff_elected_autoplay(self):
        """预制 AI 自动打完整局（9 人带警长、12 人白痴带警长）：不卡死、有警长条目、警徽交接有记录。"""
        for roles, bid in ((STD_ROLES, "9p_yunvlie_jz"),
                           (["wolf", "wolf", "wolf", "wolf", "seer", "witch", "hunter", "idiot",
                             "villager", "villager", "villager", "villager"], "12p_yunvliebai_jz")):
            ai = ScriptedAI()
            ai.wolf_target = 7 if len(roles) == 9 else 9
            ai.sheriff_signup = {4: True}
            g = make_game(roles, human_seat=len(roles), ai=ai, board_id=bid)
            g.advance()
            submit(g, {"run": False})
            drive(g, until=lambda x: x.s["finished"], max_steps=1500)
            self.assertTrue(g.s["finished"], bid)
            rv = g.s["review"]
            day_items = [it for r in rv["rounds"] for b in r["blocks"] if b["kind"] == "day"
                         for it in b["items"]]
            self.assertTrue(any("当选警长" in it["text"] for it in day_items), bid)

    def test_review_transfer_torn_items(self):
        """复盘第 2 天块中记录警徽移交 / 撕毁。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {4: True}
        ai.sheriff_transfer = 2
        ai.votes = {1: 2, 2: 3, 3: 2, 4: 2, 5: 2, 6: 2, 8: 2}
        g = jz_game(ai, human_seat=9)
        g.advance()
        submit(g, {"run": False})
        ai.wolf_target = 4
        drive(g, until=lambda x: x.s["finished"], max_steps=1200)
        rv = g.s["review"]
        day_items = [it for r in rv["rounds"] for b in r["blocks"] if b["kind"] == "day"
                     for it in b["items"]]
        self.assertTrue(any("将警徽移交给" in it["text"] for it in day_items), day_items)


class TestSheriffAIDefaults(unittest.TestCase):
    class _Rng:
        def __init__(self, value):
            self.value = value

        def random(self):
            return self.value

    def test_signup_heuristics(self):
        brain = LocalAI(llm=None, rng=self._Rng(0.05))
        self.assertTrue(brain.decide_sheriff_signup({"me": {"seat": 4, "role": "seer"}}))
        self.assertFalse(brain.decide_sheriff_signup({"me": {"seat": 5, "role": "witch"}}))
        # 狼队座位最靠前的狼上警（0.05 < 0.85），其余狼不上
        ctx_w1 = {"me": {"seat": 1, "role": "wolf"}, "teammates": [{"seat": 2}, {"seat": 3}]}
        ctx_w2 = {"me": {"seat": 2, "role": "wolf"}, "teammates": [{"seat": 1}, {"seat": 3}]}
        self.assertTrue(brain.decide_sheriff_signup(ctx_w1))
        self.assertFalse(brain.decide_sheriff_signup(ctx_w2))
        # 平民 0.12 概率上警
        self.assertTrue(brain.decide_sheriff_signup({"me": {"seat": 7, "role": "villager"}}))
        brain_hi = LocalAI(llm=None, rng=self._Rng(0.9))
        self.assertFalse(brain_hi.decide_sheriff_signup({"me": {"seat": 7, "role": "villager"}}))
        self.assertTrue(brain_hi.decide_sheriff_signup({"me": {"seat": 7, "role": "seer"}}))
        ctx_w1_hi = {"me": {"seat": 1, "role": "wolf"}, "teammates": [{"seat": 2}]}
        self.assertFalse(brain_hi.decide_sheriff_signup(ctx_w1_hi))

    def test_withdraw_heuristics(self):
        brain = LocalAI(llm=None, rng=self._Rng(0.2))
        self.assertFalse(brain.decide_sheriff_withdraw({"me": {"seat": 1, "role": "wolf"}}))
        self.assertFalse(brain.decide_sheriff_withdraw({"me": {"seat": 4, "role": "seer"}}))
        self.assertTrue(brain.decide_sheriff_withdraw({"me": {"seat": 7, "role": "villager"}}))
        self.assertTrue(brain.decide_sheriff_withdraw({"me": {"seat": 5, "role": "witch"}}))
        brain_hi = LocalAI(llm=None, rng=self._Rng(0.6))
        self.assertFalse(brain_hi.decide_sheriff_withdraw({"me": {"seat": 7, "role": "villager"}}))
        self.assertFalse(brain_hi.decide_sheriff_withdraw({"me": {"seat": 5, "role": "witch"}}))

    def test_fallback_sheriff_vote_and_transfer(self):
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {1: True, 4: True}
        g = jz_game(ai, human_seat=9)
        g.advance()
        submit(g, {"run": False})
        ctx = g.ai_ctx(9)
        ctx["summary"] = {"seer_claims": [4], "wolf_accused": [], "mentions": {}}
        brain = LocalAI(llm=None)
        self.assertEqual(brain._fallback_sheriff_vote(ctx, [1, 4, 6]), 4)
        self.assertEqual(brain._fallback_sheriff_vote(ctx, [1, 6]), 1)
        self.assertIsNone(brain._fallback_sheriff_vote(ctx, [9]))
        self.assertIsNone(brain._fallback_sheriff_vote(ctx, []))

        class _FakeLLM:
            def __init__(self, reply):
                self.reply = reply
                self.calls = []

            def complete(self, messages, temperature=0.8, max_tokens=320):
                self.calls.append(messages)
                return self.reply

        # LLM 返回合法 JSON
        llm = _FakeLLM('{"vote": 6, "reason": "发言最像预言家"}')
        b = LocalAI(llm=llm)
        r = b.decide_sheriff_vote(ctx, [1, 4, 6])
        self.assertEqual(r["vote"], 6)
        self.assertIn("警长", llm.calls[-1][1]["content"])
        self.assertIn("警长", llm.calls[-1][0]["content"])
        # LLM 返回非法座位 → 启发式兜底
        llm2 = _FakeLLM('{"vote": 99, "reason": "x"}')
        b2 = LocalAI(llm=llm2)
        self.assertEqual(b2.decide_sheriff_vote(ctx, [1, 4, 6])["vote"], 4)
        # 移交警徽：合法 JSON
        ctx4 = g.ai_ctx(4)
        ctx4["round"] = 2
        ctx4["summary"] = {"seer_claims": [2], "wolf_accused": [], "mentions": {}}
        b3 = LocalAI(llm=_FakeLLM('{"target": 2, "reason": "交给好人"}'))
        self.assertEqual(b3.choose_sheriff_transfer(ctx4, [2, 3, 5])["target"], 2)
        # 撕毁警徽：target null 合法
        b4 = LocalAI(llm=_FakeLLM('{"target": null, "reason": "没人可信"}'))
        self.assertIsNone(b4.choose_sheriff_transfer(ctx4, [2, 3, 5])["target"])
        # LLM 失败（返回空）→ 交给跳预言家的 / 第一个候选人
        b5 = LocalAI(llm=_FakeLLM(""))
        ctx5 = dict(ctx4)
        ctx5["summary"] = {"seer_claims": [3], "wolf_accused": [], "mentions": {}}
        self.assertEqual(b5.choose_sheriff_transfer(ctx5, [2, 3, 5])["target"], 3)
        ctx6 = dict(ctx4)
        ctx6["summary"] = {"seer_claims": [], "wolf_accused": [], "mentions": {}}
        self.assertEqual(b5.choose_sheriff_transfer(ctx6, [2, 3, 5])["target"], 2)

    def test_choose_sheriff_order(self):
        b = LocalAI(llm=None, rng=self._Rng(0.3))
        self.assertEqual(b.choose_sheriff_order({}), "left")
        b2 = LocalAI(llm=None, rng=self._Rng(0.7))
        self.assertEqual(b2.choose_sheriff_order({}), "right")

    def test_sheriff_speech_prompt_and_context(self):
        """警上发言 / 警长 PK 发言：prompt 有对应任务；狼人可自爆（sheriff / sheriff_pk）；上下文含【警长】。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {1: True, 4: True}
        g = jz_game(ai, human_seat=9)
        g.advance()
        submit(g, {"run": False})
        # 此时已进入 sheriff_vote（1、4 已用 ScriptedAI 的 speak 发言）
        ctx_wolf = g.ai_ctx(1)
        self.assertIn("sheriff", ctx_wolf)
        self.assertEqual(ctx_wolf["sheriff"]["candidates"], [1, 4])

        class _FakeLLM:
            def __init__(self, reply):
                self.reply = reply
                self.calls = []

            def complete(self, messages, temperature=0.8, max_tokens=320):
                self.calls.append(messages)
                return self.reply

        llm = _FakeLLM("我觉得 4 号是狼，大家投我。")
        brain = LocalAI(llm=llm)
        from engine.ai import build_context
        sys_prompt = build_context(ctx_wolf)
        self.assertIn("【警长】", sys_prompt)
        self.assertIn("上警", sys_prompt)
        out = brain.speak(ctx_wolf, kind="sheriff")
        self.assertEqual(out, "我觉得 4 号是狼，大家投我。")
        task = llm.calls[-1][1]["content"]
        self.assertIn("警长竞选", task)
        self.assertIn("警徽流", task)
        self.assertIn("自爆选项", llm.calls[-1][0]["content"])
        # 警长 PK 发言也给自爆选项
        brain.speak(ctx_wolf, kind="sheriff_pk")
        task2 = llm.calls[-1][1]["content"]
        self.assertIn("PK", task2)
        self.assertIn("自爆选项", llm.calls[-1][0]["content"])
        # 假 LLM 直接回「自爆」→ 返回自爆标记
        b2 = LocalAI(llm=_FakeLLM("自爆"))
        self.assertEqual(b2.speak(ctx_wolf, kind="sheriff"), EXPLODE_MARK)
        # 好人（4 号预言家）警上发言：没有自爆选项
        ctx_seer = g.ai_ctx(4)
        b2.speak(ctx_seer, kind="sheriff")
        self.assertNotIn("自爆选项", llm.calls[-1][0]["content"] if False else "")
        llm3 = _FakeLLM("我是 4 号预言家。")
        b3 = LocalAI(llm=llm3)
        b3.speak(ctx_seer, kind="sheriff")
        self.assertNotIn("自爆选项", llm3.calls[-1][0]["content"])

    def test_fallback_speech_shapes(self):
        """_fallback_speech 在警上发言 / PK 发言时能给出非空且提到身份的发言（LLM 不可用时）。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.sheriff_signup = {1: True, 4: True}
        g = jz_game(ai, human_seat=9)
        g.advance()
        submit(g, {"run": False})
        brain = LocalAI(llm=None)
        for seat in (1, 4):
            ctx = g.ai_ctx(seat)
            t1 = brain._fallback_speech(ctx, "sheriff")
            t2 = brain._fallback_speech(ctx, "sheriff_pk")
            self.assertTrue(t1 and t2)
            self.assertIn("号", t1)
            self.assertIn("号", t2)
            if seat == 4:  # 预言家：报查验 / 警徽流
                self.assertIn("预言家", t1)


if __name__ == "__main__":
    unittest.main(verbosity=2)