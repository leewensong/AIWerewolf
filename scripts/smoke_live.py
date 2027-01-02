#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""真实链路冒烟测试（LLM + TTS + RealFaceXG）：通过 HTTP API 自动打完一整局。

前置：同机 FleetHarness 统一服务器（默认 127.0.0.1:8795，提供 LLM/TTS/ASR/RealFaceXG）已运行，
      并且已启动真实模式服务（默认直接连 FleetHarness，无需再单独起 Splash/TTS/worker）：
        cd AIWerewolf && .venv/bin/python server.py --port 8090 --prewarm

检查项：
  1. /api/health：llm 在线、tts 可用、face worker 就绪
  2. /preview：返回 JPEG 人像预览
  3. /chat-frames（WS 代理）：发送句子 + PCM + 取帧请求，收到带时间戳的 JPEG 帧
  4. /api/game/new → 通过 /action 与 /advance 打完一整局（人类操作由脚本代替）
  5. 对旁白/角色/人类自己的 speech 事件调用 /audio：校验 audio/L16 流、TTFB 与 RTF
  6. 记录每步 LLM 决策耗时（提交请求到返回下一 need 的墙钟时间）

用法：
  /Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python scripts/smoke_live.py \
      [--url http://127.0.0.1:8090] [--avatar linzhixia] [--probes 6] [--report logs/smoke_live.json]
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import random
import struct
import sys
import time
from pathlib import Path

import aiohttp

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from engine import roster  # noqa: E402

AVATARS = [c["id"] for c in roster.CHARACTERS]


def make_action(need: dict, step: int = 0) -> dict:
    t = need["type"]
    if t == "wolf_kill":
        sug = need.get("suggestions") or {}
        target = max(set(sug.values()), key=list(sug.values()).count) if sug else need["candidates"][0]
        return {"target": target}
    if t == "witch":
        if need.get("can_save") and need.get("victim") is not None:
            return {"save": True, "poison": None}
        if need.get("can_poison") and need.get("candidates") and step % 7 == 3:
            return {"save": False, "poison": need["candidates"][step % len(need["candidates"])]}
        return {"save": False, "poison": None}
    if t == "seer_check":
        checked = set(need.get("checked") or [])
        pool = [c for c in need["candidates"] if c not in checked] or need["candidates"]
        return {"target": pool[step % len(pool)]}
    if t == "speak":
        texts = [
            "我认真听了前面的发言，目前我觉得信息还不够，我先表明自己是好人，听听后面的玩家怎么说。",
            "我结合一下刚才的发言，有人一直在跟票但没有给出自己的判断，这一点让我比较在意。",
            "我的身份没有问题，我把票留给我认为发言最矛盾的人，希望大家理性投票。",
        ]
        return {"text": texts[step % len(texts)]}
    if t == "vote":
        if need.get("candidates"):
            return {"target": need["candidates"][step % len(need["candidates"])]}
        return {"target": None}
    if t == "hunter_shoot":
        if step % 2 == 0 and need.get("candidates"):
            return {"target": need["candidates"][0], "words": "我是猎人，这一枪带走我最怀疑的人。"}
        return {"target": None, "words": "我是猎人，这一枪先不开。"}
    raise RuntimeError(f"unknown need type: {t}")


async def jget(http: aiohttp.ClientSession, url: str) -> tuple[int, dict, float]:
    t0 = time.time()
    async with http.get(url) as r:
        data = await r.json()
        return r.status, data, (time.time() - t0) * 1000


async def jpost(http: aiohttp.ClientSession, url: str, body: dict) -> tuple[int, dict, float]:
    t0 = time.time()
    async with http.post(url, json=body) as r:
        data = await r.json()
        return r.status, data, (time.time() - t0) * 1000


async def probe_preview(http: aiohttp.ClientSession, base: str, person: str) -> dict:
    q = f"person={person}&strength=0.72&yaw=0&pitch=0&vergence=0&gaze=camera&mood=calm"
    t0 = time.time()
    async with http.get(f"{base}/preview?{q}") as r:
        data = await r.read()
        ms = (time.time() - t0) * 1000
        return {
            "ok": r.status == 200 and data[:2] == b"\xff\xd8",
            "status": r.status,
            "bytes": len(data),
            "ms": round(ms, 1),
            "jpeg": data[:2] == b"\xff\xd8",
        }


async def probe_chat_frames(http: aiohttp.ClientSession, base: str, person: str) -> dict:
    ws_url = base.replace("http", "ws", 1) + "/chat-frames"
    t0 = time.time()
    try:
        async with http.ws_connect(ws_url, max_msg_size=0, timeout=60) as ws:
            text = "我是三号，我认为一号的发言最有问题。"
            await ws.send_json({"sentence": text})
            sr = 24000
            n = sr // 2  # 0.5s 测试音
            samples = [int(6000 * math.sin(2 * math.pi * 220 * i / sr)) for i in range(n)]
            await ws.send_bytes(struct.pack(f"<{n}h", *samples))
            await ws.send_json({"time": 0.25, "person": person, "strength": 0.72, "yaw": 0,
                                "pitch": 0, "gaze": "camera", "vergence": 0, "mood": "calm"})
            msg = await ws.receive(timeout=60)
            ms = (time.time() - t0) * 1000
            if msg.type == aiohttp.WSMsgType.BINARY:
                frame = msg.data
                t = struct.unpack("<f", frame[:4])[0] if len(frame) >= 4 else -1
                jpeg = frame[4:6] == b"\xff\xd8"
                return {"ok": jpeg and len(frame) > 2000, "ms": round(ms, 1), "bytes": len(frame),
                        "time": round(t, 3), "jpeg": jpeg}
            if msg.type == aiohttp.WSMsgType.TEXT:
                return {"ok": False, "ms": round(ms, 1), "error": msg.data[:300]}
            return {"ok": False, "ms": round(ms, 1), "error": f"unexpected ws msg {msg.type}"}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}


