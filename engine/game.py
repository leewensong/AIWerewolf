# -*- coding: utf-8 -*-
"""狼人杀对局状态机（多版型：9/10/12 人；守卫 / 白痴 / 狼王 / 自刀 / 赛后复盘）。

约定：
- 状态 s 可 JSON 序列化；events 是「自上次响应以来」的待播放事件，不持久化。
- 推进由 advance() 完成：一直运行到需要人类输入（s['need']）或游戏结束。
- 人类操作经 submit(action) 校验后写入，再继续 advance()。
"""

from __future__ import annotations

import json
import logging
import random
import threading
import time
from collections import Counter
from concurrent.futures import Future, ThreadPoolExecutor

from . import rules
from .ai import LocalAI, clean_speech, is_explode_text, summarize
from .llm import DEFAULT_ENGINE
from .roster import BY_ID, select_ai_lineup
from .rules import MAX_HUMAN_SPEECH_CHARS, MAX_SPEECH_CHARS, ROLES

LOG = logging.getLogger(__name__)

# 赛后评选（VIP + 背锅侠）AI 预投票线程池：对局一结束就把全体 AI 的两票并发投出去，
# 与人类在结算页挑人的时间重叠；人类点提交时通常已全部投完，几乎不用等。
VIP_VOTE_WORKERS = 4
_VIP_VOTE_POOL = ThreadPoolExecutor(max_workers=VIP_VOTE_WORKERS, thread_name_prefix="vip-vote")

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
    "sheriff_signup": "警长竞选 · 上警",
    "sheriff_speech": "警长竞选 · 警上发言",
    "sheriff_withdraw": "警长竞选 · 退水",
    "sheriff_vote": "警长竞选 · 投票",
    "sheriff_pk_speech": "警长竞选 · PK 发言",
    "sheriff_pk_vote": "警长竞选 · PK 投票",
    "sheriff_order": "警长决定发言顺序",
    "sheriff_transfer": "警长移交 / 撕毁警徽",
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
        # 赛后评选预投票：后台线程写票用 _vip_lock 保护；_vip_futures 仅内存（不入存档）
        self._vip_lock = threading.RLock()
        self._vip_futures: dict[int, Future] = {}
        self.on_vip_done = None   # 由 GameStore 挂载：后台线程结算完 VIP / 背锅侠后落盘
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
            "sheriff": {"enabled": False, "seat": None, "history": []},
            "sheriff_state": None,
            "sheriff_transfer_next": None,
            "pending_sheriff_death": None,
            "skip_day1": False,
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
        state["sheriff"]["enabled"] = bool(board.get("sheriff") and rules.SHERIFF_ENABLED)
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
            elif kind == "sheriff":
                line = f"{prefix} 警上发言 {p['seat']}号 {p['name']}：{text}"
            elif kind == "sheriff_pk":
                line = f"{prefix} 警长PK发言 {p['seat']}号 {p['name']}：{text}"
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
        # 警长竞选（第 1 天公布死讯之前）：首夜死者本人还不知道自己死了，仍可上警——
        # 这段时间的 AI 上下文里不能把他列进「已出局玩家」，否则泄露死讯
        hidden_dead: set[int] = set()
        if str(self.s["stage"]).startswith("sheriff_"):
            hidden_dead = {
                q["seat"] for q in self.s["players"]
                if not q["alive"] and q["death"] and q["death"]["round"] == 1 and q["death"]["phase"] == "night"
            }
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
            "alive": [{"seat": q["seat"], "name": q["name"]} for q in self.s["players"]
                      if q["alive"] or q["seat"] in hidden_dead],
            "dead": [
                {"seat": q["seat"], "name": q["name"], "round": q["death"]["round"], "phase": q["death"]["phase"]}
                for q in self.s["players"] if not q["alive"] and q["seat"] not in hidden_dead and q["death"]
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
        sh = self.s.get("sheriff") or {}
        if sh.get("enabled"):
            ss = self.s.get("sheriff_state") or {}
            seat0 = sh.get("seat")
            ctx["sheriff"] = {
                "seat": seat0,
                "seat_name": self.player(seat0)["name"] if seat0 else None,
                "candidates": list(ss.get("candidates") or []),
                "withdrawn": list(ss.get("withdrawn") or []),
                "signup": {str(k): bool(v) for k, v in (ss.get("signup") or {}).items()},
                "stage": self.s["stage"] if str(self.s["stage"]).startswith("sheriff_") else None,
                "history": list(sh.get("history") or []),
            }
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
            "wolf_nominee": None, "wolf_responded": False,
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
            human_seat = human_wolf["seat"]
            ai_wolves = [w for w in wolves if w["seat"] != human_seat]
            mates = [w["seat"] for w in ai_wolves]
            self_kill_note = "（可刀狼队友或自己自刀）" if rules.ALLOW_WOLF_SELF_KILL else ""
            # 只有人类一只狼：没有队友要发表意见，指刀即最终决定（保持一步选择）
            if not ai_wolves:
                self.s["need"] = {
                    "type": "wolf_kill", "step": "final", "seat": human_seat,
                    "candidates": candidates, "suggestions": {}, "mates": [],
                    "nominee": None, "self_kill_allowed": bool(rules.ALLOW_WOLF_SELF_KILL),
                    "prompt": "狼人请睁眼：选择今晚要袭击的玩家" + self_kill_note,
                }
                return
            # 第一步：人类狼人先指刀（队友还没开口，AI 不预先定目标）
            nominee = ns.get("wolf_nominee")
            if nominee is None:
                self.s["need"] = {
                    "type": "wolf_kill", "step": "nominate", "seat": human_seat,
                    "candidates": candidates, "suggestions": {}, "mates": mates,
                    "self_kill_allowed": bool(rules.ALLOW_WOLF_SELF_KILL),
                    "prompt": "狼人请先指刀：你今晚想袭击谁？" + self_kill_note,
                }
                return
            # 第二步：AI 狼队友针对人类的指刀逐一发表意见（可同意可提不同目标）
            if not ns.get("wolf_responded"):
                if not self._llm_ok():
                    return  # 切片预算用尽：队友意见留到下一片 /advance
                for w in ai_wolves:
                    res = self.ai.wolf_chat(self.ai_ctx(w["seat"]), candidates, nominee=nominee)
                    ns["wolf_votes"][w["seat"]] = res["target"]
                    self.s["wolf_log"].append(
                        f"第{self.s['round']}夜 {w['seat']}号 {w['name']}：{res['line']}（建议刀{res['target']}号）")
                    self.emit("speech", seat=w["seat"], char=w["char"], name=w["name"],
                              text=res["line"], kind="wolf_chat", mine=False)
                self._spend_llm()
                ns["wolf_responded"] = True
                # 队友一致同意指刀 → 直接按指刀执行（不再多一次确认）；有分歧 → 人类最终定夺（预选指刀目标）
                if all(ns["wolf_votes"].get(m) == nominee for m in mates):
                    self._apply_wolf_target(nominee)
                    return
            # 有分歧 / 中断恢复：显示最终决定卡片（默认预选人类指刀目标，也可以改选队友建议）
            self.s["need"] = {
                "type": "wolf_kill", "step": "final", "seat": human_seat,
                "candidates": candidates, "suggestions": dict(ns["wolf_votes"]),
                "mates": mates, "nominee": nominee,
                "self_kill_allowed": bool(rules.ALLOW_WOLF_SELF_KILL),
                "prompt": "队友已发表意见：确认今晚最终袭击目标（默认按你的指刀）",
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
        if self.s["round"] == 1 and self.s["sheriff"].get("enabled") and rules.SHERIFF_ENABLED:
            # 带警长的版型：第 1 天天亮后先竞选警长，再公布昨夜死讯（标准流程）
            self.s["stage"] = "sheriff_signup"
        else:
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
            "wolf_nominee": ns.get("wolf_nominee"),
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


    # ------------------------------------------------------------------ 警长竞选（上警）
    def _sheriff_pool(self) -> list[int]:
        """可参与警长竞选的玩家：第 1 天公布死讯之前，首夜死者本人还不知道自己死了，仍可上警。"""
        out = []
        for p in self.s["players"]:
            if p["alive"]:
                out.append(p["seat"])
            elif p["death"] and p["death"].get("round") == 1 and p["death"].get("phase") == "night":
                out.append(p["seat"])
        return sorted(out)

    def _sheriff_alive(self) -> bool:
        sh = self.s["sheriff"].get("seat")
        return bool(sh and self.player(sh)["alive"])

    def _vote_weight(self, seat: int) -> float:
        """警长放逐投票计 1.5 票（警长存活时；警长本人那一票）。"""
        sh = self.s["sheriff"].get("seat")
        if sh and seat == sh and self.player(seat)["alive"]:
            return float(rules.SHERIFF_VOTE_WEIGHT)
        return 1.0

    def _tally_votes(self, votes: dict) -> dict:
        """按票权计票：普通玩家 1 票，警长 1.5 票；票数为整数时保持 int（兼容无警长版型）。"""
        tally: dict[int, float] = {}
        for voter, target in (votes or {}).items():
            if target is None:
                continue
            tally[target] = tally.get(target, 0) + self._vote_weight(voter)
        return {k: (int(v) if float(v).is_integer() else v) for k, v in tally.items()}

    def _sheriff_weights(self, votes: dict) -> dict:
        w = {str(v): self._vote_weight(v) for v in sorted(votes or {}) if self._vote_weight(v) != 1.0}
        return w

    def _step_sheriff_signup(self):
        s = self.s
        s["phase"] = "day"
        ss = s.get("sheriff_state")
        if not ss:
            ss = {
                "signup": {}, "order": self._sheriff_pool(), "cursor": 0,
                "announced": False, "candidates": [], "withdrawn": [], "withdraw": {},
                "withdraw_cursor": 0, "withdraw_announced": False, "withdraw_result_announced": False,
                "speech": None, "vote": None, "vote_record": None, "pk": None, "pk_record": None,
                "result": None, "exploded": None,
            }
            s["sheriff_state"] = ss
            self.narrator("警长竞选开始，想要竞选警长的玩家请上警。")
        order = ss["order"]
        while ss["cursor"] < len(order):
            seat = order[ss["cursor"]]
            p = self.player(seat)
            if p["human"]:
                s["need"] = {
                    "type": "sheriff_signup", "seat": seat,
                    "prompt": "是否上警竞选警长？",
                    "desc": "上警：参与警长竞选（先做警上发言，之后可选择退水）；不上警：留在警下，给警上玩家投票。",
                }
                return
            ss["signup"][seat] = bool(self.ai.decide_sheriff_signup(self.ai_ctx(seat)))
            ss["cursor"] += 1
        cands = [seat for seat in order if ss["signup"].get(seat)]
        ss["candidates"] = cands
        if not ss["announced"]:
            ss["announced"] = True
            if cands:
                names = "、".join(f"{c}号 {self.player(c)['name']}" for c in cands)
                line = f"上警的玩家有：{names}；其余玩家在警下。"
            else:
                line = "没有人上警。"
            s["log"].append("第1天警长竞选：" + line)
            self.emit("sheriff_signup", candidates=list(cands),
                      declined=[x for x in order if x not in cands])
            self.narrator(line)
        if not cands:
            self._sheriff_lost("no_candidate", "无人上警，警徽流失，本局没有警长。")
            return
        if len(cands) == 1:
            self._elect_sheriff(cands[0], "auto", "只有一名玩家上警，自动当选")
            return
        if len(cands) >= len(order):
            self._sheriff_lost("all_candidate", "所有玩家都上了警，无法投票，警徽流失，本局没有警长。")
            return
        ss["speech"] = {"order": list(cands), "cursor": 0, "announced": False}
        s["stage"] = "sheriff_speech"

    def _step_sheriff_speech(self):
        s = self.s
        ss = s["sheriff_state"]
        sp = ss["speech"]
        if not sp["announced"]:
            sp["announced"] = True
            self.narrator("警上玩家按顺序发言：" + "、".join(f"{c}号" for c in sp["order"]) + "。")
        order = sp["order"]
        if sp["cursor"] >= len(order):
            s["stage"] = "sheriff_withdraw"
            return
        seat = order[sp["cursor"]]
        p = self.player(seat)
        if p["human"]:
            s["need"] = {
                "type": "speak", "kind": "sheriff", "seat": seat,
                "order": list(order), "index": sp["cursor"],
                "prompt": f"警长竞选：轮到你（{seat}号）做警上发言",
                "min": 10, "max": MAX_HUMAN_SPEECH_CHARS,
            }
            return
        if not self._llm_ok():
            return  # 切片预算用尽：下一片再请下一位警上玩家发言
        text = self.ai.speak(self.ai_ctx(seat), kind="sheriff")
        self._spend_llm()
        if rules.is_wolf(p["role"]) and is_explode_text(text):
            self._do_explode(seat)  # 警上自爆：吞警徽，跳过当天白天
            return
        self.speech_emit(p, text, kind="sheriff")
        sp["cursor"] += 1

    def _step_sheriff_withdraw(self):
        s = self.s
        ss = s["sheriff_state"]
        cands = ss["candidates"]
        if not ss["withdraw_announced"]:
            ss["withdraw_announced"] = True
            self.narrator("警上发言结束，进入退水环节：警上玩家可以选择退水，退出警长竞选。")
        while ss["withdraw_cursor"] < len(cands):
            seat = cands[ss["withdraw_cursor"]]
            p = self.player(seat)
            if p["human"]:
                s["need"] = {
                    "type": "sheriff_withdraw", "seat": seat,
                    "prompt": "是否退水（退出警长竞选）？",
                    "desc": "退水后不再参与警长竞选（不能再当选，也不参与警长投票）；坚持竞选则进入警下投票。",
                }
                return
            ss["withdraw"][seat] = bool(self.ai.decide_sheriff_withdraw(self.ai_ctx(seat)))
            ss["withdraw_cursor"] += 1
        remain = [c for c in cands if not ss["withdraw"].get(c)]
        ss["withdrawn"] = [c for c in cands if ss["withdraw"].get(c)]
        if not ss["withdraw_result_announced"]:
            ss["withdraw_result_announced"] = True
            if ss["withdrawn"]:
                names = "、".join(f"{c}号 {self.player(c)['name']}（退水）" for c in ss["withdrawn"])
                line = f"{names} 退水；仍在警上的玩家：{'、'.join(f'{c}号' for c in remain) or '无'}。"
                s["log"].append("第1天警长竞选：" + line)
                self.emit("sheriff_withdraw", withdrawn=list(ss["withdrawn"]), remaining=list(remain))
                self.narrator(line)
        if not remain:
            self._sheriff_lost("all_withdraw", "所有警上玩家都退水了，警徽流失，本局没有警长。")
            return
        if len(remain) == 1:
            self._elect_sheriff(remain[0], "auto", "只剩一名警上玩家，自动当选")
            return
        ss["vote"] = {"candidates": list(remain), "voters": [x for x in ss["order"] if x not in cands],
                      "votes": None, "announced": False}
        s["stage"] = "sheriff_vote"

    def _sheriff_collect_votes(self, votes: dict, voters: list[int], cands: list[int]) -> bool:
        """收集 AI 的警长投票：每波 ≤ VOTE_WAVE 并发（切片预算用尽 / 还有下一波时返回 False）。"""
        human_seat = self.s["human_seat"]
        jobs: list[tuple[int, dict, list[int]]] = []
        for seat in voters:
            if seat == human_seat or seat in votes:
                continue
            jobs.append((seat, self.ai_ctx(seat), list(cands)))
        if jobs:
            if not self._llm_ok():
                return False
            wave, rest = jobs[:self.VOTE_WAVE], jobs[self.VOTE_WAVE:]

            def work(job):
                seat, ctx, candidates = job
                res = self.ai.decide_sheriff_vote(ctx, candidates)
                return seat, candidates, (res.get("vote") if isinstance(res, dict) else None)

            if len(wave) == 1:
                results = [work(wave[0])]
            else:
                with ThreadPoolExecutor(max_workers=min(self.VOTE_WAVE, len(wave))) as ex:
                    results = list(ex.map(work, wave))
            for seat, candidates, vote in results:
                if vote not in candidates:
                    vote = None
                votes[seat] = vote
            self._spend_llm()
            if rest:
                return False
        for seat in voters:
            if seat == human_seat:
                continue
            if seat not in votes:
                return False
        return True

    def _step_sheriff_vote(self):
        s = self.s
        ss = s["sheriff_state"]
        sv = ss["vote"]
        cands = sv["candidates"]
        voters = sv["voters"]
        if not sv["announced"]:
            sv["announced"] = True
            self.narrator("现在由警下玩家投票选出警长（可弃票）。")
        if sv["votes"] is None:
            human = self.human()
            if human["seat"] in voters:
                s["need"] = {
                    "type": "sheriff_vote", "pk": False, "seat": human["seat"],
                    "candidates": list(cands), "allow_abstain": True,
                    "prompt": "请投票选出警长（可弃票）",
                }
                return
            sv["votes"] = {}
        if not self._sheriff_collect_votes(sv["votes"], voters, cands):
            return
        votes = sv["votes"]
        tally = self._tally_votes(votes)
        vote_list = [{"from": v, "to": votes.get(v)} for v in sorted(votes)]
        sv["tally"] = {str(k): v for k, v in tally.items()}
        ss["vote_record"] = {"candidates": list(cands), "votes": vote_list,
                             "tally": dict(sv["tally"])}
        self.emit("vote", votes=vote_list, tally=tally, pk=False, sheriff=True)
        s["log"].append("第1天警长投票：" + "，".join(
            f"{v['from']}号→{v['to']}号" if v["to"] else f"{v['from']}号弃票" for v in vote_list) + "。")
        self._resolve_sheriff_vote(ss, tally)

    def _resolve_sheriff_vote(self, ss: dict, tally: dict):
        if not tally:
            self._sheriff_lost("no_vote", "警长投票无人得票，警徽流失，本局没有警长。")
            return
        mx = max(tally.values())
        top = sorted([t for t, c in tally.items() if c == mx])
        if len(top) == 1:
            self._elect_sheriff(top[0], "vote", f"警长投票 {mx} 票当选")
            return
        ss["pk"] = {"candidates": top, "cursor": 0,
                    "announced": False, "votes": None, "vote_announced": False}
        self.s["stage"] = "sheriff_pk_speech"

    def _step_sheriff_pk_speech(self):
        s = self.s
        ss = s["sheriff_state"]
        pk = ss["pk"]
        if not pk["announced"]:
            pk["announced"] = True
            self.narrator("、".join(f"{c}号" for c in pk["candidates"]) + " 警长投票平票，进入 PK 发言。")
        cands = pk["candidates"]
        if pk["cursor"] >= len(cands):
            s["stage"] = "sheriff_pk_vote"
            return
        seat = cands[pk["cursor"]]
        p = self.player(seat)
        if p["human"]:
            s["need"] = {
                "type": "speak", "kind": "sheriff_pk", "seat": seat,
                "prompt": "警长竞选平票 PK：轮到你做 PK 发言",
                "min": 10, "max": MAX_HUMAN_SPEECH_CHARS,
            }
            return
        if not self._llm_ok():
            return
        text = self.ai.speak(self.ai_ctx(seat), kind="sheriff_pk")
        self._spend_llm()
        if rules.is_wolf(p["role"]) and is_explode_text(text):
            self._do_explode(seat)  # 警长 PK 发言时自爆：同样吞警徽
            return
        self.speech_emit(p, text, kind="sheriff_pk")
        pk["cursor"] += 1

    def _step_sheriff_pk_vote(self):
        s = self.s
        ss = s["sheriff_state"]
        pk = ss["pk"]
        pk_cands = pk["candidates"]
        voters = [x for x in ss["order"] if x not in pk_cands]   # 所有非对决玩家（含退水 / 首轮落选者）
        if not pk["vote_announced"]:
            pk["vote_announced"] = True
            self.narrator("请未参与对决的玩家投票选出警长。")
        if pk["votes"] is None:
            human = self.human()
            if human["seat"] in voters:
                s["need"] = {
                    "type": "sheriff_vote", "pk": True, "seat": human["seat"],
                    "candidates": list(pk_cands), "allow_abstain": False,
                    "prompt": "警长竞选 PK 投票：请从平票玩家中选择一人",
                }
                return
            pk["votes"] = {}
        if not self._sheriff_collect_votes(pk["votes"], voters, pk_cands):
            return
        votes = pk["votes"]
        tally = self._tally_votes(votes)
        vote_list = [{"from": v, "to": votes.get(v)} for v in sorted(votes)]
        ss["pk_record"] = {"candidates": list(pk_cands), "votes": vote_list,
                           "tally": {str(k): v for k, v in tally.items()}}
        self.emit("vote", votes=vote_list, tally=tally, pk=True, sheriff=True)
        s["log"].append("第1天警长 PK 投票：" + "，".join(
            f"{v['from']}号→{v['to']}号" if v["to"] else f"{v['from']}号弃票" for v in vote_list) + "。")
        if not tally:
            self._sheriff_lost("pk_no_vote", "警长 PK 投票无人得票，警徽流失，本局没有警长。")
            return
        mx = max(tally.values())
        top = sorted([t for t, c in tally.items() if c == mx])
        if len(top) == 1:
            self._elect_sheriff(top[0], "pk", f"警长 PK 投票 {mx} 票当选")
            return
        self._sheriff_lost("pk_tie", "警长 PK 投票再次平票，警徽流失，本局没有警长。")

    def _elect_sheriff(self, seat: int, reason: str, why: str):
        s = self.s
        ss = s.get("sheriff_state") or {}
        p = self.player(seat)
        s["sheriff"]["seat"] = seat
        ss["result"] = {"seat": seat, "reason": reason}
        s["sheriff"]["history"].append({"round": 1, "type": "elected", "seat": seat,
                                         "name": p["name"], "reason": reason})
        line = f"{seat}号 {p['name']} 当选警长（{why}）！警长放逐投票计 1.5 票，并决定每天的发言顺序。"
        s["log"].append("第1天警长竞选：" + line)
        self.emit("sheriff_elected", seat=seat, name=p["name"], char=p["char"], reason=reason, why=why)
        self.narrator(line)
        s["stage"] = "dawn"

    def _sheriff_lost(self, reason: str, text: str):
        s = self.s
        ss = s.get("sheriff_state") or {}
        s["sheriff"]["seat"] = None
        ss["result"] = {"seat": None, "reason": reason}
        s["sheriff"]["history"].append({"round": 1, "type": "lost", "seat": None, "reason": reason})
        s["log"].append("第1天警长竞选：" + text)
        self.emit("sheriff_lost", reason=reason)
        self.narrator(text)
        s["stage"] = "dawn"

    # ------------------------------------------------------------------ 警长：发言顺序 / 警徽移交
    def _order_with_sheriff(self, sh: int, direction: str) -> list[int]:
        n = len(self.s["players"])
        alive = set(self.alive_seats())
        steps = [(-k) for k in range(1, n)] if direction == "right" else list(range(1, n))
        order = []
        for step in steps:
            seat = ((sh - 1 + step) % n) + 1
            if seat in alive:
                order.append(seat)
        if sh in alive:
            order.append(sh)          # 警长最后发言
        return order

    def _apply_sheriff_order(self, ds: dict, direction: str):
        s = self.s
        sh = s["sheriff"]["seat"]
        order = self._order_with_sheriff(sh, direction)
        ds["order_dir"] = direction
        ds["order"] = order
        ds["cursor"] = 0
        ds["announced"] = False
        first = order[0] if order else sh
        side = "左" if direction == "left" else "右"
        line = f"警长 {sh}号 {self.player(sh)['name']} 决定：今天从警{side}（{first}号）开始发言，警长最后发言。"
        self.emit("sheriff_order", seat=sh, direction=direction, first=first, order=list(order))
        self.narrator(line)

    def _step_sheriff_order(self):
        s = self.s
        ds = s.get("day_state")
        if ds is None:
            ds = self._build_day_state()
            s["day_state"] = ds
            s["phase"] = "day"
        if not self._sheriff_alive():
            s["stage"] = "day_speech"
            return
        if ds.get("order_dir"):
            s["stage"] = "day_speech"
            return
        sh = s["sheriff"]["seat"]
        p = self.player(sh)
        if p["human"]:
            s["need"] = {
                "type": "sheriff_order", "seat": sh, "options": ["left", "right"],
                "prompt": "你是警长：今天从警左还是警右开始发言？",
                "desc": "警左：从你的下一位玩家（座位号 +1）开始依次发言；警右：从你的上一位玩家（座位号 −1）开始倒序发言；你最后发言。",
            }
            return
        direction = self.ai.choose_sheriff_order(self.ai_ctx(sh))
        if direction not in ("left", "right"):
            direction = "left"
        self._apply_sheriff_order(ds, direction)
        s["stage"] = "day_speech"

    def _maybe_sheriff_transfer(self, next_ctx: dict) -> bool:
        """当前警长已出局 → 进入移交警徽 / 撕警徽阶段（返回 True 表示已切换阶段）。"""
        s = self.s
        sh = s["sheriff"].get("seat")
        if not sh or self.player(sh)["alive"]:
            return False
        s["sheriff_transfer_next"] = next_ctx
        s["pending_sheriff_death"] = sh
        s["stage"] = "sheriff_transfer"
        return True

    def _step_sheriff_transfer(self):
        s = self.s
        sh = s.get("pending_sheriff_death")
        if not sh:
            s["stage"] = "dawn"
            return
        p = self.player(sh)
        candidates = self.alive_seats()
        if p["human"]:
            s["need"] = {
                "type": "sheriff_transfer", "seat": sh, "candidates": candidates, "allow_tear": True,
                "prompt": "你是警长，已经出局：把警徽移交给一名存活玩家，或撕毁警徽？",
                "desc": "移交：选一名存活玩家成为新警长（继续拥有 1.5 票与决定发言顺序的能力）；撕毁：本局不再有警长。",
            }
            return
        if not self._llm_ok():
            return
        res = self.ai.choose_sheriff_transfer(self.ai_ctx(sh), candidates)
        self._spend_llm()
        target = res.get("target") if isinstance(res, dict) else None
        self._resolve_sheriff_transfer(target)

    def _resolve_sheriff_transfer(self, target):
        s = self.s
        sh = s.get("pending_sheriff_death")
        if not sh:
            return
        p = self.player(sh)
        nxt = s.get("sheriff_transfer_next") or {"kind": "after_night"}
        s["pending_sheriff_death"] = None
        s["sheriff_transfer_next"] = None
        if target is not None and target not in self.alive_seats():
            target = None
        if target is None:
            s["sheriff"]["seat"] = None
            s["sheriff"]["history"].append({"round": s["round"], "type": "torn", "seat": sh, "name": p["name"]})
            line = f"{sh}号 {p['name']} 撕毁了警徽，本局不再有警长。"
            s["log"].append(line)
            self.emit("sheriff_transfer", **{"from": sh, "to": None})
            self.narrator(line)
        else:
            tp = self.player(target)
            s["sheriff"]["seat"] = target
            s["sheriff"]["history"].append({"round": s["round"], "type": "transfer", "seat": sh,
                                             "to": target, "to_name": tp["name"]})
            line = f"{sh}号 {p['name']} 将警徽移交给 {target}号 {tp['name']}，{target}号 成为新警长。"
            s["log"].append(line)
            self.emit("sheriff_transfer", **{"from": sh, "to": target, "to_name": tp["name"]})
            self.narrator(line)
        if nxt.get("kind") == "after_banish":
            self._after_banish(nxt.get("seat"))
        else:
            self._after_night_deaths()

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
        if self._maybe_sheriff_transfer({"kind": "after_night"}):
            return  # 警长夜里出局：先移交警徽 / 撕警徽，再继续遗言与白天流程
        hunter = next((p for p in self.s["players"] if p["role"] == "hunter"), None)
        pending = [d["seat"] for d in self.s["night_state"]["deaths"]]
        if self.s["round"] == 1:
            if hunter and hunter["seat"] in pending:
                pending.remove(hunter["seat"])  # 猎人开枪/不开枪宣言替代遗言
        else:
            pending = []
        # 警上自爆吞警徽：公布死讯与遗言后跳过当天白天发言与投票，直接进入黑夜
        nxt = "next_night" if self.s.get("skip_day1") else "day_speech"
        self._enter_last_words(pending, nxt)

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
        if next_stage == "day_speech" and self._sheriff_alive():
            next_stage = "sheriff_order"  # 警长先决定今天从警左 / 警右开始发言，再进入白天发言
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
                "min": 10, "max": MAX_HUMAN_SPEECH_CHARS,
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
            "order": order, "cursor": 0, "announced": False, "order_dir": None,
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
                "min": 10, "max": MAX_HUMAN_SPEECH_CHARS,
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
        tally = self._tally_votes(votes)          # 警长 1.5 票
        weights = self._sheriff_weights(votes)
        vote_list = [{"from": v, "to": votes.get(v)} for v in sorted(votes)]
        ds["vote_record"] = {"votes": vote_list, "tally": {str(k): v for k, v in tally.items()},
                             **({"weights": weights} if weights else {})}
        self.emit("vote", votes=vote_list, tally=tally, pk=False, **({"weights": weights} if weights else {}))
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
                "min": 10, "max": MAX_HUMAN_SPEECH_CHARS,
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
        tally = self._tally_votes(votes)          # 警长 1.5 票
        weights = self._sheriff_weights(votes)
        vote_list = [{"from": v, "to": votes.get(v)} for v in sorted(votes)]
        ds["pk_record"] = {"candidates": pk_cands, "votes": vote_list,
                           "tally": {str(k): v for k, v in tally.items()},
                           **({"weights": weights} if weights else {})}
        self.emit("vote", votes=vote_list, tally=tally, pk=True, **({"weights": weights} if weights else {}))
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
        if self._maybe_sheriff_transfer({"kind": "after_banish", "seat": seat}):
            return  # 被放逐的是警长：先移交警徽 / 撕警徽，再进遗言
        self._enter_last_words([seat], "next_night")

    # ------------------------------------------------------------------ 狼人自爆
    def can_human_explode(self) -> bool:
        """人类玩家此刻能否自爆：存活狼人 + 白天发言阶段（自己回合 / 别人发言 / PK 发言都可以）。"""
        h = self.human()
        return bool(
            rules.EXPLODE_ENABLED and not self.s["finished"]
            and h["alive"] and rules.is_wolf(h["role"])
            and self.s["phase"] == "day"
            and self.s["stage"] in ("day_speech", "pk_speech", "sheriff_speech", "sheriff_pk_speech")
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
        if s["phase"] != "day" or s["stage"] not in ("day_speech", "pk_speech",
                                                     "sheriff_speech", "sheriff_pk_speech"):
            raise ConflictError("只能在白天发言阶段自爆")
        self._do_explode(h["seat"])
        return self.advance(budget)

    def _do_explode(self, seat: int) -> dict | None:
        """自爆结算（人类 / AI 狼共用）：亮身份出局（无遗言、不能开枪）→ 当天结束 → 判胜负 / 进黑夜。"""
        s = self.s
        p = self.player(seat)
        rname = ROLES[p["role"]]["name"]
        in_sheriff = s["phase"] == "day" and str(s["stage"]).startswith("sheriff_")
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
        if in_sheriff:
            # 警上自爆（单爆吞警徽）：警长竞选立即终止、本局无警长；公布昨夜死讯与遗言后跳过当天白天，直接进夜
            ss = s.get("sheriff_state") or {}
            ss["exploded"] = seat
            ss["explode_role"] = p["role"]
            ss["explode_name"] = p["name"]
            ss["result"] = {"seat": None, "reason": "exploded"}
            s["sheriff"]["seat"] = None
            s["sheriff"]["history"].append({"round": 1, "type": "lost", "seat": None,
                                             "reason": "exploded", "by": seat})
            s["skip_day1"] = True
            self.narrator(
                f"{seat}号 {p['name']} 自爆，亮明身份【{rname}】！警长竞选立即终止，警徽流失，本局没有警长。")
            win = self._winner()
            if win:
                self._finish(win)
                return win
            s["stage"] = "dawn"
            return None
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
        ss = self.s.get("sheriff_state") or {}
        exploded_sheriff = ss.get("exploded") if ss else None
        if not ds and not exploded_sheriff:
            return
        r = self.s["round"]
        if any(d["round"] == r for d in self.s["days"]):
            return
        ds = ds or {}
        ex_seat = ds.get("exploded")
        ex_role = ds.get("explode_role")
        ex_name = ds.get("explode_name")
        if ex_seat is None and exploded_sheriff:
            ex_seat, ex_role, ex_name = exploded_sheriff, ss.get("explode_role"), ss.get("explode_name")
        rec = {
            "round": r,
            "vote": ds.get("vote_record"),
            "pk": ds.get("pk_record"),
            "pk_candidates": (ds.get("pk") or {}).get("candidates") if ds.get("pk") else None,
            "banished": ds.get("banished"),
            "banished_role": (self.player(ds["banished"])["role"] if ds.get("banished") else None),
            "explode": ({"seat": ex_seat, "role": ex_role, "name": ex_name} if ex_seat is not None else None),
            "idiot_reveal": ds.get("idiot_reveal"),
            "order_dir": ds.get("order_dir"),
            "sheriff": self._sheriff_record(ss) if r == 1 else None,
            "hunter_shots": [h for h in self.s.get("hunter_shots", [])
                             if h["round"] == r and h.get("phase") == "day"],
        }
        self.s["days"].append(rec)

    def _sheriff_record(self, ss: dict) -> dict | None:
        """第 1 天警长竞选的复盘档案（仅当本局开启警长时才返回内容）。"""
        if not self.s["sheriff"].get("enabled") or not ss:
            return None
        return {
            "candidates": list(ss.get("candidates") or []),
            "withdrawn": list(ss.get("withdrawn") or []),
            "vote": ss.get("vote_record"),
            "pk": ss.get("pk_record"),
            "result": ss.get("result"),
            "exploded": ss.get("exploded"),
        }

    def _enter_next_night(self):
        self._finalize_day()
        self.s["round"] += 1
        self.s["phase"] = "night"
        self.s["stage"] = "night_start"
        self.s["day_state"] = None
        self.s["skip_day1"] = False
        self.s["pending_sheriff_death"] = None
        self.s["need"] = None

    def _finish(self, win: dict):
        self._finalize_day()
        self.s["finished"] = True
        self.s["winner"] = win
        self.s["phase"] = "over"
        self.s["stage"] = "game_over"
        self.s["need"] = None
        self.s["review"] = self._build_review()
        # 赛后评选：全体玩家再投一次票——「本局 VIP」（玩得最好）+「本局背锅侠」（玩得最差）；
        # 对局一结束就让全体 AI 在后台并行投票（与人类在结算页挑选同时进行，见 start_vip_votes），
        # 人类在结算页一次投出两票，票齐即自动结算
        self.s["vip"] = {"status": "voting", "votes": [], "tally": {}, "winners": [], "text": "",
                         "scapegoat_tally": {}, "scapegoat_winners": [], "scapegoat_text": "",
                         "human_voted": False}
        self.narrator(f"游戏结束，{win['text']}！{win['reason']}。")
        roles = [{
            "seat": p["seat"], "name": p["name"], "char": p["char"], "role": p["role"],
            "role_name": ROLES[p["role"]]["name"], "camp": ROLES[p["role"]]["camp"],
            "alive": p["alive"], "human": p["human"],
        } for p in self.s["players"]]
        self.emit("game_over", winner=win["side"], winner_text=win["text"],
                  reason=win["reason"], roles=roles)
        # AI 预投票：立刻在后台线程池并发投出 VIP + 背锅侠两票，与人类挑选重叠
        self.start_vip_votes()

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
        if need.get("step") == "nominate" and need.get("mates"):
            # 第一步「指刀」：只记录人类的提议，随后由 AI 狼队友发表意见
            ns = self.s["night_state"]
            ns["wolf_nominee"] = target
            ns["wolf_responded"] = False
            ns["wolf_votes"] = {}
            human = self.player(need["seat"])
            self.s["wolf_log"].append(
                f"第{self.s['round']}夜 {human['seat']}号 {human['name']}（你）指刀：今晚袭击 {target}号 {self.player(target)['name']}。")
            return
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
        # 人类发言允许比 AI 更长（默认 600 字）；先完整清洗不截断，再按上限校验，避免超长内容被静默截短
        text = clean_speech(text.strip(), 100000)
        if len(text) < 2:
            raise GameError("发言内容太短了")
        if len(text) > MAX_HUMAN_SPEECH_CHARS:
            raise GameError(f"发言不能超过 {MAX_HUMAN_SPEECH_CHARS} 字")
        seat = need["seat"]
        p = self.player(seat)
        if not p["alive"] and need["kind"] not in ("last_words", "sheriff", "sheriff_pk"):
            raise GameError("你已经出局了")
        kind = need["kind"]
        self.speech_emit(p, text, kind=kind)
        if kind == "speech":
            self.s["day_state"]["cursor"] += 1
        elif kind == "pk":
            self.s["day_state"]["pk"]["cursor"] += 1
        elif kind == "sheriff":
            self.s["sheriff_state"]["speech"]["cursor"] += 1
        elif kind == "sheriff_pk":
            self.s["sheriff_state"]["pk"]["cursor"] += 1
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

    def _submit_sheriff_signup(self, need: dict, action: dict):
        run = action.get("run")
        if not isinstance(run, bool):
            raise GameError("请选择是否上警（run: true / false）")
        ss = self.s["sheriff_state"]
        ss["signup"][need["seat"]] = run
        ss["cursor"] += 1

    def _submit_sheriff_withdraw(self, need: dict, action: dict):
        wd = action.get("withdraw")
        if not isinstance(wd, bool):
            raise GameError("请选择是否退水（withdraw: true / false）")
        ss = self.s["sheriff_state"]
        ss["withdraw"][need["seat"]] = wd
        ss["withdraw_cursor"] += 1

    def _submit_sheriff_vote(self, need: dict, action: dict):
        target = action.get("target")
        if target is None:
            if not need.get("allow_abstain"):
                raise GameError("本轮必须投票给其中一名玩家")
        else:
            target = self._seat_arg(target, need["candidates"], "警长候选人")
        ss = self.s["sheriff_state"]
        box = ss["pk"] if need.get("pk") else ss["vote"]
        if box is None:
            raise ConflictError("当前不在警长投票阶段")
        if box.get("votes") is None:
            box["votes"] = {}
        box["votes"][need["seat"]] = target

    def _submit_sheriff_order(self, need: dict, action: dict):
        d = action.get("dir")
        if d not in ("left", "right"):
            raise GameError("请选择从警左（left）还是警右（right）开始发言")
        ds = self.s.get("day_state")
        if ds is None:
            ds = self._build_day_state()
            self.s["day_state"] = ds
        self._apply_sheriff_order(ds, d)

    def _submit_sheriff_transfer(self, need: dict, action: dict):
        target = action.get("target")
        if target is not None:
            target = self._seat_arg(target, need["candidates"], "移交对象")
        self._resolve_sheriff_transfer(target)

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
                    if n.get("wolf_nominee") is not None:
                        words += f"；你的指刀：{s['human_seat']}号→{n['wolf_nominee']}号"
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
                sh_rec = d.get("sheriff") or {}
                sh_hist = [h for h in ((s.get("sheriff") or {}).get("history") or []) if h.get("round") == r]
                if sh_rec and not sh_rec.get("exploded"):
                    scands = sh_rec.get("candidates") or []
                    swd = sh_rec.get("withdrawn") or []
                    sres = sh_rec.get("result") or {}
                    if scands:
                        stxt = "上警：" + "、".join(f"{c}号" for c in scands)
                        if swd:
                            stxt += "；退水：" + "、".join(f"{c}号" for c in swd)
                        items.append({"icon": "👮", "text": stxt, "tone": "sheriff"})
                    svote = sh_rec.get("vote")
                    if svote:
                        items.append({"icon": "👮", "text": f"警长投票：{self._vote_text(svote.get('votes'))}", "tone": "vote"})
                    spk = sh_rec.get("pk")
                    if spk:
                        items.append({"icon": "👮", "text": f"警长 PK 投票：{self._vote_text(spk.get('votes'))}", "tone": "vote"})
                    if sres.get("seat"):
                        items.append({"icon": "👮", "text": f"{self._nm(sres['seat'])} 当选警长（放逐投票 1.5 票、决定每天发言顺序）", "tone": "sheriff"})
                    elif sres:
                        items.append({"icon": "👮", "text": "警徽流失，本局没有警长", "tone": "day"})
                    elif not scands:
                        items.append({"icon": "👮", "text": "警长竞选：无人上警，警徽流失", "tone": "day"})
                for h in sh_hist:
                    if h.get("type") == "transfer":
                        items.append({"icon": "👮", "text": f"{self._nm(h['seat'])} 将警徽移交给 {self._nm(h['to'])}", "tone": "sheriff"})
                    elif h.get("type") == "torn":
                        items.append({"icon": "👮", "text": f"{self._nm(h['seat'])} 撕毁了警徽，本局不再有警长", "tone": "day"})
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

    def _vip_fallback_scapegoat(self, seat: int, exclude: int | None = None) -> int | None:
        """背锅侠兜底：从候选（除自己、除 VIP）里优先挑落败方，再随机。"""
        cands = [p["seat"] for p in self.s["players"] if p["seat"] != seat and p["seat"] != exclude]
        if not cands:
            return None
        side = (self.s.get("winner") or {}).get("side")
        losers = [q["seat"] for q in self.s["players"] if q["seat"] in cands
                  and side and ROLES[q["role"]]["camp"] != side]
        return self.ai.rng.choice(losers or cands)

    def _vip_vote_one(self, p: dict, ctx: dict, cands: list[int]) -> dict:
        """单个 AI 玩家投出 VIP + 背锅侠两票（在后台线程执行）：LLM 返回不合法/异常时走启发式兜底。"""
        seat = p["seat"]
        try:
            res = self.ai.vote_vip(ctx, cands)
        except Exception:  # noqa: BLE001
            LOG.warning("VIP/背锅侠投票失败，使用启发式：%s", seat, exc_info=True)
            res = {}
        if not isinstance(res, dict):
            res = {}
        t = res.get("target")
        if isinstance(t, bool) or t not in cands:
            t = self._vip_fallback_target(seat)
        sc = res.get("scapegoat")
        if isinstance(sc, bool) or sc not in cands or sc == t:
            sc = self._vip_fallback_scapegoat(seat, exclude=t)
        reason = str(res.get("reason") or "").strip()[:40] or "这局发挥最好。"
        sc_reason = str(res.get("scapegoat_reason") or "").strip()[:40] or "这局发挥最差。"
        return {"seat": seat, "name": p["name"], "char": p["char"],
                "target": t, "target_name": self.player(t)["name"] if t else "",
                "reason": reason,
                "scapegoat": sc, "scapegoat_name": self.player(sc)["name"] if sc else "",
                "scapegoat_reason": sc_reason,
                "human": False}

    def _vip_emergency_vote(self, p: dict) -> dict | None:
        """极端兜底：连启发式都出错时也补一张合法票，保证票数等于人数。"""
        t = self._vip_fallback_target(p["seat"])
        if t is None:
            return None
        sc = self._vip_fallback_scapegoat(p["seat"], exclude=t)
        return {"seat": p["seat"], "name": p["name"], "char": p["char"],
                "target": t, "target_name": self.player(t)["name"], "reason": "这局发挥最好。",
                "scapegoat": sc, "scapegoat_name": self.player(sc)["name"] if sc else "",
                "scapegoat_reason": "这局发挥最差。", "human": False}

    def _vip_all_voted(self, v: dict) -> bool:
        """全体玩家（人类 + AI）是否都已投出两票。"""
        return len({x.get("seat") for x in (v.get("votes") or [])}) >= len(self.s["players"])

    def _finalize_vip_locked(self, v: dict) -> bool:
        """（持 _vip_lock 调用）票齐后统计本局 VIP 与背锅侠并落定 done。"""
        if v.get("status") == "done":
            return False
        votes = sorted(v.get("votes") or [], key=lambda x: x["seat"])
        tally: Counter = Counter(x["target"] for x in votes if x.get("target") is not None)
        sc_tally: Counter = Counter(x["scapegoat"] for x in votes if x.get("scapegoat") is not None)
        winners, text = self._vip_tally(tally, "本局 VIP")
        sc_winners, sc_text = self._vip_tally(sc_tally, "本局背锅侠")
        v.update({
            "status": "done", "votes": votes,
            "tally": {str(k): c for k, c in sorted(tally.items(), key=lambda kv: (-kv[1], kv[0]))},
            "winners": winners, "text": text,
            "scapegoat_tally": {str(k): c for k, c in sorted(sc_tally.items(), key=lambda kv: (-kv[1], kv[0]))},
            "scapegoat_winners": sc_winners, "scapegoat_text": sc_text,
        })
        self.s["log"].append(f"【本局 VIP】{text}")
        self.s["log"].append(f"【本局背锅侠】{sc_text}")
        self.s["version"] += 1
        return True

    def _vip_notify_done(self):
        cb = self.on_vip_done
        if cb:
            try:
                cb()
            except Exception:  # noqa: BLE001
                LOG.exception("赛后评选完成回调失败（落盘）")

    def _vip_job(self, p: dict, ctx: dict, cands: list[int]):
        """后台线程任务：投一张 AI 的两票并记录；若是最后一张且人类已投 → 立即结算落定。"""
        vote = None
        try:
            vote = self._vip_vote_one(p, ctx, cands)
        except Exception:  # noqa: BLE001
            LOG.exception("赛后评选票生成失败，使用紧急兜底：%s号", p["seat"])
            try:
                vote = self._vip_emergency_vote(p)
            except Exception:  # noqa: BLE001
                LOG.exception("赛后评选紧急兜底也失败：%s号", p["seat"])
        seat = p["seat"]
        finalized = False
        with self._vip_lock:
            self._vip_futures.pop(seat, None)   # 本任务已结束（是否重投由 start_vip_votes 按 votes 判断）
            v = self.s.get("vip")
            if vote is not None and v and v.get("status") == "voting":
                votes = v.setdefault("votes", [])
                if not any(x.get("seat") == seat for x in votes):
                    votes.append(vote)
                    votes.sort(key=lambda x: x["seat"])
                if v.get("human_voted") and self._vip_all_voted(v):
                    finalized = self._finalize_vip_locked(v)
        if finalized:
            self._vip_notify_done()
        return vote

    def start_vip_votes(self) -> int:
        """把尚未投票的 AI 玩家提交到后台线程池并发投票（幂等，不阻塞）。

        对局一结束（_finish）自动调用：AI 的票与人类在结算页挑选同时进行，不用等人类点提交；
        页面轮询 /state 的 vip.voted 即可看到「已有 X 个玩家投票」。返回本次新提交的任务数。"""
        if not self.s.get("finished"):
            return 0
        with self._vip_lock:
            v = self.s.get("vip")
            if not v or v.get("status") != "voting":
                return 0
            have = {x.get("seat") for x in (v.get("votes") or [])}
            jobs = []
            for p in self.s["players"]:
                if p.get("human") or p["seat"] in have or p["seat"] in self._vip_futures:
                    continue
                cands = [q["seat"] for q in self.s["players"] if q["seat"] != p["seat"]]
                jobs.append((p, self._vip_ctx(p["seat"]), cands))
            for p, ctx, cands in jobs:
                seat = p["seat"]
                fut = _VIP_VOTE_POOL.submit(self._vip_job, p, ctx, cands)
                self._vip_futures[seat] = fut

                def _cleanup(f, seat=seat):
                    with self._vip_lock:
                        if self._vip_futures.get(seat) is f:
                            self._vip_futures.pop(seat, None)

                fut.add_done_callback(_cleanup)
            return len(jobs)

    def _vip_tally(self, tally: Counter, label: str) -> tuple[list[int], str]:
        """按票数统计当选者（最高票并列则并列当选）与结果文案（带座位号）。"""
        top = max(tally.values()) if tally else 0
        winners = sorted(t for t, c in tally.items() if c == top) if top else []
        if len(winners) == 1:
            text = f"{label}：{self._nm(winners[0])}（{tally[winners[0]]} 票）"
        elif winners:
            text = f"{label} 并列：" + "、".join(f"{self._nm(w)}（{tally[w]} 票）" for w in winners)
        else:
            text = f"{label}：无人得票"
        return winners, text

    def vip_vote(self, target, scapegoat=None) -> dict:
        """人类提交两票（本局 VIP + 本局背锅侠）。AI 的票已在后台并行投出（start_vip_votes）；
        若 AI 还没投完，本方法不阻塞：返回 status=voting 的视图（含 voted/total/human_voted 进度），
        等后台最后一张票落定后自动结算为 done，前端轮询 /state 即可。"""
        s = self.s
        if not s["finished"]:
            raise GameError("本局尚未结束，不能进行赛后评选")
        v = s.get("vip")
        if not v:
            raise GameError("本局不支持赛后评选")
        human = self.human()
        finalized = False
        with self._vip_lock:
            if v.get("status") == "done":
                raise ConflictError("本局赛后评选已经完成")
            if v.get("human_voted"):
                raise ConflictError("你已提交过评选票，正在等待其他玩家投票")
            candidates = [p["seat"] for p in s["players"] if p["seat"] != human["seat"]]
            target = self._seat_arg(target, candidates, "VIP 候选人")
            scapegoat = self._seat_arg(scapegoat, candidates, "背锅侠候选人")
            if scapegoat == target:
                raise GameError("本局 VIP 和背锅侠不能投给同一位玩家")
            votes = v.setdefault("votes", [])
            votes.append({
                "seat": human["seat"], "name": human["name"], "char": human["char"],
                "target": target, "target_name": self.player(target)["name"],
                "reason": "我认为这局他/她玩得最好",
                "scapegoat": scapegoat, "scapegoat_name": self.player(scapegoat)["name"],
                "scapegoat_reason": "我认为这局他/她玩得最差",
                "human": True,
            })
            votes.sort(key=lambda x: x["seat"])
            v["human_voted"] = True
            if self._vip_all_voted(v):
                finalized = self._finalize_vip_locked(v)
            else:
                s["version"] += 1
            out = self.view()
        if finalized:
            self._vip_notify_done()
        self.start_vip_votes()     # 幂等：确保尚未投的 AI 也在后台投票（旧存档恢复等场景）
        return out

    def _vip_view(self) -> dict | None:
        with self._vip_lock:
            v = self.s.get("vip")
            if not v:
                return None
            if v.get("status") != "done":
                human = self.human()
                votes = v.get("votes") or []
                return {
                    "status": "voting",
                    "candidates": [{
                        "seat": p["seat"], "name": p["name"], "char": p["char"],
                        "role_name": ROLES[p["role"]]["name"], "human": p["human"],
                    } for p in self.s["players"] if p["seat"] != human["seat"]],
                    # 进度：已投出两票的玩家数（后台 AI 已投完的 + 人类已提交的）/ 总人数
                    # 注意：未 done 前只给人数，不公布任何人的具体票型（votes 不对外）
                    "voted": len({x.get("seat") for x in votes}),
                    "total": len(self.s["players"]),
                    "human_voted": bool(v.get("human_voted")),
                }
            tally = [{"seat": int(k), "name": self.player(int(k))["name"], "votes": c}
                     for k, c in v.get("tally", {}).items()]
            sc_tally = [{"seat": int(k), "name": self.player(int(k))["name"], "votes": c}
                        for k, c in (v.get("scapegoat_tally") or {}).items()]
            return {"status": "done", "votes": v.get("votes", []), "tally": tally,
                    "winners": v.get("winners", []), "text": v.get("text", ""),
                    "scapegoat_tally": sc_tally,
                    "scapegoat_winners": v.get("scapegoat_winners") or [],
                    "scapegoat_text": v.get("scapegoat_text") or ""}

    # ------------------------------------------------------------------ 视图
    def _sheriff_view(self) -> dict:
        """前端 / AI 可见的警长状态（不含隐藏信息）。"""
        s = self.s
        sh = s.get("sheriff") or {}
        ss = s.get("sheriff_state") or {}
        enabled = bool(sh.get("enabled"))
        result = ss.get("result")
        seat = sh.get("seat")
        if not enabled:
            status = "disabled"
        elif seat:
            status = "elected"
        elif result:
            status = "lost"
        elif str(s["stage"]).startswith("sheriff_"):
            status = "pending"
        else:
            status = "none"
        cands = list(ss.get("candidates") or [])
        wd = list(ss.get("withdrawn") or [])
        return {
            "enabled": enabled,
            "seat": seat,
            "status": status,
            "candidates": cands,
            "withdrawn": wd,
            "remaining": [c for c in cands if c not in wd] if cands else [],
            "vote": ss.get("vote_record"),
            "pk": ss.get("pk_record"),
            "history": list(sh.get("history") or []),
        }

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
                "sheriff": s["sheriff"].get("seat") == p["seat"],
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
            "sheriff": s["sheriff"].get("seat") == human["seat"],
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
                           "players": board["players"], "roles": dict(board["roles"]),
                           "sheriff": bool(board.get("sheriff"))},
            "seats": seats, "human": human_info,
            "alive_seats": [p["seat"] for p in alive],
            "talk_order": (s["day_state"] or {}).get("order") if s["stage"] == "day_speech" else None,
            "sheriff": self._sheriff_view(),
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

    def snapshot_json(self) -> str:
        """线程安全地序列化整局状态（后台预投票线程可能正在写 vip.votes，落盘前须持锁）。"""
        with self._vip_lock:
            return json.dumps(self.s, ensure_ascii=False)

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
        state.setdefault("sheriff", {"enabled": False, "seat": None, "history": []})
        state.setdefault("sheriff_state", None)
        state.setdefault("sheriff_transfer_next", None)
        state.setdefault("pending_sheriff_death", None)
        state.setdefault("skip_day1", False)

        # 存档 JSON 往返后，以座位号为键的 dict 会变成字符串键：还原为 int 键
        # （警长竞选 signup/withdraw、警长/放逐投票 votes、狼队投票 wolf_votes），
        # 否则刷新 / 重启后 1.5 票权重、退水结果、候选人统计会错位。
        def _int_keys(d):
            out = {}
            for k, v in d.items():
                try:
                    out[int(k)] = v
                except (TypeError, ValueError):
                    out[k] = v
            return out

        ss = state.get("sheriff_state")
        if isinstance(ss, dict):
            for _k in ("signup", "withdraw"):
                if isinstance(ss.get(_k), dict):
                    ss[_k] = {int(k): bool(v) for k, v in ss[_k].items() if str(k).lstrip("-").isdigit()}
            for _box in ("vote", "pk"):
                _b = ss.get(_box)
                if isinstance(_b, dict) and isinstance(_b.get("votes"), dict):
                    _b["votes"] = _int_keys(_b["votes"])
        _ds = state.get("day_state")
        if isinstance(_ds, dict):
            if isinstance(_ds.get("votes"), dict):
                _ds["votes"] = _int_keys(_ds["votes"])
            _pk = _ds.get("pk")
            if isinstance(_pk, dict) and isinstance(_pk.get("votes"), dict):
                _pk["votes"] = _int_keys(_pk["votes"])
        _ns = state.get("night_state")
        if isinstance(_ns, dict) and isinstance(_ns.get("wolf_votes"), dict):
            _ns["wolf_votes"] = _int_keys(_ns["wolf_votes"])
        # 兼容旧存档：待人类发言的 need.max 仍是旧 200，读档时迁移到当前人类发言上限
        _need = state.get("need")
        if isinstance(_need, dict) and _need.get("type") == "speak":
            _need["max"] = MAX_HUMAN_SPEECH_CHARS
        return cls(state, llm=llm)