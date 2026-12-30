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
            # 上下文键白名单：除公开字段外，只允许本人身份的私有字段，防止新字段把别角色私有信息带进来
            public_keys = {"me", "board", "board_line", "round", "phase", "stage",
                           "alive", "dead", "log", "talks", "summary", "sheriff"}
            private_keys = {
                "wolf": {"teammates", "wolf_log"}, "wolfking": {"teammates", "wolf_log"},
                "seer": {"seer_checks"}, "witch": {"witch"}, "guard": {"guard"},
            }.get(role, set())
            self.assertLessEqual(set(ctx), public_keys | private_keys,
                                 f"{seat}号({role}) 上下文出现越权字段：{set(ctx) - public_keys - private_keys}")
            # 结构化字段隔离
            if role not in ("wolf", "wolfking"):
                self.assertNotIn("teammates", ctx)
                self.assertNotIn("wolf_log", ctx)
            else:
                for m in ctx.get("teammates", []):
                    self.assertEqual(g.player(m["seat"])["role"], "wolf")
            if role != "seer":
                self.assertNotIn("seer_checks", ctx)
            if role != "witch":
                self.assertNotIn("witch", ctx)
            if role != "guard":
                self.assertNotIn("guard", ctx)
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

    def test_witch_antidote_used_cannot_claim_night_victim(self):
        """女巫解药用完后（反馈 bug）：提示词必须说明“看不到之后的刀口”，且 speak 带硬性口吻约束。"""
        from engine.ai import LocalAI, _private_lines
        from helpers import STD_ROLES, ScriptedAI, make_game, drive

        ai = ScriptedAI()
        ai.wolf_target = 1
        ai.witch = {5: {"save": True}}
        g = make_game(STD_ROLES, human_seat=9, ai=ai)
        drive(g, until=lambda x: x.s["witch"]["antidote"] is False and x.s["round"] >= 2 and x.s["phase"] == "day")
        ctx = g.ai_ctx(5)
        self.assertEqual(ctx["me"]["role"], "witch")
        # 结构化隔离：seen 只包含救人的第 1 晚，不含之后看不到的夜晚
        self.assertEqual([s["round"] for s in ctx["witch"]["seen"]], [1])
        # 渲染提示词：明确告知解药已用完 → 看不到之后夜晚的刀口，只能推断
        txt = "\n".join(_private_lines(ctx))
        self.assertIn("看不到", txt)
        self.assertIn("推断", txt)
        # speak() 的 system prompt 必须带硬性口吻约束（避免模型把推断说成亲历：“昨晚狼又刀了1号”）
        calls = []

        class _FakeLLM:
            def complete(self, messages, temperature=0.8, max_tokens=320):
                calls.append(messages)
                return "从昨晚的死讯看，狼队大概率又冲了1号，大家自己判断。"

        brain = LocalAI(llm=_FakeLLM())
        brain.speak(ctx)
        self.assertTrue(calls)
        system = calls[0][0]["content"]
        self.assertIn("解药已经用完", system)
        self.assertIn("推断口吻", system)
        # 解药还在时不应出现这条约束
        ai2 = ScriptedAI()
        ai2.wolf_target = 7
        g2 = make_game(STD_ROLES, human_seat=9, ai=ai2)
        g2.advance()
        ctx2 = g2.ai_ctx(5)
        self.assertTrue(ctx2["witch"]["antidote"])
        self.assertNotIn("看不到", "\n".join(_private_lines(ctx2)))

    def test_wolf_fallback_no_seat1_bias(self):
        """启发式兜底无信息时不能永远按最小座位号刀 1/4 号（否则会被误读成偷看身份）。"""
        import random
        from helpers import STD_ROLES, make_game

        g = make_game(STD_ROLES, human_seat=9)
        ctx = g.ai_ctx(1)             # 1 号狼人，狼队友 2/3，非狼候选 4~9
        cands = list(range(1, 10))
        targets = [LocalAI(llm=None, rng=random.Random(seed))._fallback_wolf_kill(ctx, cands)
                   for seed in range(80)]
        self.assertEqual(set(targets), {4, 5, 6, 7, 8, 9})
        self.assertNotIn(1, targets)

        # 有公开发言点名时优先点名最多的非狼目标；同分时随机而非固定最小座位号
        ctx2 = dict(ctx)
        ctx2["summary"] = {"seer_claims": [], "wolf_accused": [], "mentions": {5: 3, 6: 1, 7: 3}}
        targets2 = [LocalAI(llm=None, rng=random.Random(seed))._fallback_wolf_kill(ctx2, cands)
                    for seed in range(80)]
        self.assertEqual(set(targets2), {5, 7})

    def test_wolf_chat_first_night_prompt_avoids_default_seat1(self):
        """狼人首夜密聊提示词应明确避免“无信息就默认刀 1 号”的模型锚定。"""
        from helpers import STD_ROLES, make_game

        g = make_game(STD_ROLES, human_seat=9)
        calls = []

        class _FakeLLM:
            def complete(self, messages, temperature=0.8, max_tokens=160):
                calls.append(messages)
                return '{"target": 6, "line": "我觉得今晚可以刀 6 号，先看看局面。"}'

        ai = LocalAI(llm=_FakeLLM())
        ctx = g.ai_ctx(1)
        res = ai.wolf_chat(ctx, list(range(1, 10)))
        self.assertEqual(res["target"], 6)
        user_prompt = calls[0][1]["content"]
        self.assertIn("不要默认挑座位号最小的 1 号", user_prompt)


if __name__ == "__main__":
    unittest.main(verbosity=2)