# -*- coding: utf-8 -*-
"""ASR 转写文本的狼人杀术语校准（识别原文 → 术语纠错 → 返回前端确认）。

本地 Qwen3-ASR 对狼人杀术语常有同音/近音误识别（真实日志里的例子：
「预言家」→「冤家 / 姻缘家 / 争议元家」、「银水」→「饮水」、「验人」→「艳人 / 彦人」、
「前置位」→「前知未」、「归票」→「规票」、「保七号」→「宝七号」、「他验二号是狼人」→「他演二号狼人」）。

每段识别文本返回前端前过两层校准（永不影响识别结果可用）：
  1) 术语词典快路径（确定性、零延迟）：高置信同音误识字直接替换，LLM 不可用时兜底；
  2) LLM 语境纠错：按引擎链（默认本地 Qwen4 ~0.1s → DeepSeek 关思考 ~0.7s）依次尝试，
     总耗时受 timeout 约束；只允许修正同音错别字——改写/增删内容、改动座位号、
     长度异常的返回一律判无效并退回词典结果。

对外入口：AsrCalibrator.from_env().calibrate(text, ctx=...) → dict
"""
from __future__ import annotations

import difflib
import logging
import os
import re
import time

from engine.llm import LLMClient, get_engine

try:  # RealFaceXG venv 自带 pypinyin；缺失时跳过读音校验（不阻断功能）
    from pypinyin import lazy_pinyin as _lazy_pinyin
except Exception:  # noqa: BLE001
    _lazy_pinyin = None

LOG = logging.getLogger("engine.asr_fix")

# 默认引擎链：本地 Qwen4 快（~0.1 s）优先；不可用时回退 DeepSeek（关思考，~0.7 s）
DEFAULT_ENGINE_CHAIN = "qwen,deepseek"
DEFAULT_LLM_TIMEOUT = 4.0
MIN_LLM_CHARS = 3       # 太短的（「嗯。」「过。」）不值得调 LLM，只过词典
MAX_LLM_CHARS = 1200    # 超长文本（异常录音）跳过 LLM，只走词典

# ---------------------------------------------------------------------------
# 1) 术语词典（确定性快路径 / LLM 兜底）：只收高置信、无歧义的同音误识写法。
#    长词必须先于其子串替换（apply 时按长度倒序）。
# ---------------------------------------------------------------------------
TERM_FIXES: list[tuple[str, str]] = [
    # 预言家
    ("争议元家", "预言家"),
    ("争议冤家", "预言家"),
    ("姻缘家", "预言家"),
    ("冤家", "预言家"),
    # 银水 / 金水
    ("饮水", "银水"),
    ("银谁", "银水"),
    ("金谁", "金水"),
    # 验人
    ("艳人", "验人"),
    ("彦人", "验人"),
    ("燕人", "验人"),
    # 置位
    ("前知未", "前置位"),
    ("前知位", "前置位"),
    ("后知位", "后置位"),
    # 归票 / 悍跳 / 警徽流 / 倒钩 / 自爆
    ("规票", "归票"),
    ("焊跳", "悍跳"),
    ("汗跳", "悍跳"),
    ("捍跳", "悍跳"),
    ("警辉流", "警徽流"),
    ("警徽留", "警徽流"),
    ("倒勾", "倒钩"),
    ("自抱", "自爆"),
]

# 常用狼人杀术语表（给 LLM 提示词用；也是前端/文档里的统一写法）
WEREWOLF_TERMS = (
    "预言家、女巫、猎人、守卫、白痴、狼王、平民、狼人；金水、银水、查杀、验人、悍跳、对跳、"
    "警长、警徽流、上警、退水、归票、分票、冲票、弃票、站边、倒钩、自爆、自刀、刀口、遗言、"
    "平安夜、前置位、后置位、划水、抗推"
)

SYSTEM_PROMPT = f"""你是狼人杀语音识别（ASR）文本的同音字纠错器。输入是一位玩家发言的语音转写，常有同音/近音错字，尤其是狼人杀术语。
规则：
1. 只把读音相同或相近的字词改成正确写法。除此之外，原文的每个字（包括人名、口头禅、语气词、重复、原有标点）都原样保留：不润色、不删减、不调整语序、不合并重复。
2. 常见同音误识别（按语境改）：「冤家 / 姻缘家 / 争议元家」→「预言家」；「饮水」→「银水」；「艳人 / 彦人」→「验人」；「前知未 / 前知位」→「前置位」；「规票」→「归票」；「宝七号」→「保七号」；「演二号」→「验二号」；「读」→「毒」；「焊跳 / 汗跳」→「悍跳」；「警辉流」→「警徽流」；「倒勾」→「倒钩」；「自抱」→「自爆」。
3. 反例（这些都不许做）：读音不相近的词不要改，例如「冤枉出局」不能改成「预言家出局」；人名「阿凯」不能删；「下一把」不能改成「下一轮」。
4. 座位号（如「七号」「7号」）保持原样，不改号码、不改数字写法。
5. 没有需要纠正的地方就原样输出；只输出纠正后的整段文本，不要解释、不要加引号或任何前缀。
6. 对局信息只用来判断同音词该写成哪个术语（如 9 人局没有守卫），不能据此推测身份去改写原文。
常用术语：{WEREWOLF_TERMS}。"""

