# -*- coding: utf-8 -*-
"""AI 玩家：提示词构造、输出校验与启发式降级。

提示词只能由 Game 传入的 ctx 构造；ctx 仅包含该 AI 自己的身份与公开信息。
"""

from __future__ import annotations

import json
import logging
import random
import re

from . import rules
from .rules import MAX_SPEECH_CHARS, ROLES
from .llm import LLMError

LOG = logging.getLogger(__name__)

ROLE_PROMPT = {
    "wolf": "狼人。每晚你和狼队友共同选择一名玩家袭击（也可以自刀，但风险很高）；白天要隐藏身份，可以悍跳预言家或带节奏。白天发言不要主动说出只有狼才知道的夜间细节（夜里刀了谁、狼队为什么这么刀、密聊内容），那等于自曝。",
    "wolfking": "狼王（狼人阵营）。每晚参与狼队行动；白天要隐藏身份；当你被投票放逐或被猎人开枪带走时，可以开枪带走一名存活玩家（被毒杀或被狼人袭击时不能开枪）。白天发言不要主动说出只有狼才知道的夜间细节（夜里刀了谁、狼队为什么这么刀、密聊内容），那等于自曝。",
    "seer": "预言家。每晚你可以查验一名玩家是「狼人」还是「好人」。",
    "witch": "女巫。你有一瓶解药和一瓶毒药，每晚最多用一瓶；仅首夜可以自救；解药未使用时每晚能看到被狼人击杀的玩家；解药用完之后，从当晚起你就看不到狼人刀口了，只能靠公开信息推断。",
    "hunter": "猎人。你被狼人击杀或被投票放逐时可以开枪带走一名存活玩家；被女巫毒杀不能开枪。",
    "guard": "守卫。每晚你可以守护一名存活玩家（可守自己、可空守），不能连续两晚守护同一人；被守护者不会被狼人袭击出局，但同守同救（与女巫解药同时保护同一人）该玩家依然出局；守护挡不住毒药。",
    "idiot": "白痴。被投票放逐时你会翻开身份牌免于出局并留在场上，但从此失去投票权；被狼人袭击或被毒杀时正常出局。",
    "villager": "平民。没有夜间技能，只能依靠发言与投票找出狼人。",
}

COMMON_RULES = (
    "本局为 9 人局：3 名狼人、预言家、女巫、猎人、3 名平民；屠边规则——狼人全部出局则好人胜，"
    "神职全灭或平民全灭则狼人胜。白天所有存活玩家依次发言并投票放逐一人，平票进入 PK。"
)


def _alive_line(ctx) -> str:
    return "、".join(f"{p['seat']}号 {p['name']}" for p in ctx["alive"]) or "无人"


def _dead_line(ctx) -> str:
    dead = ctx.get("dead") or []
    if not dead:
        return "暂无"
    return "、".join(f"{p['seat']}号 {p['name']}" for p in dead)


def summarize(talks: list[dict]) -> dict:
    """从公开演讲中提取简单线索，供提示词与降级启发式使用。"""
    seer_claims: list[int] = []
    wolf_accused: list[int] = []
    mentions: dict[int, int] = {}
    for item in talks:
        text = item.get("text", "")
        seat = item.get("seat")
        if re.search(r"(我是|我跳|我才是|我这里是)\s*预言家", text):
            if seat not in seer_claims:
                seer_claims.append(seat)
        for m in re.finditer(r"查杀\s*(\d)\s*号", text):
            t = int(m.group(1))
            if t not in wolf_accused:
                wolf_accused.append(t)
        for m in re.finditer(r"(?:查验了?|验了?|首验了?)\s*(\d)\s*号[^。！？\n]{0,14}?(?:是|为)?\s*狼人", text):
            t = int(m.group(1))
            if t not in wolf_accused:
                wolf_accused.append(t)
        if seat in seer_claims:
            for m in re.finditer(r"(\d)\s*号[^。！？\n]{0,8}?(?:是|为)\s*狼人", text):
                t = int(m.group(1))
                if t not in wolf_accused:
                    wolf_accused.append(t)
        for m in re.finditer(r"(\d)\s*号", text):
            t = int(m.group(1))
            if t != seat:
                mentions[t] = mentions.get(t, 0) + 1
    return {"seer_claims": seer_claims, "wolf_accused": wolf_accused, "mentions": mentions}


