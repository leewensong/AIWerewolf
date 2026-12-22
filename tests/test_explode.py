# -*- coding: utf-8 -*-
"""狼人自爆测试（第11轮）：亮明身份立即出局，当天剩余发言与投票终止，直接进入黑夜。

规则：
- 存活狼人（wolf / wolfking）在白天发言阶段（day_speech 任意回合 / pk_speech）随时可自爆；
- 自爆后立即出局（无遗言；狼王不能开枪），当天不再投票，直接进入下一夜；
- 自爆者是最后一狼 → 好人立即获胜（自爆结算后立即判胜负）；
- AI 狼人白天发言整句只输出「自爆」时同样触发；
- 人类入口：Game.explode() / POST /api/game/{sid}/explode；view()["can_explode"] 控制前端按钮。

运行：
  cd tests && /Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python -m unittest test_explode -v
"""

from __future__ import annotations

import unittest

from helpers import ScriptedAI, auto_action, drive, make_game

from engine import rules
from engine.ai import EXPLODE_MARK, LocalAI, is_explode_text
from engine.game import ConflictError, GameError

STD_ROLES = ["wolf", "wolf", "wolf", "seer", "witch", "hunter", "villager", "villager", "villager"]
WOLFKING_ROLES = ["wolf", "wolf", "wolf", "wolfking", "seer", "witch", "hunter", "guard",
                  "villager", "villager", "villager", "villager"]


def drive_to_human_speech(game, max_steps: int = 400):
    """推进到「白天发言阶段且轮到人类发言」。"""
    return drive(game, until=lambda x: x.s["stage"] == "day_speech"
                 and x.s["need"] and x.s["need"]["type"] == "speak"
                 and x.s["need"].get("kind") == "speech", max_steps=max_steps)


def slice_to(game, cond, max_slices: int = 400):
    """用切片协议（advance(1) + 人类 need 自动代打）推进，直到 cond(game) 成立。"""
    evs: list[dict] = []
    res = game.advance(1)
    evs += res["events"]
    n = 0
    while not cond(game):
        n += 1
        assert n <= max_slices, "slice_to 切片数超限"
        if game.s["finished"]:
            break
        if game.s["need"] is not None:
            act = auto_action(game)
            act["version"] = game.s["version"]
            res = game.submit(act, 0)
        else:
            res = game.advance(1)
        evs += res["events"]
    return evs