_LABEL_RE = re.compile(
    r"^(?:纠正后的?(?:文本|结果|内容)?|校准后的?(?:文本|结果|内容)?|修正后的?(?:文本|结果|内容)?|"
    r"答案|输出|结果|原文|纠正|校准)[:：]\s*")
_QUOTE_PAIRS = (("“", "”"), ('"', '"'), ("「", "」"), ("『", "』"), ("‘", "’"))
_SEAT_RE = re.compile(r"(?:\d{1,2}|[零〇一二两三四五六七八九十]{1,3})\s*号")
_EXPLAIN_PREFIX = ("纠正后", "校准后", "修正后", "注：", "注:", "说明：", "说明:", "解释：", "解释:")


def quick_fix(text: str) -> tuple[str, list[dict]]:
    """术语词典快路径：返回 (纠正后文本, 命中列表)。按词长倒序替换，避免长词被短词拆坏。"""
    out = str(text or "")
    hits: list[dict] = []
    for wrong, right in sorted(TERM_FIXES, key=lambda x: -len(x[0])):
        if wrong in out:
            out = out.replace(wrong, right)
            hits.append({"from": wrong, "to": right})
    return out, hits


def _seat_tokens(text: str) -> list[str]:
    return sorted(m.replace(" ", "") for m in _SEAT_RE.findall(text or ""))


def compute_fixes(raw: str, text: str, limit: int = 6) -> list[dict]:
    """逐字 diff 出 raw → text 的改动片段（前后各扩一个相同字，读起来更像「饮水→银水」）。"""
    if raw == text:
        return []
    sm = difflib.SequenceMatcher(a=raw, b=text, autojunk=False)
    spans: list[list[int]] = []
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            continue
        if not raw[i1:i2].strip() and not text[j1:j2].strip():
            continue
        spans.append([i1, i2, j1, j2])
    if not spans:
        return []
    # 每个改动片段向两侧各扩一个未改动字符，让「饮→银」显示为「饮水→银水」
    merged: list[list[int]] = []
    for i1, i2, j1, j2 in spans:
        e_i1, e_i2, e_j1, e_j2 = i1, i2, j1, j2
        if e_i1 > 0 and e_j1 > 0 and raw[e_i1 - 1] == text[e_j1 - 1]:
            e_i1 -= 1
            e_j1 -= 1
        if e_i2 < len(raw) and e_j2 < len(text) and raw[e_i2] == text[e_j2]:
            e_i2 += 1
            e_j2 += 1
        if merged and e_i1 <= merged[-1][1] and e_j1 <= merged[-1][3]:
            merged[-1][1] = max(merged[-1][1], e_i2)
            merged[-1][3] = max(merged[-1][3], e_j2)
        else:
            merged.append([e_i1, e_i2, e_j1, e_j2])
    fixes: list[dict] = []
    for i1, i2, j1, j2 in merged[:limit]:
        fixes.append({"from": raw[i1:i2], "to": text[j1:j2]})
    return fixes


def _validate_llm_output(src: str, out: str) -> str | None:
    """校验 LLM 返回：清洗包裹后仍须体量相当、座位号原样、无解释性文字；不合格返回 None。"""
    if not isinstance(out, str):
        return None
    t = out.strip()
    if not t:
        return None
    if t.startswith("```"):
        t = re.sub(r"^```[A-Za-z0-9_-]*\s*|\s*```$", "", t).strip()
    t = re.sub(r"\s*\n+\s*", "", t)   # 偶发把一句话折成多行
    t = _LABEL_RE.sub("", t).strip()
    for a, b in _QUOTE_PAIRS:
        if (len(t) >= 2 and t.startswith(a) and t.endswith(b)
                and not (src.startswith(a) and src.endswith(b))):
            t = t[1:-1].strip()
            break
    if not t or t.startswith(_EXPLAIN_PREFIX):
        return None
    # 体量护栏：纠错不该让文本长度大幅变化（防改写/摘要/续写）
    if len(t) < len(src) * 0.6 or len(t) > len(src) * 1.5 + 8:
        return None
    # 座位号护栏：「N号」「七号」等必须原样保留（防止改号码 / 改数字写法）
    if _seat_tokens(t) != _seat_tokens(src):
        return None
    return t