def _private_lines(ctx) -> list[str]:
    me = ctx["me"]
    role = me["role"]
    lines: list[str] = []
    if rules.is_wolf(role):
        mates = ctx.get("teammates") or []
        if mates:
            lines.append("狼队友：" + "、".join(
                f"{m['seat']}号 {m['name']}" + ("" if m.get("alive", True) else "（已出局）") for m in mates))
        wl = ctx.get("wolf_log") or []
        if wl:
            lines.append("狼队夜间密聊记录：\n  " + "\n  ".join(wl[-8:]))
    elif role == "seer":
        checks = ctx.get("seer_checks") or []
        if checks:
            lines.append("你的查验记录：" + "；".join(
                f"第{c['round']}晚 查验 {c['target']}号 {c['name']} → {'狼人' if c['wolf'] else '好人'}" for c in checks))
        else:
            lines.append("你还没有查验过任何人。")
    elif role == "witch":
        w = ctx.get("witch") or {}
        has_antidote = bool(w.get("antidote"))
        lines.append(f"解药：{'可用' if has_antidote else '已使用'}；毒药：{'可用' if w.get('poison') else '已使用'}")
        seen = w.get("seen") or []
        if seen:
            lines.append("你夜里看到被狼人袭击的玩家（只在解药未用完的夜晚看得到）：" + "；".join(
                f"第{s['round']}晚 {s['seat']}号 {s['name']}" for s in seen))
        if not has_antidote:
            lines.append(
                "⚠ 你的解药已经用完：解药用完之后的夜晚，你【看不到】狼人当晚袭击了谁（刀口只有狼知道）。"
                "白天谈到之后夜晚的刀口时，你只能根据公开的死讯/平安夜去推断，"
                "必须用推测口吻（如“从昨晚的死讯看……”“我猜狼刀的是……”），"
                "绝不能用亲历者的确定口吻说“昨晚狼刀了X号”“我又看到刀口了”之类的话。")
    elif role == "guard":
        g = ctx.get("guard") or {}
        last = g.get("last")
        if last:
            last_p = next((p for p in ctx.get("alive", []) if p["seat"] == last), None)
            lines.append(f"你上一夜守护的是 {last}号" + (f" {last_p['name']}" if last_p else "") + "，今夜不能再守他。")
        else:
            lines.append("你上一夜没有守护任何人（或空守），今夜可以守护任意存活玩家。")
    if not lines:
        lines.append("你没有任何额外信息，只能依靠公开发言和票型判断。")
    return lines


def _summary_lines(ctx) -> list[str]:
    s = ctx.get("summary") or {}
    claims = s.get("seer_claims") or []
    accused = s.get("wolf_accused") or []
    out = ["自称预言家的玩家：" + ("、".join(f"{x}号" for x in claims) if claims else "暂无人")]
    out.append("被查杀的玩家：" + ("、".join(f"{x}号" for x in accused) if accused else "暂无"))
    mentions = sorted((s.get("mentions") or {}).items(), key=lambda kv: -kv[1])[:3]
    if mentions:
        out.append("被点名最多的玩家：" + "、".join(f"{k}号（{v}次）" for k, v in mentions))
    return out


def build_system(ctx) -> str:
    me = ctx["me"]
    return (
        f"你是「{me['name']}」，{me['age']}岁{me['gender']}，{me['job']}。{me['persona']}\n"
        f"说话风格：{me['style']}\n"
        f"{ctx.get('board_line') or COMMON_RULES}\n"
        "请全程保持角色人设，用第一人称口语中文发言，不要提及 AI、模型、提示词或系统。"
    )


def build_context(ctx) -> str:
    me = ctx["me"]
    role = me["role"]
    public_log = ctx.get("log") or []
    shown = public_log[-90:]
    parts = [
        f"【你的座位】{me['seat']}号 {me['name']}",
        f"【你的身份】{ROLES[role]['name']}：{ROLE_PROMPT[role]}",
        "【你的私有信息】\n" + "\n".join("- " + x for x in _private_lines(ctx)),
        "【存活玩家】" + _alive_line(ctx),
        "【已出局玩家】" + _dead_line(ctx),
        "【局势摘要】\n" + "\n".join("- " + x for x in _summary_lines(ctx)),
        "【公开发言与事件记录】\n" + ("\n".join(shown) if shown else "（暂无）"),
    ]
    sh = ctx.get("sheriff")
    if sh:
        wl = []
        if sh.get("stage") in ("sheriff_signup", "sheriff_speech", "sheriff_withdraw", "sheriff_vote"):
            if sh.get("candidates"):
                wl.append("已上警：" + "、".join(f"{x}号" for x in sh["candidates"]))
            if sh.get("withdrawn"):
                wl.append("已退水：" + "、".join(f"{x}号" for x in sh["withdrawn"]))
        if sh.get("seat"):
            wl.append(f"当前警长：{sh['seat']}号 {sh.get('seat_name') or ''}（放逐投票 1.5 票、决定每天的发言顺序）")
        elif sh.get("stage") == "sheriff_signup":
            wl.append("本局有警长竞选：第 1 天先上警竞选警长，再公布昨夜死讯")
        if wl:
            parts.append("【警长】\n" + "\n".join("- " + x for x in wl))
    # 赛后 VIP 评选：公开全场身份、夜晚隐藏行动与表现数据（由 Game._vip_ctx 注入）
    if ctx.get("vip_roles"):
        parts.append("【赛后公开 · 全场身份】\n" + ctx["vip_roles"]
                     + (("\n本局结果：" + ctx["vip_winner"]) if ctx.get("vip_winner") else ""))
    if ctx.get("vip_reveal"):
        parts.append("【赛后公开 · 夜晚行动】\n" + "\n".join("- " + x for x in ctx["vip_reveal"]))
    if ctx.get("vip_stats"):
        parts.append("【赛后公开 · 各玩家本局表现数据】\n" + "\n".join("- " + x for x in ctx["vip_stats"]))
    return "\n\n".join(parts)


EXPLODE_MARK = "自爆"
_EXPLODE_FORMS = ("自爆", "我自爆", "狼人自爆", "自爆了", "我选择自爆", "选择自爆")


def is_explode_text(text) -> bool:
    """AI 狼人这次发言是否「只说了自爆」——整句去掉标点空白后仅含自爆一词才算，避免误判普通发言。"""
    if not isinstance(text, str):
        return False
    t = re.sub(r"[\s*\"'“”‘’「」『』【】\[\]()（）!！。.，,:：;；~～\-—]+", "", text)
    return t in _EXPLODE_FORMS


