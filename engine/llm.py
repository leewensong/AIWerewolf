# -*- coding: utf-8 -*-
"""LLM 客户端与引擎注册表：OpenAI 兼容接口（FleetHarness 网关：Qwen4 本地 / DeepSeek 云端）。

默认引擎：DeepSeek 1214（deepseek-v4.1-flash:1214-cloud），开启 thinking、思考强度 high（高，默认）。
注意：开启思考后 reasoning 与正文共用 max_tokens 预算，必须在正文预算上追加思考预算，
否则思考会把 token 吃光导致正文为空（finish_reason=length）。
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
import urllib.error
import urllib.request

LOG = logging.getLogger("engine.llm")

# 统一模型网关：FleetHarness（同一台电脑只跑一个服务，默认 http://127.0.0.1:8795）。
# Qwen4 与 DeepSeek 两个引擎的 /v1/chat/completions 都走 FleetHarness，由它转发到 Ollama
# 并做会话/并发/显存统一调度；需要直连时可用 WEREWOLF_FLEET_URL / WEREWOLF_LLM_URL /
# WEREWOLF_DEEPSEEK_URL 覆盖。
FLEET_URL = (os.environ.get("WEREWOLF_FLEET_URL") or os.environ.get("FLEET_HARNESS_URL")
             or "http://127.0.0.1:8795").rstrip("/")


def fleet_v1_url() -> str:
    """FleetHarness OpenAI 兼容网关地址（/v1）。"""
    base = (os.environ.get("WEREWOLF_FLEET_URL") or os.environ.get("FLEET_HARNESS_URL")
            or "http://127.0.0.1:8795").rstrip("/")
    return base + "/v1"


DEFAULT_BASE_URL = fleet_v1_url()
DEFAULT_MODEL = "qwen4:35b-a3b"
DEEPSEEK_BASE_URL = fleet_v1_url()
DEEPSEEK_MODEL = "deepseek-v4.1-flash:1214-cloud"
DEFAULT_ENGINE = "deepseek"

# 各思考强度需要额外追加的 token 预算（reasoning + 正文共用 max_tokens）
THINKING_EXTRA_TOKENS = {"low": 768, "medium": 1536, "high": 2560, "max": 3584}
THINKING_RETRY_EXTRA = 2048

# 思考强度档位（开 thinking 的引擎可选；缺省 high「高」）
THINKING_LEVELS = [
    {"id": "max", "name": "最大", "desc": "思考最深入 · 最慢"},
    {"id": "high", "name": "高", "desc": "默认 · 较深入"},
    {"id": "medium", "name": "中", "desc": "均衡"},
    {"id": "low", "name": "低", "desc": "最快 · 思考最短"},
]
THINKING_IDS = [x["id"] for x in THINKING_LEVELS]
DEFAULT_THINKING = "high"

# 思考耗尽 token 预算（正文为空、finish_reason=length）后的降档重试：原档位 → 重试档位。
# 不降档、只追加预算硬重试，往往再烧 20–30 s 仍为空，最后只能退回启发式（合计白等 ~50 s）；
# 降一档后思考更短，通常 3–6 s 就能出正文。
THINKING_DOWNGRADE = {"max": "medium", "high": "medium", "medium": "low", "low": "low"}

_UNSET = object()

# 云端引擎（DeepSeek 1214）偶发 502/503/504 或超时：连续失败会熔断一段时间，
# 期间直接走本地兜底引擎（Qwen4），避免每步都白等 10s×2 再退化成无个人设的启发式模板。
_DOWN_LOCK = threading.Lock()
_DOWN: dict[str, dict] = {}


def _cooldown() -> float:
    try:
        return max(0.0, float(os.environ.get("WEREWOLF_LLM_COOLDOWN") or 45.0))
    except (TypeError, ValueError):
        return 45.0


def engine_down_state(engine_id: str) -> dict | None:
    """引擎是否在熔断期内；过期自动清除，返回 {reason, since, until, cooldown} 或 None。"""
    now = time.time()
    with _DOWN_LOCK:
        st = _DOWN.get(engine_id)
        if not st:
            return None
        if now >= st["until"]:
            _DOWN.pop(engine_id, None)
            return None
        return dict(st)


def mark_engine_down(engine_id: str, reason: str, cooldown: float | None = None) -> dict:
    ttl = _cooldown() if cooldown is None else max(0.0, float(cooldown))
    now = time.time()
    st = {"reason": str(reason)[:200], "since": now, "until": now + ttl, "cooldown": ttl}
    with _DOWN_LOCK:
        _DOWN[engine_id] = st
    return dict(st)


def clear_engine_down(engine_id: str) -> None:
    with _DOWN_LOCK:
        _DOWN.pop(engine_id, None)


def reset_runtime_state() -> None:
    """清空熔断状态（测试用）。"""
    with _DOWN_LOCK:
        _DOWN.clear()


def runtime_status() -> dict:
    """运行时降级 / 熔断快照（供 /api/health 与排查用）。"""
    now = time.time()
    with _DOWN_LOCK:
        for k in [k for k, v in _DOWN.items() if now >= v["until"]]:
            _DOWN.pop(k, None)
        engines = {k: {"reason": v["reason"], "since": round(v["since"], 3),
                       "until": round(v["until"], 3), "remain_s": round(max(0.0, v["until"] - now), 1)}
                   for k, v in _DOWN.items()}
    return {"degraded": bool(engines), "engines": engines}


class LLMError(RuntimeError):
    def __init__(self, message: str, transient: bool = False):
        super().__init__(message)
        self.transient = bool(transient)


def _deepseek_reasoning() -> str | None:
    raw = os.environ.get("WEREWOLF_DEEPSEEK_REASONING")
    if raw is None:
        return "high"  # 缺省：开 thinking，思考强度「高」（可在大厅改档，或用环境变量全局覆盖）
    return raw.strip() or None


def engine_specs() -> list[dict]:
    """可用 AI 引擎列表（环境变量可覆盖地址/模型/思考强度/超时）。"""
    return [
        {
            "id": "qwen",
            "name": "Qwen4 本地",
            "short": "Qwen4",
            "model": os.environ.get("WEREWOLF_LLM_MODEL") or DEFAULT_MODEL,
            "base_url": os.environ.get("WEREWOLF_LLM_URL") or fleet_v1_url(),
            "desc": "FleetHarness · 本机 Qwen4（Ollama）· 离线稳定",
            "reasoning_effort": None,
            "thinking": False,
            "timeout": float(os.environ.get("WEREWOLF_LLM_TIMEOUT") or 40.0),
            "api_key": os.environ.get("WEREWOLF_LLM_KEY") or None,
        },
        {
            "id": "deepseek",
            "name": "DeepSeek 1214",
            "short": "DeepSeek",
            "model": os.environ.get("WEREWOLF_DEEPSEEK_MODEL") or DEEPSEEK_MODEL,
            "base_url": os.environ.get("WEREWOLF_DEEPSEEK_URL") or fleet_v1_url(),
            "desc": "FleetHarness 网关 · DeepSeek-V4.1 Flash 1214 · 思考强度 High（默认）",
            # 默认开启 thinking，思考强度 high（可在大厅改档；WEREWOLF_DEEPSEEK_REASONING 可全局覆盖，none 关闭）
            "reasoning_effort": _deepseek_reasoning(),
            "thinking": True,
            "timeout": float(os.environ.get("WEREWOLF_DEEPSEEK_TIMEOUT") or 90.0),
            "api_key": os.environ.get("WEREWOLF_DEEPSEEK_KEY") or os.environ.get("DEEPSEEK_API_KEY") or None,
        },
    ]


def get_engine(engine_id: str | None) -> dict | None:
    for spec in engine_specs():
        if spec["id"] == engine_id:
            return spec
    return None


class LLMClient:
    def __init__(self, base_url: str | None = None, model: str | None = None,
                 timeout: float = 40.0, engine_id: str = DEFAULT_ENGINE,
                 reasoning_effort: str | None = None, api_key: str | None = None,
                 fallbacks: list["LLMClient"] | None = None):
        self.engine_id = engine_id
        self.base_url = (base_url or os.environ.get("WEREWOLF_LLM_URL") or fleet_v1_url()).rstrip("/")
        self.model = model or os.environ.get("WEREWOLF_LLM_MODEL") or DEFAULT_MODEL
        self.timeout = timeout
        self.reasoning_effort = reasoning_effort
        self.api_key = api_key
        # 主引擎请求失败（5xx / 超时 / 空返回）时按顺序尝试的兜底引擎，保留人设与上下文
        self.fallbacks: list[LLMClient] = list(fallbacks or [])

    @classmethod
    def for_engine(cls, engine_id: str, timeout: float | None = None) -> "LLMClient":
        spec = get_engine(engine_id or DEFAULT_ENGINE)
        if spec is None:
            raise ValueError(f"未知 AI 引擎: {engine_id}")
        return cls(base_url=spec["base_url"], model=spec["model"],
                   timeout=timeout or float(spec.get("timeout") or 40.0),
                   engine_id=spec["id"], reasoning_effort=spec.get("reasoning_effort"),
                   api_key=spec.get("api_key"))

    def with_effort(self, effort: str | None) -> "LLMClient":
        """克隆一个只改思考强度、其余配置相同的客户端（对局级思考档位选择用）。"""
        return LLMClient(base_url=self.base_url, model=self.model, timeout=self.timeout,
                         engine_id=self.engine_id, reasoning_effort=effort, api_key=self.api_key,
                         fallbacks=self.fallbacks)

    def with_timeout(self, timeout: float) -> "LLMClient":
        """克隆一个只改超时、其余配置相同的客户端（ASR 校准按剩余预算收紧超时用）。"""
        return LLMClient(base_url=self.base_url, model=self.model, timeout=float(timeout),
                         engine_id=self.engine_id, reasoning_effort=self.reasoning_effort,
                         api_key=self.api_key, fallbacks=self.fallbacks)

    def with_fallback(self, *clients: "LLMClient") -> "LLMClient":
        """返回附带兜底引擎链的克隆（主引擎失败 / 熔断时依次尝试；去重且不包含自身引擎）。"""
        fb: list[LLMClient] = []
        for c in list(self.fallbacks) + list(clients):
            if c is None or c.engine_id == self.engine_id:
                continue
            if any(x.engine_id == c.engine_id for x in fb):
                continue
            fb.append(c)
        return LLMClient(base_url=self.base_url, model=self.model, timeout=self.timeout,
                         engine_id=self.engine_id, reasoning_effort=self.reasoning_effort,
                         api_key=self.api_key, fallbacks=fb)

    def _thinking_on(self, effort=_UNSET) -> bool:
        e = self.reasoning_effort if effort is _UNSET else effort
        effort = str(e or "").strip().lower()
        return bool(effort) and effort != "none"

    def _payload(self, messages: list[dict], temperature: float, max_tokens: int,
                 effort=_UNSET) -> dict:
        e = self.reasoning_effort if effort is _UNSET else effort
        budget = int(max_tokens)
        if self._thinking_on(e):
            budget += THINKING_EXTRA_TOKENS.get(str(e).strip().lower(), 2048)
        payload = {
            "model": self.model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": budget,
            "stream": False,
        }
        if e:
            payload["reasoning_effort"] = e
        return payload

    def _headers(self) -> dict:
        # X-FH-App 让 FleetHarness 的会话/资源用量按应用归因（直连 Ollama 时会被忽略）
        headers = {"Content-Type": "application/json", "X-FH-App": "werewolf"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        return headers

    def complete(self, messages: list[dict], temperature: float = 0.8,
                 max_tokens: int = 300) -> str:
        """主引擎调用；失败时若配置了兜底引擎则自动切换（瞬时故障会熔断主引擎一段时间）。"""
        down = engine_down_state(self.engine_id)
        if down and self.fallbacks:
            LOG.warning("[llm] %s 熔断中（还剩 %.0fs，原因：%s）→ 直接走兜底引擎 %s",
                        self.engine_id, max(0.0, down["until"] - time.time()), down["reason"],
                        self.fallbacks[0].engine_id)
            return self._complete_fallbacks(messages, temperature, max_tokens, down["reason"])
        try:
            out = self._complete_self(messages, temperature, max_tokens)
            clear_engine_down(self.engine_id)
            return out
        except LLMError as exc:
            if not self.fallbacks:
                raise
            reason = str(exc)
            if getattr(exc, "transient", False):
                st = mark_engine_down(self.engine_id, reason, _cooldown())
                LOG.warning("[llm] %s 失败（%s）→ 熔断 %.0fs，切换兜底引擎 %s",
                            self.engine_id, exc, st["cooldown"], self.fallbacks[0].engine_id)
            else:
                LOG.warning("[llm] %s 返回异常（%s）→ 切换兜底引擎 %s",
                            self.engine_id, exc, self.fallbacks[0].engine_id)
            return self._complete_fallbacks(messages, temperature, max_tokens, reason)

    def _complete_fallbacks(self, messages: list[dict], temperature: float, max_tokens: int,
                            primary_reason: str) -> str:
        errs: list[str] = []
        for fb in self.fallbacks:
            try:
                out = fb.complete(messages, temperature=temperature, max_tokens=max_tokens)
                LOG.info("[llm] 兜底成功：%s → %s（主因：%s）", self.engine_id, fb.engine_id, primary_reason[:120])
                return out
            except LLMError as exc:
                errs.append(f"{fb.engine_id}: {exc}")
        raise LLMError(f"主引擎 {self.engine_id} 失败（{primary_reason}）；兜底引擎均失败：{'；'.join(errs)}")

    def _complete_self(self, messages: list[dict], temperature: float, max_tokens: int) -> str:
        base = int(max_tokens)
        effort = self.reasoning_effort
        extra_base = 0
        last_err: LLMError | None = None
        for attempt in range(2):
            payload = self._payload(messages, temperature, base + extra_base, effort)
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            req = urllib.request.Request(self.base_url + "/chat/completions", data=body, headers=self._headers())
            started = time.time()
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                elapsed = time.time() - started
                choice = data["choices"][0]
                content = choice["message"].get("content")
                finish = choice.get("finish_reason")
                usage = data.get("usage") or {}
                if isinstance(content, str) and content.strip():
                    LOG.info("[llm] %s effort=%s %.1fs finish=%s tokens=%s 正文%d字",
                             self.engine_id, effort or "-", elapsed, finish,
                             usage.get("completion_tokens"), len(content.strip()))
                    return content.strip()
                last_err = LLMError("模型返回为空" + ("（思考耗尽 token 预算）" if finish == "length" else ""))
                # 开启思考时思考可能吃光预算 → 降一档思考强度重试一次（预算按新档位重算）
                if attempt == 0 and finish == "length" and self._thinking_on(effort):
                    cur = str(effort or "").strip().lower()
                    nxt = THINKING_DOWNGRADE.get(cur, cur)
                    extra_base = 0 if nxt != cur else THINKING_RETRY_EXTRA
                    LOG.warning("[llm] %s effort=%s %.1fs finish=length tokens=%s 正文为空 → 降档重试 effort=%s（%d→%d token）",
                                self.engine_id, effort, elapsed, usage.get("completion_tokens"),
                                nxt, payload["max_tokens"],
                                base + extra_base + THINKING_EXTRA_TOKENS.get(nxt, 2048))
                    effort = nxt
                    continue
                raise last_err
            except LLMError:
                raise
            except urllib.error.HTTPError as exc:
                elapsed = time.time() - started
                # 云端偶发 502/503/504（Bad Gateway 等瞬时错误）：无兜底引擎时短暂等待后重试一次；
                # 有兜底引擎时直接交给兜底（省掉 10s 空等，并熔断主引擎避免连续失败）。
                if exc.code in (502, 503, 504) and attempt == 0 and not self.fallbacks:
                    LOG.warning("[llm] %s effort=%s %.1fs HTTP %s → 1.2s 后重试", self.engine_id, effort, elapsed, exc.code)
                    last_err = LLMError(f"LLM 请求失败: {exc}", transient=True)
                    time.sleep(1.2)
                    continue
                raise LLMError(f"LLM 请求失败: {exc}",
                               transient=exc.code in (429, 500, 502, 503, 504)) from exc
            except Exception as exc:  # noqa: BLE001
                transient = isinstance(exc, (urllib.error.URLError, TimeoutError, ConnectionError, OSError))
                raise LLMError(f"LLM 请求失败: {exc}", transient=transient) from exc
        raise last_err or LLMError("模型返回为空")

    def health(self, timeout: float = 2.5) -> dict:
        started = time.time()
        try:
            req = urllib.request.Request(self.base_url + "/models", headers=self._headers())
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            ids = [m.get("id") for m in data.get("data", []) if isinstance(m, dict)]
            return {"ok": True, "model": self.model, "has_model": self.model in ids, "models": ids,
                    "latency_ms": round((time.time() - started) * 1000)}
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": str(exc), "model": self.model}