# -*- coding: utf-8 -*-
"""测试辅助：固定座位/身份的对局构造、脚本化 AI、自动玩家。"""

from __future__ import annotations

import random
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from engine.ai import LocalAI  # noqa: E402
from engine.game import Game  # noqa: E402
from engine.roster import CHARACTERS  # noqa: E402

STD_ROLES = ["wolf", "wolf", "wolf", "seer", "witch", "hunter", "villager", "villager", "villager"]


class ScriptedAI(LocalAI):
    """最小化脚本 AI：所有决策由测试注入，避免随机性。"""

    def __init__(self):
        super().__init__(llm=None, rng=random.Random(7))
        self.wolf_target = None          # int | callable(ctx, candidates) -> int
        self.witch = {}                  # seat -> {'save': bool, 'poison': int|None}
        self.seer_target = None          # int | callable(ctx, candidates, checked) -> int
        self.votes = {}                  # seat -> int | 'abstain' | callable(ctx, candidates)
        self.pk_votes = {}               # seat -> int | callable(ctx, candidates)
        self.hunter = {"target": None, "words": "我是猎人，这一枪带走你。"}
        self.guard_target = None         # None=空守 | int | callable(ctx, candidates, last) -> int|None
        self.speech_text = "我是好人，先听后面的发言，过。"
        self.vip_votes = {}              # seat -> target | callable(ctx, candidates)（赛后 VIP 评选）
        self.scapegoat_votes = {}        # seat -> target | callable(ctx, candidates)（赛后背锅侠评选）
        # 警长竞选（上警）：默认所有人不上警 / 不退水 / 投第一个候选人 / 警左 / 撕警徽，由测试按需覆盖
        self.sheriff_signup = {}         # seat -> bool | callable(ctx) -> bool
        self.sheriff_withdraw = {}       # seat -> bool | callable(ctx) -> bool
        self.sheriff_vote = {}           # seat -> int | 'abstain' | callable(ctx, candidates) -> int|None
        self.sheriff_order = "left"      # 'left' | 'right' | callable(ctx) -> str
        self.sheriff_transfer = "tear"   # int | 'tear' | callable(ctx, candidates) -> int|None

    def _pick(self, spec, ctx, candidates, *extra):
        if callable(spec):
            return spec(ctx, candidates, *extra)
        return spec

    def wolf_chat(self, ctx, candidates, nominee=None):
        spec = self.wolf_target
        if spec is not None:
            t = self._pick(spec, ctx, candidates)
        elif nominee is not None and nominee in candidates:
            # 未显式指定目标时，脚本队友默认同意人类狼人的指刀
            t = nominee
        else:
            # 默认不刀自己人（自刀需要测试显式指定）
            mates = {m["seat"] for m in ctx.get("teammates") or []} | {ctx["me"]["seat"]}
            pool = [c for c in candidates if c not in mates] or list(candidates)
            t = pool[0] if pool else candidates[0]
        if t not in candidates:
            t = candidates[0]
        if nominee is not None and t == nominee:
            return {"target": t, "line": f"我同意刀 {t} 号，就按你的指刀来。"}
        return {"target": t, "line": f"我建议刀 {t} 号。"}

    def decide_wolf_kill(self, ctx, candidates):
        t = self.wolf_chat(ctx, candidates)["target"]
        return {"target": t, "reason": "脚本"}

    def decide_witch(self, ctx, victim, can_save, can_poison, candidates):
        spec = self.witch.get(ctx["me"]["seat"], {})
        save = bool(spec.get("save")) and can_save
        poison = spec.get("poison")
        if poison not in candidates:
            poison = None
        if not can_poison:
            poison = None
        if save and poison is not None:
            poison = None
        return {"save": save, "poison": poison, "reason": "脚本"}

    def decide_seer_check(self, ctx, candidates, checked):
        spec = self.seer_target
        t = self._pick(spec, ctx, candidates, checked) if spec is not None else candidates[0]
        if t not in candidates:
            t = candidates[0]
        return {"target": t, "reason": "脚本"}

    def decide_vote(self, ctx, candidates):
        seat = ctx["me"]["seat"]
        spec = self.votes.get(seat)
        if spec is None:
            return {"vote": candidates[0] if candidates else None, "reason": "脚本"}
        if spec == "abstain":
            return {"vote": None, "reason": "脚本"}
        v = self._pick(spec, ctx, candidates)
        return {"vote": v if v in candidates else None, "reason": "脚本"}

    def decide_sheriff_signup(self, ctx):
        seat = ctx["me"]["seat"]
        spec = self.sheriff_signup.get(seat, False)
        return bool(spec(ctx) if callable(spec) else spec)

    def decide_sheriff_withdraw(self, ctx):
        seat = ctx["me"]["seat"]
        spec = self.sheriff_withdraw.get(seat, False)
        return bool(spec(ctx) if callable(spec) else spec)

    def decide_sheriff_vote(self, ctx, candidates):
        seat = ctx["me"]["seat"]
        spec = self.sheriff_vote.get(seat)
        if spec == "abstain":
            return {"vote": None, "reason": "脚本"}
        if spec is None:
            v = candidates[0] if candidates else None
        elif callable(spec):
            v = spec(ctx, candidates)
        else:
            v = spec
        return {"vote": v if v in candidates else None, "reason": "脚本"}

    def choose_sheriff_order(self, ctx):
        spec = self.sheriff_order
        if callable(spec):
            spec = spec(ctx)
        return spec if spec in ("left", "right") else "left"

    def choose_sheriff_transfer(self, ctx, candidates):
        spec = self.sheriff_transfer
        if callable(spec):
            spec = spec(ctx, candidates)
        if spec in (None, "tear"):
            return {"target": None, "reason": "撕毁警徽"}
        t = spec if spec in candidates else (candidates[0] if candidates else None)
        return {"target": t, "reason": "脚本"}

    def decide_guard(self, ctx, candidates, last=None):
        spec = self.guard_target
        if spec is None:
            t = candidates[0] if candidates else None
        elif callable(spec):
            t = spec(ctx, candidates, last)
        else:
            t = spec
        if t is not None and t not in candidates:
            t = candidates[0] if candidates else None
        return {"target": t, "reason": "脚本"}

    def speak(self, ctx, kind="speech"):
        return self.speech_text

    def choose_hunter(self, ctx, candidates):
        target = self.hunter.get("target")
        if callable(target):
            target = target(ctx, candidates)
        if target not in candidates:
            target = None
        return {"target": target, "words": self.hunter.get("words", "我是猎人。")}

    def vote_vip(self, ctx, candidates):
        """赛后评选：默认 VIP 投座位号最小的候选人、背锅侠投座位号最大的候选人（≠VIP）。
        测试可用 vip_votes / scapegoat_votes 精确指定。"""
        seat = ctx["me"]["seat"]
        spec = self.vip_votes.get(seat)
        if callable(spec):
            t = spec(ctx, candidates)
        elif spec is not None:
            t = spec
        else:
            t = candidates[0] if candidates else None
        if t not in candidates:
            t = candidates[0] if candidates else None
        sg_spec = self.scapegoat_votes.get(seat)
        if callable(sg_spec):
            sc = sg_spec(ctx, candidates)
        elif sg_spec is not None:
            sc = sg_spec
        else:
            sc = next((c for c in reversed(candidates) if c != t), None)
        if sc not in candidates or sc == t:
            sc = next((c for c in reversed(candidates) if c != t), None)
        return {"target": t, "reason": f"脚本：投给 {t} 号",
                "scapegoat": sc, "scapegoat_reason": f"脚本：背锅给 {sc} 号"}


