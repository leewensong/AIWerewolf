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

    def test_events_cover_all_public_types(self):
        types = set()
        for seed in range(25):
            g = Game.new(f"ev{seed}", "tangtang", seed=seed, ai=LocalAI(llm=None))
            events = auto_play(g)
            types |= {e["type"] for e in events}
        self.assertTrue({"narrator", "speech", "vote", "death", "game_over"} <= types)


if __name__ == "__main__":
    unittest.main(verbosity=2)