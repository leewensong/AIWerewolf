# -*- coding: utf-8 -*-
"""TTS 客户端：统一调用 FleetHarness（默认 http://127.0.0.1:8795）。

POST /v1/speak/stream {text, voice_desc, emotion} → audio/L16 24kHz 单声道 PCM 流。
FleetHarness 的 /v1/speak/stream 是 /v1/tts/stream 的兼容别名，后端由它按需拉起/复用 TTS worker。
WEREWOLF_TTS_URL 可覆盖地址（兼容旧的直连 tts_service 8791）。
"""

from __future__ import annotations

import http.client
import json
import os
import re
import urllib.parse
import urllib.request


def tts_text(text: str) -> str:
    """把要朗读的文本整理成 TTS 友好的口语串。

    LLM 输出里的列表符号（- / • / 1. ）、箭头（→）、Markdown 符号、emoji 等 OOD 字符会让
    Qwen3-TTS 退化（发不出 EOS，念成一段杂音），必须在送进 TTS 之前统一清洗掉。
    """
    if not isinstance(text, str):
        return ""
    t = text.strip()
    t = re.sub(r"[\u200b-\u200f\ufeff]", "", t)
    # 行首列表前缀 / 编号
    t = re.sub(r"(?m)^\s*(?:[-*•·▪◦—–]+\s*|\d+\s*[.、)）]\s*)", "", t)
    # 箭头读作停顿
    t = re.sub(r"\s*(?:→|->|=>|➡|⇒|⟶)\s*", "，", t)
    t = re.sub(r"\*\*", "", t)
    # 去掉 emoji、箭头/符号区与不在白名单内的符号
    t = re.sub(r"[\U0001F000-\U0001FAFF\u2600-\u27BF\u2B00-\u2BFF\uFE0F\u2190-\u21FF\u2300-\u23FF\u2060-\u206F]", "", t)
    t = re.sub(r"[`~#>|^*_\[\]{}<>$@&+=/\\]", "", t)
    t = re.sub(r"\s*\n+\s*", "，", t)
    t = re.sub(r"[ \t]+", " ", t)
    t = re.sub(r"，\s*[，。]+", "，", t)
    t = re.sub(r"，\s*([。！？])", r"\1", t)
    t = re.sub(r"([。！？])\s*，", r"\1", t)
    t = t.strip("，。 ")
    return t or text.strip()


DEFAULT_FLEET_URL = "http://127.0.0.1:8795"
APP_HEADER = {"X-FH-App": "werewolf"}


def default_tts_url() -> str:
    return (os.environ.get("WEREWOLF_TTS_URL") or os.environ.get("WEREWOLF_FLEET_URL")
            or os.environ.get("FLEET_HARNESS_URL") or DEFAULT_FLEET_URL).rstrip("/")


class TtsClient:
    def __init__(self, base_url: str | None = None):
        self.base_url = (base_url or default_tts_url()).rstrip("/")

    def _conn(self, timeout: float) -> http.client.HTTPConnection:
        u = urllib.parse.urlparse(self.base_url)
        cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
        return cls(u.hostname or "127.0.0.1", u.port or 80, timeout=timeout)

    def health(self, timeout: float = 2.0) -> dict:
        try:
            req = urllib.request.Request(self.base_url + "/health", headers=dict(APP_HEADER))
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            if isinstance(data.get("components"), dict) and "tts" in data["components"]:
                # FleetHarness 统一健康格式：取 components.tts
                comp = data["components"].get("tts") or {}
                return {
                    "available": True,
                    "ready": bool(comp.get("ready")),
                    "enabled": True,
                    "fleet": True,
                    "service": data.get("service"),
                    "version": data.get("version"),
                    "model": comp.get("model"),
                    "engine": comp.get("engine"),
                    "mode": comp.get("mode"),
                    "sampleRate": comp.get("sampleRate"),
                    "loadS": comp.get("loadS"),
                    "error": comp.get("error") or data.get("error") or "",
                    "fleetReady": bool(data.get("ready")),
                    "fleetComponents": {k: bool((v or {}).get("ready")) for k, v in data["components"].items()},
                }
            data["available"] = True
            data["ready"] = bool(data.get("ready", data.get("available", True)))
            return data
        except Exception as exc:  # noqa: BLE001
            return {"available": False, "ready": False, "error": str(exc)}

    def stream_speak(self, text: str, voice_desc: str, emotion: str = "",
                     timeout: float = 120.0, holder: dict | None = None):
        """逐块产出 PCM16。传入 holder（dict）时，连接对象会尽早写入 holder["conn"]，
        便于调用方在客户端断开时从其他线程安全地关闭连接、中断上游合成。"""
        body = json.dumps({"text": text, "voice_desc": voice_desc, "emotion": emotion},
                          ensure_ascii=False).encode("utf-8")
        conn = self._conn(timeout)
        if holder is not None:
            holder["conn"] = conn
        try:
            conn.connect()
            conn.request("POST", "/v1/speak/stream", body=body,
                         headers={"Content-Type": "application/json", "Content-Length": str(len(body)),
                                  **APP_HEADER})
            resp = conn.getresponse()
            if resp.status != 200:
                detail = resp.read(2048).decode("utf-8", "ignore")
                raise RuntimeError(f"TTS {resp.status}: {detail}")
            while True:
                chunk = resp.read(4096)
                if not chunk:
                    return
                yield chunk
        finally:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass