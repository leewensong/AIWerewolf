# -*- coding: utf-8 -*-
"""狼人杀对局状态机（多版型：9/10/12 人；守卫 / 白痴 / 狼王 / 自刀 / 赛后复盘）。

约定：
- 状态 s 可 JSON 序列化；events 是「自上次响应以来」的待播放事件，不持久化。
- 推进由 advance() 完成：一直运行到需要人类输入（s['need']）或游戏结束。
- 人类操作经 submit(action) 校验后写入，再继续 advance()。
"""

from __future__ import annotations

import logging
import random
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

from . import rules
from .ai import LocalAI, clean_speech, is_explode_text, summarize
from .llm import DEFAULT_ENGINE
from .roster import BY_ID, select_ai_lineup
from .rules import MAX_SPEECH_CHARS, ROLES

LOG = logging.getLogger(__name__)

PHASE_LABELS = {
    "night_start": "天黑请闭眼",
    "night_wolf": "狼人行动",
    "night_guard": "守卫行动",
    "night_witch": "女巫行动",
    "night_seer": "预言家查验",
    "night_resolve": "夜晚结算",
    "dawn": "天亮了",
    "hunter_shot": "猎人开枪",
    "last_words": "遗言",
    "day_speech": "白天发言",
    "day_vote": "投票放逐",
    "pk_speech": "PK 发言",
    "pk_vote": "PK 投票",
    "game_over": "游戏结束",
}


class GameError(ValueError):
    """非法操作（返回 400）。"""


class ConflictError(GameError):
    """进度冲突 / 重复提交（返回 409）。"""


