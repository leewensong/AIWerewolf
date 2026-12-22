# -*- coding: utf-8 -*-
"""独立 ASR worker：本地 MLX Qwen3-ASR（与 VoiceChat/voice_chat/asr_engine.py 同一套权重）。

由 workers/manager.py 用 VoiceChat/tts_lab/.venv/bin/python 拉起，只依赖标准库 http.server：
  GET  /health → {"ok": true, "ready": bool, "model": "...", "load_s": 0.9, "decodes": 3}
  POST /asr    → body 为 16kHz 单声道 PCM16（或标准 WAV）；返回 {"text": "...", "duration": 12.3}

MLX 推理串行（单把锁）；模型在后台线程加载，就绪后写 --ready-file 供主服务探活。
"""

from __future__ import annotations

import argparse
import io
import json
import os
import signal
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SAMPLE_RATE = 16000
VOICECHAT = Path(os.environ.get("VOICECHAT_HOME", "/Users/fxg/Documents/Newproj/2026/VoiceChat"))
DEFAULT_MODEL = VOICECHAT / "tts_lab" / "models" / "Qwen3-ASR-0.6B-8bit"


class AsrState:
    def __init__(self, model_path: str):
        self.model_path = model_path
        self.model = None
        self.load_s: float | None = None
        self.error: str | None = None
        self.decodes = 0
        self.audio_s = 0.0
        self.lock = threading.Lock()  # GPU 串行

    def load(self):
        t0 = time.time()
        try:
            from mlx_audio.stt.utils import load_model
            import numpy as np

            print(f"[asr-worker] 加载模型 {self.model_path} ...", flush=True)
            model = load_model(self.model_path)
            warm = np.zeros(int(0.6 * SAMPLE_RATE), dtype=np.float32)
            try:
                model.generate(warm, language="Chinese", max_tokens=16, stream=False)
            except Exception:  # noqa: BLE001
                pass
            self.model = model
            self.load_s = round(time.time() - t0, 2)
            print(f"[asr-worker] 模型就绪（{self.load_s}s）", flush=True)
        except Exception as exc:  # noqa: BLE001
            self.error = f"{type(exc).__name__}: {exc}"
            print(f"[asr-worker] 模型加载失败: {self.error}", flush=True)

    def decode(self, body: bytes) -> tuple[str, float]:
        import numpy as np

        if body[:4] == b"RIFF":
            with wave.open(io.BytesIO(body)) as w:
                sr, ch, sw, n = w.getframerate(), w.getnchannels(), w.getsampwidth(), w.getnframes()
                raw = w.readframes(n)
            a = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
            if ch > 1:
                a = a.reshape(-1, ch).mean(axis=1)
            if sr != SAMPLE_RATE:
                # 线性重采样（录音一般已是 16k；非 16k 时兜底）
                idx = np.linspace(0, a.size - 1, int(a.size * SAMPLE_RATE / sr)).astype(np.int64)
                a = a[idx]
        else:
            if len(body) % 2:
                body = body[:-1]
            a = np.frombuffer(body, dtype=np.int16).astype(np.float32) / 32768.0
        dur = a.size / SAMPLE_RATE
        if a.size < SAMPLE_RATE * 0.25:
            return "", round(dur, 2)
        with self.lock:
            t0 = time.time()
            out = self.model.generate(a, language="Chinese", max_tokens=512, stream=False)
            text = (getattr(out, "text", "") or "").strip()
            self.decodes += 1
            self.audio_s += dur
            print(f"[asr-worker] {dur:.1f}s音频 识别{time.time() - t0:.2f}s → {text[:60]}", flush=True)
        return text, round(dur, 2)


def make_handler(state: AsrState, ready_info: dict):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):  # noqa: A003
            return

        def _json(self, code: int, obj: dict):
            data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):  # noqa: N802
            if self.path.startswith("/health"):
                self._json(200, {
                    "ok": True, "ready": state.model is not None, "model": state.model_path,
                    "load_s": state.load_s, "error": state.error, "decodes": state.decodes,
                    "decoded_audio_s": round(state.audio_s, 1), **ready_info,
                })
            else:
                self._json(404, {"error": "not found"})

        def do_POST(self):  # noqa: N802
            if not self.path.startswith("/asr"):
                self._json(404, {"error": "not found"})
                return
            if state.model is None:
                self._json(503, {"error": state.error or "模型尚未就绪"})
                return
            try:
                n = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(n) if n > 0 else b""
                if not body:
                    self._json(400, {"error": "音频为空"})
                    return
                text, dur = state.decode(body)
                self._json(200, {"text": text, "duration": dur})
            except Exception as exc:  # noqa: BLE001
                print(f"[asr-worker] 识别失败: {exc}", flush=True)
                self._json(500, {"error": str(exc)})

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--ready-file", required=True)
    parser.add_argument("--model", default=os.environ.get("WEREWOLF_ASR_MODEL") or str(DEFAULT_MODEL))
    args = parser.parse_args()
    ready_file = Path(args.ready_file)
    ready_file.parent.mkdir(parents=True, exist_ok=True)

    state = AsrState(args.model)

    def _bye(*_a):  # MLX 推理线程持有 GIL 时 SIGTERM 可能被延迟，直接硬退出
        os._exit(0)

    signal.signal(signal.SIGTERM, _bye)
    signal.signal(signal.SIGINT, _bye)
    # 先绑定端口（让主服务立刻知道 worker 活着），模型在后台加载
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(state, {}))
    server.daemon_threads = True
    port = server.server_address[1]

    def ready_after_load():
        state.load()
        tmp = ready_file.with_suffix(".tmp")
        tmp.write_text(json.dumps({"port": port, "model": state.model_path, "load_s": state.load_s,
                                   "ready": state.model is not None, "error": state.error}))
        tmp.replace(ready_file)

    threading.Thread(target=ready_after_load, daemon=True).start()
    print(f"ASR_WORKER_LISTEN port={port} model={state.model_path}", flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()