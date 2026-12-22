# -*- coding: utf-8 -*-
"""LLM 客户端与引擎注册表：OpenAI 兼容接口（Splash 本地 Qwen4 / Ollama 云端 DeepSeek）。

默认引擎：DeepSeek 1214（deepseek-v4.1-flash:1214-cloud），开启 thinking、思考强度 max。
注意：开启思考后 reasoning 与正文共用 max_tokens 预算，必须在正文预算上追加思考预算，
否则思考会把 token 吃光导致正文为空（finish_reason=length）。
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request

DEFAULT_BASE_URL = "http://127.0.0.1:8010/v1"
DEFAULT_MODEL = "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M"
DEEPSEEK_BASE_URL = "http://127.0.0.1:11434/v1"
DEEPSEEK_MODEL = "deepseek-v4.1-flash:1214-cloud"
DEFAULT_ENGINE = "deepseek"

# 各思考强度需要额外追加的 token 预算（reasoning + 正文共用 max_tokens）
THINKING_EXTRA_TOKENS = {"low": 768, "medium": 1536, "high": 2560, "max": 3584}
THINKING_RETRY_EXTRA = 2048


class LLMError(RuntimeError):
    pass


def _deepseek_reasoning() -> str | None:
    raw = os.environ.get("WEREWOLF_DEEPSEEK_REASONING")
    if raw is None:
        return "max"  # 缺省：开 thinking，思考强度最高
    return raw.strip() or None


def engine_specs() -> list[dict]:
    """可用 AI 引擎列表（环境变量可覆盖地址/模型/思考强度/超时）。"""
    return [
        {
            "id": "qwen",
            "name": "Qwen4 本地",
            "short": "Qwen4",
            "model": os.environ.get("WEREWOLF_LLM_MODEL") or DEFAULT_MODEL,
            "base_url": os.environ.get("WEREWOLF_LLM_URL") or DEFAULT_BASE_URL,
            "desc": "本机 Splash 推理 · 离线稳定",
            "reasoning_effort": None,
            "timeout": float(os.environ.get("WEREWOLF_LLM_TIMEOUT") or 40.0),
            "api_key": os.environ.get("WEREWOLF_LLM_KEY") or None,
        },
        {
            "id": "deepseek",
            "name": "DeepSeek 1214",
            "short": "DeepSeek",
            "model": os.environ.get("WEREWOLF_DEEPSEEK_MODEL") or DEEPSEEK_MODEL,
            "base_url": os.environ.get("WEREWOLF_DEEPSEEK_URL") or DEEPSEEK_BASE_URL,
            "desc": "DeepSeek-V4.1 Flash 1214 · 思考强度 Max · Ollama 云端",
            # 默认开启 thinking，思考强度 max（WEREWOLF_DEEPSEEK_REASONING=none 可关闭）
            "reasoning_effort": _deepseek_reasoning(),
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
                 reasoning_effort: str | None = None, api_key: str | None = None):
        self.engine_id = engine_id
        self.base_url = (base_url or os.environ.get("WEREWOLF_LLM_URL") or DEFAULT_BASE_URL).rstrip("/")
        self.model = model or os.environ.get("WEREWOLF_LLM_MODEL") or DEFAULT_MODEL
        self.timeout = timeout
        self.reasoning_effort = reasoning_effort
        self.api_key = api_key

    @classmethod
    def for_engine(cls, engine_id: str, timeout: float | None = None) -> "LLMClient":
        spec = get_engine(engine_id or DEFAULT_ENGINE)
        if spec is None:
            raise ValueError(f"未知 AI 引擎: {engine_id}")
        return cls(base_url=spec["base_url"], model=spec["model"],
                   timeout=timeout or float(spec.get("timeout") or 40.0),
                   engine_id=spec["id"], reasoning_effort=spec.get("reasoning_effort"),
                   api_key=spec.get("api_key"))

    def _thinking_on(self) -> bool:
        effort = str(self.reasoning_effort or "").strip().lower()
        return bool(effort) and effort != "none"

    def _payload(self, messages: list[dict], temperature: float, max_tokens: int) -> dict:
        budget = int(max_tokens)
        if self._thinking_on():
            effort = str(self.reasoning_effort).strip().lower()
            budget += THINKING_EXTRA_TOKENS.get(effort, 2048)
        payload = {
            "model": self.model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": budget,
            "stream": False,
        }
        if self.reasoning_effort:
            payload["reasoning_effort"] = self.reasoning_effort
        return payload

    def _headers(self) -> dict:
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        return headers

    def complete(self, messages: list[dict], temperature: float = 0.8,
                 max_tokens: int = 300) -> str:
        budget = max_tokens
        last_err: LLMError | None = None
        for attempt in range(2):
            body = json.dumps(self._payload(messages, temperature, budget), ensure_ascii=False).encode("utf-8")
            req = urllib.request.Request(self.base_url + "/chat/completions", data=body, headers=self._headers())
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                choice = data["choices"][0]
                content = choice["message"].get("content")
                if isinstance(content, str) and content.strip():
                    return content.strip()
                finish = choice.get("finish_reason")
                last_err = LLMError("模型返回为空" + ("（思考耗尽 token 预算）" if finish == "length" else ""))
                # 开启思考时思考可能吃光预算 → 追加预算重试一次
                if attempt == 0 and finish == "length" and self._thinking_on():
                    budget += THINKING_RETRY_EXTRA
                    continue
                raise last_err
            except LLMError:
                raise
            except urllib.error.HTTPError as exc:
                # 云端偶发 502/503/504（Bad Gateway 等瞬时错误）：短暂等待后重试一次
                if exc.code in (502, 503, 504) and attempt == 0:
                    last_err = LLMError(f"LLM 请求失败: {exc}")
                    time.sleep(1.2)
                    continue
                raise LLMError(f"LLM 请求失败: {exc}") from exc
            except Exception as exc:  # noqa: BLE001
                raise LLMError(f"LLM 请求失败: {exc}") from exc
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