class Game:
    # 一次 /advance 切片里每波最多并发收集的 AI 票数（避免单请求里 8 张票串行等 40~60 s）
    VOTE_WAVE = 4
    EVENT_LOG_MAX = 800  # 内存里保留的最近事件条数（供 /state?since= 增量补发）

    def __init__(self, state: dict, llm=None, ai: LocalAI | None = None, rng: random.Random | None = None):
        self.s = state
        self.events: list[dict] = []
        # 本进程内发出的全部事件（按 id 递增；与 self.events 的区别：此处不清空，供断线/刷新补齐）
        self.events_log: list[dict] = []
        # 本次 advance 切片剩余的 LLM 批次预算：None=不限（老行为），0=不再调 LLM
        self._budget: int | None = None
        if ai is None:
            seed = state.get("seed", 20261222)
            ai = LocalAI(llm=llm, rng=rng or random.Random(seed))
        self.ai = ai

    # ------------------------------------------------------------------ 构造
    @classmethod
    def new(cls, sid: str, avatar_id: str, llm=None, seed: int | None = None,
            rng: random.Random | None = None, lineup: list[str] | None = None,
            roles: list[str] | None = None, ai: LocalAI | None = None,
            board_id: str | None = None, engine: str | None = None,
            thinking: str | None = None) -> "Game":
        if avatar_id not in BY_ID:
            raise GameError("请选择有效的角色")
        board_id = board_id or rules.DEFAULT_BOARD
        if board_id not in rules.BOARDS:
            raise GameError("请选择有效的版型")
        board = rules.BOARDS[board_id]
        n = board["players"]
        rng = rng or random.Random(seed)
        seed = rng.randint(0, 2 ** 31 - 1)
        human_char = BY_ID[avatar_id]
        if lineup is None:
            ai_chars = select_ai_lineup(avatar_id, rng, count=n - 1)
            roster_ids = [c["id"] for c in ai_chars] + [human_char["id"]]
        else:
            roster_ids = list(lineup)
            if human_char["id"] not in roster_ids:
                raise GameError("阵容必须包含人类角色")
        if len(roster_ids) != n or len(set(roster_ids)) != n:
            raise GameError(f"{n} 人局需要 {n} 个不同角色")
        rng.shuffle(roster_ids)
        if roles is None:
            role_pool: list[str] = []
            for role, count in board["roles"].items():
                role_pool += [role] * count
            rng.shuffle(role_pool)
        else:
            role_pool = list(roles)
            if len(role_pool) != n:
                raise GameError(f"身份数量必须为 {n}")
            for r in role_pool:
                if r not in ROLES:
                    raise GameError("存在未知身份")
        players = []
        for i, (cid, role) in enumerate(zip(roster_ids, role_pool), start=1):
            char = BY_ID[cid]
            players.append({
                "seat": i,
                "char": cid,
                "name": char["name"],
                "human": cid == avatar_id,
                "role": role,
                "alive": True,
                "death": None,
            })
        human_seat = next(p["seat"] for p in players if p["human"])
        state = {
            "sid": sid,
            "created": time.time(),
            "seed": seed,
            "board": board["id"],
            "engine": engine or DEFAULT_ENGINE,
            "thinking": thinking,
            "round": 1,
            "phase": "night",
            "stage": "night_start",
            "players": players,
            "human_seat": human_seat,
            "log": [],
            "talks": [],
            "events_seq": 0,
            "event_store": {},
            "night_state": None,
            "witch": {"antidote": True, "poison": True, "seen": [], "history": []},
            "seer": {"checks": []},
            "guard": {"last": None, "history": []},
            "idiot": {"revealed": None},
            "wolf_log": [],
            "day_state": None,
            "pending_last_words": [],
            "last_words_next": None,
            "hunter_shot": None,
            "lw_announced": None,
            "last_deaths": [],
            "nights": [],
            "days": [],
            "hunter_shots": [],
            "review": None,
            "vip": None,
            "need": None,
            "finished": False,
            "winner": None,
            "version": 0,
        }
        game = cls(state, llm=llm, rng=random.Random(seed))
        if ai is not None:
            game.ai = ai
        return game

    # ------------------------------------------------------------------ 基础访问
    def player(self, seat: int) -> dict:
        return self.s["players"][seat - 1]

    def human(self) -> dict:
        return self.player(self.s["human_seat"])

    def alive(self) -> list[dict]:
        return [p for p in self.s["players"] if p["alive"]]

    def alive_seats(self) -> list[int]:
        return [p["seat"] for p in self.alive()]

    def _board(self) -> dict:
        return rules.BOARDS.get(self.s.get("board"), rules.BOARDS[rules.DEFAULT_BOARD])

    def _winner(self) -> dict | None:
        return rules.check_winner(self.s["players"])

    # ------------------------------------------------------------------ 事件
    def emit(self, etype: str, public: bool = False, log: str | None = None, **fields) -> dict:
        self.s["events_seq"] += 1
        ev = {"id": self.s["events_seq"], "type": etype, "round": self.s["round"], **fields}
        if etype in ("speech", "narrator") and fields.get("text"):
            char = fields.get("char")
            if etype == "narrator":
                char = "__narrator__"
            self.s["event_store"][str(ev["id"])] = {
                "text": fields["text"], "char": char, "kind": fields.get("kind", etype),
            }
        if log:
            self.s["log"].append(log)
        self.events.append(ev)
        self.events_log.append(ev)
        if len(self.events_log) > self.EVENT_LOG_MAX:
            del self.events_log[:len(self.events_log) - self.EVENT_LOG_MAX]
        return ev

    def narrator(self, text: str) -> dict:
        self.s["log"].append(f"[第{self.s['round']}轮] {text}")
        return self.emit("narrator", text=text)

    def speech_emit(self, p: dict, text: str, kind: str = "speech", public: bool = True, **extra) -> dict:
        ev = self.emit("speech", seat=p["seat"], char=p["char"], name=p["name"],
                       text=text, kind=kind, mine=p["human"], **extra)
        if public:
            self.s["talks"].append({
                "round": self.s["round"], "kind": kind, "seat": p["seat"],
                "name": p["name"], "text": text, "public": True,
            })
            prefix = f"第{self.s['round']}天"
            if kind == "speech":
                line = f"{prefix} {p['seat']}号 {p['name']} 发言：{text}"
            elif kind == "pk":
                line = f"{prefix} PK发言 {p['seat']}号 {p['name']}：{text}"
            elif kind == "last_words":
                line = f"{prefix} 遗言 {p['seat']}号 {p['name']}：{text}"
            elif kind == "hunter_shot":
                rname = extra.get("rname") or "猎人"
                line = f"{prefix} {rname}宣言 {p['seat']}号 {p['name']}：{text}"
            else:
                line = f"{prefix} {p['seat']}号 {p['name']}：{text}"
            self.s["log"].append(line)
        return ev

    def private(self, kind: str, text: str, **fields) -> dict:
        """只给人类玩家看的事件（查验结果、用药反馈等），不写入公共日志。"""
        return self.emit("private", kind=kind, text=text, **fields)

    # ------------------------------------------------------------------ AI 上下文
    def ai_ctx(self, seat: int) -> dict:
        p = self.player(seat)
        char = BY_ID[p["char"]]
        public_talks = [t for t in self.s["talks"] if t.get("public")]
        board = self._board()
        ctx = {
            "me": {
                "seat": seat, "name": p["name"], "age": char["age"], "gender": char["gender"],
                "job": char["job"], "persona": char["persona"], "style": char["style"],
                "role": p["role"], "role_name": ROLES[p["role"]]["name"],
            },
            "board": board["id"],
            "board_line": rules.board_summary(board),
            "round": self.s["round"],
            "phase": self.s["phase"],
            "stage": self.s["stage"],
            "alive": [{"seat": q["seat"], "name": q["name"]} for q in self.s["players"] if q["alive"]],
            "dead": [
                {"seat": q["seat"], "name": q["name"], "round": q["death"]["round"], "phase": q["death"]["phase"]}
                for q in self.s["players"] if not q["alive"] and q["death"]
            ],
            "log": list(self.s["log"]),
            "talks": public_talks,
            "summary": summarize(public_talks),
        }
        if rules.is_wolf(p["role"]):
            ctx["teammates"] = [
                {"seat": q["seat"], "name": q["name"], "alive": q["alive"]}
                for q in self.s["players"] if rules.is_wolf(q["role"]) and q["seat"] != seat
            ]
            ctx["wolf_log"] = list(self.s["wolf_log"])
        elif p["role"] == "seer":
            ctx["seer_checks"] = [
                {"round": c["round"], "target": c["target"],
                 "name": self.player(c["target"])["name"], "wolf": c["wolf"]}
                for c in self.s["seer"]["checks"]
            ]
        elif p["role"] == "witch":
            ctx["witch"] = {
                "antidote": self.s["witch"]["antidote"],
                "poison": self.s["witch"]["poison"],
                "seen": [
                    {"round": x["round"], "seat": x["seat"], "name": self.player(x["seat"])["name"]}
                    for x in self.s["witch"]["seen"]
                ],
            }
        elif p["role"] == "guard":
            ctx["guard"] = {"last": self.s["guard"]["last"]}
        return ctx

    # ------------------------------------------------------------------ 主循环
    def _llm_ok(self) -> bool:
        """当前切片预算是否还够再发起一批 LLM 调用（budget=None 时永远够）。"""
        return self._budget is None or self._budget > 0

    def _spend_llm(self, n: int = 1) -> None:
        if self._budget is not None:
            self._budget -= n

    def advance(self, budget: int | None = None) -> dict:
        """推进状态机，直到轮到人类操作 / 对局结束，或本切片预算用尽。

        budget=None：不限（老行为，一口气跑到下一个 need 或结束）。
        budget=N   ：本切片最多再发起 N 批 LLM 调用（一次 AI 发言 / 一次夜间行动 / 一波投票 = 1 批）。
                     预算用尽时提前返回，res["more"]=True 表示后面还有剧情要推进，
                     客户端继续 POST /advance 即可（每片都是短请求，可边生成边播放）。
        """
        self._budget = budget
        try:
            guard = 0
            while not self.s["finished"] and self.s["need"] is None:
                guard += 1
                if guard > 400:
                    raise RuntimeError("状态机未收敛，请检查阶段推进")
                self._step()
                if self._budget is not None and self._budget <= 0:
                    break
        finally:
            self._budget = None
        res = self.result()
        res["more"] = bool(not self.s["finished"] and self.s["need"] is None)
        return res

    def result(self) -> dict:
        events, self.events = self.events, []
        self.s["version"] += 1
        return {"events": events, "need": self.s["need"], "state": self.view()}

    def _step(self) -> None:
        handler = getattr(self, "_step_" + self.s["stage"], None)
        if handler is None:
            raise RuntimeError(f"未知阶段：{self.s['stage']}")
        handler()

    # ------------------------------------------------------------------ 夜晚
    def _step_night_start(self):
        self.s["phase"] = "night"
        self.s["night_state"] = {
            "wolf_target": None, "wolf_votes": {}, "saved": False,
            "guard_target": None, "guard_action": None, "guard_saved": False,
            "guard_witch_conflict": False,
            "witch_action": None, "poison_target": None, "deaths": [],
        }
        self.s["day_state"] = None
        self.s["hunter_shot"] = None
        self.s["pending_last_words"] = []
        self.s["last_words_next"] = None
        self.narrator(f"第{self.s['round']}夜，天黑请闭眼。")
        self.s["stage"] = "night_wolf"

    def _step_night_wolf(self):
        wolves = [p for p in self.alive() if rules.is_wolf(p["role"])]
        if not wolves:
            self.s["stage"] = "night_guard"
            return
        if rules.ALLOW_WOLF_SELF_KILL:
            candidates = self.alive_seats()  # 含狼队友与自己：允许自刀
        else:
            candidates = [p["seat"] for p in self.alive() if not rules.is_wolf(p["role"])]
        human = self.human()
        human_wolf = human if human["alive"] and rules.is_wolf(human["role"]) else None
        ns = self.s["night_state"]

        if human_wolf:
            if not self._llm_ok():
                return  # 切片预算用尽：狼队友密聊留到下一片 /advance
            for w in wolves:
                if w["seat"] == human_wolf["seat"]:
                    continue
                res = self.ai.wolf_chat(self.ai_ctx(w["seat"]), candidates)
                ns["wolf_votes"][w["seat"]] = res["target"]
                self.s["wolf_log"].append(
                    f"第{self.s['round']}夜 {w['seat']}号 {w['name']}：{res['line']}（建议刀{res['target']}号）")
                self.emit("speech", seat=w["seat"], char=w["char"], name=w["name"],
                          text=res["line"], kind="wolf_chat", mine=False)
            self._spend_llm()
            self.s["need"] = {
                "type": "wolf_kill", "seat": human_wolf["seat"], "candidates": candidates,
                "suggestions": dict(ns["wolf_votes"]),
                "mates": [w["seat"] for w in wolves if w["seat"] != human_wolf["seat"]],
                "self_kill_allowed": bool(rules.ALLOW_WOLF_SELF_KILL),
                "prompt": "狼人请睁眼：选择今晚要袭击的玩家（可刀狼队友或自己自刀）" if rules.ALLOW_WOLF_SELF_KILL
                          else "狼人请睁眼：选择今晚要袭击的玩家",
            }
            return

        if not self._llm_ok():
            return  # 切片预算用尽：下一片再开狼队会议
        votes = {}
        for w in wolves:
            res = self.ai.wolf_chat(self.ai_ctx(w["seat"]), candidates)
            votes[w["seat"]] = res["target"]
            self.s["wolf_log"].append(
                f"第{self.s['round']}夜 {w['seat']}号 {w['name']}：{res['line']}（建议刀{res['target']}号）")
        self._spend_llm()
        ns["wolf_votes"] = votes
        cnt = Counter(votes.values())
        ranked = cnt.most_common()
        best = [t for t, c in ranked if c == ranked[0][1]]
        target = best[0] if len(best) == 1 else votes[sorted(votes)[0]]
        ns["wolf_target"] = target
        self.s["stage"] = "night_guard"

    def _apply_wolf_target(self, target: int):
        ns = self.s["night_state"]
        ns["wolf_target"] = target
        tag = "（自刀）" if rules.is_wolf(self.player(target)["role"]) else ""
        self.s["wolf_log"].append(
            f"第{self.s['round']}夜 狼队最终决定：袭击 {target}号 {self.player(target)['name']}{tag}")
        self.s["stage"] = "night_guard"

    def _step_night_guard(self):
        ns = self.s["night_state"]
        guard = next((p for p in self.s["players"] if p["role"] == "guard"), None)
        if not guard or not guard["alive"]:
            ns["guard_action"] = {"alive": False, "target": None}
            self.s["stage"] = "night_witch"
            return
        last = self.s["guard"]["last"]
        candidates = [p["seat"] for p in self.alive() if p["seat"] != last]
        if guard["human"]:
            self.s["need"] = {
                "type": "guard", "seat": guard["seat"], "candidates": candidates,
                "last": last, "allow_skip": True,
                "prompt": "守卫请睁眼：选择今晚要守护的玩家（不能连续两晚守同一人）",
            }
            return
        if not self._llm_ok():
            return  # 切片预算用尽：下一片再请守卫行动
        res = self.ai.decide_guard(self.ai_ctx(guard["seat"]), candidates, last)
        self._spend_llm()
        target = res.get("target")
        if target not in candidates:
            target = None
        self._apply_guard(target)

    def _apply_guard(self, target: int | None):
        ns = self.s["night_state"]
        ns["guard_target"] = target
        ns["guard_action"] = {"alive": True, "target": target}
        self.s["guard"]["last"] = target
        self.s["guard"]["history"].append({"round": self.s["round"], "target": target})
        self.s["stage"] = "night_witch"

    def _step_night_witch(self):
        ns = self.s["night_state"]
        witch = next((p for p in self.s["players"] if p["role"] == "witch"), None)
        if not witch:
            ns["witch_action"] = {"action": "absent"}
            self.s["stage"] = "night_seer"
            return
        if not witch["alive"]:
            ns["witch_action"] = {"action": "dead"}
            self.s["stage"] = "night_seer"
            return
        wstate = self.s["witch"]
        victim = ns["wolf_target"]
        knows = bool(wstate["antidote"])
        known_victim = victim if knows else None
        if knows and victim is not None:
            wstate["seen"].append({"round": self.s["round"], "seat": victim})
        can_save = bool(
            wstate["antidote"] and known_victim is not None
            and (known_victim != witch["seat"] or self.s["round"] <= rules.WITCH_SELF_SAVE_NIGHTS))
        can_poison = bool(wstate["poison"])
        poison_candidates = [p["seat"] for p in self.alive() if p["seat"] != witch["seat"]]

        if witch["human"]:
            self.s["need"] = {
                "type": "witch", "seat": witch["seat"],
                "victim": known_victim, "knows_victim": knows,
                "can_save": can_save, "can_poison": can_poison,
                "candidates": poison_candidates,
                "prompt": "女巫请睁眼：决定是否使用解药或毒药（每晚最多一瓶）",
            }
            return
        if not self._llm_ok():
            return  # 切片预算用尽：下一片再请女巫行动
        res = self.ai.decide_witch(self.ai_ctx(witch["seat"]), known_victim, can_save,
                                   can_poison, poison_candidates)
        self._spend_llm()
        self._apply_witch(res.get("save", False), res.get("poison"))
        self.s["stage"] = "night_seer"

    def _apply_witch(self, save: bool, poison: int | None):
        ns = self.s["night_state"]
        w = self.s["witch"]
        r = self.s["round"]
        if save:
            w["antidote"] = False
            ns["saved"] = True
            ns["witch_action"] = {"action": "save", "target": ns.get("wolf_target")}
            w["history"].append({"round": r, "action": "save"})
        if poison is not None:
            w["poison"] = False
            ns["poison_target"] = poison
            ns["witch_action"] = {"action": "poison", "target": poison}
            w["history"].append({"round": r, "action": "poison", "target": poison})
        if not save and poison is None:
            ns["witch_action"] = {"action": "none"}
            w["history"].append({"round": r, "action": "none"})

    def _step_night_seer(self):
        seer = next((p for p in self.s["players"] if p["role"] == "seer"), None)
        if not seer or not seer["alive"]:
            self.s["stage"] = "night_resolve"
            return
        candidates = [p["seat"] for p in self.alive() if p["seat"] != seer["seat"]]
        checked = [c["target"] for c in self.s["seer"]["checks"]]
        if seer["human"]:
            self.s["need"] = {
                "type": "seer_check", "seat": seer["seat"],
                "candidates": candidates, "checked": checked,
                "prompt": "预言家请睁眼：选择今晚要查验的玩家",
            }
            return
        if not self._llm_ok():
            return  # 切片预算用尽：下一片再请预言家查验
        res = self.ai.decide_seer_check(self.ai_ctx(seer["seat"]), candidates, checked)
        self._spend_llm()
        self._apply_seer_check(res["target"])
        self.s["stage"] = "night_resolve"

    def _apply_seer_check(self, target: int) -> bool:
        is_wolf = rules.is_wolf(self.player(target)["role"])
        self.s["seer"]["checks"].append({
            "round": self.s["round"], "target": target, "wolf": is_wolf,
        })
        return is_wolf

    def _step_night_resolve(self):
        ns = self.s["night_state"]
        deaths: list[dict] = []
        victim = ns.get("wolf_target")
        guard_t = ns.get("guard_target")
        saved = bool(ns.get("saved"))
        guarded = victim is not None and guard_t == victim
        ns["guard_saved"] = False
        ns["guard_witch_conflict"] = False
        if victim is not None:
            if guarded and saved:
                ns["guard_witch_conflict"] = True  # 同守同救 → 仍然出局
                deaths.append({"seat": victim, "causes": ["wolf"]})
            elif guarded:
                ns["guard_saved"] = True           # 守卫守住 → 平安夜
            elif not saved:
                deaths.append({"seat": victim, "causes": ["wolf"]})
        poison = ns.get("poison_target")
        if poison:
            existing = next((d for d in deaths if d["seat"] == poison), None)
            if existing:
                existing["causes"].append("poison")
            else:
                deaths.append({"seat": poison, "causes": ["poison"]})
        for d in deaths:
            p = self.player(d["seat"])
            p["alive"] = False
            p["death"] = {"round": self.s["round"], "phase": "night", "causes": d["causes"]}
        ns["deaths"] = deaths
        self.s["last_deaths"] = [d["seat"] for d in deaths]

        hunter = next((p for p in self.s["players"] if p["role"] == "hunter"), None)
        self.s["hunter_shot"] = None
        if hunter and not hunter["alive"] and hunter["death"]["round"] == self.s["round"] \
                and hunter["death"]["phase"] == "night":
            causes = hunter["death"]["causes"]
            poisoned = "poison" in causes
            if "wolf" in causes and not (poisoned and not rules.HUNTER_CAN_SHOOT_WHEN_POISONED):
                self.s["hunter_shot"] = {"seat": hunter["seat"], "cause": "night", "next": "after_night"}
        self.s["stage"] = "dawn"

    def _record_night(self):
        """把本夜的隐藏行动记入复盘档案（天亮时调用，保证只记一次）。"""
        ns = self.s["night_state"]
        r = self.s["round"]
        if any(n["round"] == r for n in self.s["nights"]):
            return
        seer_check = next((c for c in self.s["seer"]["checks"] if c["round"] == r), None)
        wt = ns.get("wolf_target")
        rec = {
            "round": r,
            "wolf_target": wt,
            "wolf_self_kill": bool(wt is not None and rules.is_wolf(self.player(wt)["role"])),
            "wolf_votes": [{"from": k, "to": v} for k, v in sorted((ns.get("wolf_votes") or {}).items())],
            "guard": ns.get("guard_action") or {"alive": False, "target": None},
            "guard_target": ns.get("guard_target"),
            "guard_saved": bool(ns.get("guard_saved")),
            "guard_witch_conflict": bool(ns.get("guard_witch_conflict")),
            "witch": ns.get("witch_action") or {"action": "absent"},
            "seer": ({"target": seer_check["target"], "wolf": seer_check["wolf"], "name": self.player(seer_check["target"])["name"]}
                     if seer_check else None),
            "deaths": [{"seat": d["seat"], "causes": list(d["causes"])} for d in (ns.get("deaths") or [])],
        }
        self.s["nights"].append(rec)

    def _step_dawn(self):
        self._record_night()
        deaths = self.s["night_state"]["deaths"]
        if not deaths:
            self.s["last_deaths"] = []
            self.narrator("天亮了，昨晚是平安夜。")
        else:
            names = "、".join(f"{d['seat']}号 {self.player(d['seat'])['name']}" for d in deaths)
            self.s["last_deaths"] = [d["seat"] for d in deaths]
            self.narrator(f"天亮了，昨晚出局的是：{names}。")
            for d in deaths:
                self.emit("death", seat=d["seat"])
        if self.s["hunter_shot"]:
            # 先判胜负：若最后一个神/民（或最后一狼）已随本夜死亡，游戏立即结束，猎人/狼王不再开枪
            win = self._winner()
            if win:
                self.s["hunter_shot"] = None
                self._finish(win)
                return
            self.s["stage"] = "hunter_shot"
            return
        self._after_night_deaths()

    def _after_night_deaths(self):
        win = self._winner()
        if win:
            self._finish(win)
            return
        hunter = next((p for p in self.s["players"] if p["role"] == "hunter"), None)
        pending = [d["seat"] for d in self.s["night_state"]["deaths"]]
        if self.s["round"] == 1:
            if hunter and hunter["seat"] in pending:
                pending.remove(hunter["seat"])  # 猎人开枪/不开枪宣言替代遗言
        else:
            pending = []
        self._enter_last_words(pending, "day_speech")

    # ------------------------------------------------------------------ 猎人 / 狼王 开枪
    def _step_hunter_shot(self):
        hs = self.s["hunter_shot"]
        p = self.player(hs["seat"])
        rname = ROLES[p["role"]]["name"]
        candidates = [q["seat"] for q in self.alive()]
        if p["human"]:
            self.s["need"] = {
                "type": "hunter_shoot", "seat": p["seat"], "role": p["role"], "role_name": rname,
                "candidates": candidates, "allow_skip": True,
                "prompt": f"你是{rname}，已经出局：是否发动技能带走一名存活玩家？",
            }
            return
        if not self._llm_ok():
            return  # 切片预算用尽：下一片再决定是否开枪
        res = self.ai.choose_hunter(self.ai_ctx(p["seat"]), candidates)
        self._spend_llm()
        self._resolve_hunter(res.get("target"), res.get("words") or "")

    def _resolve_hunter(self, target: int | None, words: str):
        hs = self.s["hunter_shot"]
        p = self.player(hs["seat"])
        rname = ROLES[p["role"]]["name"]
        words = clean_speech(words or "", 80)
        if words:
            self.speech_emit(p, words, kind="hunter_shot", rname=rname)
        shot_target = None
        if target is not None:
            t = self.player(target)
            t["alive"] = False
            t["death"] = {"round": self.s["round"], "phase": "hunter", "causes": ["hunter"]}
            shot_target = target
            self.emit("death", seat=target)
            self.emit("hunter_shot", seat=p["seat"], target=target, role=p["role"], role_name=rname)
            line = f"{p['seat']}号 {p['name']}（{rname}）开枪带走了 {target}号 {t['name']}。"
        else:
            self.emit("hunter_shot", seat=p["seat"], target=None, role=p["role"], role_name=rname)
            line = f"{p['seat']}号 {p['name']}（{rname}）选择不开枪。"
        self.s["log"].append(line)
        self.narrator(line)
        self.s["hunter_shots"].append({
            "round": self.s["round"], "seat": p["seat"], "name": p["name"], "role": p["role"],
            "target": shot_target, "words": words,
            "phase": "night" if hs.get("cause") == "night" else "day",
        })
        nxt = hs.get("next", "after_night")
        self.s["hunter_shot"] = None
        win = self._winner()
        if win:
            self._finish(win)
            return
        if nxt == "after_night":
            self._after_night_deaths()
        else:
            self._after_banish(p["seat"])

    # ------------------------------------------------------------------ 遗言
    def _enter_last_words(self, seats: list[int], next_stage: str):
        seats = [s for s in seats if not self.player(s)["alive"]]
        self.s["pending_last_words"] = seats
        self.s["last_words_next"] = next_stage
        self.s["lw_announced"] = None
        if seats:
            self.s["stage"] = "last_words"
        elif next_stage == "next_night":
            self._enter_next_night()
        else:
            self.s["stage"] = next_stage

    def _step_last_words(self):
        q = self.s["pending_last_words"]
        if not q:
            nxt = self.s["last_words_next"] or "day_speech"
            if nxt == "next_night":
                self._enter_next_night()
            else:
                self.s["stage"] = nxt
            return
        seat = q[0]
        p = self.player(seat)
        if self.s.get("lw_announced") != seat:
            self.narrator(f"{seat}号 {p['name']} 请发表遗言。")
            self.s["lw_announced"] = seat
        if p["human"]:
            self.s["need"] = {
                "type": "speak", "kind": "last_words", "seat": seat,
                "prompt": "你已出局，请发表遗言",
                "min": 10, "max": MAX_SPEECH_CHARS,
            }
            return
        if not self._llm_ok():
            return  # 切片预算用尽：下一片再请 TA 发表遗言
        text = self.ai.speak(self.ai_ctx(seat), kind="last_words")
        self._spend_llm()
        self.speech_emit(p, text, kind="last_words")
        q.pop(0)
        self.s["lw_announced"] = None

    # ------------------------------------------------------------------ 白天发言
    def _build_day_state(self) -> dict:
        n = len(self.s["players"])
        alive_seats = sorted(self.alive_seats())
        if self.s["round"] == 1 or not self.s.get("last_deaths"):
            start = 1
        else:
            first_dead = self.s["last_deaths"][0]
            start = (first_dead % n) + 1
        order = []
        for i in range(n):
            seat = ((start - 1 + i) % n) + 1
            if seat in alive_seats:
                order.append(seat)
        return {
            "order": order, "cursor": 0, "announced": False,
            "votes": None, "vote_record": None, "vote_announced": False,
            "pk": None, "pk_record": None, "banished": None, "idiot_reveal": None,
        }

    def _step_day_speech(self):
        ds = self.s.get("day_state")
        if not ds:
            ds = self._build_day_state()
            self.s["day_state"] = ds
            self.s["phase"] = "day"
        if not ds["announced"]:
            ds["announced"] = True
            first = ds["order"][0] if ds["order"] else 0
            self.narrator(f"第{self.s['round']}天，从 {first} 号开始发言。")
        order = ds["order"]
        while ds["cursor"] < len(order) and not self.player(order[ds["cursor"]])["alive"]:
            ds["cursor"] += 1
        if ds["cursor"] >= len(order):
            self.s["stage"] = "day_vote"
            return
        seat = order[ds["cursor"]]
        p = self.player(seat)
        if p["human"]:
            self.s["need"] = {
                "type": "speak", "kind": "speech", "seat": seat,
                "order": order, "index": ds["cursor"],
                "prompt": f"轮到你（{seat}号）发言",
                "min": 10, "max": MAX_SPEECH_CHARS,
            }
            return
        if not self._llm_ok():
            return  # 切片预算用尽：下一片再请下一位发言
        text = self.ai.speak(self.ai_ctx(seat), kind="speech")
        self._spend_llm()
        if rules.is_wolf(p["role"]) and is_explode_text(text):
            self._do_explode(seat)  # AI 狼自爆：立即出局，当天剩余发言与投票终止，直接进入黑夜
            return
        self.speech_emit(p, text, kind="speech")
        ds["cursor"] += 1

    # ------------------------------------------------------------------ 投票
    def _idiot_seat(self) -> int | None:
        return self.s["idiot"]["revealed"]

    def _step_day_vote(self):
        ds = self.s["day_state"]
        idio = self._idiot_seat()
        if not ds["vote_announced"]:
            ds["vote_announced"] = True
            self.narrator("发言结束，现在开始投票。")
        alive = self.alive_seats()
        human = self.human()
        if ds["votes"] is None:
            if human["alive"] and human["seat"] != idio:
                candidates = [s for s in alive if s != human["seat"] and s != idio]
                self.s["need"] = {
                    "type": "vote", "pk": False, "seat": human["seat"],
                    "candidates": candidates, "allow_abstain": True,
                    "prompt": "请投票放逐一名玩家（可弃票）",
                }
                return
            ds["votes"] = {}
            if human["alive"] and human["seat"] == idio:
                ds["votes"][human["seat"]] = None  # 白痴翻牌后失去投票权
        if not self._collect_votes(ds, alive):
            return  # 票还没收齐（本片预算用尽 / 还有下一波）：保持 day_vote 阶段，下一片继续
        self._resolve_day_vote(ds)

    def _collect_votes(self, ds: dict, alive: list[int], pk_cands: list[int] | None = None) -> bool:
        """收集 AI 玩家的投票：互不依赖，每波 ≤4 并发。

        切片协议：每调用一次只跑一波（VOTE_WAVE 张票，一轮 ≤4 并发），
        返回 True = 所有票已收齐；False = 还没收齐（预算用尽 / 还有下一波，下一片 /advance 继续）。
        budget=None 时 advance 的 while 循环会立刻再次进入本步，直到收齐——行为与老版本一致。
        """
        votes = ds["votes"]
        human_seat = self.s["human_seat"]
        idio = self._idiot_seat()
        jobs: list[tuple[int, dict, list[int]]] = []
        for seat in alive:
            if seat == human_seat or seat in votes:
                continue
            if seat == idio:
                votes[seat] = None  # 白痴翻牌后失去投票权
                continue
            if pk_cands is not None:
                candidates = list(pk_cands)
            else:
                candidates = [s for s in alive if s != seat and s != idio]
            if not candidates:
                votes[seat] = None
                continue
            # 上下文在主线程里按座位顺序构建，随后只把纯 LLM 请求放进线程池
            jobs.append((seat, self.ai_ctx(seat), candidates))
        if jobs:
            if not self._llm_ok():
                return False  # 本切片预算用尽：剩下的票下一片再收
            wave, rest = jobs[:self.VOTE_WAVE], jobs[self.VOTE_WAVE:]

            def work(job):
                seat, ctx, candidates = job
                res = self.ai.decide_vote(ctx, candidates)
                return seat, candidates, (res.get("vote") if isinstance(res, dict) else None)

            if len(wave) == 1:
                results = [work(wave[0])]
            else:
                with ThreadPoolExecutor(max_workers=min(self.VOTE_WAVE, len(wave))) as ex:
                    results = list(ex.map(work, wave))
            for seat, candidates, vote in results:
                if vote not in candidates:
                    vote = None if pk_cands is None else candidates[0]
                votes[seat] = vote
            self._spend_llm()
            if rest:
                return False  # 还有下一波：留给下一片 /advance
        for seat in alive:
            if seat == human_seat or seat == idio:
                continue
            if seat not in votes:
                return False
        return True

    def _resolve_day_vote(self, ds: dict):
        votes = ds["votes"]
        tally: dict[int, int] = {}
        for target in votes.values():
            if target is not None:
                tally[target] = tally.get(target, 0) + 1
        vote_list = [{"from": v, "to": votes.get(v)} for v in sorted(votes)]
        ds["vote_record"] = {"votes": vote_list, "tally": {str(k): v for k, v in tally.items()}}
        self.emit("vote", votes=vote_list, tally=tally, pk=False)
        self.s["log"].append(
            f"第{self.s['round']}天投票：" + "，".join(
                f"{v['from']}号→{v['to']}号" if v["to"] else f"{v['from']}号弃票" for v in vote_list) + "。")

        if not tally:
            self.narrator("本轮无人出局。")
            self.s["log"][-1] += " 结果：无人出局。"
            self._enter_next_night()
            return
        mx = max(tally.values())
        top = sorted([t for t, c in tally.items() if c == mx])
        if len(top) == 1:
            self._banish(top[0])
            return
        if not rules.PK_ENABLED:
            self.narrator("平票，本轮无人出局。")
            self._enter_next_night()
            return
        ds["pk"] = {
            "candidates": top, "cursor": 0, "votes": None,
            "announced": False, "vote_announced": False,
        }
        self.s["stage"] = "pk_speech"

    def _step_pk_speech(self):
        ds = self.s["day_state"]
        pk = ds["pk"]
        if not pk["announced"]:
            pk["announced"] = True
            self.narrator("、".join(f"{s}号" for s in pk["candidates"]) + " 平票，进入 PK 发言。")
        cands = pk["candidates"]
        while pk["cursor"] < len(cands) and not self.player(cands[pk["cursor"]])["alive"]:
            pk["cursor"] += 1
        if pk["cursor"] >= len(cands):
            self.s["stage"] = "pk_vote"
            return
        seat = cands[pk["cursor"]]
        p = self.player(seat)
        if p["human"]:
            self.s["need"] = {
                "type": "speak", "kind": "pk", "seat": seat,
                "prompt": "平票 PK：轮到你做 PK 发言",
                "min": 10, "max": MAX_SPEECH_CHARS,
            }
            return
        if not self._llm_ok():
            return  # 切片预算用尽：下一片再请 TA 做 PK 发言
        text = self.ai.speak(self.ai_ctx(seat), kind="pk")
        self._spend_llm()
        if rules.is_wolf(p["role"]) and is_explode_text(text):
            self._do_explode(seat)  # AI 狼在 PK 发言时自爆：同样终止 PK 与投票，直接进入黑夜
            return
        self.speech_emit(p, text, kind="pk")
        pk["cursor"] += 1

    def _step_pk_vote(self):
        ds = self.s["day_state"]
        pk = ds["pk"]
        idio = self._idiot_seat()
        if not pk["vote_announced"]:
            pk["vote_announced"] = True
            self.narrator("请未参与 PK 的玩家投票。")
        alive = self.alive_seats()
        pk_cands = [s for s in pk["candidates"] if self.player(s)["alive"]]
        voters = [s for s in alive if s not in pk_cands and s != idio]
        human = self.human()
        if pk["votes"] is None:
            if human["alive"] and human["seat"] in voters:
                self.s["need"] = {
                    "type": "vote", "pk": True, "seat": human["seat"],
                    "candidates": pk_cands, "allow_abstain": False,
                    "prompt": "PK 投票：请从平票玩家中选择一人",
                }
                return
            pk["votes"] = {}
        if not self._collect_votes(pk, voters, pk_cands=pk_cands):
            return  # 票还没收齐：保持 pk_vote 阶段，下一片继续
        votes = pk["votes"]
        tally: dict[int, int] = {}
        for target in votes.values():
            if target is not None:
                tally[target] = tally.get(target, 0) + 1
        vote_list = [{"from": v, "to": votes.get(v)} for v in sorted(votes)]
        ds["pk_record"] = {"candidates": pk_cands, "votes": vote_list,
                           "tally": {str(k): v for k, v in tally.items()}}
        self.emit("vote", votes=vote_list, tally=tally, pk=True)
        self.s["log"].append(
            f"第{self.s['round']}天 PK 投票：" + "，".join(
                f"{v['from']}号→{v['to']}号" for v in vote_list) + "。")
        if not tally:
            self.narrator("PK 投票无人出局。")
            self._enter_next_night()
            return
        mx = max(tally.values())
        top = sorted([t for t, c in tally.items() if c == mx])
        if len(top) == 1:
            self._banish(top[0])
        else:
            self.narrator("PK 再次平票，本轮无人出局。")
            self.s["log"][-1] += " 结果：无人出局。"
            self._enter_next_night()

    def _banish(self, seat: int):
        p = self.player(seat)
        ds = self.s["day_state"]
        # 白痴：被投票放逐时翻牌免死（仅首次），此后失去投票权、不能再被投票
        if p["role"] == "idiot" and self.s["idiot"]["revealed"] is None:
            self.s["idiot"]["revealed"] = seat
            ds["idiot_reveal"] = seat
            self.emit("idiot_reveal", seat=seat)
            line = f"{seat}号 {p['name']} 被投票放逐，翻开【白痴】身份牌：免除本次放逐留在场上，但从此失去投票权。"
            self.s["log"].append(f"第{self.s['round']}天投票结果：{line}")
            self.narrator(line)
            win = self._winner()
            if win:
                self._finish(win)
            else:
                self._enter_next_night()
            return
        p["alive"] = False
        p["death"] = {"round": self.s["round"], "phase": "day", "causes": ["vote"]}
        self.emit("death", seat=seat)
        line = f"{seat}号 {p['name']} 被放逐出局。"
        self.s["log"].append(f"第{self.s['round']}天投票结果：{line}")
        self.narrator(line)
        ds["banished"] = seat
        if p["role"] in ("hunter", "wolfking"):
            # 先判胜负：放逐已让某一方达成胜利条件（例如猎人/狼王是最后一个神/狼），直接结束，不再开枪
            win = self._winner()
            if win:
                self.s["hunter_shot"] = None
                self._finish(win)
                return
            self.s["hunter_shot"] = {"seat": seat, "cause": "day", "next": "after_day"}
            self.s["stage"] = "hunter_shot"
            return
        self._after_banish(seat)

    def _after_banish(self, seat: int):
        win = self._winner()
        if win:
            self._finish(win)
            return
        self._enter_last_words([seat], "next_night")

    # ------------------------------------------------------------------ 狼人自爆
    def can_human_explode(self) -> bool:
        """人类玩家此刻能否自爆：存活狼人 + 白天发言阶段（自己回合 / 别人发言 / PK 发言都可以）。"""
        h = self.human()
        return bool(
            rules.EXPLODE_ENABLED and not self.s["finished"]
            and h["alive"] and rules.is_wolf(h["role"])
            and self.s["phase"] == "day" and self.s["stage"] in ("day_speech", "pk_speech")
        )

    def explode(self, budget: int | None = None) -> dict:
        """人类狼人自爆：亮明身份立即出局，当天剩余发言与投票终止，直接进入黑夜。

        不要求轮到人类发言——哪怕 AI 正在发言（阶段仍是 day_speech / pk_speech）也可以打断。
        """
        s = self.s
        if s["finished"]:
            raise ConflictError("本局已结束")
        if not rules.EXPLODE_ENABLED:
            raise ConflictError("本局未开启狼人自爆")
        h = self.human()
        if not h["alive"]:
            raise ConflictError("你已经出局了，不能自爆")
        if not rules.is_wolf(h["role"]):
            raise GameError("只有狼人才能自爆")
        if s["phase"] != "day" or s["stage"] not in ("day_speech", "pk_speech"):
            raise ConflictError("只能在白天发言阶段自爆")
        self._do_explode(h["seat"])
        return self.advance(budget)

    def _do_explode(self, seat: int) -> dict | None:
        """自爆结算（人类 / AI 狼共用）：亮身份出局（无遗言、不能开枪）→ 当天结束 → 判胜负 / 进黑夜。"""
        s = self.s
        p = self.player(seat)
        rname = ROLES[p["role"]]["name"]
        p["alive"] = False
        p["death"] = {"round": s["round"], "phase": "day", "causes": ["explode"]}
        ds = s.get("day_state")
        if ds is not None:
            ds["exploded"] = seat
            ds["explode_role"] = p["role"]
            ds["explode_name"] = p["name"]
        s["need"] = None
        self.emit("death", seat=seat)
        self.emit("explode", seat=seat, name=p["name"], char=p["char"], role=p["role"],
                  role_name=rname, human=bool(p["human"]))
        self.narrator(
            f"{seat}号 {p['name']} 自爆，亮明身份【{rname}】！当天剩余发言与投票立即终止，直接进入黑夜。")
        win = self._winner()
        if win:
            self._finish(win)
            return win
        self._enter_next_night()
        return None

    def _finalize_day(self):
        ds = self.s.get("day_state")
        if not ds:
            return
        r = self.s["round"]
        if any(d["round"] == r for d in self.s["days"]):
            return
        rec = {
            "round": r,
            "vote": ds.get("vote_record"),
            "pk": ds.get("pk_record"),
            "pk_candidates": (ds.get("pk") or {}).get("candidates") if ds.get("pk") else None,
            "banished": ds.get("banished"),
            "banished_role": (self.player(ds["banished"])["role"] if ds.get("banished") else None),
            "explode": ({"seat": ds["exploded"], "role": ds.get("explode_role"),
                         "name": ds.get("explode_name")} if ds.get("exploded") else None),
            "idiot_reveal": ds.get("idiot_reveal"),
            "hunter_shots": [h for h in self.s.get("hunter_shots", [])
                             if h["round"] == r and h.get("phase") == "day"],
        }
        self.s["days"].append(rec)

    def _enter_next_night(self):
        self._finalize_day()
        self.s["round"] += 1
        self.s["phase"] = "night"
        self.s["stage"] = "night_start"
        self.s["day_state"] = None
        self.s["need"] = None

    def _finish(self, win: dict):
        self._finalize_day()
        self.s["finished"] = True
        self.s["winner"] = win
        self.s["phase"] = "over"
        self.s["stage"] = "game_over"
        self.s["need"] = None
        self.s["review"] = self._build_review()
        # 赛后「本局 VIP」评选：全体玩家再投一次票（人类在结算页投，AI 在人类提交时一并收集）
        self.s["vip"] = {"status": "voting", "votes": [], "tally": {}, "winners": [], "text": ""}
        self.narrator(f"游戏结束，{win['text']}！{win['reason']}。")
        roles = [{
            "seat": p["seat"], "name": p["name"], "char": p["char"], "role": p["role"],
            "role_name": ROLES[p["role"]]["name"], "camp": ROLES[p["role"]]["camp"],
            "alive": p["alive"], "human": p["human"],
        } for p in self.s["players"]]
        self.emit("game_over", winner=win["side"], winner_text=win["text"],
                  reason=win["reason"], roles=roles)

    # ------------------------------------------------------------------ 人类操作
    def submit(self, action: dict, budget: int | None = None) -> dict:
        """处理人类操作并推进。budget 语义同 advance()：
        None=一口气推到下一个 need（单测/引擎直调的老行为）；0=只返回本动作直接产生的事件（服务端默认）。"""
        if self.s["finished"]:
            raise ConflictError("本局已结束")
        if "version" in action and action["version"] != self.s["version"]:
            raise ConflictError("本局进度已更新，请刷新后再试")
        need = self.s["need"]
        if not need:
            raise ConflictError("当前不需要你的操作")
        if not isinstance(action, dict):
            raise GameError("请求格式无效")
        handler = getattr(self, "_submit_" + str(need.get("type")), None)
        if handler is None:
            raise GameError("未知操作类型")
        handler(need, action)
        self.s["need"] = None
        return self.advance(budget)

    def _seat_arg(self, value, candidates, label: str) -> int:
        if isinstance(value, bool) or value is None:
            raise GameError(f"请选择有效的{label}")
        try:
            seat = int(value)
        except (TypeError, ValueError):
            raise GameError(f"请选择有效的{label}") from None
        if seat not in candidates:
            raise GameError(f"请选择有效的{label}")
        return seat

    def _submit_wolf_kill(self, need: dict, action: dict):
        target = self._seat_arg(action.get("target"), need["candidates"], "袭击目标")
        self._apply_wolf_target(target)

    def _submit_guard(self, need: dict, action: dict):
        target = action.get("target")
        if target is not None:
            target = self._seat_arg(target, need["candidates"], "守护目标")
        self._apply_guard(target)
        if target is None:
            self.private("guard", "你今晚选择空守，没有守护任何人。")
        else:
            self.private("guard", f"你今晚守护了 {target}号 {self.player(target)['name']}。")

    def _submit_witch(self, need: dict, action: dict):
        save = bool(action.get("save"))
        poison = action.get("poison")
        if save and not need.get("can_save"):
            raise GameError("当前不能使用解药")
        if poison is not None:
            if not need.get("can_poison"):
                raise GameError("毒药已经用过了")
            poison = self._seat_arg(poison, need["candidates"], "毒药目标")
            if save:
                raise GameError("每晚最多使用一瓶药，解药和毒药不能同一晚使用")
        self._apply_witch(save, poison)
        bits = []
        if save:
            v = need.get("victim")
            bits.append(f"你使用解药救下了 {v}号 {self.player(v)['name']}" if v else "你使用了解药")
        elif poison is not None:
            bits.append(f"你使用毒药毒杀了 {poison}号 {self.player(poison)['name']}")
        else:
            bits.append("你今晚没有用药")
        self.private("witch", "；".join(bits) + "。")
        self.s["stage"] = "night_seer"

    def _submit_seer_check(self, need: dict, action: dict):
        target = self._seat_arg(action.get("target"), need["candidates"], "查验目标")
        is_wolf = self._apply_seer_check(target)
        self.private(
            "seer_check", target=target, wolf=is_wolf,
            text=f"查验结果：{target}号 {self.player(target)['name']} 是{'狼人' if is_wolf else '好人'}。")
        self.s["stage"] = "night_resolve"

    def _submit_speak(self, need: dict, action: dict):
        text = action.get("text")
        if not isinstance(text, str):
            raise GameError("请输入发言内容")
        text = clean_speech(text.strip(), MAX_SPEECH_CHARS)
        if len(text) < 2:
            raise GameError("发言内容太短了")
        if len(text) > MAX_SPEECH_CHARS:
            raise GameError(f"发言不能超过 {MAX_SPEECH_CHARS} 字")
        seat = need["seat"]
        p = self.player(seat)
        if not p["alive"] and need["kind"] != "last_words":
            raise GameError("你已经出局了")
        kind = need["kind"]
        self.speech_emit(p, text, kind=kind)
        if kind == "speech":
            self.s["day_state"]["cursor"] += 1
        elif kind == "pk":
            self.s["day_state"]["pk"]["cursor"] += 1
        elif kind == "last_words":
            q = self.s["pending_last_words"]
            if q and q[0] == seat:
                q.pop(0)
            self.s["lw_announced"] = None

    def _submit_vote(self, need: dict, action: dict):
        target = action.get("target")
        if target is None:
            if not need.get("allow_abstain"):
                raise GameError("本轮必须投票给其中一名玩家")
        else:
            target = self._seat_arg(target, need["candidates"], "投票对象")
        ds = self.s["day_state"]
        if need.get("pk"):
            if ds["pk"]["votes"] is None:
                ds["pk"]["votes"] = {}
            ds["pk"]["votes"][need["seat"]] = target
        else:
            if ds["votes"] is None:
                ds["votes"] = {}
            ds["votes"][need["seat"]] = target

    def _submit_hunter_shoot(self, need: dict, action: dict):
        target = action.get("target")
        if target is not None:
            target = self._seat_arg(target, need["candidates"], "开枪目标")
        words = action.get("words") or ""
        if not isinstance(words, str):
            raise GameError("开枪宣言格式无效")
        self._resolve_hunter(target, words.strip()[:80])

    # ------------------------------------------------------------------ 赛后复盘
    def _nm(self, seat) -> str:
        if seat is None:
            return ""
        p = self.player(seat)
        return f"{p['seat']}号 {p['name']}"

    def _vote_text(self, votes) -> str:
        parts = []
        for v in votes or []:
            parts.append(f"{v['from']}号→{v['to']}号" if v.get("to") else f"{v['from']}号弃票")
        return "、".join(parts) or "无"

    def _shot_item(self, h: dict) -> dict:
        rname = ROLES.get(h.get("role"), {}).get("name", "猎人")
        if h.get("target"):
            return {"icon": "🔫", "text": f"{self._nm(h['seat'])}（{rname}）开枪带走了 {self._nm(h['target'])}", "tone": "day"}
        return {"icon": "🔫", "text": f"{self._nm(h['seat'])}（{rname}）选择不开枪", "tone": "day"}

    def _build_review(self) -> dict:
        """赛后复盘：把每个夜晚的隐藏行动和白天进程全部公开。"""
        s = self.s
        board = self._board()
        nights = {n["round"]: n for n in s.get("nights", [])}
        days = {d["round"]: d for d in s.get("days", [])}
        shots = s.get("hunter_shots", [])
        max_round = max(list(nights) + list(days) + [s["round"]])
        has_guard = "guard" in board["roles"]
        has_witch = "witch" in board["roles"]
        has_seer = "seer" in board["roles"]

        def death_text(deaths):
            return "、".join(
                f"{self._nm(d['seat'])}（{'、'.join(rules.CAUSE_NAMES.get(c, c) for c in d['causes'])}）"
                for d in deaths)

        rounds = []
        text_lines = []
        for r in range(1, max_round + 1):
            blocks = []
            n = nights.get(r)
            if n:
                items = []
                wt = n.get("wolf_target")
                if wt is not None:
                    words = f"狼队决定袭击 {self._nm(wt)}"
                    if n.get("wolf_self_kill"):
                        words += "（自刀！被刀的正是狼人自己）"
                    votes = n.get("wolf_votes") or []
                    if votes:
                        words += "；队友密聊：" + "、".join(f"{v['from']}号→{v['to']}号" for v in votes)
                    items.append({"icon": "🐺", "text": words, "tone": "wolf"})
                else:
                    items.append({"icon": "🐺", "text": "本夜狼人没有形成有效袭击", "tone": "wolf"})
                if has_guard:
                    ga = n.get("guard") or {}
                    if not ga.get("alive", True):
                        items.append({"icon": "🛡", "text": "守卫已出局，本夜无人守护", "tone": "god"})
                    elif ga.get("target") is not None:
                        items.append({"icon": "🛡", "text": f"守卫守护了 {self._nm(ga['target'])}", "tone": "god"})
                    else:
                        items.append({"icon": "🛡", "text": "守卫本夜选择空守", "tone": "god"})
                if has_witch:
                    wa = n.get("witch") or {}
                    act = wa.get("action")
                    if act == "save":
                        w = f"女巫使用解药救下了 {self._nm(wa.get('target'))}"
                        if n.get("wolf_self_kill"):
                            w += "（中了狼队自刀）"
                        if n.get("guard_witch_conflict"):
                            w += "；但守卫也守了他——同守同救，该玩家仍然出局！"
                        items.append({"icon": "🧪", "text": w, "tone": "witch"})
                    elif act == "poison":
                        items.append({"icon": "🧪", "text": f"女巫使用毒药毒杀了 {self._nm(wa.get('target'))}", "tone": "witch"})
                    elif act == "dead":
                        items.append({"icon": "🧪", "text": "女巫已出局，本夜没有用药", "tone": "witch"})
                    else:
                        items.append({"icon": "🧪", "text": "女巫本夜没有用药", "tone": "witch"})
                if has_seer:
                    sc = n.get("seer")
                    if sc:
                        items.append({"icon": "👁",
                                      "text": f"预言家查验了 {self._nm(sc['target'])} → {'狼人' if sc.get('wolf') else '好人'}",
                                      "tone": "god"})
                    else:
                        items.append({"icon": "👁", "text": "预言家已出局，本夜没有查验", "tone": "god"})
                deaths = n.get("deaths") or []
                if not deaths:
                    dw = "天亮了：昨晚是平安夜"
                    if n.get("guard_saved") and wt is not None:
                        dw += f"（守卫守住了 {self._nm(wt)}）"
                    elif n.get("saved") and wt is not None:
                        dw += f"（狼人袭击了 {self._nm(wt)}，女巫解药救下）"
                    items.append({"icon": "☀", "text": dw, "tone": "dawn"})
                else:
                    items.append({"icon": "☀", "text": "天亮了，昨晚出局：" + death_text(deaths), "tone": "dawn"})
                for h in shots:
                    if h["round"] == r and h.get("phase") == "night":
                        items.append(self._shot_item(h))
                blocks.append({"kind": "night", "title": f"第 {r} 夜", "items": items})

            d = days.get(r)
            if d:
                items = []
                ex = d.get("explode")
                if ex:
                    items.append({"icon": "💥",
                                  "text": f"{self._nm(ex['seat'])}（{ROLES[ex['role']]['name']}）自爆：亮明身份立即出局，当天剩余发言与投票终止，直接进入黑夜",
                                  "tone": "wolf"})
                v = d.get("vote") or {}
                if v:
                    items.append({"icon": "🗳", "text": f"投票：{self._vote_text(v.get('votes'))}", "tone": "vote"})
                pk = d.get("pk")
                if pk and (d.get("vote") or {}).get("tally"):
                    cands = d.get("pk_candidates") or []
                    pvt = pk.get("tally") or {}
                    ptop = [int(k) for k, c in pvt.items() if pvt and c == max(pvt.values())] if pvt else []
                    ptxt = f"平票 {'、'.join(f'{c}号' for c in cands)} 进入 PK 发言；PK 投票：{self._vote_text(pk.get('votes'))}"
                    if len(ptop) > 1:
                        ptxt += f"；{'、'.join(f'{t}号' for t in ptop)} 再次平票，无人出局"
                    elif not ptop:
                        ptxt += "；无人投票，无人出局"
                    elif d.get("banished"):
                        ptxt += f"；{d['banished']}号以 {pvt.get(str(d['banished']), 0)} 票被放逐"
                    items.append({"icon": "🔁", "text": ptxt, "tone": "vote"})
                if d.get("idiot_reveal"):
                    items.append({"icon": "🃏",
                                  "text": f"{self._nm(d['idiot_reveal'])} 被投票放逐，翻开【白痴】身份牌：免除放逐留在场上，此后失去投票权",
                                  "tone": "god"})
                elif d.get("banished"):
                    bp = self.player(d["banished"])
                    items.append({"icon": "⚖",
                                  "text": f"{self._nm(bp['seat'])} 被投票放逐出局（身份：{ROLES[bp['role']]['name']}）",
                                  "tone": "day"})
                elif v and not pk:
                    items.append({"icon": "⚖", "text": "本轮无人出局", "tone": "day"})
                for h in d.get("hunter_shots") or []:
                    items.append(self._shot_item(h))
                if items:
                    blocks.append({"kind": "day", "title": f"第 {r} 天", "items": items})

            if blocks:
                rounds.append({"round": r, "blocks": blocks})
                for b in blocks:
                    text_lines.append(b["title"])
                    for it in b["items"]:
                        text_lines.append(f"  {it['icon']} {it['text']}")

        # 夜晚隐藏信息速览（复盘要点）
        secrets = []
        for r in range(1, max_round + 1):
            n = nights.get(r)
            if not n:
                continue
            t = n.get("wolf_target")
            if t is not None:
                secrets.append(f"第{r}夜狼人刀了 {self._nm(t)}" + ("（自刀）" if n.get("wolf_self_kill") else ""))
        for n in nights.values():
            wa = n.get("witch") or {}
            if wa.get("action") == "save":
                secrets.append(f"第{n['round']}夜女巫救了 {self._nm(wa.get('target'))}")
            elif wa.get("action") == "poison":
                secrets.append(f"第{n['round']}夜女巫毒了 {self._nm(wa.get('target'))}")
        return {"rounds": rounds, "text": "\n".join(text_lines), "secrets": secrets}

    # ------------------------------------------------------------------ 赛后 VIP 评选
    def _vip_ctx(self, seat: int) -> dict:
        """赛后评选上下文：在常规 ctx 上公开全场身份、夜晚隐藏行动与各玩家表现，供 AI 投出 MVP。"""
        ctx = self.ai_ctx(seat)
        s = self.s
        ctx["log"] = ctx["log"][-60:]
        ctx["vip_roles"] = "、".join(
            f"{p['seat']}号 {p['name']}（{ROLES[p['role']]['name']}，{'存活' if p['alive'] else '出局'}）"
            for p in s["players"])
        ctx["vip_roles_list"] = [
            {"seat": p["seat"], "role": p["role"], "camp": ROLES[p["role"]]["camp"],
             "alive": p["alive"], "name": p["name"]} for p in s["players"]]
        win = s.get("winner") or {}
        ctx["vip_winner"] = f"{win.get('text', '')}——{win.get('reason', '')}"
        ctx["vip_winner_side"] = win.get("side")
        ctx["vip_reveal"] = self._vip_reveal_lines()
        ctx["vip_stats"] = self._vip_stats_lines()
        return ctx

    def _vip_reveal_lines(self) -> list[str]:
        lines: list[str] = []
        for n in self.s["nights"]:
            r = n["round"]
            bits: list[str] = []
            wt = n.get("wolf_target")
            if wt is not None:
                bits.append("狼人袭击 " + self._nm(wt) + ("（自刀）" if n.get("wolf_self_kill") else ""))
            ga = n.get("guard") or {}
            if ga.get("alive", True) and ga.get("target") is not None:
                bits.append("守卫守护 " + self._nm(ga["target"]) + ("（成功守住）" if n.get("guard_saved") else ""))
            wa = n.get("witch") or {}
            if wa.get("action") == "save":
                bits.append("女巫解药救下 " + self._nm(wa.get("target")))
            elif wa.get("action") == "poison":
                bits.append("女巫毒杀 " + self._nm(wa.get("target")))
            sc = n.get("seer")
            if sc:
                bits.append(f"预言家查验 {self._nm(sc['target'])}→{'狼人' if sc.get('wolf') else '好人'}")
            if bits:
                lines.append(f"第{r}夜：" + "；".join(bits))
        return lines

    def _vip_stats_lines(self) -> list[str]:
        """各玩家本局表现数据（票型命中、查验、用药、守护、开枪），供 AI 评选 MVP 参考。"""
        s = self.s
        cast: dict[int, list[int]] = {}
        for d in s["days"]:
            for rec in (d.get("vote"), d.get("pk")):
                if not rec:
                    continue
                for v in rec.get("votes") or []:
                    if v.get("to") is not None:
                        cast.setdefault(v["from"], []).append(v["to"])
        out = []
        for p in s["players"]:
            seat, role = p["seat"], p["role"]
            camp = ROLES[role]["camp"]
            votes = cast.get(seat, [])
            if camp == "wolf":
                hits = sum(1 for t in votes if not rules.is_wolf(self.player(t)["role"]))
                bits = [f"白天投票 {len(votes)} 次，投到好人 {hits} 次"]
            else:
                hits = sum(1 for t in votes if rules.is_wolf(self.player(t)["role"]))
                bits = [f"白天投票 {len(votes)} 次，投中狼人 {hits} 次"]
            if role == "seer":
                checks = s["seer"]["checks"]
                bits.append(f"预言家查验 {len(checks)} 次，查出狼人 {sum(1 for c in checks if c['wolf'])} 次")
            elif role == "witch":
                hist = s["witch"]["history"]
                saves = sum(1 for h in hist if h.get("action") == "save")
                poisons = [h for h in hist if h.get("action") == "poison"]
                seg = f"女巫用药：解药救下 {saves} 人"
                if poisons:
                    seg += "，毒杀 " + "、".join(
                        self._nm(h.get("target")) + ("（狼人）" if rules.is_wolf(self.player(h["target"])["role"]) else "（好人）")
                        for h in poisons)
                bits.append(seg)
            elif role == "guard":
                hist = s["guard"]["history"]
                saved = sum(1 for n in s["nights"] if n.get("guard_saved"))
                bits.append(f"守卫守护 {len(hist)} 夜，成功守住 {saved} 次")
            if role in ("hunter", "wolfking"):
                for h in [x for x in s["hunter_shots"] if x["seat"] == seat]:
                    bits.append(f"开枪带走 {self._nm(h['target'])}" if h.get("target") else "选择不开枪")
            out.append(f"{seat}号 {p['name']}（{ROLES[role]['name']}·{'存活' if p['alive'] else '出局'}）：" + "；".join(bits))
        return out

    def _vip_fallback_target(self, seat: int) -> int | None:
        cands = [p["seat"] for p in self.s["players"] if p["seat"] != seat]
        if not cands:
            return None
        side = (self.s.get("winner") or {}).get("side")
        winners = [q for q in self.s["players"] if q["seat"] in cands and q["alive"]
                   and side and ROLES[q["role"]]["camp"] == side]
        pool = [q["seat"] for q in winners] or cands
        return self.ai.rng.choice(pool)

    def _collect_vip_votes(self, ai_players: list[dict]) -> list[dict]:
        if not ai_players:
            return []
        s = self.s
        jobs = []
        for p in ai_players:
            cands = [q["seat"] for q in s["players"] if q["seat"] != p["seat"]]
            jobs.append((p, self._vip_ctx(p["seat"]), cands))

        def work(job):
            p, ctx, cands = job
            try:
                res = self.ai.vote_vip(ctx, cands)
            except Exception:  # noqa: BLE001
                LOG.warning("VIP 投票失败，使用启发式：%s", p["seat"], exc_info=True)
                res = {}
            t = res.get("target") if isinstance(res, dict) else None
            if t not in cands:
                t = self._vip_fallback_target(p["seat"])
            reason = str((res or {}).get("reason") or "").strip()[:40] or "这局发挥最好。"
            return {"seat": p["seat"], "name": p["name"], "char": p["char"],
                    "target": t, "target_name": self.player(t)["name"] if t else "",
                    "reason": reason, "human": False}

        if len(jobs) == 1:
            return [work(jobs[0])]
        with ThreadPoolExecutor(max_workers=min(3, len(jobs))) as ex:
            return list(ex.map(work, jobs))

    def vip_vote(self, target) -> dict:
        """赛后 VIP 评选：人类玩家投票 + 并发收集全体 AI 玩家的投票 → 统计本局 VIP。"""
        s = self.s
        if not s["finished"]:
            raise GameError("本局尚未结束，不能进行 VIP 评选")
        v = s.get("vip")
        if not v:
            raise GameError("本局不支持 VIP 评选")
        if v.get("status") == "done":
            raise ConflictError("本局 VIP 评选已经完成")
        human = self.human()
        candidates = [p["seat"] for p in s["players"] if p["seat"] != human["seat"]]
        target = self._seat_arg(target, candidates, "VIP 候选人")
        votes = [{
            "seat": human["seat"], "name": human["name"], "char": human["char"],
            "target": target, "target_name": self.player(target)["name"],
            "reason": "我认为这局他/她玩得最好", "human": True,
        }]
        votes += self._collect_vip_votes([p for p in s["players"] if not p["human"]])
        votes.sort(key=lambda x: x["seat"])
        tally: Counter = Counter(x["target"] for x in votes if x["target"] is not None)
        top = max(tally.values()) if tally else 0
        winners = sorted(t for t, c in tally.items() if c == top) if top else []
        if len(winners) == 1:
            text = f"本局 VIP：{self._nm(winners[0])}（{tally[winners[0]]} 票）"
        elif winners:
            text = "本局 VIP 并列：" + "、".join(f"{self._nm(w)}（{tally[w]} 票）" for w in winners)
        else:
            text = "本局 VIP：无人得票"
        v.update({
            "status": "done", "votes": votes,
            "tally": {str(k): c for k, c in sorted(tally.items(), key=lambda kv: (-kv[1], kv[0]))},
            "winners": winners, "text": text,
        })
        s["log"].append(f"【本局 VIP】{text}")
        s["version"] += 1
        return self.view()

    def _vip_view(self) -> dict | None:
        v = self.s.get("vip")
        if not v:
            return None
        if v.get("status") != "done":
            human = self.human()
            return {
                "status": "voting",
                "candidates": [{
                    "seat": p["seat"], "name": p["name"], "char": p["char"],
                    "role_name": ROLES[p["role"]]["name"], "human": p["human"],
                } for p in self.s["players"] if p["seat"] != human["seat"]],
            }
        tally = [{"seat": int(k), "name": self.player(int(k))["name"], "votes": c}
                 for k, c in v.get("tally", {}).items()]
        return {"status": "done", "votes": v.get("votes", []), "tally": tally,
                "winners": v.get("winners", []), "text": v.get("text", "")}

    # ------------------------------------------------------------------ 视图
    def _phase_label(self) -> str:
        stage = self.s["stage"]
        label = PHASE_LABELS.get(stage, stage)
        if stage in ("night_start", "night_wolf", "night_guard", "night_witch", "night_seer"):
            return f"第{self.s['round']}夜 · {label}"
        if stage == "game_over":
            return "游戏结束"
        return f"第{self.s['round']}天 · {label}"

    def view(self) -> dict:
        s = self.s
        human = self.human()
        board = self._board()
        seats = []
        for p in s["players"]:
            exploded = bool(p.get("death") and "explode" in (p["death"].get("causes") or []))
            item = {
                "seat": p["seat"], "char": p["char"], "name": p["name"],
                "alive": p["alive"], "human": p["human"],
                "idiot_revealed": s["idiot"]["revealed"] == p["seat"],
                "death": None if p["alive"] else {
                    "round": p["death"]["round"], "phase": p["death"]["phase"]},
            }
            if s["finished"] or p["human"] or s["idiot"]["revealed"] == p["seat"] or exploded:
                item["role"] = p["role"]
                item["role_name"] = ROLES[p["role"]]["name"]
                item["role_camp"] = ROLES[p["role"]]["camp"]
            seats.append(item)
        human_info = {
            "seat": human["seat"], "name": human["name"], "char": human["char"],
            "role": human["role"], "role_name": ROLES[human["role"]]["name"],
            "camp": ROLES[human["role"]]["camp"],
            "role_desc": ROLES[human["role"]]["desc"],
            "role_short": ROLES[human["role"]]["short"],
            "alive": human["alive"],
        }
        if rules.is_wolf(human["role"]):
            human_info["teammates"] = [
                {"seat": p["seat"], "name": p["name"], "role_name": ROLES[p["role"]]["name"],
                 "alive": p["alive"]}
                for p in s["players"] if rules.is_wolf(p["role"]) and not p["human"]]
        elif human["role"] == "seer":
            human_info["checks"] = [
                {"round": c["round"], "target": c["target"],
                 "name": self.player(c["target"])["name"], "wolf": c["wolf"]}
                for c in s["seer"]["checks"]]
        elif human["role"] == "witch":
            human_info["potions"] = {
                "antidote": s["witch"]["antidote"], "poison": s["witch"]["poison"]}
        elif human["role"] == "guard":
            human_info["guard"] = {
                "last": s["guard"]["last"],
                "history": [{"round": h["round"], "target": h["target"],
                             "name": self.player(h["target"])["name"] if h["target"] else None}
                            for h in s["guard"]["history"]],
            }
        elif human["role"] == "idiot":
            human_info["idiot_revealed"] = s["idiot"]["revealed"] == human["seat"]
        alive = [p for p in s["players"] if p["alive"]]
        return {
            "sid": s["sid"], "round": s["round"], "phase": s["phase"], "stage": s["stage"],
            "phase_label": self._phase_label(), "board": s["board"],
            "engine": s.get("engine") or DEFAULT_ENGINE,
            "thinking": s.get("thinking"),
            "board_info": {"id": board["id"], "name": board["name"], "subtitle": board["subtitle"],
                           "players": board["players"], "roles": dict(board["roles"])},
            "seats": seats, "human": human_info,
            "alive_seats": [p["seat"] for p in alive],
            "talk_order": (s["day_state"] or {}).get("order") if s["stage"] == "day_speech" else None,
            "can_explode": self.can_human_explode(),
            "log": list(s["log"]),
            "finished": s["finished"], "winner": s["winner"],
            "review": s.get("review") if s["finished"] else None,
            "vip": self._vip_view() if s["finished"] else None,
            "version": s["version"],
        }

    # ------------------------------------------------------------------ 存档
    def snapshot(self) -> dict:
        return self.s

    @classmethod
    def restore(cls, state: dict, llm=None) -> "Game":
        state.setdefault("board", rules.DEFAULT_BOARD)
        state.setdefault("engine", DEFAULT_ENGINE)
        state.setdefault("thinking", None)
        state.setdefault("guard", {"last": None, "history": []})
        state.setdefault("idiot", {"revealed": None})
        state.setdefault("nights", [])
        state.setdefault("days", [])
        state.setdefault("hunter_shots", [])
        state.setdefault("review", None)
        state.setdefault("vip", None)
        return cls(state, llm=llm)