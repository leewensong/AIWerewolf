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
    def __init__(self, enabled: bool = True):
        self.enabled = enabled
        self.proc: subprocess.Popen | None = None
        self.port: int | None = None
        self.load_s: float | None = None
        self.error: str | None = None
        self.scratch = ROOT / "data" / "face_scratch"
        self.ready_file = self.scratch / "ready.json"
        self.log_file = ROOT / "logs" / "face_worker.log"
        self._lock = threading.Lock()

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
        alive = bool(self.proc and self.proc.poll() is None)
        return {
            "enabled": self.enabled,
            "ready": self.ready,
            "alive": alive,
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