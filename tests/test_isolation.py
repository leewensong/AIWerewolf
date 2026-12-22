# -*- coding: utf-8 -*-
"""信息隔离测试：AI 提示词 / 前端事件 / 公共日志不得泄露隐藏信息。"""

from __future__ import annotations

import unittest

from helpers import auto_action, submit

from engine.ai import LocalAI, build_context, build_system
from engine.game import Game
from engine.roster import CHARACTERS

PRIVATE_MARKERS = [
    "你的查验记录", "解药：", "毒药：", "狼队友：", "狼队夜间密聊记录",
]


class TestIsolation(unittest.TestCase):
    def _check_ai_contexts(self, g: Game):
        s = g.s
        if s["finished"]:
            return
        for p in s["players"]:
            if p["human"] or not p["alive"]:
                # 出局 AI 不会再行动，但上下文仍应隔离
                pass
            seat = p["seat"]
            ctx = g.ai_ctx(seat)
            role = p["role"]
            self.assertEqual(ctx["me"]["role"], role)
            # 结构化字段隔离
            if role != "wolf":
                self.assertNotIn("teammates", ctx)
                self.assertNotIn("wolf_log", ctx)
            else:
                for m in ctx.get("teammates", []):
                    self.assertEqual(g.player(m["seat"])["role"], "wolf")
            if role != "seer":
                self.assertNotIn("seer_checks", ctx)
            if role != "witch":
                self.assertNotIn("witch", ctx)
            # 渲染后的提示词隔离
            prompt = build_system(ctx) + "\n\n" + build_context(ctx)
            allowed = {
                "你的查验记录": role == "seer",
                "解药：": role == "witch",
                "毒药：": role == "witch",
                "狼队友：": role == "wolf",
                "狼队夜间密聊记录": role == "wolf",
            }
            for marker in PRIVATE_MARKERS:
                if allowed[marker]:
                    continue
                self.assertNotIn(marker, prompt, f"{seat}号({role}) 提示词泄露 {marker}")
            # 非狼人不得看到狼队内部信息（结构化字段与提示词均已检查）

    def _check_events(self, res: dict, g: Game):
        human_role = g.human()["role"]
        state = res["state"]
        if state["finished"]:
            return
        # 视图：未结束时不暴露他人身份
        for item in state["seats"]:
            if not item["human"]:
                self.assertNotIn("role", item)
                self.assertNotIn("role_name", item)
        # 事件：非狼人看不到狼聊
        for ev in res["events"]:
            if ev["type"] == "speech" and ev.get("kind") == "wolf_chat":
                self.assertEqual(human_role, "wolf", "狼人密聊泄露给非狼人玩家")
        # 公共日志不包含私密结果
        log_text = "\n".join(g.s["log"])
        self.assertNotIn("查验结果", log_text)
        self.assertNotIn("使用解药", log_text)
        self.assertNotIn("使用毒药", log_text)
        # talks 只含公开内容
        for t in g.s["talks"]:
            self.assertNotEqual(t["kind"], "wolf_chat")
            if t["kind"] == "speech":
                self.assertNotIn("查验结果", t["text"])

    def test_isolation_through_full_games(self):
        checked = 0
        for seed in range(1, 26):
            avatar = CHARACTERS[seed % len(CHARACTERS)]["id"]
            g = Game.new(f"iso{seed}", avatar, seed=seed, ai=LocalAI(llm=None))
            self.assertIsInstance(g.ai, LocalAI)
            res = g.advance()
            steps = 0
            while True:
                self._check_ai_contexts(g)
                self._check_events(res, g)
                checked += 1
                if g.s["finished"]:
                    break
                steps += 1
                self.assertLess(steps, 400)
                act = auto_action(g)
                act["version"] = g.s["version"]
                res = g.submit(act)
        self.assertGreater(checked, 100)

    def test_wolf_teammate_info_only_for_wolves(self):
        # 固定布局：1/2/3 狼，人类 5 号女巫
        from helpers import STD_ROLES, make_game

        g = make_game(STD_ROLES, human_seat=5)
        g.advance()
        for seat in range(1, 10):
            p = g.player(seat)
            ctx = g.ai_ctx(seat)
            if p["role"] == "wolf":
                mates = sorted(m["seat"] for m in ctx["teammates"])
                self.assertEqual(mates, [s for s in (1, 2, 3) if s != seat])
            else:
                self.assertNotIn("teammates", ctx)
        # 人类女巫看到的私有信息只有药水
        view = g.view()
        self.assertEqual(view["human"]["role"], "witch")
        self.assertIn("potions", view["human"])
        self.assertNotIn("teammates", view["human"])
        self.assertNotIn("checks", view["human"])

    def test_public_log_no_hidden_causes(self):
        from helpers import STD_ROLES, ScriptedAI, make_game, drive

        ai = ScriptedAI()
        ai.wolf_target = 7
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "speak")
        log_text = "\n".join(g.s["log"])
        # 不公布死因：不出现“被狼人击杀 / 被毒杀”等表述
        for word in ("被狼人击杀", "被毒", "女巫用药", "查验了", "狼队友"):
            self.assertNotIn(word, log_text)


if __name__ == "__main__":
    unittest.main(verbosity=2)