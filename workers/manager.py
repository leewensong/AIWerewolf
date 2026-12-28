# -*- coding: utf-8 -*-
"""RealFaceXG face worker 的启动、探活与状态查询。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REALFACE = Path(os.environ.get("REALFACEXG_HOME", "/Users/fxg/Documents/Newproj/2026/RealFaceXG"))
PYTHON = REALFACE / ".venv" / "bin" / "python"


class FaceWorker:
    """RealFaceXG 数字人服务管理。

    mode:
      - "lite"     : 浏览器内 WebGL2 轻量渲染（RealFaceXG realface-live/game.js → /rf/game-lite.js），
                     不启动本地 LivePortrait worker，可水平扩展到海量并发；
      - "standard" : 启动 workers/face_worker.py，由 /preview、/chat-frames 代理服务端口型帧（每人占 ~1 个 GPU worker）；
      - "off"      : 关闭数字人（--no-face / WEREWOLF_FACE=0）。
    """

    def __init__(self, enabled: bool = True, mode: str | None = None):
        mode = mode or ("standard" if enabled else "off")
        if not enabled:
            mode = "off"
        if mode not in ("lite", "standard", "off"):
            raise ValueError(f"unknown face mode: {mode}")
        self.mode = mode
        self.enabled = mode != "off"
        self.proc: subprocess.Popen | None = None
        self.port: int | None = None
        self.load_s: float | None = None
        self.error: str | None = None
        self.scratch = ROOT / "data" / "face_scratch"
        self.ready_file = self.scratch / "ready.json"
        self.log_file = ROOT / "logs" / "face_worker.log"
        self._lock = threading.Lock()

    @property
    def needs_worker(self) -> bool:
        """是否需要拉起本地 LivePortrait face worker 子进程（轻量版不需要）。"""
        return self.mode == "standard"

    @property
    def base_url(self) -> str | None:
        return f"http://127.0.0.1:{self.port}" if self.port else None

    @property
    def ready(self) -> bool:
        return bool(self.port)

    def start(self, timeout: float = 120.0):
        if not self.enabled:
            self.error = "disabled"
            return
        if self.mode == "lite":
            # 浏览器内渲染：服务端无人脸 worker，health.face.ready 直接为 True
            self.error = None
            return
        if not PYTHON.exists():
            self.error = f"RealFaceXG python not found: {PYTHON}"
            return
        self.scratch.mkdir(parents=True, exist_ok=True)
        self.log_file.parent.mkdir(parents=True, exist_ok=True)
        self.ready_file.unlink(missing_ok=True)
        env = dict(os.environ)
        env["REALFACEXG_HOME"] = str(REALFACE)
        env["PYTHONUNBUFFERED"] = "1"
        log = open(self.log_file, "ab")
        cmd = [str(PYTHON), str(ROOT / "workers" / "face_worker.py"),
               "--ready-file", str(self.ready_file), "--scratch", str(self.scratch)]
        self.proc = subprocess.Popen(cmd, cwd=str(ROOT), env=env, stdout=log, stderr=log,
                                     stdin=subprocess.DEVNULL)
        threading.Thread(target=self._wait_ready, args=(self.proc, timeout), daemon=True).start()

    def _wait_ready(self, proc: subprocess.Popen, timeout: float):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if proc.poll() is not None:
                self.error = f"face worker exited with {proc.returncode}"
                return
            if self.ready_file.exists():
                try:
                    info = json.loads(self.ready_file.read_text())
                    with self._lock:
                        self.port = int(info["port"])
                        self.load_s = info.get("load_s")
                        self.error = None
                    return
                except (ValueError, KeyError, OSError):
                    pass
            time.sleep(0.4)
        self.error = "face worker start timeout"

    def status(self) -> dict:
        if self.mode == "lite":
            return {
                "enabled": True,
                "ready": True,
                "alive": False,
                "mode": "lite",
                "port": None,
                "load_s": None,
                "error": None,
            }
        alive = bool(self.proc and self.proc.poll() is None)
        return {
            "enabled": self.enabled,
            "ready": self.ready,
            "alive": alive,
            "mode": self.mode,
            "port": self.port,
            "load_s": self.load_s,
            "error": self.error,
        }

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.proc = None
        self.port = None


class AsrWorker:
    """本地 ASR worker（MLX Qwen3-ASR，VoiceChat tts_lab 环境）。"""

    def __init__(self, enabled: bool = True):
        self.enabled = enabled
        self.proc: subprocess.Popen | None = None
        self.port: int | None = None
        self.load_s: float | None = None
        self.error: str | None = None
        self.model: str | None = None
        self.ready_file = ROOT / "data" / "asr_worker" / "ready.json"
        self.log_file = ROOT / "logs" / "asr_worker.log"
        self.python = Path(os.environ.get(
            "WEREWOLF_ASR_PYTHON",
            "/Users/fxg/Documents/Newproj/2026/VoiceChat/tts_lab/.venv/bin/python"))
        self._seq = 0
        self._lock = threading.Lock()

    @property
    def base_url(self) -> str | None:
        return f"http://127.0.0.1:{self.port}" if self.port else None

    @property
    def ready(self) -> bool:
        return bool(self.port)

    def start(self, timeout: float = 90.0):
        if not self.enabled:
            self.error = "disabled"
            return
        if not self.python.exists():
            self.error = f"ASR python not found: {self.python}"
            return
        self.ready_file.parent.mkdir(parents=True, exist_ok=True)
        self.log_file.parent.mkdir(parents=True, exist_ok=True)
        self.ready_file.unlink(missing_ok=True)
        env = dict(os.environ)
        env["PYTHONUNBUFFERED"] = "1"
        env["HF_HUB_OFFLINE"] = env.get("HF_HUB_OFFLINE", "1")
        log = open(self.log_file, "ab")
        cmd = [str(self.python), str(ROOT / "workers" / "asr_worker.py"),
               "--ready-file", str(self.ready_file)]
        self.proc = subprocess.Popen(cmd, cwd=str(ROOT), env=env, stdout=log, stderr=log,
                                     stdin=subprocess.DEVNULL)
        threading.Thread(target=self._wait_ready, args=(self.proc, timeout), daemon=True).start()

    def _wait_ready(self, proc: subprocess.Popen, timeout: float):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if proc.poll() is not None:
                self.error = f"asr worker exited with {proc.returncode}"
                return
            if self.ready_file.exists():
                try:
                    info = json.loads(self.ready_file.read_text())
                    with self._lock:
                        if info.get("ready", True):
                            self.port = int(info["port"])
                            self.load_s = info.get("load_s")
                            self.model = info.get("model")
                            self.error = None
                        else:
                            self.error = info.get("error") or "ASR 模型加载失败"
                    return
                except (ValueError, KeyError, OSError):
                    pass
            time.sleep(0.3)
        self.error = "asr worker start timeout"

    def status(self) -> dict:
        alive = bool(self.proc and self.proc.poll() is None)
        return {
            "enabled": self.enabled,
            "ready": self.ready,
            "alive": alive,
            "port": self.port,
            "model": self.model,
            "load_s": self.load_s,
            "error": self.error,
        }

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.proc = None
        self.port = None