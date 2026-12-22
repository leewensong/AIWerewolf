"""Online presence + visit statistics for AI Werewolf.

The browser sends a lightweight heartbeat while the page is visible.  Entries
expire after a short TTL so a closed tab never stays online.  A persisted
ledger of hashed browser-session ids provides cumulative and 24-hour visit
counts across server restarts.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import threading
import time

TTL_SECONDS = 35.0
HEARTBEAT_SECONDS = 10.0
VISIT_WINDOW = 24 * 3600
SAVE_INTERVAL = 30.0
MAX_SECONDS = 7 * 24 * 3600
PAGES = ("lobby", "game", "ended")
DEFAULT_CHAPTER = {
    "lobby": "选角大厅",
    "game": "对局中",
    "ended": "结局",
}
_ID_RE = re.compile(r"[A-Za-z0-9_-]{8,80}")


def _text(value: object, limit: int) -> str:
    raw = "".join(ch for ch in str(value or "") if ch >= " " or ch == "\t")
    return " ".join(raw.split())[:limit].strip()


def _digest(uid: str) -> str:
    return hashlib.sha256(uid.encode("utf-8")).hexdigest()[:32]


class PresenceBoard:
    def __init__(self, ttl: float = TTL_SECONDS, clock=time.monotonic,
                 visits_path=None, wall_clock=time.time):
        self.ttl = float(ttl)
        self.clock = clock
        self.wall_clock = wall_clock
        self.visits_path = Path(visits_path) if visits_path else None
        self.visits = self._load_visits()
        self._last_save = 0.0
        self._lock = threading.Lock()
        self._users: dict[str, dict] = {}
        self._seq = 0

    def _load_visits(self) -> dict[str, float]:
        if self.visits_path is None:
            return {}
        try:
            raw = json.loads(self.visits_path.read_text(encoding="utf-8"))
            if not isinstance(raw, dict):
                return {}
            return {key: float(seen) for key, seen in raw.items()
                    if isinstance(key, str) and isinstance(seen, (int, float))}
        except (OSError, ValueError, TypeError):
            return {}

    def _save_visits(self, force: bool = False) -> None:
        if self.visits_path is None:
            return
        now = self.clock()
        if not force and now - self._last_save < SAVE_INTERVAL:
            return
        try:
            self.visits_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.visits_path.with_suffix(self.visits_path.suffix + ".tmp")
            tmp.write_text(json.dumps(self.visits, separators=(",", ":")), encoding="utf-8")
            os.replace(tmp, self.visits_path)
            self._last_save = now
        except OSError:
            pass

    def _note_visit(self, uid: str) -> None:
        digest = _digest(uid)
        is_new = digest not in self.visits
        self.visits[digest] = self.wall_clock()
        self._save_visits(force=is_new)

    def _prune(self, now: float) -> None:
        expired = [uid for uid, user in self._users.items()
                   if now - user["last_seen"] > self.ttl]
        for uid in expired:
            self._users.pop(uid, None)

    def beat(self, payload: dict) -> None:
        if not isinstance(payload, dict):
            raise ValueError("无效的在线状态")
        uid = payload.get("id")
        if not isinstance(uid, str) or not _ID_RE.fullmatch(uid):
            raise ValueError("无效的会话标识")
        page = _text(payload.get("page"), 24)
        if page not in PAGES:
            page = "lobby"
        chapter = _text(payload.get("chapter"), 80) or DEFAULT_CHAPTER[page]
        name = _text(payload.get("name"), 24) or "未选角"
        try:
            seconds = float(payload.get("online_seconds") or 0)
        except (TypeError, ValueError):
            raise ValueError("无效的在线时长") from None
        if not (seconds >= 0) or seconds == float("inf"):
            seconds = 0.0
        seconds = min(seconds, MAX_SECONDS)
        now = self.clock()
        with self._lock:
            self._prune(now)
            self._note_visit(uid)
            old = self._users.get(uid)
            if old is not None:
                seconds = max(seconds, old["online_seconds"])
                record = {
                    **old,
                    "name": name,
                    "page": page,
                    "chapter": chapter,
                    "online_seconds": seconds,
                    "last_seen": now,
                }
            else:
                self._seq += 1
                record = {
                    "id": uid,
                    "name": name,
                    "page": page,
                    "chapter": chapter,
                    "online_seconds": seconds,
                    "first_seen": self.wall_clock(),
                    "last_seen": now,
                    "order": self._seq,
                }
            self._users[uid] = record

    def leave(self, uid: object) -> None:
        if not isinstance(uid, str):
            return
        with self._lock:
            self._users.pop(uid, None)
            digest = _digest(uid)
            if digest in self.visits:
                self.visits[digest] = self.wall_clock()
                self._save_visits(force=True)

    def snapshot(self) -> dict:
        now = self.clock()
        wall_now = self.wall_clock()
        cutoff = wall_now - VISIT_WINDOW
        with self._lock:
            self._prune(now)
            records = sorted(self._users.values(), key=lambda user: user["order"])
            users = [
                {
                    "name": user["name"],
                    "page": user["page"],
                    "chapter": user["chapter"],
                    "online_seconds": int(user["online_seconds"]),
                }
                for user in records
            ]
            visits_total = len(self.visits)
            visits_24h = sum(1 for seen in self.visits.values() if seen > cutoff)
        return {
            "ok": True,
            "online": len(users),
            "users": users,
            "visits_total": visits_total,
            "visits_24h": visits_24h,
            "heartbeat_seconds": HEARTBEAT_SECONDS,
            "ttl_seconds": self.ttl,
            "updated_at": wall_now,
        }