class TestHumanExplode(unittest.TestCase):
    def test_explode_on_own_speech_turn(self):
        """人类狼人在自己发言回合自爆：出局 + 无投票 + 直接进入下一夜。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        g = make_game(STD_ROLES, human_seat=1, ai=ai)   # 1 号 = 人类狼人；第 1 天从 1 号开始发言
        drive_to_human_speech(g)
        self.assertEqual(g.s["stage"], "day_speech")
        self.assertEqual(g.s["need"]["seat"], 1)
        self.assertTrue(g.view()["can_explode"])
        self.assertTrue(rules.EXPLODE_ENABLED)

        res = g.explode(0)
        types = [e["type"] for e in res["events"]]
        self.assertIn("explode", types)
        self.assertIn("death", types)
        ex = [e for e in res["events"] if e["type"] == "explode"][0]
        self.assertEqual(ex["seat"], 1)
        self.assertEqual(ex["role"], "wolf")
        self.assertEqual(ex["role_name"], "狼人")
        self.assertTrue(ex["human"])

        # 出局：不可复活、死因自爆
        p1 = g.player(1)
        self.assertFalse(p1["alive"])
        self.assertEqual(p1["death"]["causes"], ["explode"])
        self.assertEqual(p1["death"]["phase"], "day")

        # 当天不投票、没有遗言、直接进夜
        self.assertNotIn("vote", types)
        self.assertEqual([t for t in g.s["talks"] if t["kind"] == "last_words" and t["seat"] == 1], [])
        self.assertIsNone(g.s["need"])
        self.assertEqual(g.s["round"], 2)
        self.assertEqual(g.s["phase"], "night")
        self.assertIn(g.s["stage"], ("night_start", "night_wolf"))
        self.assertIsNone(g.s["day_state"])
        self.assertTrue(res["more"])

        day = g.s["days"][0]
        self.assertEqual(day["explode"], {"seat": 1, "role": "wolf", "name": p1["name"]})
        self.assertIsNone(day["vote"])
        self.assertIsNone(day["banished"])

        narr = " ".join(e["text"] for e in res["events"] if e["type"] == "narrator")
        self.assertIn("自爆", narr)
        self.assertIn("天黑请闭眼", narr)

        # 视图：自爆者身份公开、按钮不再显示
        st = res["state"]
        self.assertFalse(st["can_explode"])
        seat1 = [s for s in st["seats"] if s["seat"] == 1][0]
        self.assertEqual(seat1["role"], "wolf")
        self.assertFalse(seat1["alive"])
        # 公共日志里写入了自爆记录
        self.assertIn("自爆", "\n".join(g.s["log"]))

    def test_explode_mid_day_cuts_remaining_speeches_and_vote(self):
        """人类狼人在 AI 回合边界（还没轮到自己发言）自爆：本天剩余发言全部终止、无投票、直接进夜。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        g = make_game(STD_ROLES, human_seat=2, ai=ai)   # 2 号 = 人类狼人；第 1 天 1 号（AI 狼）先发言
        slice_to(g, lambda x: x.s["round"] == 1 and x.s["stage"] == "day_speech"
                 and x.s["need"] is None and x.s["day_state"]["cursor"] == 1)
        # 此刻：1 号 AI 狼刚发完言，2 号（人类）是下一位，后端停在切片边界等下一片
        said = [t["seat"] for t in g.s["talks"] if t["round"] == 1 and t["kind"] == "speech"]
        self.assertEqual(said, [1])
        self.assertIsNone(g.s["need"])
        self.assertTrue(g.view()["can_explode"])

        res = g.explode(0)
        self.assertFalse(g.player(2)["alive"])
        self.assertEqual(g.player(2)["death"]["causes"], ["explode"])
        # 3~9 号本天不再发言
        said_after = [t["seat"] for t in g.s["talks"] if t["round"] == 1 and t["kind"] == "speech"]
        self.assertEqual(said_after, [1])
        self.assertNotIn("vote", [e["type"] for e in res["events"]])
        self.assertIsNone(g.s["days"][0]["vote"])
        self.assertEqual(g.s["days"][0]["explode"]["seat"], 2)
        self.assertEqual(g.s["round"], 2)
        self.assertIn(g.s["stage"], ("night_start", "night_wolf"))

    def test_explode_while_ai_speaking(self):
        """day_speech 阶段即使当前不是人类回合（AI 正在说话）也能打断自爆。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        g = make_game(STD_ROLES, human_seat=2, ai=ai)
        slice_to(g, lambda x: x.s["round"] == 1 and x.s["stage"] == "day_speech"
                 and x.s["need"] is None and x.s["day_state"]["cursor"] == 1)
        # 模拟「3 号 AI 正要开口」：光标停在 2（3 号座位），人类回合被跳过
        g.s["day_state"]["cursor"] = 2
        self.assertEqual(g.s["stage"], "day_speech")
        self.assertIsNone(g.s["need"])
        res = g.explode(0)
        self.assertEqual([e for e in res["events"] if e["type"] == "explode"][0]["seat"], 2)
        self.assertEqual(g.s["round"], 2)
        self.assertNotIn("vote", [e["type"] for e in res["events"]])

    def test_explode_during_pk_speech_ends_day(self):
        """平票 PK 发言阶段自爆：同样直接终止 PK 与投票，进入黑夜。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        g = make_game(STD_ROLES, human_seat=1, ai=ai)
        drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "vote")
        g.s["day_state"]["pk"] = {"candidates": [1, 4], "cursor": 0, "votes": None,
                                  "announced": False, "vote_announced": False}
        g.s["need"] = None
        g.s["stage"] = "pk_speech"
        self.assertTrue(g.view()["can_explode"])
        res = g.explode(0)
        self.assertFalse(g.player(1)["alive"])
        self.assertEqual(g.s["round"], 2)
        self.assertIn(g.s["stage"], ("night_start", "night_wolf"))
        day = g.s["days"][0]
        self.assertEqual(day["explode"]["seat"], 1)
        self.assertIsNone(day["pk"])
        self.assertNotIn("vote", [e["type"] for e in res["events"]])

    def test_only_wolf_can_explode(self):
        ai = ScriptedAI()
        ai.wolf_target = 7
        g = make_game(STD_ROLES, human_seat=4, ai=ai)   # 4 号 = 预言家（好人）
        drive_to_human_speech(g)
        self.assertFalse(g.view()["can_explode"])
        with self.assertRaises(GameError) as cm:
            g.explode(0)
        self.assertNotIsInstance(cm.exception, ConflictError)
        self.assertIn("狼人", str(cm.exception))

    def test_explode_wrong_phase_conflict(self):
        ai = ScriptedAI()
        g = make_game(STD_ROLES, human_seat=1, ai=ai)   # 1 号 = 人类狼人
        g.advance()                                     # 第 1 夜：轮到人类狼人刀人
        self.assertEqual(g.s["stage"], "night_wolf")
        self.assertEqual(g.s["need"]["type"], "wolf_kill")
        self.assertFalse(g.view()["can_explode"])
        with self.assertRaises(ConflictError):
            g.explode(0)

    def test_explode_during_vote_conflict(self):
        ai = ScriptedAI()
        ai.wolf_target = 7
        g = make_game(STD_ROLES, human_seat=1, ai=ai)
        drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "vote")
        self.assertEqual(g.s["stage"], "day_vote")
        self.assertFalse(g.view()["can_explode"])
        with self.assertRaises(ConflictError):
            g.explode(0)

    def test_explode_after_dead_conflict(self):
        ai = ScriptedAI()
        ai.wolf_target = 7
        g = make_game(STD_ROLES, human_seat=1, ai=ai)
        drive_to_human_speech(g)
        g.explode(0)
        with self.assertRaises(ConflictError) as cm:
            g.explode(0)
        self.assertIn("出局", str(cm.exception))

    def test_last_wolf_explode_good_wins_immediately(self):
        """最后一狼自爆 → 立即判好人胜（不再进夜），复盘显示自爆。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        g = make_game(STD_ROLES, human_seat=1, ai=ai)   # 1 号人类狼；2、3 号狼队友已出局
        for seat in (2, 3):
            p = g.player(seat)
            p["alive"] = False
            p["death"] = {"round": 0, "phase": "night", "causes": ["wolf"]}
        drive_to_human_speech(g)
        self.assertTrue(g.view()["can_explode"])
        res = g.explode(0)
        self.assertTrue(g.s["finished"])
        self.assertEqual(g.s["winner"]["side"], "good")
        self.assertEqual(g.s["winner"]["reason"], "所有狼人已出局")
        self.assertEqual(g.s["stage"], "game_over")
        self.assertEqual(g.s["phase"], "over")
        self.assertIsNone(g.s["need"])
        self.assertFalse(res["more"])
        types = [e["type"] for e in res["events"]]
        self.assertIn("explode", types)
        self.assertIn("game_over", types)
        self.assertEqual(g.s["days"][0]["explode"]["seat"], 1)
        self.assertIsNone(g.s["days"][0]["vote"])
        # 复盘：第 1 天块里有 💥 自爆
        rv = g.s["review"]
        self.assertIn("自爆", rv["text"])
        day_items = [it for r in rv["rounds"] for b in r["blocks"] if b["kind"] == "day" for it in b["items"]]
        self.assertTrue(any("自爆" in it["text"] and it["icon"] == "💥" for it in day_items))
        self.assertEqual(g.s["vip"]["status"], "voting")
        self.assertFalse(g.view()["can_explode"])

    def test_wolfking_explode_cannot_shoot(self):
        """12 人狼王守卫局：狼王自爆按普通出局处理，不能开枪。"""
        ai = ScriptedAI()
        ai.wolf_target = 9
        g = make_game(WOLFKING_ROLES, human_seat=4, ai=ai, board_id="12p_langwang_shouwei")
        drive_to_human_speech(g)
        self.assertEqual(g.player(4)["role"], "wolfking")
        self.assertTrue(g.view()["can_explode"])
        res = g.explode(0)
        self.assertFalse(g.player(4)["alive"])
        self.assertEqual(g.player(4)["death"]["causes"], ["explode"])
        self.assertIsNone(g.s["hunter_shot"])
        self.assertNotEqual(g.s["stage"], "hunter_shot")
        self.assertNotIn("hunter_shot", [e["type"] for e in res["events"]])
        self.assertEqual(g.s["hunter_shots"], [])
        self.assertEqual(g.s["days"][0]["explode"], {"seat": 4, "role": "wolfking",
                                                     "name": g.player(4)["name"]})
        self.assertIn(g.s["stage"], ("night_start", "night_wolf"))


class TestAIExplode(unittest.TestCase):
    def test_ai_wolf_explode_ends_day(self):
        """AI 狼白天发言整句只输出「自爆」→ 触发自爆：当天剩余玩家不再发言、无投票、直接进夜。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.speak = lambda ctx, kind="speech": (
            "自爆" if (ctx["me"]["seat"] == 1 and kind == "speech") else "我是好人，先听后面的发言，过。")
        g = make_game(STD_ROLES, human_seat=9, ai=ai)   # 9 号人类平民；第 1 天 1 号 AI 狼先发言
        res = g.advance()
        self.assertFalse(g.player(1)["alive"])
        self.assertEqual(g.player(1)["death"]["causes"], ["explode"])
        ex = [e for e in res["events"] if e["type"] == "explode"]
        self.assertEqual(len(ex), 1)
        self.assertEqual(ex[0]["seat"], 1)
        self.assertFalse(ex[0]["human"])
        # 1 号自爆后：当天 2~8 号 AI 均未发言，也没有投票
        r1_speech = [t for t in g.s["talks"] if t["round"] == 1 and t["kind"] == "speech"]
        self.assertEqual(r1_speech, [])
        self.assertIsNone(g.s["days"][0]["vote"])
        self.assertEqual(g.s["days"][0]["explode"]["seat"], 1)
        self.assertEqual(g.s["round"], 2)

    def test_ai_good_saying_explode_is_normal_speech(self):
        """好人 AI 说「自爆」只是普通发言，不会触发出局。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.speak = lambda ctx, kind="speech": "自爆" if ctx["me"]["seat"] == 4 else "正常发言，过。"
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        res = g.advance()
        self.assertTrue(g.player(4)["alive"])
        self.assertNotIn("explode", [e["type"] for e in res["events"]])
        self.assertEqual(g.s["stage"], "day_speech")
        self.assertIn("自爆", [t["text"] for t in g.s["talks"] if t["seat"] == 4 and t["kind"] == "speech"])

    def test_ai_explode_in_pk_speech(self):
        """AI 狼在 PK 发言时输出「自爆」同样终止 PK。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.speak = lambda ctx, kind="speech": (
            "自爆" if (ctx["me"]["seat"] == 1 and kind == "pk") else "正常发言，过。")
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "vote")
        g.s["day_state"]["pk"] = {"candidates": [1, 4], "cursor": 0, "votes": None,
                                  "announced": False, "vote_announced": False}
        g.s["need"] = None
        g.s["stage"] = "pk_speech"
        g.advance()
        self.assertFalse(g.player(1)["alive"])
        self.assertEqual(g.player(1)["death"]["causes"], ["explode"])
        self.assertEqual(g.s["round"], 2)
        self.assertIsNone(g.s["days"][0]["pk"])

    def test_ai_explode_slice_protocol(self):
        """切片协议：AI 自爆片返回 more=True，下一片正常进入下一夜。"""
        ai = ScriptedAI()
        ai.wolf_target = 7
        ai.speak = lambda ctx, kind="speech": "自爆" if ctx["me"]["seat"] == 1 else "正常发言，过。"
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        res = None
        hit = False
        for _ in range(80):
            res = g.advance(1)
            if any(e["type"] == "explode" for e in res["events"]):
                hit = True
                break
            if g.s["need"] is not None:
                act = auto_action(g)
                act["version"] = g.s["version"]
                res = g.submit(act, 0)
        self.assertTrue(hit, "切片推进未触发 AI 自爆")
        self.assertTrue(res["more"])
        self.assertIsNone(res["need"])
        self.assertEqual(g.s["stage"], "night_start")
        self.assertEqual(g.s["round"], 2)
        res2 = g.advance(1)
        self.assertIn(g.s["stage"], ("night_guard", "night_wolf"))  # 已进入第 2 夜狼人行动
        self.assertTrue(any(e["type"] == "narrator" and "天黑请闭眼" in e["text"] for e in res2["events"]))


