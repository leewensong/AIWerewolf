# -*- coding: utf-8 -*-
"""FleetHarness 组件客户端（取代旧的本地 face/asr worker 子进程管理）。

同一台电脑只跑一个 FleetHarness 统一服务器（默认 http://127.0.0.1:8795），由它负责
RealFaceXG（LivePortrait 标准版）与 ASR worker 的启动、显存/并发调度和健康检查。
本模块只做两件事：
  * 轮询 FleetHarness /health，把 components.face / components.asr 映射成旧接口的 status()；
  * 提供 base_url 给 server.py 的 /preview、/chat-frames、/v1/asr 代理使用。

数字人模式（FaceWorker.mode）：
  - "lite"     : 浏览器内 WebGL2 轻量渲染（前端 /rf/game-lite.js + assets/lite-faces），不占服务端 GPU；
  - "standard" : 使用 FleetHarness 的 RealFaceXG 标准版（LivePortrait）帧流（/preview、/chat-frames）；
  - "off"      : 关闭数字人（--no-face / WEREWOLF_FACE=0）。
两种模式都不再拉起本地子进程；standard_ready 来自 FleetHarness /health 的 components.face.ready。

环境变量：WEREWOLF_FLEET_URL（或 FLEET_HARNESS_URL）覆盖 FleetHarness 地址。
"""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.parse
import urllib.request


def default_fleet_url() -> str:
    return (os.environ.get("WEREWOLF_FLEET_URL") or os.environ.get("FLEET_HARNESS_URL")
            or "http://127.0.0.1:8795").rstrip("/")


APP_HEADER = {"X-FH-App": "werewolf"}


class FleetComponent:
    """轮询 FleetHarness /health 的组件状态缓存（face / asr 共用）。"""

    component_key = ""

    def __init__(self, enabled: bool = True, fleet_url: str | None = None, poll_s: float = 3.0):
        self.enabled = enabled
        self.fleet_url = (fleet_url or default_fleet_url()).rstrip("/")
        self.poll_s = poll_s
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._comp: dict = {}
        self._fleet_ok = False
        self._error: str | None = "disabled" if not enabled else None
        self._checked = 0.0

    # ------------------------------------------------------------ properties
    @property
    def base_url(self) -> str | None:
        return self.fleet_url if self.enabled else None

    @property
    def ready(self) -> bool:
        if not self.enabled:
            return False
        with self._lock:
            return bool(self._comp.get("ready"))

    @property
    def alive(self) -> bool:
        if not self.enabled:
            return False
        with self._lock:
            return bool(self._comp.get("ready") or self._comp.get("loading"))

    @property
    def loading(self) -> bool:
        with self._lock:
            return bool(self._comp.get("loading"))

    @property
    def load_s(self) -> float | None:
        with self._lock:
            return self._comp.get("loadS")

    @property
    def model(self) -> str | None:
        with self._lock:
            return self._comp.get("model")

    @property
    def error(self) -> str | None:
        with self._lock:
            if not self.enabled:
                return "disabled"
            return self._error or self._comp.get("error") or None

    def _port(self) -> int | None:
        with self._lock:
            url = self._comp.get("url") or ""
        try:
            p = urllib.parse.urlparse(url).port
            return int(p) if p else None
        except Exception:  # noqa: BLE001
            return None

    def _fleet_ready(self) -> bool:
        with self._lock:
            return bool(self.enabled and self._comp.get("ready"))

    # ------------------------------------------------------------ lifecycle
    def start(self, timeout: float = 0.0) -> None:
        """开始后台轮询 FleetHarness；timeout>0 时最多等待 timeout 秒直到组件 ready/loading。"""
        if not self.enabled:
            return
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop.clear()
        self.refresh()
        self._thread = threading.Thread(target=self._loop, name=f"fleet-{self.component_key}", daemon=True)
        self._thread.start()
        if timeout and timeout > 0:
            deadline = time.time() + timeout
            while time.time() < deadline and not (self.ready or self.loading):
                time.sleep(0.3)

    def stop(self) -> None:
        self._stop.set()
        t = self._thread
        if t is not None and t.is_alive():
            t.join(timeout=1.5)
        self._thread = None

    def _loop(self) -> None:
        while not self._stop.wait(self.poll_s):
            self.refresh()

    def refresh(self) -> None:
        if not self.enabled:
            return
        try:
            req = urllib.request.Request(self.fleet_url + "/health", headers=dict(APP_HEADER))
            with urllib.request.urlopen(req, timeout=2.5) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            comps = data.get("components") if isinstance(data, dict) else None
            comp = (comps or {}).get(self.component_key) if isinstance(comps, dict) else None
            if not isinstance(comp, dict):
                raise RuntimeError("FleetHarness /health 缺少 components." + self.component_key)
            with self._lock:
                self._comp = dict(comp)
                self._fleet_ok = True
                self._error = None if comp.get("ready") or comp.get("loading") else (
                    comp.get("error") or "FleetHarness 组件未就绪")
                self._checked = time.time()
        except Exception as exc:  # noqa: BLE001
            with self._lock:
                self._comp = {}
                self._fleet_ok = False
                self._error = f"FleetHarness 不可达 ({self.fleet_url}): {type(exc).__name__}: {exc}"
                self._checked = time.time()

    # ------------------------------------------------------------ status
    def status(self) -> dict:
        with self._lock:
            comp = dict(self._comp)
            err = self._error
            fleet_ok = self._fleet_ok
            checked = self._checked
        alive = bool(comp.get("ready") or comp.get("loading"))
        data = {
            "enabled": self.enabled,
            "ready": bool(self.enabled and comp.get("ready")),
            "alive": bool(self.enabled and alive),
            "healthy": bool(self.enabled and comp.get("ready") and fleet_ok),
            "loading": bool(comp.get("loading")),
            "mode": "fleet",
            "source": "fleet-harness",
            "fleet_url": self.fleet_url,
            "fleet_ok": fleet_ok,
            "port": self._port() if self.enabled else None,
            "load_s": comp.get("loadS"),
            "checked_at": checked,
            "error": ("disabled" if not self.enabled else (err or comp.get("error") or None)),
        }
        data.update(self._extra_status(comp))
        return data

    def _extra_status(self, comp: dict) -> dict:
        return {}