def clean_speech(text: str, max_chars: int = MAX_SPEECH_CHARS) -> str:
    """去掉模型常见的格式噪声：代码块、前缀、引号、动作描写、换行。"""
    if not isinstance(text, str):
        return ""
    t = text.strip()
    t = re.sub(r"^```[a-zA-Z]*\s*|\s*```$", "", t).strip()
    # 去掉开头的「3号 周屿：」「【发言】」等
    t = re.sub(r"^(?:【[^】]{1,12}】\s*)", "", t)
    t = re.sub(r"^\**\s*\d+\s*号(?:\s*[\u4e00-\u9fa5A-Za-z]{1,6})?\s*[:：]\s*", "", t)
    t = re.sub(r"^\**\s*[\u4e00-\u9fa5]{1,6}\s*[:：]\s*(?=.{8,})", "", t)
    t = t.strip().strip('"“”「」『』\'')
    t = re.sub(r"[（(][^（）()]{1,24}[）)]", "", t)  # 去掉括号动作描写
    t = re.sub(r"\*\*", "", t)
    # 列表/箭头等格式符号：TTS 读到 OOD 字符会退化念成杂音，这里统一清洗成正常口语标点
    t = re.sub(r"(?m)^\s*(?:[-*•·▪◦]+\s*|\d+\s*[.、)）]\s*)", "", t)
    t = re.sub(r"\s*(?:→|->|=>|➡|⇒)\s*", "，", t)
    t = re.sub(r"[`~#>|^*_\[\]{}<>]", "", t)
    t = re.sub(r"\s*\n+\s*", " ", t).strip()
    t = re.sub(r"，\s*，+", "，", t)
    if len(t) > max_chars:
        cut = t[:max_chars]
        m = re.search(r"[。！？!?][^。！？!?]*$", cut)
        t = cut[: m.start() + 1] if m and m.start() > max_chars * 0.5 else cut.rstrip("，、, ") + "…"
    return t.strip()


def parse_json(text: str) -> dict | None:
    if not isinstance(text, str):
        return None
    t = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip())
    start, end = t.find("{"), t.rfind("}")
    if start < 0 or end <= start:
        return None
    raw = t[start:end + 1]
    raw = re.sub(r",\s*([}\]])", r"\1", raw)
    try:
        obj = json.loads(raw)
        return obj if isinstance(obj, dict) else None
    except (ValueError, TypeError):
        return None


def _seat_or_none(value, candidates) -> int | None:
    try:
        if isinstance(value, bool):
            return None
        if isinstance(value, str):
            m = re.search(r"\d+", value)
            value = int(m.group()) if m else None
        value = int(value)
    except (TypeError, ValueError):
        return None
    return value if value in candidates else None


def _bool(value) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        return value.strip().lower() in ("true", "1", "yes", "是", "用", "使用")
    return False