def make_game(roles: list[str], human_seat: int = 9, human_role: str | None = None,
              ai: ScriptedAI | None = None, sid: str = "test", extra: dict | None = None,
              board_id: str | None = None) -> Game:
    """按座位布置身份构造一局（默认人类在 9 号）。roles 长度即人数（9/10/12），1 号起。"""
    n = len(roles)
    if board_id is None:
        board_id = {9: "9p_yunvlie", 10: "10p_yunvlie", 12: "12p_yunvlieshou"}[n]
    if human_seat > n:
        human_seat = n
    g = Game.new(sid, "linzhixia", seed=20261222, ai=ai or ScriptedAI(), board_id=board_id)
    s = g.s
    ids = ["linzhixia"] + [c["id"] for c in CHARACTERS if c["id"] != "linzhixia"][: n - 1]
    by_id = {c["id"]: c for c in CHARACTERS}
    ordered = list(ids)
    ordered.remove("linzhixia")
    ordered.insert(human_seat - 1, "linzhixia")
    for i, p in enumerate(s["players"]):
        cid = ordered[i]
        char = by_id[cid]
        p["char"] = cid
        p["name"] = char["name"]
        p["human"] = (i + 1 == human_seat)
        p["role"] = roles[i]
        p["alive"] = True
        p["death"] = None
    s["human_seat"] = human_seat
    if extra:
        s.update(extra)
    return g