async def probe_audio(http: aiohttp.ClientSession, base: str, sid: str, ev_id) -> dict:
    t0 = time.time()
    try:
        async with http.post(f"{base}/api/game/{sid}/audio", json={"event": str(ev_id)}) as r:
            ct = r.headers.get("Content-Type", "")
            if r.status != 200:
                body = (await r.text())[:200]
                return {"ok": False, "status": r.status, "body": body}
            first = await r.content.readany()
            ttfb = time.time() - t0
            nbytes = len(first) if first else 0
            async for chunk in r.content.iter_any():
                nbytes += len(chunk)
            total = time.time() - t0
            audio_s = nbytes / 2 / 24000
            return {
                "ok": nbytes > 0 and ct.startswith("audio/L16") and "rate=24000" in ct,
                "status": r.status,
                "content_type": ct,
                "bytes": nbytes,
                "audio_s": round(audio_s, 2),
                "ttfb_ms": round(ttfb * 1000),
                "total_ms": round(total * 1000),
                "rtf": round(total / audio_s, 2) if audio_s > 0 else None,
            }
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}


async def run(args) -> dict:
    base = args.url.rstrip("/")
    report: dict = {"url": base, "avatar": args.avatar, "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "checks": {}, "audio_probes": [], "steps": [], "game": {}}
    timeout = aiohttp.ClientTimeout(total=600, sock_read=300)
    async with aiohttp.ClientSession(timeout=timeout) as http:
        # 1. 健康检查（face worker 可能还在加载，最多等 --face-wait 秒）
        _, health, _ = await jget(http, f"{base}/api/health")
        t_face = time.time()
        while not health.get("face", {}).get("ready") and time.time() - t_face < args.face_wait:
            await asyncio.sleep(1.0)
            _, health, _ = await jget(http, f"{base}/api/health")
        llm_ok = bool(health.get("llm", {}).get("ok")) and health.get("llm", {}).get("enabled", True)
        tts_ok = bool(health.get("tts", {}).get("available")) and health.get("tts", {}).get("enabled", True)
        face_info = health.get("face", {})
        face_ok = bool(face_info.get("ready"))
        report["health"] = health
        report["checks"]["health"] = {"ok": bool(llm_ok and tts_ok and face_ok), "llm": llm_ok, "tts": tts_ok,
                                      "face": face_ok, "face_load_s": face_info.get("load_s")}
        print(f"[health] llm={llm_ok} tts={tts_ok} face={face_ok} load={face_info.get('load_s')}s")

        # 2. meta
        _, meta, _ = await jget(http, f"{base}/api/meta")
        report["checks"]["meta"] = {"ok": len(meta.get("characters", [])) == 12 and meta.get("board", {}).get("players") == 9,
                                    "characters": len(meta.get("characters", [])), "ai_mode": meta.get("ai_mode")}

        if face_ok:
            # 3. /preview + /chat-frames
            report["checks"]["preview"] = await probe_preview(http, base, args.avatar)
            print(f"[preview] {report['checks']['preview']}")
            report["checks"]["chat_frames"] = await probe_chat_frames(http, base, args.avatar)
            print(f"[chat-frames] {report['checks']['chat_frames']}")
        else:
            report["checks"]["preview"] = {"ok": False, "error": "face not ready"}
            report["checks"]["chat_frames"] = {"ok": False, "error": "face not ready"}

        # 4. 开局
        status, data, ms = await jpost(http, f"{base}/api/game/new", {"avatar": args.avatar})
        if status != 200:
            raise RuntimeError(f"new game failed {status}: {data}")
        sid = data["sid"]
        report["game"]["sid"] = sid
        t_game = time.time()
        cur = data
        step = 0
        probes: dict[str, dict] = {}
        seen_types: dict[str, int] = {}
        need_probes = {"narrator": 2, "speech": 3, "mine": 1}
        mine_probed = 0
        max_step_ms = 0.0
        sum_step_ms = 0.0
        n_steps = 0

        async def scan_events(events: list[dict]):
            nonlocal mine_probed
            for ev in events:
                seen_types[ev["type"]] = seen_types.get(ev["type"], 0) + 1
                if ev["type"] == "speech" and ev.get("mine") and mine_probed < need_probes["mine"]:
                    mine_probed += 1
                    pr = await probe_audio(http, base, sid, ev["id"])
                    pr.update({"event": ev["id"], "kind": "speech(mine)", "char": ev.get("char"),
                               "text_len": len(ev.get("text", ""))})
                    report["audio_probes"].append(pr)
                    print(f"[audio mine] ok={pr.get('ok')} bytes={pr.get('bytes')} ttfb={pr.get('ttfb_ms')}ms "
                          f"rtf={pr.get('rtf')} text={ev.get('text','')[:24]}…")
                elif ev["type"] == "narrator" and len([p for p in report["audio_probes"] if p.get("kind") == "narrator"]) < need_probes["narrator"]:
                    pr = await probe_audio(http, base, sid, ev["id"])
                    pr.update({"event": ev["id"], "kind": "narrator", "char": "__narrator__",
                               "text_len": len(ev.get("text", ""))})
                    report["audio_probes"].append(pr)
                    print(f"[audio narrator] ok={pr.get('ok')} bytes={pr.get('bytes')} ttfb={pr.get('ttfb_ms')}ms "
                          f"rtf={pr.get('rtf')} text={ev.get('text','')[:24]}…")
                elif ev["type"] == "speech" and not ev.get("mine") and len([p for p in report["audio_probes"] if p.get("kind") == "speech(ai)"]) < need_probes["speech"]:
                    pr = await probe_audio(http, base, sid, ev["id"])
                    pr.update({"event": ev["id"], "kind": "speech(ai)", "char": ev.get("char"),
                               "text_len": len(ev.get("text", ""))})
                    report["audio_probes"].append(pr)
                    print(f"[audio ai] ok={pr.get('ok')} bytes={pr.get('bytes')} ttfb={pr.get('ttfb_ms')}ms "
                          f"rtf={pr.get('rtf')} text={ev.get('text','')[:24]}…")

        await scan_events(cur["events"])
        while not cur["state"]["finished"]:
            step += 1
            if step > args.max_steps:
                raise RuntimeError("too many steps; game may be stuck")
            st = cur["state"]
            need = cur["need"]
            if need is None:
                status, nxt, ms = await jpost(http, f"{base}/api/game/{sid}/advance", {})
                rec = {"step": step, "op": "advance", "ms": round(ms, 1)}
            else:
                action = {"version": st["version"], **make_action(need, step)}
                status, nxt, ms = await jpost(http, f"{base}/api/game/{sid}/action", action)
                rec = {"step": step, "op": need["type"], "ms": round(ms, 1),
                       "events": len(nxt.get("events", [])) if isinstance(nxt, dict) else 0}
            if status != 200:
                raise RuntimeError(f"step {step} failed {status}: {nxt}")
            max_step_ms = max(max_step_ms, ms)
            sum_step_ms += ms
            n_steps += 1
            report["steps"].append(rec)
            print(f"[step {step:>3}] {rec['op']:<11} {ms/1000:>5.2f}s  events={len(nxt.get('events', []))}  "
                  f"phase={nxt['state']['phase_label']}  need={(nxt.get('need') or {}).get('type')}")
            cur = nxt
            await scan_events(cur["events"])

        final = cur["state"]
        wall = time.time() - t_game
        report["game"].update({
            "finished": final["finished"],
            "winner": final["winner"],
            "rounds": final["round"],
            "human_role": final["human"]["role"],
            "human_role_name": final["human"]["role_name"],
            "steps": step,
            "wall_s": round(wall, 1),
            "step_ms_avg": round(sum_step_ms / max(1, n_steps), 1),
            "step_ms_max": round(max_step_ms, 1),
            "event_types": seen_types,
            "log_lines": len(final.get("log", [])),
        })
        print(f"[game] finished={final['finished']} winner={final['winner']['text'] if final.get('winner') else None} "
              f"rounds={final['round']} steps={step} wall={wall:.1f}s "
              f"step_avg={report['game']['step_ms_avg']}ms step_max={report['game']['step_ms_max']}ms")

    probes_ok = bool(report["audio_probes"]) and all(p.get("ok") for p in report["audio_probes"])
    report["checks"]["audio"] = {"ok": probes_ok, "count": len(report["audio_probes"])}
    ok = (report["checks"]["health"]["ok"] and report["checks"]["meta"]["ok"]
          and report["checks"]["preview"]["ok"] and report["checks"]["chat_frames"]["ok"]
          and probes_ok and report["game"].get("finished"))
    report["ok"] = bool(ok)
    return report


def main() -> int:
    ap = argparse.ArgumentParser(description="AI 狼人杀真实链路冒烟")
    ap.add_argument("--url", default="http://127.0.0.1:8090")
    ap.add_argument("--avatar", default="linzhixia")
    ap.add_argument("--probes", type=int, default=6, help="最多探测音频的事件数（旁白2 + AI发言3 + 人类发言1）")
    ap.add_argument("--max-steps", type=int, default=400)
    ap.add_argument("--face-wait", type=float, default=120.0)
    ap.add_argument("--report", default=str(ROOT / "logs" / "smoke_live.json"))
    args = ap.parse_args()
    if args.avatar not in AVATARS:
        print(f"未知角色 {args.avatar}，可选：{AVATARS}")
        return 2
    report = asyncio.run(run(args))
    out = Path(args.report)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n结果：{'PASS' if report['ok'] else 'FAIL'}，报告写入 {out}")
    print(json.dumps({"checks": {k: v.get("ok") for k, v in report["checks"].items()},
                      "game": {k: report["game"].get(k) for k in ("finished", "steps", "wall_s", "step_ms_avg", "step_ms_max")},
                      "audio_probes": [{k: p.get(k) for k in ("kind", "ok", "bytes", "audio_s", "ttfb_ms", "rtf")} for p in report["audio_probes"]]},
                     ensure_ascii=False, indent=2))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())