class LocalAI:
    """AI 玩家的大脑。llm=None 或请求失败时退化为启发式（stub 模式用于测试）。"""

    def __init__(self, llm=None, rng: random.Random | None = None):
        self.llm = llm
        self.rng = rng or random.Random(20261222)

    # ---------- 通用调用 ----------
    def _chat(self, ctx, task: str, system_extra: str = "", temperature: float = 0.85,
              max_tokens: int = 320) -> str | None:
        if self.llm is None:
            return None
        messages = [
            {"role": "system", "content": build_system(ctx) + (("\n" + system_extra) if system_extra else "")},
            {"role": "user", "content": build_context(ctx) + "\n\n" + task},
        ]
        try:
            return self.llm.complete(messages, temperature=temperature, max_tokens=max_tokens)
        except LLMError as exc:
            LOG.warning("LLM 失败，使用启发式：%s", exc)
            return None
        except Exception as exc:  # noqa: BLE001
            LOG.warning("LLM 异常，使用启发式：%s", exc)
            return None

    # ---------- 发言 ----------
    def speak(self, ctx, kind: str = "speech") -> str:
        task_map = {
            "speech": (
                f"现在是第{ctx['round']}天白天发言，轮到你（{ctx['me']['seat']}号）发言。"
                "请结合前面玩家的发言、票型与你的身份信息，分析局势、表明怀疑对象或为自己辩护。"
            ),
            "pk": (
                f"现在是第{ctx['round']}天平票 PK 阶段，轮到你（{ctx['me']['seat']}号）做 PK 发言。"
                "请用简短有力的话争取其他玩家的支持，说明为什么不该投你、该投谁。"
            ),
            "last_words": (
                f"你（{ctx['me']['seat']}号）已经出局，现在发表遗言。"
                "可以公布身份、给出你的判断或留给好人关键信息。"
            ),
            "hunter_shot": (
                f"你（{ctx['me']['seat']}号）是猎人，已经出局。开枪前说一句简短的宣言，表明身份与开枪理由。"
            ),
            "sheriff": (
                f"现在是第1天警长竞选，你（{ctx['me']['seat']}号）已经上警，正在做警上竞选发言（后面还有退水与警下投票）。"
                "请说明你为什么适合当警长：好人表明身份与判断、点出怀疑对象或分析局势；"
                "如果你是真预言家，请报出昨晚的查验结果，并说明拿到警徽后的警徽流（查验计划）；"
                "如果你是狼人，可以悍跳预言家或伪装好人，争取警下玩家的票。"
            ),
            "sheriff_pk": (
                f"警长竞选投票平票，轮到你（{ctx['me']['seat']}号）做警长 PK 发言。"
                "请简短有力地说明为什么该选你当警长、对手哪里不可信，争取未上警玩家的票。"
            ),
        }
        limits = {"speech": (70, 150), "pk": (50, 100), "last_words": (50, 120), "hunter_shot": (20, 60),
                  "sheriff": (60, 130), "sheriff_pk": (40, 90)}
        lo, hi = limits.get(kind, (70, 150))
        task = (
            task_map.get(kind, task_map["speech"]) + "\n"
            f"请直接输出你这次要说的台词：只输出台词本身，不要加“X号：”前缀、引号、括号动作或舞台说明；"
            f"字数 {lo}～{hi} 字，口语化、有信息量，尽量点名具体号位；符合你的身份立场与性格，不要复读别人。"
        )
        # 女巫解药用完后看不到之后的刀口：硬性约束口吻，避免模型把推断说成亲历（“昨晚狼又刀了X号”）
        me = ctx.get("me") or {}
        role = me.get("role")
        extras = []
        if role == "witch" and not ((ctx.get("witch") or {}).get("antidote")):
            extras.append(
                "【硬性约束】你的解药已经用完，之后的夜晚你看不到狼人刀口。"
                "提到之后夜晚的刀口只能用推断口吻（“从死讯看…”“我猜…”），"
                "绝不能声称“昨晚狼刀了X号”“我看到刀口是X”。"
            )
        # 狼人自爆选项：只在自己白天发言（发言 / PK 发言）时可选；整段只输出「自爆」即触发，其余情况正常发言
        can_explode = bool(rules.EXPLODE_ENABLED and rules.is_wolf(role)
                           and kind in ("speech", "pk", "sheriff", "sheriff_pk"))
        if can_explode:
            extras.append(
                "【自爆选项】你是狼人，白天发言阶段可以自爆：亮明身份立即出局，当天剩余发言与投票全部终止，直接进入黑夜。"
                "只有当你判断此刻自爆对狼队明显有利（例如你已经被预言家查杀、身份暴露、马上要被归票放逐，"
                "或必须立刻打断好人发言与投票节奏）时，才把这次发言改成自爆——"
                "此时你的整段输出只能是「自爆」两个字，什么都不要多写；否则正常发言，不要提自爆。"
                "绝大多数情况下不要自爆。"
            )
        raw = self._chat(ctx, task, system_extra="\n".join(extras))
        if can_explode and is_explode_text(raw or ""):
            return EXPLODE_MARK
        text = clean_speech(raw or "")
        if len(text) < 8:
            text = self._fallback_speech(ctx, kind)
        return text

    def wolf_chat(self, ctx, candidates: list[int], nominee: int | None = None) -> dict:
        cand_text = "、".join(f"{s}号" for s in candidates)
        mates = {m["seat"] for m in ctx.get("teammates") or []} | {ctx["me"]["seat"]}
        mate_cands = [s for s in candidates if s in mates]
        self_kill_note = (
            "候选里包含你的狼队友或你自己：也可以提议自刀（刀狼队友或刀自己）来骗女巫解药、做高身份，"
            "但风险很高，通常只在有把握时才提。若提议自刀，请在 line 里说明理由。"
            if mate_cands and rules.ALLOW_WOLF_SELF_KILL else "只能从非狼人玩家里选。"
        )
        if nominee is not None and nominee in candidates:
            # 人类狼人先指刀：AI 狼队友针对指刀表态（同意 / 补充理由 / 提出更合适的目标）
            nom_name = next((p["name"] for p in ctx.get("alive") or [] if p["seat"] == nominee), "")
            nom_txt = f"{nominee}号 {nom_name}".strip()
            task = (
                f"现在是第{ctx['round']}夜狼人行动前的密聊，只有狼队友能听到。候选袭击目标：{cand_text}。"
                f"你的狼队友（人类玩家）刚刚指刀：想今晚袭击 {nom_txt}。"
                "请你对这次指刀表态：如果同意，就补充理由并把 target 填成指刀对象；"
                "如果你认为有更合适的目标，可以说出不同意见并把 target 填成你建议的座位号。"
                f"{self_kill_note}"
                "请用 20～40 字说出你的意见。"
                '只输出一个 JSON 对象，格式：{"target": 座位号, "line": "密聊内容"}，不要多余文字。'
            )
            fallback_target = nominee
            fallback_line = f"我同意，今晚就刀 {nominee} 号，这个目标没问题。"
        else:
            task = (
                f"现在是第{ctx['round']}夜狼人行动前的密聊，只有狼队友能听到。候选袭击目标：{cand_text}。"
                f"{self_kill_note}"
                + ("没有公开发言信息时，不要默认挑座位号最小的 1 号；请结合角色人设/偏好选择任意非狼队友目标。"
                   if ctx.get("round") == 1 else "")
                + "请用 20～40 字说出你建议袭击谁以及理由。"
                '只输出一个 JSON 对象，格式：{"target": 座位号, "line": "密聊内容"}，不要多余文字。'
            )
            fallback_target = None
            fallback_line = ""
        raw = self._chat(ctx, task, temperature=0.8, max_tokens=160)
        obj = parse_json(raw or "") or {}
        target = _seat_or_none(obj.get("target"), candidates)
        line = clean_speech(str(obj.get("line") or ""), 80)
        if target is None:
            target = fallback_target if fallback_target is not None else self._fallback_wolf_kill(ctx, candidates)
            line = line or fallback_line or f"我建议今晚刀 {target} 号，先把这个点处理掉。"
        return {"target": target, "line": line}

    def _fallback_speech(self, ctx, kind: str) -> str:
        me = ctx["me"]
        seat = me["seat"]
        role = me["role"]
        wolf_side = rules.is_wolf(role)
        alive_other = [p for p in ctx["alive"] if p["seat"] != seat]
        mates = {m["seat"] for m in ctx.get("teammates") or []}
        summary = ctx.get("summary") or {}
        claims = summary.get("seer_claims") or []
        accused = summary.get("wolf_accused") or []
        mentions = summary.get("mentions") or {}

        def pick_target(avoid_mates: bool = False) -> int | None:
            pool = [p["seat"] for p in alive_other if not (avoid_mates and p["seat"] in mates)]
            if not pool:
                return None
            if wolf_side:
                threats = [c for c in pool if c in claims]
                if threats:
                    return threats[0]
            if role == "seer":
                checks = ctx.get("seer_checks") or []
                wolves = [c["target"] for c in checks if c["wolf"] and c["target"] in pool]
                if wolves:
                    return wolves[0]
            scored = sorted(pool, key=lambda s: (-mentions.get(s, 0), s))
            return scored[0] if scored else self.rng.choice(pool)

        target = pick_target(avoid_mates=wolf_side)

        if kind == "hunter_shot":
            return f"我是猎人，这一枪带走 {target} 号，别让他再搅混水了。"
        if kind == "last_words":
            if role == "seer":
                checks = ctx.get("seer_checks") or []
                if checks:
                    c = checks[-1]
                    return f"我是预言家，我的最后一条信息：{c['target']}号 {c['name']} 是{'狼人' if c['wolf'] else '好人'}，好人照着信息走。"
            return f"我是 {seat} 号，好人先走一步。我最后留一句：{target}号 发言最不对劲，你们重点盯他。"
        if kind == "pk":
            if wolf_side:
                return f"我是 {seat} 号好人，今天被推上来我不服。{target}号 比我更像狼，你们该投 {target} 号。"
            return f"我是 {seat} 号好人，被投上来我也不慌。{target}号 的发言前后矛盾，PK 票请投 {target} 号。"
        if kind in ("sheriff", "sheriff_pk"):
            if role == "seer" and ctx.get("seer_checks"):
                c = ctx["seer_checks"][-1]
                return (f"我是 {seat} 号预言家，上警拿警徽。昨晚我查验了 {c['target']} 号 {c['name']}，是{'狼人' if c['wolf'] else '好人'}。"
                        f"警徽流我先留 {target}号，请警下好人把警徽投给我。")
            if wolf_side:
                return (f"我是 {seat} 号，我上警是想带节奏。听完前面的发言，{target}号 最像有问题，"
                        f"警徽给我，我带队先出 {target} 号。")
            return (f"我是 {seat} 号好人，上警是为了帮好人拿警徽。我认为 {target}号 的发言最可疑，"
                    f"警徽可以给我，我会认真归票，不让狼人带偏节奏。")
        # speech
        if role == "seer" and ctx.get("seer_checks"):
            c = ctx["seer_checks"][-1]
            if c["wolf"]:
                return f"我是预言家。第{c['round']}晚我查验了 {c['target']} 号 {c['name']}，是狼人。好人请跟我走，今天全票出 {c['target']} 号。"
            return f"我是预言家。第{c['round']}晚我查验了 {c['target']} 号 {c['name']}，是好人。{c['target']}号 可以放进好人坑，大家先听我报信息。"
        if wolf_side:
            mate = next((m for m in mates if m in mentions and mentions.get(m, 0) > 0), None)
            if mate is not None and target is not None and target != mate:
                return (f"我是 {seat} 号，好人。{mate}号 被大家盯得有点紧，但我听完觉得他像好人；"
                        f"反倒是 {target}号 一直在顺水推舟，我觉得他更像狼，先记 {target} 号一笔。")
            return (f"我是 {seat} 号，好人。听到现在，{target}号 的发言一直在带节奏、逻辑也站不住，"
                    f"我把他放进狼坑，今天可以先看 {target} 号。")
        if role == "hunter":
            return (f"我是 {seat} 号，好人。先别把我和狼混在一起，我手上有牌。"
                    f"我觉得 {target}号 发言有问题，今天先盯他。")
        if role == "guard":
            return (f"我是 {seat} 号，好人。我夜里会守我觉得像神的人，白天先看发言。"
                    f"我觉得 {target}号 问题不小，先把他放进狼坑观察。")
        if role == "witch":
            return (f"我是 {seat} 号，好人。我注意到 {target}号 一直在带节奏，"
                    f"但今天信息还不够，我先把票留着，听完预言家的信息再定。")
        return (f"我是 {seat} 号，好人。综合前面的发言，我觉得 {target}号 有点问题，"
                f"他说话一直在回避重点，我先把他放进狼坑，后面看看有没有人对跳预言家。")

    # ---------- 警长竞选决策 ----------
    def decide_sheriff_signup(self, ctx) -> bool:
        """是否上警（启发式，0 次 LLM）：预言家必上；狼队座位最前的狼大概率上警悍跳；其余人基本不上。"""
        role = ctx["me"]["role"]
        seat = ctx["me"]["seat"]
        if role == "seer":
            return True
        if rules.is_wolf(role):
            mates = ctx.get("teammates") or []
            first_wolf = min([seat] + [m["seat"] for m in mates])
            return seat == first_wolf and self.rng.random() < 0.85
        if role == "villager":
            return self.rng.random() < 0.12
        return False

    def decide_sheriff_withdraw(self, ctx) -> bool:
        """退水决策（启发式）：狼人与预言家坚持竞选；平民大概率退水，其他神职小概率退水。"""
        role = ctx["me"]["role"]
        if rules.is_wolf(role) or role == "seer":
            return False
        if role == "villager":
            return self.rng.random() < 0.55
        return self.rng.random() < 0.3

    def decide_sheriff_vote(self, ctx, candidates: list[int]) -> dict:
        """警下玩家投票选警长（LLM；失败降级为认预言家）。"""
        cand_text = "、".join(f"{s}号" for s in candidates) or "无"
        task = (
            f"现在是第1天警长竞选投票阶段，你是警下玩家，请投票选出警长。仍在警上的候选人：{cand_text}。"
            "警长在放逐投票时有 1.5 票并决定每天的发言顺序，优先投给你认为像真预言家、发言最可信的玩家；"
            "也可以弃票（vote 填 null）。"
            '只输出一个 JSON 对象：{"vote": 座位号或null, "reason": "不超过15字的理由"}，不要多余文字。'
        )
        raw = self._chat(ctx, task, temperature=0.55, max_tokens=120)
        obj = parse_json(raw or "") or {}
        vote = _seat_or_none(obj.get("vote"), candidates)
        if "vote" in obj and (obj.get("vote") is None or vote is not None):
            return {"vote": vote, "reason": str(obj.get("reason") or "")[:30]}
        return {"vote": self._fallback_sheriff_vote(ctx, candidates), "reason": "启发式判断"}

    def _fallback_sheriff_vote(self, ctx, candidates: list[int]) -> int | None:
        claims = (ctx.get("summary") or {}).get("seer_claims") or []
        me = ctx["me"]["seat"]
        for c in candidates:
            if c in claims and c != me:
                return c
        others = [c for c in candidates if c != me]
        return others[0] if others else None

    def choose_sheriff_order(self, ctx) -> str:
        """警长决定今天从警左还是警右开始发言（启发式）。"""
        return "left" if self.rng.random() < 0.5 else "right"

    def choose_sheriff_transfer(self, ctx, candidates: list[int]) -> dict:
        """警长出局：把警徽移交给一名存活玩家，或撕毁警徽（LLM；失败降级为交给跳预言家的人）。"""
        cand_text = "、".join(f"{s}号" for s in candidates) or "无"
        task = (
            f"你是警长，已经出局（第{ctx['round']}轮）。请决定把警徽移交给哪名存活玩家，或撕毁警徽。候选：{cand_text}。"
            "默认移交给场上身份最可信、能带队抓狼的存活好人（真预言家或你判断的好人）；"
            "只有当你确信警徽交给任何人都只会帮倒忙时才撕毁（target 填 null）。"
            '只输出一个 JSON 对象：{"target": 座位号或null, "reason": "不超过15字的理由"}，不要多余文字。'
        )
        raw = self._chat(ctx, task, temperature=0.5, max_tokens=120)
        obj = parse_json(raw or "") or {}
        target = _seat_or_none(obj.get("target"), candidates)
        if "target" in obj and (obj.get("target") is None or target is not None):
            return {"target": target, "reason": str(obj.get("reason") or "")[:30]}
        claims = (ctx.get("summary") or {}).get("seer_claims") or []
        for c in candidates:
            if c in claims:
                return {"target": c, "reason": "移交给跳预言家的玩家"}
        return {"target": candidates[0] if candidates else None, "reason": "启发式判断"}

    # ---------- 决策 ----------
    def decide_vote(self, ctx, candidates: list[int]) -> dict:
        cand_text = "、".join(f"{s}号" for s in candidates) or "无"
        task = (
            f"现在是第{ctx['round']}天投票阶段，请选择你要投票放逐的玩家。当前可投：{cand_text}。"
            "你可以投给其中一人，也可以弃票（vote 填 null）。"
            '只输出一个 JSON 对象：{"vote": 座位号或null, "reason": "不超过15字的理由"}，不要多余文字。'
        )
        raw = self._chat(ctx, task, temperature=0.55, max_tokens=120)
        obj = parse_json(raw or "") or {}
        vote = _seat_or_none(obj.get("vote"), candidates)
        if "vote" in obj and (obj.get("vote") is None or vote is not None):
            return {"vote": vote, "reason": str(obj.get("reason") or "")[:30]}
        return {"vote": self._fallback_vote(ctx, candidates), "reason": "启发式判断"}

    def decide_wolf_kill(self, ctx, candidates: list[int]) -> dict:
        cand_text = "、".join(f"{s}号" for s in candidates) or "无"
        task = (
            f"现在是第{ctx['round']}夜狼人行动，请和队友一起选定今晚要袭击的玩家。候选：{cand_text}。"
            + ("没有公开发言信息时，不要默认挑座位号最小的 1 号；请结合角色人设/偏好选择任意非狼队友目标。"
               if ctx.get("round") == 1 else "")
            + '只输出一个 JSON 对象：{"target": 座位号, "reason": "不超过15字的理由"}，不要多余文字。'
        )
        raw = self._chat(ctx, task, temperature=0.6, max_tokens=120)
        obj = parse_json(raw or "") or {}
        target = _seat_or_none(obj.get("target"), candidates)
        if target is None:
            target = self._fallback_wolf_kill(ctx, candidates)
        return {"target": target, "reason": str(obj.get("reason") or "")[:30]}

    def _fallback_wolf_kill(self, ctx, candidates: list[int]) -> int:
        summary = ctx.get("summary") or {}
        claims = summary.get("seer_claims") or []
        mentions = summary.get("mentions") or {}
        mates = {m["seat"] for m in ctx.get("teammates") or []} | {ctx["me"]["seat"]}
        pool = [s for s in candidates if s not in mates] or list(candidates)
        for c in claims:
            if c in pool:
                return c
        scored = sorted(pool, key=lambda s: -mentions.get(s, 0))
        if not scored:
            return self.rng.choice(pool)
        top = mentions.get(scored[0], 0)
        best = [s for s in pool if mentions.get(s, 0) == top]
        # 无公开信息时不能按座位号兜底成“永远刀 1 号”：同分目标随机挑，避免可预测偏置被误读成偷看身份
        return self.rng.choice(best)

    def decide_seer_check(self, ctx, candidates: list[int], checked: list[int]) -> dict:
        cand_text = "、".join(f"{s}号" for s in candidates) or "无"
        checked_text = "、".join(f"{s}号" for s in checked) or "无"
        task = (
            f"现在是第{ctx['round']}夜预言家行动。请选择一名玩家查验。可查验：{cand_text}；之前已查过：{checked_text}。"
            '只输出一个 JSON 对象：{"target": 座位号, "reason": "不超过15字的理由"}，不要多余文字。'
        )
        raw = self._chat(ctx, task, temperature=0.5, max_tokens=100)
        obj = parse_json(raw or "") or {}
        target = _seat_or_none(obj.get("target"), candidates)
        if target is None:
            pool = [s for s in candidates if s not in checked] or candidates
            target = self.rng.choice(pool)
        return {"target": target, "reason": str(obj.get("reason") or "")[:30]}

    def decide_guard(self, ctx, candidates: list[int], last: int | None = None) -> dict:
        cand_text = "、".join(f"{s}号" for s in candidates) or "无"
        last_text = f"上一夜你守护了 {last} 号，今夜不能再守他。" if last else "上一夜你没有守护任何人。"
        task = (
            f"现在是第{ctx['round']}夜守卫行动。{last_text}"
            f"请选择今晚要守护的玩家（也可以空守，target 填 null）。可守护：{cand_text}。"
            "被守护的玩家不会被狼人袭击出局；若和女巫解药守救同一人（同守同救）该玩家会出局。"
            '只输出一个 JSON 对象：{"target": 座位号或null, "reason": "不超过15字的理由"}，不要多余文字。'
        )
        raw = self._chat(ctx, task, temperature=0.5, max_tokens=110)
        obj = parse_json(raw or "")
        if obj is not None:
            if obj.get("target") is None:
                return {"target": None, "reason": str(obj.get("reason") or "")[:30] or "空守"}
            target = _seat_or_none(obj.get("target"), candidates)
            if target is not None:
                return {"target": target, "reason": str(obj.get("reason") or "")[:30]}
        if not candidates:
            return {"target": None, "reason": "无人可守"}
        # 启发式：优先守自己（若可守），否则随机
        me_seat = ctx["me"]["seat"]
        target = me_seat if me_seat in candidates else self.rng.choice(candidates)
        return {"target": target, "reason": "启发式判断"}

    def decide_witch(self, ctx, victim: int | None, can_save: bool, can_poison: bool,
                     candidates: list[int]) -> dict:
        if victim is None:
            victim_text = "你今晚看不到刀口（解药已使用），无人可救。"
        else:
            victim_text = f"今晚被狼人袭击的是 {victim} 号。"
        cand_text = "、".join(f"{s}号" for s in candidates) or "无"
        task = (
            f"现在是第{ctx['round']}夜女巫行动。{victim_text}"
            f"解药：{'可以使用' if can_save else '不能使用'}；毒药：{'可以使用' if can_poison else '不能使用'}。"
            f"毒药候选：{cand_text}。注意：每晚最多使用一瓶药，解药和毒药不能同一晚使用。"
            '只输出一个 JSON 对象：{"save": true或false, "poison": 座位号或null, "reason": "不超过15字的理由"}，不要多余文字。'
        )
        raw = self._chat(ctx, task, temperature=0.45, max_tokens=120)
        obj = parse_json(raw or "")
        if obj is not None:
            save = _bool(obj.get("save")) and can_save
            poison = _seat_or_none(obj.get("poison"), candidates) if can_poison else None
            if save and poison is not None:
                poison = None  # 每晚最多一瓶：优先保留解药
            if not can_poison:
                poison = None
            return {"save": save, "poison": poison, "reason": str(obj.get("reason") or "")[:30]}
        # 启发式
        save = bool(can_save and victim is not None and (victim == ctx["me"]["seat"] or ctx["round"] == 1))
        poison = None
        if can_poison and not save and ctx["round"] >= 2:
            summary = ctx.get("summary") or {}
            accused = [s for s in summary.get("wolf_accused") or [] if s in candidates]
            if accused:
                poison = accused[0]
        return {"save": save, "poison": poison, "reason": "启发式判断"}

    def choose_hunter(self, ctx, candidates: list[int]) -> dict:
        cand_text = "、".join(f"{s}号" for s in candidates) or "无"
        role_name = ctx["me"].get("role_name") or "猎人"
        task = (
            f"你是{role_name}，已经出局，可以选择开枪带走一名存活玩家（也可以不开枪）。候选：{cand_text}。"
            '只输出一个 JSON 对象：{"target": 座位号或null, "words": "开枪宣言，30字以内"}，不要多余文字。'
        )
        raw = self._chat(ctx, task, temperature=0.6, max_tokens=140)
        obj = parse_json(raw or "") or {}
        target = _seat_or_none(obj.get("target"), candidates)
        words = clean_speech(str(obj.get("words") or ""), 60)
        if target is None and obj.get("target") is None and "target" in obj:
            return {"target": None, "words": words or "我选择不开枪，好人加油。"}
        if target is None:
            summary = ctx.get("summary") or {}
            mentions = summary.get("mentions") or {}
            pool = candidates
            if pool:
                target = sorted(pool, key=lambda s: (-mentions.get(s, 0), s))[0]
        words = words or f"我是{role_name}，这一枪带走 {target} 号。"
        return {"target": target, "words": words}

    # ---------- 赛后评选：本局 VIP（玩得最好）+ 本局背锅侠（玩得最差） ----------
    def vote_vip(self, ctx, candidates: list[int]) -> dict:
        """赛后评选：一次 LLM 调用同时选出「本局 VIP」（玩得最好）与「本局背锅侠」（玩得最差）。
        两者必须是不同的玩家，且都不能是自己；输出不合法 / 无 LLM 时走启发式兜底。"""
        cand_text = "、".join(f"{s}号" for s in candidates) or "无"
        task = (
            "本局已经结束，现在进入赛后评选。请从除你自己以外的玩家里各选一位：\n"
            "1）「本局 VIP」：你认为这一局玩得最好的一位（综合推理、发言、带队、投票与技能使用，赢的一方不一定每个人都是最佳）；\n"
            "2）「本局背锅侠」：你认为这一局玩得最差的一位（例如关键投票投错、技能用错、发言带偏节奏、坑了队友等，输的一方不一定每个人都要背锅）。\n"
            f"候选：{cand_text}。VIP 和背锅侠必须是两位不同的玩家，且都不能是你自己（{ctx['me']['seat']}号）。\n"
            '只输出一个 JSON 对象：{"target": VIP的座位号, "reason": "VIP 理由，不超过20字", '
            '"scapegoat": 背锅侠的座位号, "scapegoat_reason": "背锅侠理由，不超过20字"}，不要多余文字。'
        )
        raw = self._chat(ctx, task, temperature=0.7, max_tokens=260)
        obj = parse_json(raw or "") or {}
        target = _seat_or_none(obj.get("target"), candidates)
        reason = clean_speech(str(obj.get("reason") or ""), 40)
        if target is None:
            target = self._fallback_vip(ctx, candidates)
            reason = reason or "这局发挥最出色。"
        scapegoat = _seat_or_none(obj.get("scapegoat"), candidates)
        if scapegoat is None or scapegoat == target:
            scapegoat = self._fallback_scapegoat(ctx, candidates, exclude=target)
        sc_reason = clean_speech(str(obj.get("scapegoat_reason") or ""), 40)
        return {"target": target, "reason": reason,
                "scapegoat": scapegoat, "scapegoat_reason": sc_reason or "这局发挥最差。"}

    def _fallback_vip(self, ctx, candidates: list[int]) -> int | None:
        pool = [s for s in candidates if s is not None]
        if not pool:
            return None
        side = ctx.get("vip_winner_side")
        meta = {x["seat"]: x for x in ctx.get("vip_roles_list") or []}
        winners = [s for s in pool if meta.get(s) and side
                   and meta[s].get("camp") == side and meta[s].get("alive")]
        return self.rng.choice(winners or pool)

    def _fallback_scapegoat(self, ctx, candidates: list[int], exclude: int | None = None) -> int | None:
        """背锅侠启发式兜底：优先从落败方里选，且不与 VIP 是同一人。"""
        pool = [s for s in candidates if s is not None and s != exclude]
        if not pool:
            return None
        side = ctx.get("vip_winner_side")
        meta = {x["seat"]: x for x in ctx.get("vip_roles_list") or []}
        losers = [s for s in pool if meta.get(s) and side and meta[s].get("camp") != side]
        return self.rng.choice(losers or pool)

    def _fallback_vote(self, ctx, candidates: list[int]) -> int | None:
        if not candidates:
            return None
        me = ctx["me"]
        role = me["role"]
        wolf_side = rules.is_wolf(role)
        mates = {m["seat"] for m in ctx.get("teammates") or []}
        summary = ctx.get("summary") or {}
        claims = summary.get("seer_claims") or []
        accused = summary.get("wolf_accused") or []
        mentions = summary.get("mentions") or {}
        if role == "seer":
            checks = ctx.get("seer_checks") or []
            for c in after(checks):
                if c.get("wolf") and c["target"] in candidates:
                    return c["target"]
        if wolf_side:
            targets = [s for s in candidates if s not in mates]
            if not targets:
                return None
            for c in claims:
                if c in targets:
                    return c
            return sorted(targets, key=lambda s: (-mentions.get(s, 0), s))[0]
        # 好人
        pool = [s for s in candidates if s not in mates]
        for a in accused:
            if a in pool:
                return a
        claims_good = [c for c in claims if c in pool]
        if len(claims_good) >= 2:
            return sorted(claims_good, key=lambda s: mentions.get(s, 0))[0]
        if pool:
            return sorted(pool, key=lambda s: (-mentions.get(s, 0), s))[0]
        return None


def after(checks: list[dict]) -> list[dict]:
    return list(reversed(checks))