# ---------------------------------------------------------------------------
# 读音校验（第二道护栏）：LLM 偶尔会「顺手改写」——把「冤枉出局」改成「预言家出局」、
# 删掉人名「阿凯」、把「下一把」改成「下一轮」。这里逐片段审核 LLM 的改动：
# 只有读音相近的替换、相邻重复字/标点的归并才放行，其余片段退回原文。
# （服务器 venv 里有 pypinyin；缺失时跳过读音校验，只保留上面的体量/座位号护栏。）
# ---------------------------------------------------------------------------
def _pinyin_key(text: str) -> str:
    if _lazy_pinyin is None:
        return ""
    return "".join(ch for syl in _lazy_pinyin(text or "") for ch in str(syl).lower() if "a" <= ch <= "z")


def _levenshtein(a: str, b: str) -> int:
    if a == b:
        return 0
    if not a or not b:
        return len(a) or len(b)
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i] + [0] * len(b)
        for j, cb in enumerate(b, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb))
        prev = cur
    return prev[-1]


def _phonetic_similar(a: str, b: str, threshold: float = 0.5) -> bool:
    """a→b 的整段拼音编辑相似度是否 ≥ threshold；无 pypinyin 时不做限制。"""
    if a == b or _lazy_pinyin is None:
        return True
    pa, pb = _pinyin_key(a), _pinyin_key(b)
    if not pa and not pb:
        return True   # 纯标点/符号差异
    if not pa or not pb:
        return False
    if pa == pb:
        return True
    return 1.0 - _levenshtein(pa, pb) / max(len(pa), len(pb)) >= threshold


_PUNCT_RE = re.compile(r"[\s，。！？、；：,.!?;:“”\"'‘’（）()《》〈〉【】\[\]…—\-~·]")


def _is_punct_only(s: str) -> bool:
    return not _PUNCT_RE.sub("", s or "")


def _is_dup_removal(src: str, i1: int, i2: int) -> bool:
    """删除片段是否只是标点或相邻重复字（如「暂暂时」→「暂时」）。"""
    a = src[i1:i2]
    if _is_punct_only(a):
        return True
    if len(set(a)) == 1:
        prev_ch = src[i1 - 1] if i1 > 0 else ""
        next_ch = src[i2] if i2 < len(src) else ""
        if a[0] == prev_ch or a[0] == next_ch:
            return True
    return False


def filter_llm_edits(src: str, out: str) -> tuple[str, list[str]]:
    """逐片段审核 LLM 改动：只放行「读音相近的替换」「重复字/标点归并」，其余片段退回原文 src。
    返回 (过滤后的文本, 被退回的片段列表)。"""
    sm = difflib.SequenceMatcher(a=src, b=out, autojunk=False)
    parts: list[str] = []
    rejected: list[str] = []
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        a, b = src[i1:i2], out[j1:j2]
        if tag == "equal":
            parts.append(b)
        elif tag == "replace" and _phonetic_similar(a, b):
            parts.append(b)
        elif tag == "delete" and _is_dup_removal(src, i1, i2):
            continue
        else:
            rejected.append(f"{a}→{b}")
            parts.append(a)
    return "".join(parts), rejected


def build_messages(text: str, ctx: str | None = None) -> list[dict]:
    """构造校准对话：system 固定（可被本地 LLM 前缀缓存命中），user 带可选对局上下文。"""
    lines: list[str] = []
    if ctx:
        lines.append(f"对局信息（仅用于判断同音词写法，不要据此补充或改写原文）：{ctx}")
    lines.append("ASR 原文：")
    lines.append(text)
    return [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": "\n".join(lines)},
    ]


def context_from_game(game) -> str:
    """从对局取一段中性上下文（板子 / 阶段 / 存活座位），只帮 LLM 消歧，不透露任何身份。"""
    try:
        v = game.view()
    except Exception:  # noqa: BLE001
        return ""
    parts: list[str] = []
    name = str(((v.get("board_info") or {}).get("name")) or "").replace(" ", "")
    if name:
        parts.append(name)
    if v.get("phase_label"):
        parts.append(str(v["phase_label"]))
    alive = v.get("alive_seats") or []
    if alive:
        parts.append("存活：" + "、".join(f"{x}号" for x in alive))
    return " · ".join(parts)