def auto_action(game: Game) -> dict:
    """让人类的座位由同一套启发式 AI 代打（用于全流程自动测试）。"""
    need = game.s["need"]
    seat = need["seat"]
    ai = game.ai
    ctx = game.ai_ctx(seat)
    t = need["type"]
    if t == "wolf_kill":
        return {"target": ai.decide_wolf_kill(ctx, need["candidates"])["target"]}
    if t == "witch":
        r = ai.decide_witch(ctx, need["victim"], need["can_save"], need["can_poison"], need["candidates"])
        return {"save": r["save"], "poison": r["poison"]}
    if t == "seer_check":
        return {"target": ai.decide_seer_check(ctx, need["candidates"], need["checked"])["target"]}
    if t == "speak":
        return {"text": ai.speak(ctx, kind=need["kind"])}
    if t == "vote":
        r = ai.decide_vote(ctx, need["candidates"])
        v = r["vote"]
        if v is None and not need.get("allow_abstain"):
            v = need["candidates"][0]
        return {"target": v}
    if t == "hunter_shoot":
        r = ai.choose_hunter(ctx, need["candidates"])
        return {"target": r["target"], "words": r["words"]}
    if t == "guard":
        r = ai.decide_guard(ctx, need["candidates"], need.get("last"))
        return {"target": r["target"]}
    if t == "sheriff_signup":
        return {"run": bool(ai.decide_sheriff_signup(ctx))}
    if t == "sheriff_withdraw":
        return {"withdraw": bool(ai.decide_sheriff_withdraw(ctx))}
    if t == "sheriff_vote":
        r = ai.decide_sheriff_vote(ctx, need["candidates"])
        v = r.get("vote")
        if v is None and not need.get("allow_abstain"):
            v = need["candidates"][0]
        return {"target": v}
    if t == "sheriff_order":
        return {"dir": ai.choose_sheriff_order(ctx)}
    if t == "sheriff_transfer":
        r = ai.choose_sheriff_transfer(ctx, need["candidates"])
        return {"target": r.get("target")}
    raise ValueError(f"未知 need: {t}")


def drive(game: Game, until=None, max_steps: int = 300) -> list[dict]:
    """用 auto_action 自动代打，直到 until(game) 为真或游戏结束。返回期间所有事件。"""
    events: list[dict] = []
    res = game.advance()
    events += res["events"]
    steps = 0
    while not game.s["finished"] and not (until and until(game)):
        steps += 1
        assert steps <= max_steps, "驱动步数超限"
        if game.s["need"] is None:
            res = game.advance()
            events += res["events"]
            continue
        act = auto_action(game)
        act["version"] = game.s["version"]
        res = game.submit(act)
        events += res["events"]
    return events


def submit(game: Game, action: dict) -> dict:
    action = dict(action)
    action["version"] = game.s["version"]
    return game.submit(action)


def auto_play(game: Game, max_steps: int = 500) -> list[dict]:
    """一直打到结束，返回所有事件。"""
    events: list[dict] = []
    res = game.advance()
    events += res["events"]
    steps = 0
    while not game.s["finished"]:
        steps += 1
        assert steps <= max_steps, "对局步数超限"
        act = auto_action(game)
        act["version"] = game.s["version"]
        res = game.submit(act)
        events += res["events"]
    return events