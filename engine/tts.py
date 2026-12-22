# -*- coding: utf-8 -*-
"""TTS 客户端：调用本机 VoiceChat tts_service（默认 127.0.0.1:8791）。

POST /v1/speak/stream {text, voice_desc, emotion} → audio/L16 24kHz 单声道 PCM 流。
"""

from __future__ import annotations

import http.client
import json
import os
import urllib.parse
import urllib.request


class TtsClient:
    def __init__(self, base_url: str | None = None):
        self.base_url = (base_url or os.environ.get("WEREWOLF_TTS_URL") or "http://127.0.0.1:8791").rstrip("/")

    def _conn(self, timeout: float) -> http.client.HTTPConnection:
        u = urllib.parse.urlparse(self.base_url)
        cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
        return cls(u.hostname or "127.0.0.1", u.port or 80, timeout=timeout)

    def health(self, timeout: float = 2.0) -> dict:
        try:
            with urllib.request.urlopen(self.base_url + "/health", timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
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
                         headers={"Content-Type": "application/json", "Content-Length": str(len(body))})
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