def build_clients(chain: str | None = None) -> list[tuple[str, LLMClient]]:
    """按引擎链构造校准客户端；开思考的引擎（DeepSeek）统一关掉 thinking——纠错不需要长思考。"""
    raw_chain = os.environ.get("WEREWOLF_ASR_CALIBRATE_ENGINES") if chain is None else chain
    raw_chain = raw_chain if raw_chain not in (None, "") else DEFAULT_ENGINE_CHAIN
    out: list[tuple[str, LLMClient]] = []
    for eid in [x.strip() for x in str(raw_chain).split(",") if x.strip()]:
        if eid == "dict":
            continue   # 显式只要词典快路径
        try:
            client = LLMClient.for_engine(eid)
        except Exception as exc:  # noqa: BLE001
            LOG.warning("ASR 校准引擎 %s 不可用：%s", eid, exc)
            continue
        spec = get_engine(eid) or {}
        if spec.get("thinking"):
            client = client.with_effort("none")
        out.append((eid, client))
    return out


class AsrCalibrator:
    """ASR 文本校准器：词典快路径 + LLM 语境纠错（带超时 / 校验 / 回退），永不抛异常。"""

    def __init__(self, clients: list[tuple[str, LLMClient]] | None = None, enabled: bool = True,
                 timeout: float = DEFAULT_LLM_TIMEOUT):
        self.clients: list[tuple[str, LLMClient]] = list(clients or [])
        self.enabled = bool(enabled)
        self.timeout = float(timeout)
        self.stats = {"calls": 0, "llm_hits": 0, "dict_hits": 0, "unchanged": 0, "llm_failures": 0}

    @classmethod
    def from_env(cls, with_llm: bool = True) -> "AsrCalibrator":
        enabled = os.environ.get("WEREWOLF_ASR_CALIBRATE", "1").strip() != "0"
        try:
            timeout = float(os.environ.get("WEREWOLF_ASR_CALIBRATE_TIMEOUT") or DEFAULT_LLM_TIMEOUT)
        except ValueError:
            timeout = DEFAULT_LLM_TIMEOUT
        clients = build_clients() if (enabled and with_llm) else []
        return cls(clients=clients, enabled=enabled, timeout=timeout)

    def status(self) -> dict:
        return {"enabled": self.enabled, "engines": [e for e, _ in self.clients],
                "timeout_s": self.timeout, **self.stats}

    def calibrate(self, text: str, ctx: str | None = None) -> dict:
        started = time.time()
        raw = str(text or "").strip()
        result = {"raw": raw, "text": raw, "changed": False, "source": "none", "engine": None,
                  "fixes": [], "elapsed_ms": 0, "error": None}
        if not raw or not self.enabled:
            return result
        self.stats["calls"] += 1
        fixed, _hits = quick_fix(raw)
        result.update(text=fixed, changed=fixed != raw, source="dict" if fixed != raw else "none")
        decisions: list[str] = []
        if len(fixed) >= MIN_LLM_CHARS and len(fixed) <= MAX_LLM_CHARS and self.clients:
            messages = build_messages(fixed, ctx)
            max_tokens = min(1024, max(160, int(len(fixed) * 1.8) + 48))
            deadline = time.time() + self.timeout
            for eid, client in self.clients:
                remaining = deadline - time.time()
                if remaining < 0.25:
                    decisions.append(f"{eid}:timeout")
                    break
                try:
                    c = client
                    if remaining < float(getattr(client, "timeout", remaining) or remaining):
                        c = client.with_timeout(remaining)
                    out = c.complete(messages, temperature=0.0, max_tokens=max_tokens)
                    cleaned = _validate_llm_output(fixed, out)
                    if cleaned is None:
                        decisions.append(f"{eid}:invalid")
                        LOG.warning("[asr-fix] %s 返回未通过校验，丢弃：%r", eid, (out or "")[:120])
                        continue
                    cleaned, rejected = filter_llm_edits(fixed, cleaned)
                    if rejected:
                        LOG.info("[asr-fix] %s 的改动片段读音不相近，已退回原文：%s", eid, rejected)
                    result.update(text=cleaned, changed=cleaned != raw, source="llm", engine=eid)
                    break
                except Exception as exc:  # noqa: BLE001
                    decisions.append(f"{eid}:{type(exc).__name__}")
                    LOG.warning("[asr-fix] %s 校准失败：%s", eid, exc)
        result["fixes"] = compute_fixes(raw, result["text"])
        result["elapsed_ms"] = int((time.time() - started) * 1000)
        if decisions:
            result["error"] = "; ".join(decisions)
            self.stats["llm_failures"] += 1
        if not result["changed"]:
            self.stats["unchanged"] += 1
        elif result["source"] == "llm":
            self.stats["llm_hits"] += 1
        else:
            self.stats["dict_hits"] += 1
        if result["changed"]:
            LOG.info("[asr-fix] %s %sms 校准 %d 处 %s | %s → %s",
                     result["source"] + (f":{result['engine']}" if result["engine"] else ""),
                     result["elapsed_ms"], len(result["fixes"]),
                     result["fixes"], raw[:80], result["text"][:80])
        return result