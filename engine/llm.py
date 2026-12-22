# -*- coding: utf-8 -*-
"""LLM 客户端与引擎注册表：OpenAI 兼容接口（Splash 本地 Qwen4 / Ollama 云端 DeepSeek）。"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request

DEFAULT_BASE_URL = "http://127.0.0.1:8010/v1"
DEFAULT_MODEL = "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M"
DEEPSEEK_BASE_URL = "http://127.0.0.1:11434/v1"
DEEPSEEK_MODEL = "deepseek-v4.1-flash:1017-cloud"
DEFAULT_ENGINE = "qwen"


class LLMError(RuntimeError):
    pass


def engine_specs() -> list[dict]:
    """可用 AI 引擎列表（环境变量可覆盖地址/模型）。"""
    return [
        {
            "id": "qwen",
            "name": "Qwen4 本地",
            "short": "Qwen4",
            "model": os.environ.get("WEREWOLF_LLM_MODEL") or DEFAULT_MODEL,
            "base_url": os.environ.get("WEREWOLF_LLM_URL") or DEFAULT_BASE_URL,
            "desc": "本机 Splash 推理 · 离线稳定",
            "reasoning_effort": None,
            "api_key": os.environ.get("WEREWOLF_LLM_KEY") or None,
        },
        {
            "id": "deepseek",
            "name": "DeepSeek 云端",
            "short": "DeepSeek",
            "model": os.environ.get("WEREWOLF_DEEPSEEK_MODEL") or DEEPSEEK_MODEL,
            "base_url": os.environ.get("WEREWOLF_DEEPSEEK_URL") or DEEPSEEK_BASE_URL,
            "desc": "DeepSeek-V4.1 Flash · Ollama 云端",
            # 云端 DeepSeek 默认是思考模型：不关思考会先把 token 花在 reasoning 上，导致正文为空/超长
            "reasoning_effort": os.environ.get("WEREWOLF_DEEPSEEK_REASONING", "none") or None,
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
    def for_engine(cls, engine_id: str, timeout: float = 40.0) -> "LLMClient":
        spec = get_engine(engine_id or DEFAULT_ENGINE)
        if spec is None:
            raise ValueError(f"未知 AI 引擎: {engine_id}")
        return cls(base_url=spec["base_url"], model=spec["model"], timeout=timeout,
                   engine_id=spec["id"], reasoning_effort=spec.get("reasoning_effort"),
                   api_key=spec.get("api_key"))

    def _payload(self, messages: list[dict], temperature: float, max_tokens: int) -> dict:
        payload = {
            "model": self.model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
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
        body = json.dumps(self._payload(messages, temperature, max_tokens), ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(self.base_url + "/chat/completions", data=body, headers=self._headers())
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            content = data["choices"][0]["message"].get("content")
            if not isinstance(content, str) or not content.strip():
                raise LLMError("模型返回为空")
            return content.strip()
        except LLMError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise LLMError(f"LLM 请求失败: {exc}") from exc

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