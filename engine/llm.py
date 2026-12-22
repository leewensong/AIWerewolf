# -*- coding: utf-8 -*-
"""本机 LLM 客户端：OpenAI 兼容接口（Splash / Ollama）。"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request

DEFAULT_BASE_URL = "http://127.0.0.1:8010/v1"
DEFAULT_MODEL = "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M"


class LLMError(RuntimeError):
    pass


class LLMClient:
    def __init__(self, base_url: str | None = None, model: str | None = None,
                 timeout: float = 40.0):
        self.base_url = (base_url or os.environ.get("WEREWOLF_LLM_URL") or DEFAULT_BASE_URL).rstrip("/")
        self.model = model or os.environ.get("WEREWOLF_LLM_MODEL") or DEFAULT_MODEL
        self.timeout = timeout

    def complete(self, messages: list[dict], temperature: float = 0.8,
                 max_tokens: int = 300) -> str:
        body = json.dumps({
            "model": self.model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
            "stream": False,
        }, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            self.base_url + "/chat/completions",
            data=body,
            headers={"Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            content = data["choices"][0]["message"]["content"]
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
            with urllib.request.urlopen(self.base_url + "/models", timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            ids = [m.get("id") for m in data.get("data", []) if isinstance(m, dict)]
            return {"ok": True, "model": self.model, "models": ids,
                    "latency_ms": round((time.time() - started) * 1000)}
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": str(exc), "model": self.model}