class FaceWorker(FleetComponent):
    """RealFaceXG 数字人：轻量版（浏览器渲染）与标准版（FleetHarness LivePortrait）统一入口。"""

    component_key = "face"

    def __init__(self, enabled: bool = True, mode: str | None = None, fleet_url: str | None = None,
                 poll_s: float = 3.0):
        mode = mode or ("standard" if enabled else "off")
        if not enabled:
            mode = "off"
        if mode not in ("lite", "standard", "off"):
            raise ValueError(f"unknown face mode: {mode}")
        super().__init__(enabled=mode != "off", fleet_url=fleet_url, poll_s=poll_s)
        self.mode = mode
        self.proc = None   # 兼容旧字段：FleetHarness 模式不再有本地 face worker 进程

    @property
    def needs_worker(self) -> bool:
        """FleetHarness 模式不再拉起本地 LivePortrait 子进程。"""
        return False

    @property
    def ready(self) -> bool:
        if not self.enabled:
            return False
        if self.mode == "lite":
            return True   # 浏览器内 WebGL2 渲染，不依赖服务端 face
        return super().ready

    def start(self, timeout: float = 0.0) -> None:
        # lite 模式也轮询 FleetHarness（用于感知标准版是否可用/切换），但不等待它就绪
        super().start(timeout=0.0 if self.mode == "lite" else timeout)

    def ensure_worker(self, timeout: float = 120.0) -> bool:
        """切换标准版前刷新一次 FleetHarness 健康状态（不再启动本地子进程）。

        返回 FleetHarness components.face.ready；未就绪时 error 给出原因，前端继续轮询
        /api/health?fresh=1 的 face.standard_ready。
        """
        if not self.enabled:
            with self._lock:
                self._error = "disabled"
            return False
        self.refresh()
        if self._fleet_ready():
            with self._lock:
                self._error = None
            return True
        with self._lock:
            comp = dict(self._comp)
            if not self._error:
                self._error = comp.get("error") or "FleetHarness RealFaceXG 标准版未就绪"
        return False

    def status(self) -> dict:
        base = super().status()
        fleet_ready = bool(base.get("ready"))
        port = base.get("port")
        out = dict(base)
        out["mode"] = self.mode
        out["standard_available"] = self.mode != "off"
        out["standard_ready"] = fleet_ready if self.mode != "off" else False
        if self.mode == "lite":
            # 轻量版：本端就是就绪态（浏览器渲染），不占服务端 GPU；standard_ready 仅表示
            # FleetHarness 标准版是否可供大厅切用。
            out.update({"enabled": True, "ready": True, "alive": False,
                        "port": port if fleet_ready else None})
        elif self.mode == "off":
            out.update({"enabled": False, "ready": False, "alive": False, "port": None,
                        "error": "disabled"})
        else:  # standard
            out.update({"enabled": True, "ready": fleet_ready,
                        "alive": bool(fleet_ready or base.get("loading")), "port": port if fleet_ready else None})
        return out

    def stop(self) -> None:
        super().stop()
        self.proc = None

    def _extra_status(self, comp: dict) -> dict:
        return {"engine": comp.get("engine") or "realfacexg",
                "backend": comp.get("backend") or "liveportrait",
                "people": comp.get("people") or []}


class AsrWorker(FleetComponent):
    """语音识别：统一由 FleetHarness 的 /v1/asr 提供（qwen3-asr / faster-whisper）。"""

    component_key = "asr"
    port = None  # 兼容旧字段：FleetHarness 模式下无本地 ASR 端口

    def _extra_status(self, comp: dict) -> dict:
        return {"model": comp.get("model"), "backend": comp.get("backend"), "provider": comp.get("provider")}
