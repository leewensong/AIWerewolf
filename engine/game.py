# -*- coding: utf-8 -*-
"""9 人局「预女猎」对局状态机。

约定：
- 状态 s 可 JSON 序列化；events 是「自上次响应以来」的待播放事件，不持久化。
- 推进由 advance() 完成：一直运行到需要人类输入（s['need']）或游戏结束。
- 人类操作经 submit(action) 校验后写入，再继续 advance()。
"""

from __future__ import annotations

import random
import time
from collections import Counter

from . import rules
from .ai import LocalAI, clean_speech, summarize
from .roster import BY_ID, select_ai_lineup
from .rules import MAX_SPEECH_CHARS, ROLES

PHASE_LABELS = {
    "night_start": "天黑请闭眼",
    "night_wolf": "狼人行动",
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
    def __init__(self, state: dict, llm=None, ai: LocalAI | None = None, rng: random.Random | None = None):
        self.s = state
        self.events: list[dict] = []
        if ai is None:
            seed = state.get("seed", 20261222)
            ai = LocalAI(llm=llm, rng=rng or random.Random(seed))
        self.ai = ai

    # ------------------------------------------------------------------ 构造
    @classmethod
    def new(cls, sid: str, avatar_id: str, llm=None, seed: int | None = None,
            rng: random.Random | None = None, lineup: list[str] | None = None,
            roles: list[str] | None = None, ai: LocalAI | None = None) -> "Game":
        if avatar_id not in BY_ID:
            raise GameError("请选择有效的角色")
        rng = rng or random.Random(seed)
        seed = rng.randint(0, 2 ** 31 - 1)
        human_char = BY_ID[avatar_id]
        if lineup is None:
            ai_chars = select_ai_lineup(avatar_id, rng)
            roster = [c["id"] for c in ai_chars] + [human_char["id"]]
        else:
            roster = list(lineup)
            if human_char["id"] not in roster:
                raise GameError("阵容必须包含人类角色")
        if len(roster) != 9 or len(set(roster)) != 9:
            raise GameError("9 人局需要 9 个不同角色")
        rng.shuffle(roster)
        board = rules.BOARDS[rules.DEFAULT_BOARD]
        if roles is None:
            role_pool: list[str] = []
            for role, count in board["roles"].items():
                role_pool += [role] * count
            rng.shuffle(role_pool)
        else:
            role_pool = list(roles)
            if len(role_pool) != 9:
                raise GameError("身份数量必须为 9")
        players = []
        for i, (cid, role) in enumerate(zip(roster, role_pool), start=1):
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
            "wolf_log": [],
            "day_state": None,
            "pending_last_words": [],
            "last_words_next": None,
            "hunter_shot": None,
            "lw_announced": None,
            "last_deaths": [],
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
        return ev

    def narrator(self, text: str) -> dict:
        self.s["log"].append(f"[第{self.s['round']}轮] {text}")
        return self.emit("narrator", text=text)

    def speech_emit(self, p: dict, text: str, kind: str = "speech", public: bool = True) -> dict:
        ev = self.emit("speech", seat=p["seat"], char=p["char"], name=p["name"],
                       text=text, kind=kind, mine=p["human"])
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
                line = f"{prefix} 猎人宣言 {p['seat']}号 {p['name']}：{text}"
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
        ctx = {
            "me": {
                "seat": seat, "name": p["name"], "age": char["age"], "gender": char["gender"],
                "job": char["job"], "persona": char["persona"], "style": char["style"],
                "role": p["role"], "role_name": ROLES[p["role"]]["name"],
            },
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
        if p["role"] == "wolf":
            ctx["teammates"] = [
                {"seat": q["seat"], "name": q["name"], "alive": q["alive"]}
                for q in self.s["players"] if q["role"] == "wolf" and q["seat"] != seat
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
        return ctx

    # ------------------------------------------------------------------ 主循环
    def advance(self) -> dict:
        guard = 0
        while not self.s["finished"] and self.s["need"] is None:
            guard += 1
            if guard > 400:
                raise RuntimeError("状态机未收敛，请检查阶段推进")
            self._step()
        return self.result()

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
            "poison_target": None, "deaths": [],
        }
        self.s["day_state"] = None
        self.s["hunter_shot"] = None
        self.s["pending_last_words"] = []
        self.s["last_words_next"] = None
        self.narrator(f"第{self.s['round']}夜，天黑请闭眼。")
        self.s["stage"] = "night_wolf"

    def _step_night_wolf(self):
        wolves = [p for p in self.alive() if p["role"] == "wolf"]
        if not wolves:
            self.s["stage"] = "night_witch"
            return
        candidates = [p["seat"] for p in self.alive() if p["role"] != "wolf"]
        human = self.human()
        human_wolf = human if human["alive"] and human["role"] == "wolf" else None
        ns = self.s["night_state"]

        if human_wolf:
            for w in wolves:
                if w["seat"] == human_wolf["seat"]:
                    continue
                res = self.ai.wolf_chat(self.ai_ctx(w["seat"]), candidates)
                ns["wolf_votes"][w["seat"]] = res["target"]
                self.s["wolf_log"].append(
                    f"第{self.s['round']}夜 {w['seat']}号 {w['name']}：{res['line']}（建议刀{res['target']}号）")
                self.emit("speech", seat=w["seat"], char=w["char"], name=w["name"],
                          text=res["line"], kind="wolf_chat", mine=False)
            self.s["need"] = {
                "type": "wolf_kill", "seat": human_wolf["seat"], "candidates": candidates,
                "suggestions": dict(ns["wolf_votes"]),
                "prompt": "狼人请睁眼：选择今晚要袭击的玩家",
            }
            return

        votes = {}
        for w in wolves:
            res = self.ai.wolf_chat(self.ai_ctx(w["seat"]), candidates)
            votes[w["seat"]] = res["target"]
            self.s["wolf_log"].append(
                f"第{self.s['round']}夜 {w['seat']}号 {w['name']}：{res['line']}（建议刀{res['target']}号）")
        ns["wolf_votes"] = votes
        cnt = Counter(votes.values())
        ranked = cnt.most_common()
        best = [t for t, c in ranked if c == ranked[0][1]]
        target = best[0] if len(best) == 1 else votes[sorted(votes)[0]]
        ns["wolf_target"] = target
        self.s["stage"] = "night_witch"

    def _apply_wolf_target(self, target: int):
        ns = self.s["night_state"]
        ns["wolf_target"] = target
        self.s["wolf_log"].append(f"第{self.s['round']}夜 狼队最终决定：袭击 {target}号 {self.player(target)['name']}")
        self.s["stage"] = "night_witch"

    def _step_night_witch(self):
        witch = next((p for p in self.s["players"] if p["role"] == "witch"), None)
        if not witch or not witch["alive"]:
            self.s["stage"] = "night_seer"
            return
        ns = self.s["night_state"]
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
        res = self.ai.decide_witch(self.ai_ctx(witch["seat"]), known_victim, can_save,
                                   can_poison, poison_candidates)
        self._apply_witch(res.get("save", False), res.get("poison"))
        self.s["stage"] = "night_seer"

    def _apply_witch(self, save: bool, poison: int | None):
        ns = self.s["night_state"]
        w = self.s["witch"]
        r = self.s["round"]
        if save:
            w["antidote"] = False
            ns["saved"] = True
            w["history"].append({"round": r, "action": "save"})
        if poison is not None:
            w["poison"] = False
            ns["poison_target"] = poison
            w["history"].append({"round": r, "action": "poison", "target": poison})
        if not save and poison is None:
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
        res = self.ai.decide_seer_check(self.ai_ctx(seer["seat"]), candidates, checked)
        self._apply_seer_check(res["target"])
        self.s["stage"] = "night_resolve"

    def _apply_seer_check(self, target: int) -> bool:
        is_wolf = self.player(target)["role"] == "wolf"
        self.s["seer"]["checks"].append({
            "round": self.s["round"], "target": target, "wolf": is_wolf,
        })
        return is_wolf

    def _step_night_resolve(self):
        ns = self.s["night_state"]
        deaths: list[dict] = []
        victim = ns.get("wolf_target")
        if victim and not ns.get("saved"):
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

    def _step_dawn(self):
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

    # ------------------------------------------------------------------ 猎人
    def _step_hunter_shot(self):
        hs = self.s["hunter_shot"]
        p = self.player(hs["seat"])
        candidates = [q["seat"] for q in self.alive()]
        if p["human"]:
            self.s["need"] = {
                "type": "hunter_shoot", "seat": p["seat"], "candidates": candidates,
                "allow_skip": True,
                "prompt": "你是猎人，已经出局：是否发动技能带走一名存活玩家？",
            }
            return
        res = self.ai.choose_hunter(self.ai_ctx(p["seat"]), candidates)
        self._resolve_hunter(res.get("target"), res.get("words") or "")

    def _resolve_hunter(self, target: int | None, words: str):
        hs = self.s["hunter_shot"]
        p = self.player(hs["seat"])
        words = clean_speech(words or "", 80)
        if words:
            self.speech_emit(p, words, kind="hunter_shot")
        if target is not None:
            t = self.player(target)
            t["alive"] = False
            t["death"] = {"round": self.s["round"], "phase": "hunter", "causes": ["hunter"]}
            self.emit("death", seat=target)
            self.emit("hunter_shot", seat=p["seat"], target=target)
            line = f"{p['seat']}号 {p['name']}（猎人）开枪带走了 {target}号 {t['name']}。"
        else:
            self.emit("hunter_shot", seat=p["seat"], target=None)
            line = f"{p['seat']}号 {p['name']}（猎人）选择不开枪。"
        self.s["log"].append(line)
        self.narrator(line)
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
        text = self.ai.speak(self.ai_ctx(seat), kind="last_words")
        self.speech_emit(p, text, kind="last_words")
        q.pop(0)
        self.s["lw_announced"] = None

    # ------------------------------------------------------------------ 白天发言
    def _build_day_state(self) -> dict:
        alive_seats = sorted(self.alive_seats())
        if self.s["round"] == 1 or not self.s.get("last_deaths"):
            start = 1
        else:
            first_dead = self.s["last_deaths"][0]
            start = (first_dead % 9) + 1
        order = []
        for i in range(9):
            seat = ((start - 1 + i) % 9) + 1
            if seat in alive_seats:
                order.append(seat)
        return {
            "order": order, "cursor": 0, "announced": False,
            "votes": None, "vote_announced": False,
            "pk": None, "banished": None,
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
        text = self.ai.speak(self.ai_ctx(seat), kind="speech")
        self.speech_emit(p, text, kind="speech")
        ds["cursor"] += 1

    # ------------------------------------------------------------------ 投票
    def _step_day_vote(self):
        ds = self.s["day_state"]
        if not ds["vote_announced"]:
            ds["vote_announced"] = True
            self.narrator("发言结束，现在开始投票。")
        alive = self.alive_seats()
        human = self.human()
        if ds["votes"] is None:
            if human["alive"]:
                candidates = [s for s in alive if s != human["seat"]]
                self.s["need"] = {
                    "type": "vote", "pk": False, "seat": human["seat"],
                    "candidates": candidates, "allow_abstain": True,
                    "prompt": "请投票放逐一名玩家（可弃票）",
                }
                return
            ds["votes"] = {}
        self._collect_votes(ds, alive)
        self._resolve_day_vote(ds)

    def _collect_votes(self, ds: dict, alive: list[int], pk_cands: list[int] | None = None):
        votes = ds["votes"]
        human_seat = self.s["human_seat"]
        for seat in alive:
            if seat == human_seat or seat in votes:
                continue
            if pk_cands is not None:
                candidates = list(pk_cands)
            else:
                candidates = [s for s in alive if s != seat]
            if not candidates:
                votes[seat] = None
                continue
            res = self.ai.decide_vote(self.ai_ctx(seat), candidates)
            vote = res.get("vote")
            if vote not in candidates:
                vote = None if pk_cands is None else candidates[0]
            votes[seat] = vote

    def _resolve_day_vote(self, ds: dict):
        votes = ds["votes"]
        tally: dict[int, int] = {}
        for target in votes.values():
            if target is not None:
                tally[target] = tally.get(target, 0) + 1
        vote_list = [{"from": v, "to": votes.get(v)} for v in sorted(votes)]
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
        text = self.ai.speak(self.ai_ctx(seat), kind="pk")
        self.speech_emit(p, text, kind="pk")
        pk["cursor"] += 1

    def _step_pk_vote(self):
        ds = self.s["day_state"]
        pk = ds["pk"]
        if not pk["vote_announced"]:
            pk["vote_announced"] = True
            self.narrator("请未参与 PK 的玩家投票。")
        alive = self.alive_seats()
        pk_cands = [s for s in pk["candidates"] if self.player(s)["alive"]]
        voters = [s for s in alive if s not in pk_cands]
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
        self._collect_votes(pk, voters, pk_cands=pk_cands)
        votes = pk["votes"]
        tally: dict[int, int] = {}
        for target in votes.values():
            if target is not None:
                tally[target] = tally.get(target, 0) + 1
        vote_list = [{"from": v, "to": votes.get(v)} for v in sorted(votes)]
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
        p["alive"] = False
        p["death"] = {"round": self.s["round"], "phase": "day", "causes": ["vote"]}
        self.emit("death", seat=seat)
        line = f"{seat}号 {p['name']} 被放逐出局。"
        self.s["log"].append(f"第{self.s['round']}天投票结果：{line}")
        self.narrator(line)
        self.s["day_state"]["banished"] = seat
        if p["role"] == "hunter":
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

    def _enter_next_night(self):
        self.s["round"] += 1
        self.s["phase"] = "night"
        self.s["stage"] = "night_start"
        self.s["day_state"] = None
        self.s["need"] = None

    def _finish(self, win: dict):
        self.s["finished"] = True
        self.s["winner"] = win
        self.s["phase"] = "over"
        self.s["stage"] = "game_over"
        self.s["need"] = None
        self.narrator(f"游戏结束，{win['text']}！{win['reason']}。")
        roles = [{
            "seat": p["seat"], "name": p["name"], "char": p["char"], "role": p["role"],
            "role_name": ROLES[p["role"]]["name"], "camp": ROLES[p["role"]]["camp"],
            "alive": p["alive"], "human": p["human"],
        } for p in self.s["players"]]
        self.emit("game_over", winner=win["side"], winner_text=win["text"],
                  reason=win["reason"], roles=roles)

    # ------------------------------------------------------------------ 人类操作
    def submit(self, action: dict) -> dict:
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
        return self.advance()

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
        if save and poison is not None:  # pragma: no cover - 上面已拦截
            raise GameError("每晚最多使用一瓶药")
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

    # ------------------------------------------------------------------ 视图
    def _phase_label(self) -> str:
        stage = self.s["stage"]
        label = PHASE_LABELS.get(stage, stage)
        if stage in ("night_start", "night_wolf", "night_witch", "night_seer"):
            return f"第{self.s['round']}夜 · {label}"
        if stage == "game_over":
            return "游戏结束"
        return f"第{self.s['round']}天 · {label}"

    def view(self) -> dict:
        s = self.s
        human = self.human()
        seats = []
        for p in s["players"]:
            item = {
                "seat": p["seat"], "char": p["char"], "name": p["name"],
                "alive": p["alive"], "human": p["human"],
                "death": None if p["alive"] else {
                    "round": p["death"]["round"], "phase": p["death"]["phase"]},
            }
            if s["finished"] or p["human"]:
                item["role"] = p["role"]
                item["role_name"] = ROLES[p["role"]]["name"]
            seats.append(item)
        human_info = {
            "seat": human["seat"], "name": human["name"], "char": human["char"],
            "role": human["role"], "role_name": ROLES[human["role"]]["name"],
            "role_desc": ROLES[human["role"]]["desc"],
            "role_short": ROLES[human["role"]]["short"],
            "alive": human["alive"],
        }
        if human["role"] == "wolf":
            human_info["teammates"] = [
                {"seat": p["seat"], "name": p["name"], "alive": p["alive"]}
                for p in s["players"] if p["role"] == "wolf" and not p["human"]]
        elif human["role"] == "seer":
            human_info["checks"] = [
                {"round": c["round"], "target": c["target"],
                 "name": self.player(c["target"])["name"], "wolf": c["wolf"]}
                for c in s["seer"]["checks"]]
        elif human["role"] == "witch":
            human_info["potions"] = {
                "antidote": s["witch"]["antidote"], "poison": s["witch"]["poison"]}
        alive = [p for p in s["players"] if p["alive"]]
        return {
            "sid": s["sid"], "round": s["round"], "phase": s["phase"], "stage": s["stage"],
            "phase_label": self._phase_label(), "board": s["board"],
            "seats": seats, "human": human_info,
            "alive_seats": [p["seat"] for p in alive],
            "talk_order": (s["day_state"] or {}).get("order") if s["stage"] == "day_speech" else None,
            "log": list(s["log"]),
            "finished": s["finished"], "winner": s["winner"],
            "version": s["version"],
        }

    # ------------------------------------------------------------------ 存档
    def snapshot(self) -> dict:
        return self.s

    @classmethod
    def restore(cls, state: dict, llm=None) -> "Game":
        return cls(state, llm=llm)