class TestExplodeTextAndPrompt(unittest.TestCase):
    def test_is_explode_text(self):
        for t in ("自爆", "【自爆】", " 自爆！", "我自爆", "我选择自爆。", "**自爆**", "「自爆」",
                  "狼人自爆", "自爆了"):
            self.assertTrue(is_explode_text(t), t)
        for t in ("我觉得狼人会自爆", "自爆是什么战术", "自爆吧兄弟", "", None, "白痴", "我是狼人，自爆？"):
            self.assertFalse(is_explode_text(t), t)

    def test_local_ai_wolf_prompt_and_marker(self):
        ai = ScriptedAI()
        ai.wolf_target = 7
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        g.advance()   # 第 1 天轮到 9 号人类发言
        calls = []

        class _FakeLLM:
            def complete(self, messages, temperature=0.8, max_tokens=320):
                calls.append(messages)
                return "自爆"

        brain = LocalAI(llm=_FakeLLM())
        ctx_wolf = g.ai_ctx(1)
        out = brain.speak(ctx_wolf, kind="speech")
        self.assertEqual(out, EXPLODE_MARK)
        system = calls[0][0]["content"]
        self.assertIn("自爆选项", system)
        self.assertIn("自爆", system)
        # 狼人 PK 发言也给自爆选项；遗言不给
        brain.speak(ctx_wolf, kind="pk")
        self.assertIn("自爆选项", calls[-1][0]["content"])
        brain.speak(ctx_wolf, kind="last_words")
        self.assertNotIn("自爆选项", calls[-1][0]["content"])
        # 好人（预言家 4 号）不给自爆选项；即使模型说「自爆」也不当作自爆指令
        ctx_seer = g.ai_ctx(4)
        out4 = brain.speak(ctx_seer, kind="speech")
        self.assertNotIn("自爆选项", calls[-1][0]["content"])
        self.assertNotEqual(out4, EXPLODE_MARK)
        self.assertFalse(is_explode_text(out4))


if __name__ == "__main__":
    unittest.main(verbosity=2)