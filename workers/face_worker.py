# -*- coding: utf-8 -*-
"""独立 RealFaceXG worker：注册 AI 狼人杀的 12 张自定义人像。

复用 RealFaceXG studio-v2 的 server.py 路由（/preview、/chat-frames），但不触碰
其正在运行的实例与 runtime 目录：只替换 env.RUNTIME 到自己的 scratch 目录。
由 workers/manager.py 启动，就绪后把 {port, people, load_s} 写入 --ready-file。

人像素材要求（assets/portraits/<角色id>.png，RealFaceXG 实时驱动的前提）：
- 单人、正面、头肩构图，脸部居中、双眼平视镜头（no profile / 不遮挡五官），
- 光线均匀、无浓重滤镜，纯色或简洁背景，嘴部自然闭合（便于口型/表情驱动），
- 当前 12 张素材规格：448×448 PNG，RGB 通道，由 engine.roster.CHARACTERS 的 id 逐一对应。
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import shutil
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REALFACE = Path(os.environ.get("REALFACEXG_HOME", "/Users/fxg/Documents/Newproj/2026/RealFaceXG"))

if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from engine.roster import CHARACTERS  # noqa: E402

PEOPLE = [c["id"] for c in CHARACTERS]


async def main(ready_file: Path, scratch: Path):
    sys.path.insert(0, str(REALFACE / "studio-v2"))
    import env  # type: ignore  # RealFaceXG/studio-v2/env.py

    original = env.RUNTIME / "expressions.npz"
    env.RUNTIME = scratch / "portrait"
    env.RUNTIME.mkdir(parents=True, exist_ok=True)
    if original.exists() and not (env.RUNTIME / "expressions.npz").exists():
        shutil.copyfile(original, env.RUNTIME / "expressions.npz")

    from PIL import Image
    import server as rf  # type: ignore  # RealFaceXG/studio-v2/server.py
    from aiohttp import web

    class Cast:
        # server.render_args 只检查 key 是否存在；实际渲染走 self.actor.render。
        cards = dict.fromkeys(PEOPLE)

        def __init__(self):
            rf.torch.set_num_threads(4)
            make = getattr(rf, "create_portrait", None) or rf.Portrait
            self.actor = self.portrait = make()
            for cid in PEOPLE:
                path = ROOT / "assets" / "portraits" / f"{cid}.png"
                with Image.open(path) as im:
                    self.actor.register(cid, im.convert("RGB"))
            self.render = self.actor.render

    started = time.time()
    rf.cast = await rf.run(rf.video, Cast)
    load_s = round(time.time() - started, 2)

    async def health(request):
        return web.json_response({"ok": True, "people": list(rf.cast.cards), "load_s": load_s})

    app = web.Application()
    app.router.add_get("/health", health)
    app.router.add_get("/preview", rf.preview)
    app.router.add_get("/chat-frames", rf.chat_frames)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", 0).start()
    port = runner.addresses[0][1]
    rf.url = f"http://127.0.0.1:{port}"
    tmp = ready_file.with_suffix(".tmp")
    tmp.write_text(json.dumps({"port": port, "people": list(rf.cast.cards), "load_s": load_s}))
    tmp.replace(ready_file)
    print(f"FACE_WORKER_READY port={port} load={load_s}s", flush=True)
    try:
        await asyncio.Event().wait()
    finally:
        await runner.cleanup()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--ready-file", required=True)
    parser.add_argument("--scratch", required=True)
    args = parser.parse_args()
    asyncio.run(main(Path(args.ready_file), Path(args.scratch)))