# -*- coding: utf-8 -*-
"""AI 狼人杀主服务：静态页面 + 对局 API + TTS 推流 + RealFaceXG 代理。"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import logging
import os
import re
import secrets
import socket
import sys
import threading
import time
from collections import deque
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout, ClientWSTimeout, WSMsgType, web

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from engine import asr_fix, roster, rules  # noqa: E402
from engine.asr_fix import AsrCalibrator  # noqa: E402
from engine.game import ConflictError, Game, GameError  # noqa: E402
from engine.llm import (DEFAULT_ENGINE, DEFAULT_THINKING, LLMClient, THINKING_IDS,  # noqa: E402
                         THINKING_LEVELS, engine_specs, get_engine, runtime_status as llm_runtime_status)
from engine.presence import PresenceBoard  # noqa: E402
from engine.tts import TtsClient, tts_text  # noqa: E402
from workers.manager import AsrWorker, FaceWorker  # noqa: E402

LOG = logging.getLogger("werewolf")
DATA_DIR = Path(os.environ.get("WEREWOLF_DATA_DIR") or (ROOT / "data")).expanduser()
SESSIONS_DIR = DATA_DIR / "sessions"
SESSIONS_DIR.mkdir(parents=True, exist_ok=True)
SID_RE = re.compile(r"^[a-z0-9]{6,40}$")
WEB_DIR = ROOT / "web"
V2_DIR = WEB_DIR / "v2"
XR_DIR = WEB_DIR / "xr"
ASSETS_DIR = ROOT / "assets"
REALFACE_UI = Path(os.environ.get("REALFACEXG_HOME", "/Users/fxg/Documents/Newproj/2026/RealFaceXG")) / "studio-v2" / "ui"
RULES_MD = (ROOT / "docs" / "游戏规则.md").read_text(encoding="utf-8") if (ROOT / "docs" / "游戏规则.md").exists() else ""


class GameStore:
    def __init__(self, llm, engines: dict | None = None):
        self.llm = llm
        self.engines = engines or {}
        self.games: dict[str, Game] = {}
        self.locks: dict[str, asyncio.Lock] = {}
        # 正在处理人类动作 / AI 推演的对局集合（动作同步执行期间置位）。
        # 期间 /state 返回 busy=True，/advance 与 /action 立即返回而不排队等锁，
        # 避免刷新页面/重复点击在前端叠加多个长请求（“服务卡死”的观感来源）。
        self.busy: set[str] = set()
        # busy 引用计数：同一对局可能有多个请求叠加（如自爆排在在途 /advance 之后等锁），
        # 只有最后一个请求结束才清除 busy，避免等锁期间 /state 误报空闲被前端再拉 /advance 抢锁。
        self._busy_n: dict[str, int] = {}
        # 存档写入互斥：主线程（API 保存）与后台线程（赛后评选结算回调）可能同时落盘
        self._save_lock = threading.Lock()
        # 完整对局记录（回放用）：与进行中会话分开存放，data/records/<sid>.json
        base_dir = Path(SESSIONS_DIR)
        self.records_dir = (base_dir.parent / "records") if base_dir.name == "sessions" else (base_dir / "records")
        self.audio_cache_dir = self.records_dir / "audio"
        self.records_dir.mkdir(parents=True, exist_ok=True)
        self.audio_cache_dir.mkdir(parents=True, exist_ok=True)
        self._record_lock = threading.Lock()
        self._records: dict[str, dict] = {}

    def is_busy(self, sid: str) -> bool:
        return sid in self.busy

    def mark_busy(self, sid: str) -> None:
        self._busy_n[sid] = self._busy_n.get(sid, 0) + 1
        self.busy.add(sid)

    def unmark_busy(self, sid: str) -> None:
        n = self._busy_n.get(sid, 0) - 1
        if n <= 0:
            self._busy_n.pop(sid, None)
            self.busy.discard(sid)
        else:
            self._busy_n[sid] = n

    def llm_for(self, engine_id: str | None, thinking: str | None = None):
        """按对局绑定的引擎（及可选思考强度）取 LLM 客户端（未知/缺省回落到默认引擎）。

        DeepSeek 云端引擎附带本地 Qwen4 兜底：云端 502/超时/空返回时自动切换（保留人设与上下文），
        并短暂熔断主引擎，避免每一步都白等 10s×2 后退化成无人设的启发式模板。
        """
        if engine_id and engine_id in self.engines:
            client = self.engines[engine_id]
        else:
            client = self.llm
        if client is None:
            return None
        if thinking:
            spec = get_engine(getattr(client, "engine_id", "") or "") or {}
            if (spec.get("thinking")
                    and str(client.reasoning_effort or "").strip().lower() != str(thinking).strip().lower()):
                client = client.with_effort(thinking)
        if getattr(client, "engine_id", "") == "deepseek" and not getattr(client, "fallbacks", None):
            fb = self.engines.get("qwen")
            if fb is not None and fb is not client:
                client = client.with_fallback(fb)
        return client

    def lock(self, sid: str) -> asyncio.Lock:
        if sid not in self.locks:
            self.locks[sid] = asyncio.Lock()
        return self.locks[sid]

    def get(self, sid: str) -> Game | None:
        if sid in self.games:
            return self.games[sid]
        if not SID_RE.match(sid or ""):
            return None
        path = SESSIONS_DIR / f"{sid}.json"
        if not path.exists():
            return None
        try:
            state = json.loads(path.read_text(encoding="utf-8"))
            game = Game.restore(state, llm=self.llm_for(state.get("engine"), state.get("thinking")))
        except Exception as exc:  # noqa: BLE001
            LOG.warning("读取对局存档失败 %s: %s", sid, exc)
            return None
        self.games[sid] = self.attach(game)
        if game.s.get("finished"):
            # 旧存档 / 重启恢复：赛后评选还没投完 → 立刻续投未投的 AI 票
            game.start_vip_votes()
        return self.games[sid]

    def attach(self, game: Game) -> Game:
        """挂上赛后评选完成回调：后台线程把最后一张票结算成 done 后自动落盘，并更新回放终态。"""
        game.on_vip_done = lambda: self._on_vip_done(game)
        return game

    def save(self, game: Game):
        sid = game.s["sid"]
        path = SESSIONS_DIR / f"{sid}.json"
        with self._save_lock:       # 串行化写盘；snapshot_json 内部再持对局的 _vip_lock 取一致快照
            payload = game.snapshot_json()
            tmp = path.with_suffix(".tmp")
            tmp.write_text(payload, encoding="utf-8")
            tmp.replace(path)

    # ------------------------------------------------------------------ 完整对局记录 / 回放
    def record_path(self, sid: str) -> Path:
        return self.records_dir / f"{sid}.json"

    def audio_path(self, sid: str, ev_id: str) -> Path:
        return self.audio_cache_dir / sid / f"{ev_id}.pcm"

    def _write_record(self, rec: dict) -> None:
        path = self.record_path(rec["sid"])
        tmp = path.with_name(path.name + f".{time.time_ns()}.tmp")
        tmp.write_text(json.dumps(rec, ensure_ascii=False), encoding="utf-8")
        tmp.replace(path)

    def _load_record(self, sid: str) -> dict | None:
        if sid in self._records:
            return self._records[sid]
        if not SID_RE.match(sid or ""):
            return None
        path = self.record_path(sid)
        if not path.is_file():
            return None
        try:
            rec = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001
            LOG.warning("读取对局记录失败 %s: %s", sid, exc)
            return None
        if not isinstance(rec, dict) or not isinstance(rec.get("frames"), list):
            return None
        self._records[sid] = rec
        return rec

    def init_record(self, game: Game, initial_state: dict | None = None, ui: str = "v1") -> None:
        """开局时创建完整回放记录：initial_state + 每个响应的 events 切片与公开状态快照。"""
        sid = game.s["sid"]
        s = game.s
        board = game._board()
        human = game.human()
        created = float(s.get("created") or time.time())
        rec = {
            "version": 1,
            "sid": sid,
            "created": created,
            "finished": False,
            "finished_at": None,
            "board": s.get("board"),
            "board_name": board.get("name") or s.get("board"),
            "engine": s.get("engine"),
            "thinking": s.get("thinking"),
            "player_count": len(s.get("players") or []),
            "human": {"seat": human["seat"], "name": human["name"], "char": human["char"]},
            "human_name": human["name"],
            "human_char": human["char"],
            "ui": ui if ui in ("v1", "v2", "xr") else "v1",
            "initial_state": initial_state if initial_state is not None else game.view(),
            "frames": [],
            "audio": {},
            "last_event_id": 0,
            "event_count": 0,
            "rounds": s.get("round") or 1,
            "winner": None,
            "players": [],
        }
        with self._record_lock:
            self._records[sid] = rec
            self._write_record(rec)

    def record_frame(self, game: Game, res: dict, kind: str = "advance") -> None:
        """追加一帧（一次 API 响应的事件 + 状态屏障快照）；线程安全、原子落盘。"""
        sid = game.s.get("sid")
        if not sid:
            return
        state = res.get("state")
        events = list(res.get("events") or [])
        with self._record_lock:
            rec = self._load_record(sid)
            if rec is None:
                return
            last_id = int(rec.get("last_event_id") or 0)
            new_events = [ev for ev in events if isinstance(ev, dict) and int(ev.get("id") or 0) > last_id]
            if new_events:
                last_id = max(int(ev.get("id") or 0) for ev in new_events)
            frames = rec["frames"]
            # 重复回调/状态未变化时不追加空帧（例如赛后投票完成回调与 /vip-vote 返回同一终态）
            if not new_events and state is not None and frames and frames[-1].get("state") == state:
                return
            if state is None:
                state = game.view()
            frame = {
                "seq": len(frames) + 1,
                "at": round(time.time(), 3),
                "kind": kind,
                "events": new_events,
                "need": res.get("need"),
                "state": state,
            }
            frames.append(frame)
            rec["last_event_id"] = last_id
            rec["event_count"] = int(rec.get("event_count") or 0) + len(new_events)
            rec["rounds"] = max(int(rec.get("rounds") or 1), int(state.get("round") or 1))
            for ev in new_events:
                etype = ev.get("type")
                if etype in ("narrator", "speech") and ev.get("text"):
                    rec.setdefault("audio", {})[str(ev["id"])] = {
                        "text": ev["text"],
                        "char": ev.get("char") or ("__narrator__" if etype == "narrator" else None),
                    }
            if state.get("finished"):
                if not rec.get("finished_at"):
                    rec["finished_at"] = round(time.time(), 3)
                rec["finished"] = True
                rec["winner"] = state.get("winner")
                rec["rounds"] = int(state.get("round") or rec.get("rounds") or 1)
                rec["duration_ms"] = max(0, int((rec["finished_at"] - float(rec.get("created") or rec["finished_at"])) * 1000))
                rec["players"] = [{
                    "seat": p["seat"], "name": p["name"], "char": p["char"], "human": bool(p.get("human")),
                    "role": p.get("role"), "alive": bool(p.get("alive")),
                } for p in game.s.get("players", [])]
            vip = state.get("vip")
            if isinstance(vip, dict) and vip.get("status") == "done":
                rec["vip_done"] = True
            self._write_record(rec)

    def record_state(self, game: Game, kind: str = "vip") -> None:
        self.record_frame(game, {"events": [], "need": game.s.get("need"), "state": game.view()}, kind)

    def _on_vip_done(self, game: Game) -> None:
        try:
            self.record_state(game, "vip")
        except Exception as exc:  # noqa: BLE001
            LOG.warning("赛后评选写回放记录失败 %s: %s", game.s.get("sid"), exc)
        self.save(game)

    def list_records(self, limit: int = 30, include_unfinished: bool = False,
                     debug: bool = False) -> list[dict]:
        items = []
        try:
            paths = sorted(self.records_dir.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
        except OSError:
            paths = []
        for path in paths:
            if not SID_RE.match(path.stem):
                continue
            try:
                rec = json.loads(path.read_text(encoding="utf-8"))
            except Exception:  # noqa: BLE001
                continue
            if not include_unfinished and not rec.get("finished"):
                continue
            item = {
                "sid": rec.get("sid"),
                "created": rec.get("created"),
                "finished_at": rec.get("finished_at"),
                "board": rec.get("board"),
                "board_name": rec.get("board_name") or rec.get("board"),
                "player_count": rec.get("player_count") or len(rec.get("players") or []),
                "human": rec.get("human"),
                "winner": rec.get("winner"),
                "rounds": rec.get("rounds"),
                "duration_ms": rec.get("duration_ms"),
                "event_count": rec.get("event_count") or 0,
                "frame_count": len(rec.get("frames") or []),
                "vip_done": bool(rec.get("vip_done")),
                "ui": rec.get("ui") or "v1",
                "size": path.stat().st_size,
            }
            if debug or include_unfinished:
                texts = []
                all_events = []
                for frame in rec.get("frames") or []:
                    for ev in frame.get("events") or []:
                        all_events.append(ev)
                        if ev.get("type") == "speech" and ev.get("text"):
                            texts.append(ev.get("text"))
                        elif ev.get("type") == "narrator" and ev.get("text") and not texts:
                            texts.append(ev.get("text"))
                item.update({
                    "finished": bool(rec.get("finished")),
                    "engine": rec.get("engine"),
                    "thinking": rec.get("thinking"),
                    "event_count": len(all_events) or item["event_count"],
                    "audio_count": len(rec.get("audio") or {}),
                    "text_count": sum(1 for ev in all_events
                                      if isinstance(ev.get("text"), str) and ev.get("text")),
                    "preview": (texts[0][:100] if texts else ""),
                })
            items.append(item)
            if limit and len(items) >= max(1, limit):
                break
        return items

    def get_record(self, sid: str) -> dict | None:
        if not SID_RE.match(sid or ""):
            return None
        with self._record_lock:
            return self._load_record(sid)


def _text_sha1(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8")).hexdigest()


def _pcm_duration_ok(pcm: bytes, text: str) -> bool:
    """旧缓存没有 sidecar 时的语速合理性校验，拦截固定 1.2s 测试占位音这类假缓存。"""
    if not pcm or len(pcm) % 2 or len(pcm) < 2 * 24000 * 0.4:
        return False
    dur = len(pcm) / 2 / 24000.0
    chars = len(re.sub(r"[\s！？。，、,.!?…：:；;“”‘’（）()【】\[\]—\-]", "", text or ""))
    if chars >= 4 and chars / max(dur, 0.001) > 5.8:
        return False
    return True


def _pcm_cache_valid(cache: Path, pcm: bytes, text: str) -> bool:
    """校验磁盘回放缓存：新缓存校验 sidecar 的文本哈希与字节数；旧缓存按语速兜底校验。"""
    if not pcm or len(pcm) % 2:
        return False
    meta_path = cache.with_suffix(".json")
    if meta_path.is_file():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            return (isinstance(meta, dict) and meta.get("text_sha1") == _text_sha1(text)
                    and int(meta.get("bytes") or 0) == len(pcm))
        except Exception:  # noqa: BLE001
            return False
    return _pcm_duration_ok(pcm, text)


def _write_pcm_cache(cache: Path, pcm: bytes, text: str) -> None:
    cache.parent.mkdir(parents=True, exist_ok=True)
    tmp = cache.with_name(f".{cache.name}.{time.time_ns()}.tmp")
    tmp.write_bytes(pcm)
    tmp.replace(cache)
    meta_path = cache.with_suffix(".json")
    meta_tmp = meta_path.with_name(f".{meta_path.name}.{time.time_ns()}.tmp")
    meta_tmp.write_text(json.dumps({"text_sha1": _text_sha1(text), "bytes": len(pcm)}, ensure_ascii=False),
                        encoding="utf-8")
    meta_tmp.replace(meta_path)


class AudioJob:
    __slots__ = ("sid", "ev_id", "text", "voice", "pcm", "error", "state", "event", "dropped")

    def __init__(self, sid: str, ev_id: str, text: str, voice: str):
        self.sid = sid
        self.ev_id = ev_id
        self.text = text
        self.voice = voice
        self.pcm = b""
        self.error: str | None = None
        self.state = "pending"          # pending / running / done / error / dropped
        self.event = threading.Event()
        self.dropped = False


class AudioJobs:
    """TTS 单飞任务队列（后台单 worker 线程）。

    - 同一 (sid, ev_id) 只合成一次；/audio 只等待结果，不再自己调 TTS（避免并发退化、避免客户端断开打断合成）。
    - 每局按最新一批事件预取（prefetch）：丢弃该局上一批未开始的任务，按顺序依次合成。
    - 每局只保留最新批次的 PCM；旧任务完成后即释放。
    """

    def __init__(self, tts: TtsClient, enabled: bool = True):
        self.tts = tts
        self.enabled = enabled
        self._cond = threading.Condition()
        self._queue: deque[AudioJob] = deque()
        self._jobs: dict[str, dict[str, AudioJob]] = {}
        self._stopped = False
        self._cache_dir: Path | None = None
        self._thread = threading.Thread(target=self._run, name="tts-worker", daemon=True)

    def set_cache_dir(self, path):
        """实时对局合成的 PCM 同步落盘缓存，回放时可直接复用原声，无需重新合成。"""
        self._cache_dir = Path(path)
        self._cache_dir.mkdir(parents=True, exist_ok=True)

    def release(self, sid: str, ev_id: str, job: AudioJob | None = None):
        """回放一次性单飞任务完成后释放内存条目（PCM 已由调用方写入磁盘缓存）。"""
        with self._cond:
            per = self._jobs.get(sid)
            if not per:
                return
            cur = per.get(ev_id)
            if cur is not None and (job is None or cur is job) and cur.state in ("done", "error", "dropped"):
                per.pop(ev_id, None)
            if not per:
                self._jobs.pop(sid, None)

    def start(self):
        self._thread.start()

    def stop(self):
        with self._cond:
            self._stopped = True
            self._cond.notify_all()

    def ensure(self, sid: str, ev_id: str, text: str, voice: str, promote: bool = True) -> AudioJob:
        """按需取任务（/audio 调用）。

        promote=True（首次按需请求）：把这份语音提到队首，并作废同局更早的 pending 预取任务
        （玩家已经跳过它们、不会再来要了）。这样玩家自己的发言 / 正在等的那句不用排在
        十几条预取语音后面——当前在合成的那句一结束就轮到它。仍是单 worker，不增加 TTS 并发。
        """
        with self._cond:
            per = self._jobs.setdefault(sid, {})
            job = per.get(ev_id)
            if job is not None and not job.dropped and job.state in ("pending", "running", "done"):
                if promote:
                    self._promote(job)
                    self._cond.notify()
                return job
            job = AudioJob(sid, ev_id, text, voice)
            per[ev_id] = job
            self._queue.append(job)
            if promote:
                self._promote(job)
            self._cond.notify()
            return job

    def _promote(self, job: AudioJob):
        """（持锁调用）按需任务插队：丢弃同局更早的 pending 预取，把自己挪到队首。"""
        per = self._jobs.get(job.sid) or {}
        cur = int(job.ev_id) if str(job.ev_id).isdigit() else None
        if cur is not None:
            for ev_id, other in list(per.items()):
                if other is job or other.state != "pending" or not str(ev_id).isdigit():
                    continue
                if int(ev_id) < cur:
                    other.state = "dropped"
                    other.event.set()
                    try:
                        self._queue.remove(other)
                    except ValueError:
                        pass
        if job.state == "pending":
            try:
                self._queue.remove(job)
            except ValueError:
                pass
            self._queue.appendleft(job)

    def prefetch(self, sid: str, items: list[tuple[str, str, str]]):
        """增量预取：把新产生的事件追加进该局的 TTS 队列。

        切片推进（每次 /advance 只生成 1~2 个事件）后不再丢弃上一片尚未合成的任务——
        否则正在等 /audio 的那句会被新一批挤成 dropped 重排，凭空多等几秒。
        只做容量上限：每局保留最近 40 个事件的任务，更早的释放 PCM。
        """
        with self._cond:
            per = self._jobs.setdefault(sid, {})
            for ev_id, text, voice in items:
                job = per.get(ev_id)
                if job is not None and not job.dropped and job.state in ("pending", "running", "done"):
                    continue
                job = AudioJob(sid, ev_id, text, voice)
                per[ev_id] = job
                self._queue.append(job)
            if len(per) > 40:
                def _key(item):
                    return int(item[0]) if item[0].isdigit() else 0
                for ev_id, job in sorted(per.items(), key=_key)[: len(per) - 40]:
                    del per[ev_id]
                    if job.state == "pending":
                        job.state = "dropped"
                        job.event.set()
                    elif job.state == "running":
                        job.dropped = True
            self._cond.notify()

    def _run(self):
        while True:
            with self._cond:
                while not self._stopped and not self._queue:
                    self._cond.wait(1.0)
                if self._stopped:
                    return
                job = self._queue.popleft()
                if job.state != "pending":
                    continue
                job.state = "running"
            pcm = b""
            err = None
            t0 = time.time()
            try:
                chunks = list(self.tts.stream_speak(job.text, job.voice, timeout=180.0))
                pcm = b"".join(chunks)
                if not pcm:
                    err = "语音合成结果为空"
            except Exception as exc:  # noqa: BLE001
                err = str(exc)
            with self._cond:
                if job.dropped:
                    job.state = "dropped"
                    job.pcm = b""
                    job.error = None
                elif err:
                    job.state = "error"
                    job.error = err
                else:
                    if self._cache_dir is not None and SID_RE.match(job.sid or ""):
                        try:
                            _write_pcm_cache(self._cache_dir / job.sid / f"{job.ev_id}.pcm", pcm, job.text)
                        except Exception as exc:  # noqa: BLE001
                            LOG.warning("缓存 TTS 音频失败 %s ev%s: %s", job.sid, job.ev_id, exc)
                    job.state = "done"
                    job.pcm = pcm
                job.event.set()
                per = self._jobs.get(job.sid)
                if per is not None and per.get(job.ev_id) is job and job.state == "dropped":
                    del per[job.ev_id]
            LOG.info("[tts-job] %s ev%s %d字 耗时%.1fs 音频%.1fs %s", job.sid, job.ev_id, len(job.text),
                     time.time() - t0, len(pcm) / 2 / 24000.0, "ok" if not err else f"ERR {err}")


def extract_speak_items(events) -> list[tuple[str, str, str]]:
    """从事件里挑出需要朗读的（旁白 / 角色发言），返回 (ev_id, 清洗后文本, voice_desc)。"""
    items: list[tuple[str, str, str]] = []
    for ev in events or []:
        etype = ev.get("type")
        if etype == "narrator":
            text = ev.get("text") or ""
            voice = roster.NARRATOR_VOICE
        elif etype == "speech" and ev.get("kind") != "wolf_chat":
            text = ev.get("text") or ""
            c = roster.BY_ID.get(ev.get("char") or "")
            if not c:
                continue
            voice = c["voice"]
        else:
            continue
        t = tts_text(text)
        if not t:
            continue
        items.append((str(ev["id"]), t, voice))
    return items


def schedule_prefetch(app, sid: str, events) -> None:
    if not app.get("tts_enabled"):
        return
    jobs: AudioJobs | None = app.get("audio_jobs")
    if jobs is None:
        return
    items = extract_speak_items(events)
    if items:
        jobs.prefetch(sid, items)


def ok(data: dict, status: int = 200) -> web.Response:
    return web.json_response(data, status=status)


def err(message: str, status: int = 400) -> web.Response:
    return web.json_response({"error": message}, status=status)


# ---------------------------------------------------------------------- 页面与静态资源
async def page_index(request):
    return web.FileResponse(WEB_DIR / "index.html", headers={"Cache-Control": "no-cache"})


async def page_debug_records(request):
    """调试用：快速查看所有对局记录文字（含未完成局），只读。"""
    return web.FileResponse(WEB_DIR / "debug_records.html", headers={"Cache-Control": "no-cache"})


async def page_static(request):
    rel = request.match_info["tail"]
    path = (WEB_DIR / rel).resolve()
    if not str(path).startswith(str(WEB_DIR.resolve())) or not path.is_file():
        raise web.HTTPNotFound()
    headers = {"Cache-Control": "no-cache"}
    return web.FileResponse(path, headers=headers)


async def page_v2_root(request):
    # 相对 Location：无论直连还是挂在公用服务的子路径反代下，都跳到 v2/
    raise web.HTTPFound("v2/")


async def page_v2_index(request):
    return web.FileResponse(V2_DIR / "index.html", headers={"Cache-Control": "no-cache"})


async def page_v2_static(request):
    rel = request.match_info["tail"]
    v2 = V2_DIR.resolve()
    path = (V2_DIR / rel).resolve()
    if not str(path).startswith(str(v2) + os.sep) and path != v2 / "index.html":
        raise web.HTTPNotFound()
    if not path.is_file():
        raise web.HTTPNotFound()
    return web.FileResponse(path, headers={"Cache-Control": "no-cache"})


async def page_xr_root(request):
    # 相对 Location：无论直连还是挂在公用服务的子路径反代下，都跳到 xr/
    raise web.HTTPFound("xr/")


async def page_xr_index(request):
    return web.FileResponse(XR_DIR / "index.html", headers={"Cache-Control": "no-cache"})


async def page_xr_static(request):
    rel = request.match_info["tail"]
    xr = XR_DIR.resolve()
    path = (XR_DIR / rel).resolve()
    if not str(path).startswith(str(xr) + os.sep) and path != xr / "index.html":
        raise web.HTTPNotFound()
    if not path.is_file():
        raise web.HTTPNotFound()
    return web.FileResponse(path, headers={"Cache-Control": "no-cache"})


async def page_assets(request):
    rel = request.match_info["tail"]
    path = (ASSETS_DIR / rel).resolve()
    if not str(path).startswith(str(ASSETS_DIR.resolve())) or not path.is_file():
        raise web.HTTPNotFound()
    return web.FileResponse(path, headers={"Cache-Control": "public, max-age=3600"})


async def page_frames_js(request):
    """RealFaceXG 标准版帧渲染器。

    在外部 studio-v2/ui/frames.js 基础上做一处小注入：把 preview / chat-frames 的 WS 地址
    改成相对 globalThis.__RF_FRAME_BASE__（默认仍为 location.href），这样 /xr/ 下的
    大厅对话也能复用同一套标准帧通道（../chat-frames），而不必新增一套代理路由。
    """
    path = REALFACE_UI / "frames.js"
    if not path.is_file():
        return web.Response(status=404, text="frames.js not found")
    src = path.read_text(encoding="utf-8")
    base = "globalThis.__RF_FRAME_BASE__ || location.href"
    repls = [
        ("image.src = (xr ? 'preview?xr=1&' : 'preview?') + new URLSearchParams(params)",
         "image.src = new URL((xr ? 'preview?xr=1&' : 'preview?') + new URLSearchParams(params), " + base + ").href"),
        ("new URL(xr ? 'preview-ws?xr=1' : 'preview-ws', location.href)",
         "new URL(xr ? 'preview-ws?xr=1' : 'preview-ws', " + base + ")"),
        ("new URL(path, location.href)",
         "new URL(path, " + base + ")"),
    ]
    for a, b in repls:
        src = src.replace(a, b)
    return web.Response(text=src, headers={"Content-Type": "text/javascript; charset=utf-8",
                                           "Cache-Control": "no-cache"})


async def page_game_lite_js(request):
    """轻量数字人浏览器包（RealFaceXG/studio-v2/ui/game-lite.js）：WebGL2 渲染 + 拼音口型，不依赖服务端人脸 worker。"""
    path = REALFACE_UI / "game-lite.js"
    if not path.is_file():
        return web.Response(status=404, text="game-lite.js not found")
    return web.FileResponse(path, headers={"Content-Type": "text/javascript; charset=utf-8",
                                           "Cache-Control": "no-cache"})


async def page_favicon(request):
    return web.Response(status=204)


# ---------------------------------------------------------------------- API
def _board_public(board: dict) -> dict:
    seats = []
    for role, count in board["roles"].items():
        seats.append({"role": role, "name": rules.ROLES[role]["name"], "count": count,
                      "desc": rules.ROLES[role]["short"]})
    return {
        "id": board["id"], "name": board["name"], "subtitle": board["subtitle"],
        "eyebrow": board.get("eyebrow", ""), "players": board["players"],
        "chips": list(board.get("chips") or []), "seats": seats,
        "roles": dict(board["roles"]), "rules_text": board["rules_text"],
        "sheriff": bool(board.get("sheriff")),
    }


async def api_meta(request):
    boards = [_board_public(b) for b in rules.BOARDS.values()]
    board = next(b for b in boards if b["id"] == rules.DEFAULT_BOARD)
    return ok({
        "characters": [roster.public_character(c) for c in roster.CHARACTERS],
        "board": board,
        "boards": boards,
        "default_board": rules.DEFAULT_BOARD,
        "rules_md": RULES_MD,
        "ai_mode": "llm" if request.app["llm_client"] else "stub",
        "llms": [{"id": sp["id"], "name": sp["name"], "short": sp["short"], "model": sp["model"],
                  "desc": sp["desc"], "thinking": bool(sp.get("thinking")),
                  "default": sp["id"] == DEFAULT_ENGINE} for sp in engine_specs()],
        "default_llm": DEFAULT_ENGINE,
        "thinking_options": THINKING_LEVELS,
        "default_thinking": DEFAULT_THINKING,
        "asr_enabled": bool(request.app["asr"].enabled),
        "human_speech_max": rules.MAX_HUMAN_SPEECH_CHARS,
    })


async def _collect_health(app):
    cache = app.get("_health_cache")
    now = time.time()
    if cache and now - cache["t"] < 2.0:
        return cache["data"]
    llm_client: LLMClient | None = app["llm_client"]
    if llm_client is None:
        llm_health = {"ok": False, "enabled": False, "model": "stub"}
    else:
        llm_health = await asyncio.to_thread(llm_client.health)
        llm_health["enabled"] = True
    tts: TtsClient = app["tts"]
    tts_health = {"enabled": app["tts_enabled"], **(await asyncio.to_thread(tts.health) if app["tts_enabled"] else {"available": False})}
    engines: list[dict] = []
    if app.get("llm_engines"):
        for sp in engine_specs():
            client = app["llm_engines"].get(sp["id"])
            if client is None:
                continue
            h = await asyncio.to_thread(client.health)
            engines.append({"id": sp["id"], "name": sp["name"], "model": sp["model"],
                            "ok": bool(h.get("ok") and h.get("has_model", True)),
                            "latency_ms": h.get("latency_ms"), "error": h.get("error")})
    data = {
        "ok": True,
        "llm": llm_health,
        "llms": engines,
        "llm_runtime": llm_runtime_status(),
        "tts": tts_health,
        "face": app["face"].status(),
        "asr": app["asr"].status(),
        "asr_calibrate": app["asr_calibrator"].status(),
        "sessions": len(app["store"].games),
    }
    app["_health_cache"] = {"t": now, "data": data}
    return data


async def api_health(request):
    # ?fresh=1 跳过 2s 缓存：前端等待标准版 worker 冷启动就绪时轮询用
    if request.query.get("fresh"):
        cache = request.app.get("_health_cache")
        if cache:
            cache["t"] = 0
    return ok(await _collect_health(request.app))


async def api_face_standard(request):
    """按需拉起 RealFaceXG 标准版 face worker（默认 lite 服务无需重启即可切标准版）。

    幂等且非阻塞：首次调用只负责启动子进程（冷启动约 2–8s），前端轮询 /api/health?fresh=1
    观察 face.standard_ready 变 true；服务端默认模式仍保持 lite，不影响其他用户。
    """
    face: FaceWorker = request.app["face"]
    if not face.enabled:
        return err("数字人已关闭（--no-face / face-mode=off），无法启用标准版", 409)
    ok_started = await asyncio.to_thread(face.ensure_worker)
    if not ok_started:
        return err(face.error or "标准版 RealFaceXG 启动失败", 503)
    return ok({"face": face.status()})


async def api_status(request):
    app = request.app
    health = await _collect_health(app)
    snap = app["presence"].snapshot()
    llm = health.get("llm") or {}
    llms = health.get("llms") or []
    tts = health.get("tts") or {}
    face = health.get("face") or {}
    asr = health.get("asr") or {}
    llm_ok = bool(llm.get("ok")) or any(bool(item.get("ok")) for item in llms)
    data = dict(snap)
    data.update({
        "ok": True,
        "components": {
            "llm": {
                "ok": llm_ok,
                "mode": "stub" if llm.get("enabled") is False else "llm",
                "models": [item.get("name") or item.get("id") for item in llms if item.get("ok")],
            },
            "tts": {
                "ok": bool(tts.get("available") and tts.get("enabled") is not False),
                "ready": bool(tts.get("ready")),
            },
            "asr": {
                "ok": bool(asr.get("ready")),
                "alive": bool(asr.get("alive")),
                "enabled": asr.get("enabled") is not False,
            },
            "face": {
                "ok": bool(face.get("ready")),
                "alive": bool(face.get("alive")),
                "enabled": face.get("enabled") is not False,
            },
        },
        "active_games": sum(1 for user in snap.get("users", []) if user.get("page") == "game"),
        "games": len(app["store"].games),
    })
    return ok(data)


async def api_presence(request):
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return err("请求格式无效")
    try:
        request.app["presence"].beat(body)
    except ValueError as exc:
        return err(str(exc))
    return ok({})


async def api_presence_leave(request):
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        body = {}
    if isinstance(body, dict):
        request.app["presence"].leave(body.get("id"))
    return ok({})


async def api_new_game(request):
    app = request.app
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return err("请求格式无效")
    avatar = body.get("avatar") if isinstance(body, dict) else None
    board_id = body.get("board") if isinstance(body, dict) else None
    if board_id in (None, ""):
        board_id = rules.DEFAULT_BOARD
    if not isinstance(board_id, str) or board_id not in rules.BOARDS:
        return err("请选择有效的版型")
    engine = body.get("engine") if isinstance(body, dict) else None
    if engine in (None, ""):
        engine = DEFAULT_ENGINE
    if not isinstance(engine, str) or get_engine(engine) is None:
        return err("请选择有效的 AI 引擎")
    spec = get_engine(engine) or {}
    thinking = body.get("thinking") if isinstance(body, dict) else None
    if spec.get("thinking"):
        if thinking in (None, ""):
            thinking = DEFAULT_THINKING
        if not isinstance(thinking, str) or thinking not in THINKING_IDS:
            return err("请选择有效的思考强度")
    else:
        thinking = None       # 不思考的引擎忽略该选项
    store: GameStore = app["store"]
    llm = store.llm_for(engine, thinking)
    sid = secrets.token_hex(8)
    try:
        game = await asyncio.to_thread(Game.new, sid, avatar, llm, board_id=board_id, engine=engine,
                                       thinking=thinking)
    except GameError as exc:
        return err(str(exc))
    initial_state = game.view()
    try:
        # 切片协议：开局只生成「第 1 夜，天黑请闭眼」这一步就立刻返回（more=True），
        # 后面的夜间行动由前端循环 POST /advance 一片片拉取并边生成边播放
        res = await asyncio.to_thread(game.advance, 0)
    except Exception as exc:  # noqa: BLE001
        LOG.exception("new game advance failed")
        return err(f"开局失败：{exc}", 500)
    app["store"].games[sid] = app["store"].attach(game)
    app["store"].save(game)
    try:
        ui = str(body.get("ui") or "v1") if isinstance(body, dict) else "v1"
        store.init_record(game, initial_state, ui=ui)
        store.record_frame(game, res, "new")
    except Exception as exc:  # noqa: BLE001
        LOG.warning("写入对局记录失败 %s: %s", sid, exc)
    schedule_prefetch(app, sid, res["events"])
    return ok({"sid": sid, **res, "busy": False})


async def _load(request):
    sid = request.match_info["sid"]
    game = request.app["store"].get(sid)
    if game is None:
        return sid, None, err("对局不存在或已过期", 404)
    return sid, game, None


async def api_state(request):
    sid, game, e = await _load(request)
    if e:
        return e
    store: GameStore = request.app["store"]
    if game.s.get("finished"):
        # 幂等兜底：对局已结束但赛后评选仍在 voting（例如旧存档恢复）→ 确保未投的 AI 已在后台投票
        game.start_vip_votes()
    payload = {"sid": sid, "events": [], "need": game.s["need"], "state": game.view(),
               "busy": store.is_busy(sid), "ev_seq": game.s["events_seq"]}
    since = request.query.get("since")
    if since is not None:
        # 增量补发：轮询 / 刷新时把上次之后产生的事件补上（前端按 id 去重）
        try:
            since_id = int(since)
        except ValueError:
            since_id = 0
        payload["events"] = [ev for ev in game.events_log if ev["id"] > since_id]
    return ok(payload)


async def api_advance(request):
    sid, game, e = await _load(request)
    if e:
        return e
    store: GameStore = request.app["store"]
    if store.is_busy(sid):
        # 已有动作 / AI 推演在途：不再排队等锁，直接让前端进入“思考中”轮询
        return ok({"sid": sid, "events": [], "need": game.s["need"], "state": game.view(), "busy": True})
    store.mark_busy(sid)
    try:
        async with store.lock(sid):
            if game.s["need"] is None and not game.s["finished"]:
                try:
                    # 切片协议：每次 /advance 最多推 1 批 LLM（一次 AI 发言 / 一次夜间行动 / 一波 ≤4 张票），
                    # 十几秒内必回；more=True 由前端最多提前 1 片预取（与当前语音并行），不得连续跑完后续几天
                    res = await asyncio.to_thread(game.advance, 1)
                except Exception as exc:  # noqa: BLE001
                    LOG.exception("advance failed")
                    return err(f"推进失败：{exc}", 500)
                store.save(game)
                try:
                    store.record_frame(game, res, "advance")
                except Exception as exc:  # noqa: BLE001
                    LOG.warning("写入对局记录失败 %s: %s", sid, exc)
                schedule_prefetch(request.app, sid, res["events"])
                return ok({"sid": sid, **res, "busy": False})
            return ok({"sid": sid, "events": [], "need": game.s["need"], "state": game.view(),
                       "busy": False, "more": False})
    finally:
        store.unmark_busy(sid)


async def api_action(request):
    sid, game, e = await _load(request)
    if e:
        return e
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return err("请求格式无效")
    if not isinstance(body, dict):
        return err("请求格式无效")
    store: GameStore = request.app["store"]
    if store.is_busy(sid):
        return ok({"error": "AI 玩家正在思考中，请稍候…", "code": "busy", "sid": sid,
                   "events": [], "need": game.s["need"], "state": game.view(), "busy": True}, 409)
    store.mark_busy(sid)
    try:
        async with store.lock(sid):
            try:
                # 切片协议：/action 只做「记录你的动作 + 立即返回你的事件」（budget=0，毫秒级返回），
                # AI 玩家的后续推演由前端紧跟着循环 POST /advance 一片片拉取，
                # 玩家不用盯着「正在发送你的发言…」干等几十秒~几分钟
                res = await asyncio.to_thread(game.submit, body, 0)
            except ConflictError as exc:
                # 带上最新状态，方便前端同步
                return ok({"error": str(exc), "code": "conflict", "sid": sid,
                           "events": [], "need": game.s["need"], "state": game.view(), "busy": False}, 409)
            except GameError as exc:
                return err(str(exc), 400)
            except Exception as exc:  # noqa: BLE001
                LOG.exception("action failed")
                return err(f"操作失败：{exc}", 500)
            store.save(game)
            try:
                store.record_frame(game, res, "action")
            except Exception as exc:  # noqa: BLE001
                LOG.warning("写入对局记录失败 %s: %s", sid, exc)
            schedule_prefetch(request.app, sid, res["events"])
            return ok({"sid": sid, **res, "busy": False})
    finally:
        store.unmark_busy(sid)


async def api_explode(request):
    """狼人自爆（打断操作）：人类狼人在白天发言阶段（含 AI 正在发言 / PK 发言时）随时可自爆——
    亮明身份立即出局，当天剩余发言与投票全部终止，直接进入黑夜。

    与 /advance、/action 不同：即使对局正忙（在途的 /advance 切片正在生成 AI 发言）也不拒绝，
    而是排到对局锁后面等它结束（最多 1 片 LLM，通常几秒），拿到锁后立刻结算自爆。
    """
    sid, game, e = await _load(request)
    if e:
        return e
    store: GameStore = request.app["store"]
    store.mark_busy(sid)
    try:
        async with store.lock(sid):
            try:
                res = await asyncio.to_thread(game.explode, 0)
            except ConflictError as exc:
                return ok({"error": str(exc), "code": "conflict", "sid": sid,
                           "events": [], "need": game.s["need"], "state": game.view(), "busy": False}, 409)
            except GameError as exc:
                return err(str(exc), 400)
            except Exception as exc:  # noqa: BLE001
                LOG.exception("explode failed")
                return err(f"自爆失败：{exc}", 500)
            store.save(game)
            try:
                store.record_frame(game, res, "explode")
            except Exception as exc:  # noqa: BLE001
                LOG.warning("写入对局记录失败 %s: %s", sid, exc)
            schedule_prefetch(request.app, sid, res["events"])
            return ok({"sid": sid, **res, "busy": False})
    finally:
        store.unmark_busy(sid)


async def api_vip_vote(request):
    """赛后评选：人类提交「本局 VIP」+「本局背锅侠」两票。全体 AI 的票在对局结束时已在后台并行投出；
    若此刻 AI 还没投完，本接口不阻塞——立即返回 state.vip.status=voting（带 voted/total/human_voted 进度），
    前端轮询 /state 直到 done（后台最后一张票落定时自动结算并落盘）。"""
    sid, game, e = await _load(request)
    if e:
        return e
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return err("请求格式无效")
    if not isinstance(body, dict):
        return err("请求格式无效")
    store: GameStore = request.app["store"]
    if store.is_busy(sid):
        return ok({"error": "AI 玩家正在投票中，请稍候…", "code": "busy", "sid": sid,
                   "events": [], "need": game.s["need"], "state": game.view(), "busy": True}, 409)
    store.mark_busy(sid)
    try:
        async with store.lock(sid):
            try:
                view = await asyncio.to_thread(game.vip_vote, body.get("target"), body.get("scapegoat"))
            except ConflictError as exc:
                return ok({"error": str(exc), "code": "conflict", "sid": sid,
                           "events": [], "need": game.s["need"], "state": game.view(), "busy": False}, 409)
            except GameError as exc:
                return err(str(exc), 400)
            except Exception as exc:  # noqa: BLE001
                LOG.exception("vip vote failed")
                return err(f"赛后评选失败：{exc}", 500)
            store.save(game)
            try:
                store.record_frame(game, {"events": [], "need": game.s["need"], "state": view}, "vip")
            except Exception as exc:  # noqa: BLE001
                LOG.warning("写入对局记录失败 %s: %s", sid, exc)
            return ok({"sid": sid, "events": [], "need": game.s["need"], "state": view, "busy": False})
    finally:
        store.unmark_busy(sid)


def _lobby_chat_system_prompt(c: dict) -> str:
    """大厅 RealFaceXG 闲聊：沿用角色人设 / 说话风格，只约束当前 1v1 对话。"""
    return (
        f"你正在《AI 狼人杀》的选角大厅里，以角色「{c['name']}」的身份和玩家闲聊。\n"
        f"基本资料：{c.get('age')}岁，{c.get('gender')}，{c.get('job')}，{c.get('tagline')}。\n"
        f"人设：{c.get('persona')}\n"
        f"说话风格：{c.get('style')}\n"
        "要求：\n"
        "1. 始终以第一人称、自然口语化地扮演这个角色，不要跳出角色，不要提到自己是 AI、模型或程序。\n"
        "2. 不要复述或谈论“系统提示”“人设设定”“提示词”等内部设定，也不要替玩家做决定。\n"
        "3. 回复简短自然，通常 1–3 句、20–90 个汉字，适合直接朗读；除非玩家请你展开讲。\n"
        "4. 可以聊生活、职业、狼人杀心得或玩家抛来的话题，保持这个角色的性格与说话习惯。\n"
        "5. 只输出角色要说的正文，不要加角色名前缀、动作旁白或 Markdown 标记。"
    )


LOBBY_CHAT_MAX_HISTORY = 12
LOBBY_CHAT_MAX_INPUT = 500


async def api_lobby_chat(request):
    """大厅聊天：按角色人设闲聊（不走对局状态，不携带任何对局/身份信息）。

    返回纯文本回复，前端再调 /api/lobby/chat/audio 用该角色音色朗读。
    """
    app = request.app
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return err("请求格式无效")
    if not isinstance(body, dict):
        return err("请求格式无效")
    c = roster.BY_ID.get(str(body.get("char") or ""))
    if not c:
        return err("未知角色")
    message = str(body.get("message") or "").strip()
    if not message:
        return err("说点什么吧")
    if len(message) > LOBBY_CHAT_MAX_INPUT:
        return err(f"一次最多输入 {LOBBY_CHAT_MAX_INPUT} 字")
    history = body.get("history")
    msgs: list[dict] = [{"role": "system", "content": _lobby_chat_system_prompt(c)}]
    if isinstance(history, list):
        for item in history[-LOBBY_CHAT_MAX_HISTORY:]:
            if not isinstance(item, dict):
                continue
            role = item.get("role")
            content = str(item.get("content") or "").strip()
            if role in ("user", "assistant") and content:
                msgs.append({"role": role, "content": content[:600]})
    msgs.append({"role": "user", "content": message})
    engine = str(body.get("engine") or "").strip() or None
    store: GameStore = app["store"]
    # 闲聊不需要长思考：DeepSeek 走 none、本地 Qwen 忽略思考档位，保证首句响应速度。
    client = store.llm_for(engine, "none")
    if client is None:
        return err("当前为启发式测试模式（未接大模型），无法角色对话", 503)
    t0 = time.time()
    try:
        reply = await asyncio.to_thread(client.complete, msgs, 0.85, 220)
    except Exception as exc:  # noqa: BLE001
        LOG.warning("大厅对话 LLM 失败 char=%s engine=%s: %s", c["id"], engine, exc)
        return err("角色暂时没有回应，请稍后再试", 502)
    reply = re.sub(r"\s+", " ", str(reply or "")).strip()
    # 先清掉 Markdown 粗体/代码标记，再去掉模型可能加上的角色名前缀，顺序反过来会漏掉 **名字**： 形式
    reply = reply.replace("**", "").replace("`", "").strip()
    reply = re.sub(rf"^\s*{re.escape(c['name'])}\s*[:：]\s*", "", reply).strip()
    if not reply:
        return err("角色暂时没有回应，请再说一次", 502)
    if len(reply) > 500:
        reply = reply[:500].rstrip() + "…"
    return ok({
        "char": c["id"],
        "reply": reply,
        "engine": getattr(client, "engine_id", None) or engine,
        "model": getattr(client, "model", None),
        "elapsed_ms": round((time.time() - t0) * 1000),
    })


async def api_lobby_chat_audio(request):
    """大厅聊天 TTS：用该角色的音色流式返回 24kHz PCM16，供前端实时驱动数字人口型。"""
    app = request.app
    if not app.get("tts_enabled"):
        return err("语音合成未启用", 503)
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return err("请求格式无效")
    if not isinstance(body, dict):
        return err("请求格式无效")
    c = roster.BY_ID.get(str(body.get("char") or ""))
    if not c:
        return err("未知角色")
    text = tts_text(str(body.get("text") or ""))[:600]
    if not text:
        return err("没有可朗读的内容")
    tts: TtsClient = app["tts"]

    def _start():
        gen = tts.stream_speak(text, c["voice"], timeout=120.0)
        try:
            first = next(gen)
        except StopIteration:
            first = b""
        return gen, first

    try:
        gen, first = await asyncio.to_thread(_start)
    except Exception as exc:  # noqa: BLE001
        LOG.warning("大厅对话 TTS 启动失败 char=%s: %s", c["id"], exc)
        return err("语音合成暂时不可用", 502)
    if not first:
        try:
            await asyncio.to_thread(gen.close)
        except Exception:  # noqa: BLE001
            pass
        return err("语音合成结果为空", 502)
    resp = web.StreamResponse(headers={
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    })
    await resp.prepare(request)
    try:
        await resp.write(first)
        while True:
            chunk = await asyncio.to_thread(next, gen, None)
            if chunk is None:
                break
            await resp.write(chunk)
        await resp.write_eof()
    except (ConnectionResetError, asyncio.CancelledError):
        pass
    finally:
        try:
            await asyncio.to_thread(gen.close)
        except Exception:  # noqa: BLE001
            pass
    return resp


async def api_asr(request):
    """玩家语音识别：接收前端解码好的 16kHz 单声道 PCM16（或 WAV），转发给本地 ASR worker，
    再经狼人杀术语校准（词典快路径 + LLM 语境纠错，见 engine/asr_fix.py）后返回前端确认。

    可选 ?sid=... 带上当前对局上下文（板子 / 阶段 / 存活座位）帮助 LLM 消歧；
    校准失败只回退到词典结果或原文，绝不影响识别结果返回。
    返回：text（校准后文本，前端直接用）、raw（ASR 原文）、changed、source（llm/dict/none）、
    engine、fixes（[{from,to}] 改动片段，给前端提示「已校准：饮水→银水」）、elapsed_ms、duration。"""
    app = request.app
    asr: AsrWorker = app["asr"]
    if not asr.enabled:
        return err("语音识别未启用", 503)
    if not asr.ready:
        return err("语音识别服务正在启动，请稍后再试", 503)
    try:
        body = await request.read()
    except Exception:  # noqa: BLE001
        return err("音频读取失败")
    if not body or len(body) < 6400:  # < 0.2s
        return err("录音太短，请按住说完整一句话")
    if len(body) > 16 * 1024 * 1024:
        return err("录音过长，请控制在 60 秒以内")
    # FleetHarness 统一 ASR：/v1/asr 同时接受 WAV（audio/wav）与 16k 单声道 PCM16（audio/pcm）
    ctype = "audio/wav" if body[:4] == b"RIFF" else "audio/pcm"
    try:
        async with app["http"].post(asr.base_url + "/v1/asr", data=body,
                                    headers={"Content-Type": ctype, "X-FH-App": "werewolf"},
                                    timeout=ClientTimeout(total=120)) as r:
            data = await r.json(content_type=None)
            status = r.status
    except Exception as exc:  # noqa: BLE001
        LOG.warning("ASR 请求失败: %s", exc)
        return err("语音识别服务暂时不可用", 502)
    if status != 200:
        message = data.get("error") if isinstance(data, dict) else None
        if status in (429, 503, 504):
            # FleetHarness 未就绪 / 显存排队 / 队列已满：按「暂时不可用」提示前端稍后再试
            return err(message or "语音识别服务正在启动，请稍后再试", 503)
        return err(message or "语音识别失败", 502)
    raw_text = data.get("text") or ""
    ctx = None
    sid = (request.query.get("sid") or "").strip()
    if sid and SID_RE.match(sid):
        try:
            game = app["store"].get(sid)
            if game is not None:
                ctx = asr_fix.context_from_game(game)
        except Exception as exc:  # noqa: BLE001
            LOG.debug("ASR 校准取对局上下文失败: %s", exc)
    calibrator: AsrCalibrator = app["asr_calibrator"]
    res = await asyncio.to_thread(calibrator.calibrate, raw_text, ctx)
    return ok({"text": res["text"], "raw": res["raw"], "changed": res["changed"],
               "source": res["source"], "engine": res["engine"], "fixes": res["fixes"],
               "elapsed_ms": res["elapsed_ms"], "duration": data.get("duration"),
               "provider": data.get("provider"), "model": data.get("model")})


async def api_audio(request):
    """按事件 id 返回 24kHz PCM16 语音：等待后台单飞任务合成完毕（同事件只合成一次）。"""
    sid, game, e = await _load(request)
    if e:
        return e
    app = request.app
    if not app["tts_enabled"]:
        return err("语音服务未启用", 503)
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return err("请求格式无效")
    ev_id = str(body.get("event")) if isinstance(body, dict) and body.get("event") is not None else None
    info = game.s["event_store"].get(ev_id) if ev_id else None
    if not info or not info.get("text"):
        return err("没有找到对应的语音事件", 404)
    text = tts_text(info["text"])
    char = info.get("char")
    if char == "__narrator__":
        voice = roster.NARRATOR_VOICE
    else:
        c = roster.BY_ID.get(char or "")
        if not c:
            return err("未知角色", 400)
        voice = c["voice"]
    if not text:
        return err("语音文本为空", 502)
    jobs: AudioJobs = app["audio_jobs"]
    job = None
    for attempt in range(6):
        # 首次按需请求插队（提到队首 + 作废旧预取）；被挤掉后重新排队不再插队，避免来回顶
        job = jobs.ensure(sid, ev_id, text, voice, promote=(attempt == 0))
        while not job.event.is_set():
            await asyncio.sleep(0.03)
            if request.transport is None or request.transport.is_closing():
                return err("客户端已断开", 499)  # 用户已跳过这句：别让僵尸请求继续等
        if job.state == "done":
            break
        if job.state == "dropped":
            continue  # 被更新的预取批次挤掉：重新排队
        LOG.warning("TTS 合成失败 %s ev%s: %s", sid, ev_id, job.error)
        return err(f"语音合成失败：{job.error or '未知错误'}", 502)
    if job is None or job.state != "done":
        return err("语音合成被中断，请重试", 502)
    pcm = job.pcm
    resp = web.StreamResponse(status=200, headers={
        "Content-Type": "audio/L16; rate=24000; channels=1",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
        "X-TTS-Chars": str(len(text)),
        "X-TTS-Bytes": str(len(pcm)),
    })
    try:
        await resp.prepare(request)
        for i in range(0, len(pcm), 32768):
            await resp.write(pcm[i:i + 32768])
        await resp.write_eof()
    except (ConnectionResetError, asyncio.CancelledError, RuntimeError, OSError):
        pass  # 客户端中止：静默结束（后台任务继续完成，再次请求直接命中内存）
    return resp


# ---------------------------------------------------------------------- 完整记录 / 回放 API
async def api_records_list(request):
    """历史回放列表：只列出已结束且有完整记录的局，按最近结束排序。"""
    store: GameStore = request.app["store"]
    try:
        limit = int(request.query.get("limit", "30"))
    except (TypeError, ValueError):
        limit = 30
    limit = max(1, min(limit, 100))
    records = await asyncio.to_thread(store.list_records, limit)
    return ok({"records": records})


async def api_debug_records(request):
    """调试页数据：列出所有记录（含未完成），带首句预览与文字/音频计数。"""
    store: GameStore = request.app["store"]
    records = await asyncio.to_thread(store.list_records, 0, True, True)
    return ok({"records": records})


async def api_record_get(request):
    """取整局回放记录（含 initial_state、带事件与状态快照的 frames、音频文本索引）。"""
    sid = request.match_info["sid"]
    rec = await asyncio.to_thread(request.app["store"].get_record, sid)
    if rec is None:
        return err("回放记录不存在或尚未保存", 404)
    return ok(rec)


async def api_record_download(request):
    """导出回放记录 JSON 文件，便于归档/分享。"""
    sid = request.match_info["sid"]
    store: GameStore = request.app["store"]
    rec = await asyncio.to_thread(store.get_record, sid)
    if rec is None:
        return err("回放记录不存在或尚未保存", 404)
    body = json.dumps(rec, ensure_ascii=False, indent=2)
    return web.Response(text=body, content_type="application/json", headers={
        "Content-Disposition": f'attachment; filename="werewolf-{sid}.json"',
        "Cache-Control": "no-store",
    })


async def api_record_audio(request):
    """回放语音：优先读实时对局期间落盘的原声 PCM；缺失时按记录文本用同一音色补合成并缓存。"""
    sid = request.match_info["sid"]
    app = request.app
    store: GameStore = app["store"]
    if not app["tts_enabled"]:
        return err("语音服务未启用", 503)
    rec = await asyncio.to_thread(store.get_record, sid)
    if rec is None:
        return err("回放记录不存在", 404)
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return err("请求格式无效")
    ev_id = str(body.get("event")) if isinstance(body, dict) and body.get("event") is not None else None
    if not ev_id:
        return err("没有找到对应的语音事件", 404)
    info = (rec.get("audio") or {}).get(ev_id)
    if not isinstance(info, dict) or not info.get("text"):
        return err("没有找到对应的语音事件", 404)
    text = tts_text(info["text"])
    char = info.get("char")
    if char == "__narrator__":
        voice = roster.NARRATOR_VOICE
    else:
        c = roster.BY_ID.get(char or "")
        if not c:
            return err("未知角色", 400)
        voice = c["voice"]
    if not text:
        return err("语音文本为空", 502)
    cache = store.audio_path(sid, ev_id)
    cache_enabled = bool(app.get("audio_cache_enabled"))
    pcm = b""
    if cache_enabled and cache.is_file():
        try:
            cached = cache.read_bytes()
        except OSError:
            cached = b""
        if _pcm_cache_valid(cache, cached, text):
            pcm = cached
        else:
            # 旧版 stub E2E 留下的占位假音频 / 文本不匹配缓存：丢弃并重新合成真实语音
            try:
                cache.unlink(missing_ok=True)
                cache.with_suffix(".json").unlink(missing_ok=True)
            except OSError:
                pass
            LOG.warning("回放音频缓存无效，已丢弃并重新合成：%s ev%s", sid, ev_id)
    if not pcm:
        jobs: AudioJobs = app["audio_jobs"]
        job = None
        # 每个事件独立单飞队列，避免回放预取后一个事件时把前一个 pending 任务挤掉
        job_sid = f"rec:{sid}:{ev_id}"
        for attempt in range(6):
            job = jobs.ensure(job_sid, ev_id, text, voice, promote=(attempt == 0))
            while not job.event.is_set():
                await asyncio.sleep(0.03)
                if request.transport is None or request.transport.is_closing():
                    return err("客户端已断开", 499)
            if job.state == "done":
                break
            if job.state == "dropped":
                continue
            LOG.warning("回放 TTS 合成失败 %s ev%s: %s", sid, ev_id, job.error)
            return err(f"语音合成失败：{job.error or '未知错误'}", 502)
        if job is None or job.state != "done":
            return err("语音合成被中断，请重试", 502)
        pcm = job.pcm
        if cache_enabled:
            try:
                _write_pcm_cache(cache, pcm, text)
            except OSError as exc:
                LOG.warning("缓存回放音频失败 %s ev%s: %s", sid, ev_id, exc)
        jobs.release(job_sid, ev_id, job)
    resp = web.StreamResponse(status=200, headers={
        "Content-Type": "audio/L16; rate=24000; channels=1",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
        "X-TTS-Chars": str(len(text)),
        "X-TTS-Bytes": str(len(pcm)),
        "Content-Length": str(len(pcm)),
    })
    try:
        await resp.prepare(request)
        for i in range(0, len(pcm), 32768):
            await resp.write(pcm[i:i + 32768])
        await resp.write_eof()
    except (ConnectionResetError, asyncio.CancelledError, RuntimeError, OSError):
        pass
    return resp


# ---------------------------------------------------------------------- RealFaceXG 代理
async def proxy_preview(request):
    face: FaceWorker = request.app["face"]
    if not face.ready:
        return web.Response(status=503, text="face worker not ready")
    qs = request.query_string
    # FleetHarness 兼容别名：GET /preview → GET /v1/face/frame（标准版 LivePortrait）
    url = face.base_url + "/preview" + (("?" + qs) if qs else "")
    try:
        async with request.app["http"].get(url, headers={"X-FH-App": "werewolf"},
                                           timeout=ClientTimeout(total=30)) as r:
            body = await r.read()
            return web.Response(body=body, status=r.status, content_type=r.content_type,
                                headers={"Cache-Control": "no-store"})
    except Exception as exc:  # noqa: BLE001
        LOG.warning("preview proxy failed: %s", exc)
        return web.Response(status=503, text="face worker unavailable")


async def proxy_chat_frames(request):
    """把浏览器的 /chat-frames（及 /v2/chat-frames）WebSocket 透传到 FleetHarness。

    FleetHarness 的 WS /chat-frames 是 /v1/face/chat-frames 的兼容别名，协议与旧 RealFaceXG
    完全一致（sentence/PCM/time ↔ float32 time + JPEG）。这里只做双向字节转发。
    """
    face: FaceWorker = request.app["face"]
    ws_server = web.WebSocketResponse(max_msg_size=0, heartbeat=20)
    await ws_server.prepare(request)
    if not face.ready:
        await ws_server.close(code=1011, message=b"face worker not ready")
        return ws_server
    try:
        # FleetHarness 兼容别名：WS /chat-frames → WS /v1/face/chat-frames（协议透传）
        ws_client = await request.app["http"].ws_connect(
            face.base_url + "/chat-frames", max_msg_size=0, heartbeat=20,
            headers={"Origin": face.base_url, "X-FH-App": "werewolf"},
            timeout=ClientWSTimeout(ws_close=10))
    except Exception as exc:  # noqa: BLE001
        LOG.warning("chat-frames connect failed: %s", exc)
        await ws_server.close(code=1011, message=b"face worker unavailable")
        return ws_server

    async def c2w():
        try:
            async for msg in ws_server:
                if msg.type == WSMsgType.TEXT:
                    await ws_client.send_str(msg.data)
                elif msg.type == WSMsgType.BINARY:
                    await ws_client.send_bytes(msg.data)
                elif msg.type in (WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.ERROR):
                    break
        except Exception:  # noqa: BLE001
            pass
        finally:
            if not ws_client.closed:
                await ws_client.close()

    async def w2c():
        try:
            async for msg in ws_client:
                if msg.type == WSMsgType.TEXT:
                    await ws_server.send_str(msg.data)
                elif msg.type == WSMsgType.BINARY:
                    await ws_server.send_bytes(msg.data)
                elif msg.type in (WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.ERROR):
                    break
        except Exception:  # noqa: BLE001
            pass
        finally:
            if not ws_server.closed:
                await ws_server.close()

    await asyncio.gather(c2w(), w2c(), return_exceptions=True)
    return ws_server


# ---------------------------------------------------------------------- 生命周期
async def on_startup(app):
    app["http"] = ClientSession()
    app["store"] = GameStore(app["llm_client"], app.get("llm_engines") or {})
    if app.get("audio_cache_enabled"):
        app["audio_jobs"].set_cache_dir(app["store"].audio_cache_dir)
    face: FaceWorker = app["face"]
    if face.enabled:
        await asyncio.to_thread(face.start)
        LOG.info("数字人：%s（FleetHarness %s）",
                 "轻量版（浏览器内 WebGL2 渲染，标准版由 FleetHarness 提供）" if face.mode == "lite"
                 else "标准版（FleetHarness LivePortrait 帧流）", face.fleet_url)
    asr: AsrWorker = app["asr"]
    if asr.enabled:
        await asyncio.to_thread(asr.start)
        LOG.info("语音识别：FleetHarness %s（components.asr → /v1/asr）", asr.fleet_url)
    if app["tts_enabled"]:
        app["audio_jobs"].start()
    if app["tts_enabled"] and app["prewarm"]:
        async def prewarm_one():
            # 顺序预热开局常用旁白：把锚点音色、常用短句缓存全部就绪，避免开局前几句发音异常
            lines = ["第1夜，天黑请闭眼。", "天亮了，昨晚是平安夜。", "第1天，从 1 号开始发言。", "发言结束，现在开始投票。"]
            try:
                t0 = time.time()
                for line in lines:
                    for _ in app["tts"].stream_speak(line, roster.NARRATOR_VOICE):
                        pass
                LOG.info("旁白音色预热完成 %.2fs（%d 句）", time.time() - t0, len(lines))
            except Exception as exc:  # noqa: BLE001
                LOG.warning("旁白音色预热失败：%s", exc)
        asyncio.create_task(prewarm_one())


async def on_cleanup(app):
    jobs: AudioJobs | None = app.get("audio_jobs")
    if jobs is not None:
        jobs.stop()
    face: FaceWorker = app["face"]
    face.stop()
    asr: AsrWorker = app["asr"]
    asr.stop()
    http: ClientSession | None = app.get("http")
    if http and not http.closed:
        await http.close()


def build_app(llm_client, tts_enabled=True, face_enabled=True, prewarm=False, tts_url=None,
              asr_enabled=False, face_mode=None, audio_cache=None, fleet_url=None):
    app = web.Application(client_max_size=16 * 1024 * 1024)
    app["llm_client"] = llm_client
    engines: dict[str, LLMClient] = {}
    if llm_client is not None:
        engines[DEFAULT_ENGINE] = llm_client
        for sp in engine_specs():
            if sp["id"] not in engines:
                try:
                    engines[sp["id"]] = LLMClient.for_engine(sp["id"])
                except Exception:  # noqa: BLE001
                    pass
    app["llm_engines"] = engines
    app["tts_enabled"] = tts_enabled
    app["fleet_url"] = (fleet_url or os.environ.get("WEREWOLF_FLEET_URL")
                        or os.environ.get("FLEET_HARNESS_URL") or "http://127.0.0.1:8795").rstrip("/")
    app["tts"] = TtsClient(tts_url or fleet_url or app["fleet_url"])
    app["audio_jobs"] = AudioJobs(app["tts"], enabled=tts_enabled)
    # 只有真实对局服务才把实时 TTS 落盘成回放缓存；--stub 测试服务/隔离测试不写生产缓存，避免假 TTS 污染历史回放
    app["audio_cache_enabled"] = (llm_client is not None) if audio_cache is None else bool(audio_cache)
    # face_mode: lite=浏览器内轻量渲染 / standard=FleetHarness RealFaceXG 标准版帧流 / off=关闭。
    # 默认 face_enabled=True → standard（保持 build_app 既有语义）；main() 默认 lite。
    # 两者都不再拉起本地子进程：标准版 worker 由 FleetHarness 统一托管。
    app["face"] = FaceWorker(enabled=face_enabled, mode=face_mode, fleet_url=app["fleet_url"])
    app["asr"] = AsrWorker(enabled=asr_enabled, fleet_url=app["fleet_url"])
    # ASR 术语校准：stub/无 LLM 的测试环境只有词典快路径；真实模式走 本地 Qwen4 → DeepSeek(关思考)
    app["asr_calibrator"] = AsrCalibrator.from_env(with_llm=llm_client is not None)
    app["presence"] = PresenceBoard(visits_path=DATA_DIR / "presence_visits.json")
    app["prewarm"] = prewarm
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)

    app.router.add_get("/", page_index)
    app.router.add_get("/debug/records", page_debug_records)
    app.router.add_get("/debug/records/", page_debug_records)
    app.router.add_get("/favicon.ico", page_favicon)
    app.router.add_get("/static/{tail:.*}", page_static)
    app.router.add_get("/assets/{tail:.*}", page_assets)
    app.router.add_get("/rf/frames.js", page_frames_js)
    app.router.add_get("/rf/game-lite.js", page_game_lite_js)
    app.router.add_get("/preview", proxy_preview)
    app.router.add_get("/chat-frames", proxy_chat_frames)

    # UI v2（RealFaceXG 风格全屏人脸版）：接口与 v1 完全共用，仅多一套页面与口型帧通道
    app.router.add_get("/v2", page_v2_root)
    app.router.add_get("/v2/", page_v2_index)
    app.router.add_get("/v2/chat-frames", proxy_chat_frames)
    app.router.add_get("/v2/preview", proxy_preview)   # frames.js 用相对路径请求 preview
    app.router.add_get("/v2/{tail:.*}", page_v2_static)

    # UI XR（WebXR 沉浸式 3D 牌桌，基于 v1 玩法与 API）：同一套后端、同一套事件与规则
    app.router.add_get("/xr", page_xr_root)
    app.router.add_get("/xr/", page_xr_index)
    app.router.add_get("/xr/{tail:.*}", page_xr_static)

    app.router.add_get("/api/meta", api_meta)
    app.router.add_get("/api/health", api_health)
    app.router.add_get("/api/status", api_status)
    app.router.add_post("/api/face/standard", api_face_standard)
    app.router.add_post("/api/presence", api_presence)
    app.router.add_post("/api/presence-leave", api_presence_leave)
    app.router.add_post("/api/game/new", api_new_game)
    app.router.add_get("/api/game/{sid}/state", api_state)
    app.router.add_post("/api/game/{sid}/advance", api_advance)
    app.router.add_post("/api/game/{sid}/action", api_action)
    app.router.add_post("/api/game/{sid}/explode", api_explode)
    app.router.add_post("/api/game/{sid}/vip-vote", api_vip_vote)
    app.router.add_post("/api/game/{sid}/audio", api_audio)
    app.router.add_get("/api/records", api_records_list)
    app.router.add_get("/api/debug/records", api_debug_records)
    app.router.add_get("/api/records/{sid}", api_record_get)
    app.router.add_get("/api/records/{sid}/download", api_record_download)
    app.router.add_post("/api/records/{sid}/audio", api_record_audio)
    app.router.add_post("/api/lobby/chat", api_lobby_chat)
    app.router.add_post("/api/lobby/chat/audio", api_lobby_chat_audio)
    app.router.add_post("/api/asr", api_asr)
    return app


def main():
    global DATA_DIR, SESSIONS_DIR
    parser = argparse.ArgumentParser(description="AI 狼人杀服务")
    parser.add_argument("--host", default=os.environ.get("WEREWOLF_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("WEREWOLF_PORT", "8090")))
    parser.add_argument("--unix-socket", default=os.environ.get("WEREWOLF_SOCKET", ""),
                        help="改用 Unix 域套接字监听（不占 TCP 端口，由同源 Web 服务反向代理）")
    parser.add_argument("--stub", action="store_true", help="不调用 LLM，使用启发式 AI（测试用）")
    parser.add_argument("--no-face", action="store_true", help="不启用数字人（等同 --face-mode off）")
    parser.add_argument("--face-mode", choices=("lite", "standard", "off"), default=None,
                        help="数字人模式：lite=浏览器内轻量渲染（默认，不启动 face worker）；"
                             "standard=服务端 RealFaceXG 帧渲染；off=关闭。也可用 WEREWOLF_FACE_MODE 指定")
    parser.add_argument("--no-tts", action="store_true", help="关闭 TTS 接口")
    parser.add_argument("--no-asr", action="store_true", help="关闭 ASR 语音识别 worker")
    parser.add_argument("--prewarm", action="store_true", help="启动时预热旁白音色")
    parser.add_argument("--fleet-url", default=os.environ.get("WEREWOLF_FLEET_URL")
                        or os.environ.get("FLEET_HARNESS_URL") or "",
                        help="FleetHarness 统一服务器地址（默认 http://127.0.0.1:8795；LLM/TTS/ASR/RealFaceXG 均由此提供）")
    args = parser.parse_args()
    if args.fleet_url:
        os.environ["WEREWOLF_FLEET_URL"] = args.fleet_url.rstrip("/")

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    stub = args.stub or os.environ.get("WEREWOLF_AI", "llm") == "stub"
    # 测试用 stub 服务默认隔离到 data/_stub_test，绝不向生产 data/records 写入模板测试局；
    # 需要指定目录的 E2E 仍可通过 WEREWOLF_DATA_DIR 覆盖。
    if stub and not os.environ.get("WEREWOLF_DATA_DIR"):
        DATA_DIR = ROOT / "data" / "_stub_test"
        SESSIONS_DIR = DATA_DIR / "sessions"
        SESSIONS_DIR.mkdir(parents=True, exist_ok=True)
    llm_client = None if stub else LLMClient.for_engine(DEFAULT_ENGINE)
    tts_enabled = not args.no_tts and os.environ.get("WEREWOLF_TTS", "1") != "0"
    face_mode = args.face_mode or os.environ.get("WEREWOLF_FACE_MODE", "lite")
    if args.no_face or os.environ.get("WEREWOLF_FACE", "1") == "0":
        face_mode = "off"
    face_enabled = face_mode != "off"
    asr_enabled = not args.no_asr and os.environ.get("WEREWOLF_ASR", "1") != "0"
    app = build_app(llm_client, tts_enabled=tts_enabled, face_enabled=face_enabled,
                    prewarm=args.prewarm, tts_url=os.environ.get("WEREWOLF_TTS_URL"),
                    asr_enabled=asr_enabled, face_mode=face_mode,
                    fleet_url=args.fleet_url or None)
    if args.unix_socket:
        sock_path = Path(args.unix_socket)
        sock_path.parent.mkdir(parents=True, exist_ok=True)
        if sock_path.exists():
            probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                probe.settimeout(0.5)
                probe.connect(str(sock_path))
                probe.close()
                print(f"AI 狼人杀已在运行：{sock_path}", flush=True)
                return
            except OSError:
                probe.close()
                sock_path.unlink(missing_ok=True)
        print(f"AI 狼人杀服务（Unix socket）：{sock_path}  (ai={'stub' if stub else llm_client.model}, "
              f"tts={'on' if tts_enabled else 'off'}, face={face_mode}, "
              f"fleet={app['fleet_url']}, data={DATA_DIR})", flush=True)
        # Unix socket 上不能设置 SO_KEEPALIVE（aiohttp 默认会设，每次连接报 Errno 22），关掉
        web.run_app(app, path=str(sock_path), print=None, handle_signals=True, tcp_keepalive=False)
        return
    print(f"AI 狼人杀服务： http://{args.host}:{args.port}  (ai={'stub' if stub else llm_client.model}, "
          f"tts={'on' if tts_enabled else 'off'}, face={face_mode}, "
          f"fleet={app['fleet_url']}, data={DATA_DIR})", flush=True)
    web.run_app(app, host=args.host, port=args.port, print=None, handle_signals=True)


if __name__ == "__main__":
    main()