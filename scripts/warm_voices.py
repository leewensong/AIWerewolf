#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""预热并体检 TTS 服务（FleetHarness 统一网关，兼容直连 tts_service）的 12 个角色音色 + 旁白音色。

对每个音色发一条短句到 POST /v1/speak/stream，记录首字节时间（TTFB）、总耗时、
返回的 PCM 字节数与锚点 ID（X-Anchor-Id），促使服务端加载/生成定妆锚点。

用法：
  /Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python scripts/warm_voices.py \
      [--url http://127.0.0.1:8795] [--out logs/voices_warm.json]
"""

from __future__ import annotations

import argparse
import http.client
import json
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from engine import roster  # noqa: E402


def get_json(url: str, timeout: float = 5.0) -> dict:
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def synth(url: str, text: str, voice: str, timeout: float = 240.0) -> dict:
    u = urllib.parse.urlparse(url)
    conn = http.client.HTTPConnection(u.hostname or "127.0.0.1", u.port or 80, timeout=timeout)
    body = json.dumps({"text": text, "voice_desc": voice, "emotion": ""}, ensure_ascii=False).encode("utf-8")
    t0 = time.time()
    try:
        conn.request("POST", "/v1/speak/stream", body=body,
                     headers={"Content-Type": "application/json", "Content-Length": str(len(body))})
        resp = conn.getresponse()
        if resp.status != 200:
            detail = resp.read(2048).decode("utf-8", "ignore")
            raise RuntimeError(f"TTS {resp.status}: {detail[:300]}")
        ttfb = time.time() - t0
        anchor = resp.getheader("X-Anchor-Id") or ""
        nbytes = 0
        while True:
            chunk = resp.read(8192)
            if not chunk:
                break
            nbytes += len(chunk)
        total = time.time() - t0
        audio_s = nbytes / 2 / 24000
        return {
            "ok": True,
            "ttfb_ms": round(ttfb * 1000),
            "total_ms": round(total * 1000),
            "pcm_bytes": nbytes,
            "audio_s": round(audio_s, 2),
            "rtf": round(total / audio_s, 2) if audio_s else None,
            "anchor": anchor,
        }
    finally:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass


def main() -> int:
    ap = argparse.ArgumentParser(description="预热 12 个角色音色 + 旁白音色")
    import os
    default_url = os.environ.get("WEREWOLF_TTS_URL") or os.environ.get("WEREWOLF_FLEET_URL") or "http://127.0.0.1:8795"
    ap.add_argument("--url", default=default_url, help="FleetHarness（或直连 tts_service）地址")
    ap.add_argument("--text", default="轮到你发言了，请结合前面的信息说出你的判断。")
    ap.add_argument("--out", default=str(ROOT / "logs" / "voices_warm.json"))
    args = ap.parse_args()
    url = args.url.rstrip("/")

    print(f"TTS 服务：{url}")
    health = {}
    try:
        health = get_json(url + "/health")
        print("健康检查：", json.dumps(health, ensure_ascii=False)[:400])
    except Exception as exc:  # noqa: BLE001
        print(f"[错误] /health 失败：{exc}")

    targets = [("__narrator__", "旁白 · 法官", roster.NARRATOR_VOICE)]
    for c in roster.CHARACTERS:
        targets.append((c["id"], f"{c['name']}（{c['job']}）", c["voice"]))

    results = []
    ok_count = 0
    for cid, label, voice in targets:
        t0 = time.time()
        try:
            r = synth(url, args.text, voice)
            ok_count += 1
            results.append({"id": cid, "label": label, **r})
            print(f"  ✓ {label:<16} TTFB {r['ttfb_ms']:>5}ms  总计 {r['total_ms']:>6}ms  "
                  f"音频 {r['audio_s']:>5}s  锚点 {r['anchor'] or '-'}")
        except Exception as exc:  # noqa: BLE001
            results.append({"id": cid, "label": label, "ok": False, "error": str(exc)})
            print(f"  ✗ {label:<16} 失败: {exc}")

    report = {
        "url": url,
        "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
        "health": health,
        "ok": ok_count == len(targets),
        "passed": ok_count,
        "total": len(targets),
        "voices": results,
    }
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n结果：{ok_count}/{len(targets)} 成功，报告写入 {out}")
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())