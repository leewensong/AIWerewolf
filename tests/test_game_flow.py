# -*- coding: utf-8 -*-
"""stub AI 模式下的全流程集成测试。"""

from __future__ import annotations

import json
import unittest

from helpers import auto_action, auto_play, drive, submit

from engine.ai import LocalAI
from engine.game import Game
from engine.roster import CHARACTERS


class TestGameFlow(unittest.TestCase):
    def test_auto_play_80_games(self):
        human_roles = set()
        winners = {"good": 0, "wolf": 0}
        need_types = set()
        speech_kinds = set()
        for seed in range(80):
            avatar = CHARACTERS[seed % len(CHARACTERS)]["id"]
            g = Game.new(f"flow{seed}", avatar, seed=seed, ai=LocalAI(llm=None))
            human_roles.add(g.human()["role"])
            seen_ids = []
            res = g.advance()
            seen_ids += [e["id"] for e in res["events"]]
            steps = 0
            while not g.s["finished"]:
                need = g.s["need"]
                if need:
                    need_types.add(need["type"])
                    if need["type"] == "speak":
                        speech_kinds.add(need["kind"])
                    elif need["type"] == "vote":
                        need_types.add("pk_vote" if need.get("pk") else "vote")
                steps += 1
                self.assertLess(steps, 400, f"seed {seed} 步数过多")
                act = auto_action(g)
                act["version"] = g.s["version"]
                res = g.submit(act)
                seen_ids += [e["id"] for e in res["events"]]
                # 每次响应事件 id 严格递增且唯一
                self.assertEqual(len(seen_ids), len(set(seen_ids)))
                self.assertTrue(all(e["id"] for e in res["events"]))
                # 状态可序列化
                json.dumps(g.snapshot())
            self.assertTrue(g.s["finished"])
            self.assertIn(g.s["winner"]["side"], ("good", "wolf"))
            winners[g.s["winner"]["side"]] += 1
            go = [e for e in res["events"] if e["type"] == "game_over"]
            self.assertEqual(len(go), 1)
            self.assertEqual(len(go[0]["roles"]), 9)
            self.assertEqual(sum(1 for r in go[0]["roles"] if r["role"] == "wolf"), 3)
            self.assertIsNone(g.s["need"])
            self.assertEqual(g.view()["stage"], "game_over")
        self.assertEqual(human_roles, {"wolf", "seer", "witch", "hunter", "villager"})
        self.assertEqual(need_types, {"wolf_kill", "witch", "seer_check", "speak", "vote", "hunter_shoot"})
        self.assertTrue({"speech", "pk", "last_words"} <= speech_kinds)
        self.assertGreater(winners["good"], 0)
        self.assertGreater(winners["wolf"], 0)

    def test_restore_from_json_mid_game(self):
        g = Game.new("restore1", "zhouyu", seed=4242, ai=LocalAI(llm=None))
        drive(g, until=lambda x: x.s["need"] and x.s["need"]["type"] == "vote")
        saved = json.loads(json.dumps(g.snapshot()))
        self.assertIsNotNone(saved["need"])
        g2 = Game.restore(saved, llm=None)
        before_version = saved["version"]
        self.assertEqual(g2.s["version"], before_version)
        self.assertEqual(g2.view()["human"]["role"], g.view()["human"]["role"])
        target = saved["need"]["candidates"][0]
        res = g2.submit({"target": target, "version": before_version})
        self.assertGreater(res["state"]["version"], before_version)
        # 继续打完
        while not g2.s["finished"]:
            act = auto_action(g2)
            act["version"] = g2.s["version"]
            g2.submit(act)
        self.assertTrue(g2.s["finished"])

    def test_gate_errors_keep_state_consistent(self):
        # 在人类需要操作时提交错误参数，状态不变，可重试
        g = Game.new("gate1", "shenwan", seed=7, ai=LocalAI(llm=None))
        g.advance()
        while not g.s["finished"] and not (g.s["need"] and g.s["need"]["type"] == "speak"):
            act = auto_action(g)
            act["version"] = g.s["version"]
            g.submit(act)
        need = dict(g.s["need"])
        version = g.s["version"]
        from engine.game import GameError

        with self.assertRaises(GameError):
            g.submit({"text": "", "version": version})
        self.assertEqual(g.s["need"], need)
        self.assertEqual(g.s["version"], version)
        g.submit({"text": "我是好人，先听大家说。", "version": version})
        self.assertGreater(g.s["version"], version)

    def test_human_speech_limit_raised_while_ai_stays_200(self):
        """人类发言上限 600（输入 need.max / 提交校验 / 旧存档迁移），AI 仍 200 字。"""
        from engine import rules
        from engine.ai import clean_speech
        from engine.game import GameError

        self.assertEqual(rules.MAX_SPEECH_CHARS, 200)
        self.assertEqual(rules.MAX_HUMAN_SPEECH_CHARS, 600)
        # AI 输出清洗上限仍为 200
        ai_cut = clean_speech("字" * 500)
        self.assertTrue(ai_cut.startswith("字" * 200))
        self.assertLessEqual(len(ai_cut), 201)  # 200 字 + 截断省略号

        g = Game.new("human600", "shenwan", seed=7, ai=LocalAI(llm=None))
        g.advance()
        while not g.s["finished"] and not (g.s["need"] and g.s["need"]["type"] == "speak"):
            act = auto_action(g)
            act["version"] = g.s["version"]
            g.submit(act)
        self.assertEqual(g.s["need"]["type"], "speak")
        self.assertEqual(g.s["need"]["max"], 600)
        self.assertEqual(g.s["need"]["min"], 10)

        # 旧存档里 need.max 仍是旧 200：restore 时迁移为 600
        legacy = json.loads(json.dumps(g.snapshot()))
        legacy["need"]["max"] = 200
        g_old = Game.restore(legacy, llm=None)
        self.assertEqual(g_old.s["need"]["max"], 600)

        seat = g.s["need"]["seat"]
        version = g.s["version"]
        # 超过 600 字明确拒绝，且不推进状态/版本
        need0 = dict(g.s["need"])
        with self.assertRaises(GameError) as cm:
            g.submit({"text": "字" * 601, "version": version})
        self.assertIn("600", str(cm.exception))
        self.assertEqual(g.s["version"], version)
        self.assertEqual(g.s["need"], need0)
        # 300 字（原 200 上限会被截断）完整通过
        long_text = "我是一段很长的发言。" * 30
        self.assertGreater(len(long_text), 200)
        res = g.submit({"text": long_text, "version": version})
        ev = next(e for e in res["events"] if e["type"] == "speech" and e.get("seat") == seat)
        self.assertEqual(len(ev["text"]), len(long_text))

        # 600 字整好可以发（另开一局走到人类发言）
        g3 = Game.new("human600b", "shenwan", seed=7, ai=LocalAI(llm=None))
        g3.advance()
        while not g3.s["finished"] and not (g3.s["need"] and g3.s["need"]["type"] == "speak"):
            act = auto_action(g3)
            act["version"] = g3.s["version"]
            g3.submit(act)
        self.assertEqual(g3.s["need"]["type"], "speak")
        res3 = g3.submit({"text": "好" * 600, "version": g3.s["version"]})
        self.assertTrue(any(e["type"] == "speech" and len(e.get("text", "")) == 600 for e in res3["events"]))

    def test_events_cover_all_public_types(self):
        types = set()
        for seed in range(25):
            g = Game.new(f"ev{seed}", "tangtang", seed=seed, ai=LocalAI(llm=None))
            events = auto_play(g)
            types |= {e["type"] for e in events}
        self.assertTrue({"narrator", "speech", "vote", "death", "game_over"} <= types)


if __name__ == "__main__":
    unittest.main(verbosity=2)