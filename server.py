# -*- coding: utf-8 -*-
"""AI 狼人杀主服务：静态页面 + 对局 API + TTS 推流 + RealFaceXG 代理。"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import re
import secrets
import socket
import sys
import time
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout, WSMsgType, web

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from engine import roster, rules  # noqa: E402
from engine.game import ConflictError, Game, GameError  # noqa: E402
from engine.llm import LLMClient  # noqa: E402
from engine.tts import TtsClient  # noqa: E402
from workers.manager import FaceWorker  # noqa: E402

LOG = logging.getLogger("werewolf")
SESSIONS_DIR = ROOT / "data" / "sessions"
SESSIONS_DIR.mkdir(parents=True, exist_ok=True)
SID_RE = re.compile(r"^[a-z0-9]{6,40}$")
WEB_DIR = ROOT / "web"
ASSETS_DIR = ROOT / "assets"
REALFACE_UI = Path(os.environ.get("REALFACEXG_HOME", "/Users/fxg/Documents/Newproj/2026/RealFaceXG")) / "studio-v2" / "ui"
RULES_MD = (ROOT / "docs" / "游戏规则.md").read_text(encoding="utf-8") if (ROOT / "docs" / "游戏规则.md").exists() else ""


class GameStore:
    def __init__(self, llm):
        self.llm = llm
        self.games: dict[str, Game] = {}
        self.locks: dict[str, asyncio.Lock] = {}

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
            game = Game.restore(state, llm=self.llm)
        except Exception as exc:  # noqa: BLE001
            LOG.warning("读取对局存档失败 %s: %s", sid, exc)
            return None
        self.games[sid] = game
        return game

    def save(self, game: Game):
        sid = game.s["sid"]
        path = SESSIONS_DIR / f"{sid}.json"
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(game.snapshot(), ensure_ascii=False), encoding="utf-8")
        tmp.replace(path)


def ok(data: dict, status: int = 200) -> web.Response:
    return web.json_response(data, status=status)


def err(message: str, status: int = 400) -> web.Response:
    return web.json_response({"error": message}, status=status)


# ---------------------------------------------------------------------- 页面与静态资源
async def page_index(request):
    return web.FileResponse(WEB_DIR / "index.html", headers={"Cache-Control": "no-cache"})


async def page_static(request):
    rel = request.match_info["tail"]
    path = (WEB_DIR / rel).resolve()
    if not str(path).startswith(str(WEB_DIR.resolve())) or not path.is_file():
        raise web.HTTPNotFound()
    headers = {"Cache-Control": "no-cache"}
    return web.FileResponse(path, headers=headers)


async def page_assets(request):
    rel = request.match_info["tail"]
    path = (ASSETS_DIR / rel).resolve()
    if not str(path).startswith(str(ASSETS_DIR.resolve())) or not path.is_file():
        raise web.HTTPNotFound()
    return web.FileResponse(path, headers={"Cache-Control": "public, max-age=3600"})


async def page_frames_js(request):
    path = REALFACE_UI / "frames.js"
    if not path.is_file():
        return web.Response(status=404, text="frames.js not found")
    return web.FileResponse(path, headers={"Content-Type": "text/javascript; charset=utf-8",
                                           "Cache-Control": "no-cache"})


async def page_favicon(request):
    return web.Response(status=204)


# ---------------------------------------------------------------------- API
async def api_meta(request):
    board = rules.BOARDS[rules.DEFAULT_BOARD]
    seats = []
    for role, count in board["roles"].items():
        seats.append({"role": role, "name": rules.ROLES[role]["name"], "count": count,
                      "desc": rules.ROLES[role]["short"]})
    return ok({
        "characters": [roster.public_character(c) for c in roster.CHARACTERS],
        "board": {
            "id": board["id"], "name": board["name"], "subtitle": board["subtitle"],
            "players": board["players"], "seats": seats, "rules_text": board["rules_text"],
        },
        "rules_md": RULES_MD,
        "ai_mode": "llm" if request.app["llm_client"] else "stub",
    })


async def api_health(request):
    app = request.app
    cache = app.get("_health_cache")
    now = time.time()
    if cache and now - cache["t"] < 2.0:
        return ok(cache["data"])
    llm_client: LLMClient | None = app["llm_client"]
    if llm_client is None:
        llm_health = {"ok": False, "enabled": False, "model": "stub"}
    else:
        llm_health = await asyncio.to_thread(llm_client.health)
        llm_health["enabled"] = True
    tts: TtsClient = app["tts"]
    tts_health = {"enabled": app["tts_enabled"], **(await asyncio.to_thread(tts.health) if app["tts_enabled"] else {"available": False})}
    data = {
        "ok": True,
        "llm": llm_health,
        "tts": tts_health,
        "face": app["face"].status(),
        "sessions": len(app["store"].games),
    }
    app["_health_cache"] = {"t": now, "data": data}
    return ok(data)


async def api_new_game(request):
    app = request.app
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return err("请求格式无效")
    avatar = body.get("avatar") if isinstance(body, dict) else None
    sid = secrets.token_hex(8)
    try:
        game = await asyncio.to_thread(Game.new, sid, avatar, app["llm_client"])
    except GameError as exc:
        return err(str(exc))
    try:
        res = await asyncio.to_thread(game.advance)
    except Exception as exc:  # noqa: BLE001
        LOG.exception("new game advance failed")
        return err(f"开局失败：{exc}", 500)
    app["store"].games[sid] = game
    app["store"].save(game)
    return ok({"sid": sid, **res})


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
    return ok({"sid": sid, "events": [], "need": game.s["need"], "state": game.view()})


async def api_advance(request):
    sid, game, e = await _load(request)
    if e:
        return e
    store: GameStore = request.app["store"]
    async with store.lock(sid):
        if game.s["need"] is None and not game.s["finished"]:
            try:
                res = await asyncio.to_thread(game.advance)
            except Exception as exc:  # noqa: BLE001
                LOG.exception("advance failed")
                return err(f"推进失败：{exc}", 500)
            store.save(game)
            return ok({"sid": sid, **res})
        return ok({"sid": sid, "events": [], "need": game.s["need"], "state": game.view()})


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
    async with store.lock(sid):
        try:
            res = await asyncio.to_thread(game.submit, body)
        except ConflictError as exc:
            # 带上最新状态，方便前端同步
            return ok({"error": str(exc), "code": "conflict", "sid": sid,
                       "events": [], "need": game.s["need"], "state": game.view()}, 409)
        except GameError as exc:
            return err(str(exc), 400)
        except Exception as exc:  # noqa: BLE001
            LOG.exception("action failed")
            return err(f"操作失败：{exc}", 500)
        store.save(game)
        return ok({"sid": sid, **res})


async def api_audio(request):
    """按事件 id 流式返回 24kHz PCM16 语音。"""
    sid, game, e = await _load(request)
    if e:
        return e
    if not request.app["tts_enabled"]:
        return err("语音服务未启用", 503)
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return err("请求格式无效")
    info = game.s["event_store"].get(str(body.get("event"))) if isinstance(body, dict) else None
    if not info or not info.get("text"):
        return err("没有找到对应的语音事件", 404)
    text = info["text"]
    char = info.get("char")
    if char == "__narrator__":
        voice = roster.NARRATOR_VOICE
    else:
        c = roster.BY_ID.get(char or "")
        if not c:
            return err("未知角色", 400)
        voice = c["voice"]
    tts: TtsClient = request.app["tts"]
    holder: dict = {}
    gen = tts.stream_speak(text, voice, timeout=120.0, holder=holder)
    closed = False

    def close_upstream():
        """关闭到 TTS 服务的连接（可从任意线程调用，可重复调用）。
        即使读取线程正阻塞在 next(gen) 上，conn.close() 也会立刻打断它，
        避免 TTS 服务端因对端不读而卡在写循环里（lock 模式下会堵住后续所有合成）。"""
        nonlocal closed
        if closed:
            return
        closed = True
        conn = holder.get("conn")
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass
        try:
            gen.close()
        except Exception:  # noqa: BLE001
            pass

    try:
        first = await asyncio.to_thread(next, gen, None)
    except asyncio.CancelledError:
        await asyncio.to_thread(close_upstream)
        raise
    except Exception as exc:  # noqa: BLE001
        await asyncio.to_thread(close_upstream)
        LOG.warning("TTS 首包失败: %s", exc)
        return err(f"语音合成失败：{exc}", 502)
    if not first:
        await asyncio.to_thread(close_upstream)
        return err("语音合成结果为空", 502)
    resp = web.StreamResponse(status=200, headers={
        "Content-Type": "audio/L16; rate=24000; channels=1",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
        "X-TTS-Chars": str(len(text)),
    })

    async def pump():
        chunk = first
        while chunk:
            await resp.write(chunk)
            chunk = await asyncio.to_thread(next, gen, None)

    try:
        await resp.prepare(request)
        await pump()
        await resp.write_eof()
    except (ConnectionResetError, asyncio.CancelledError, RuntimeError, OSError):
        pass  # 客户端中止 / 断开：静默结束，finally 里切断上游 TTS 连接
    finally:
        await asyncio.to_thread(close_upstream)
    return resp


# ---------------------------------------------------------------------- RealFaceXG 代理
async def proxy_preview(request):
    face: FaceWorker = request.app["face"]
    if not face.ready:
        return web.Response(status=503, text="face worker not ready")
    qs = request.query_string
    url = face.base_url + "/preview" + (("?" + qs) if qs else "")
    try:
        async with request.app["http"].get(url, timeout=ClientTimeout(total=30)) as r:
            body = await r.read()
            return web.Response(body=body, status=r.status, content_type=r.content_type,
                                headers={"Cache-Control": "no-store"})
    except Exception as exc:  # noqa: BLE001
        LOG.warning("preview proxy failed: %s", exc)
        return web.Response(status=503, text="face worker unavailable")


async def proxy_chat_frames(request):
    face: FaceWorker = request.app["face"]
    ws_server = web.WebSocketResponse(max_msg_size=0, heartbeat=20)
    await ws_server.prepare(request)
    if not face.ready:
        await ws_server.close(code=1011, message=b"face worker not ready")
        return ws_server
    try:
        ws_client = await request.app["http"].ws_connect(
            face.base_url + "/chat-frames", max_msg_size=0, heartbeat=20,
            headers={"Origin": face.base_url}, timeout=ClientTimeout(total=30))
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
    app["store"] = GameStore(app["llm_client"])
    face: FaceWorker = app["face"]
    if face.enabled:
        await asyncio.to_thread(face.start)
        LOG.info("face worker 启动中（日志：%s）", face.log_file)
    if app["tts_enabled"] and app["prewarm"]:
        async def prewarm_one():
            try:
                t0 = time.time()
                gen = app["tts"].stream_speak("天黑请闭眼。", roster.NARRATOR_VOICE)
                await asyncio.to_thread(next, gen, None)
                LOG.info("旁白音色预热完成 %.2fs", time.time() - t0)
            except Exception as exc:  # noqa: BLE001
                LOG.warning("旁白音色预热失败：%s", exc)
        asyncio.create_task(prewarm_one())


async def on_cleanup(app):
    face: FaceWorker = app["face"]
    face.stop()
    http: ClientSession | None = app.get("http")
    if http and not http.closed:
        await http.close()


def build_app(llm_client, tts_enabled=True, face_enabled=True, prewarm=False, tts_url=None):
    app = web.Application(client_max_size=1024 * 1024)
    app["llm_client"] = llm_client
    app["tts_enabled"] = tts_enabled
    app["tts"] = TtsClient(tts_url)
    app["face"] = FaceWorker(enabled=face_enabled)
    app["prewarm"] = prewarm
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)

    app.router.add_get("/", page_index)
    app.router.add_get("/favicon.ico", page_favicon)
    app.router.add_get("/static/{tail:.*}", page_static)
    app.router.add_get("/assets/{tail:.*}", page_assets)
    app.router.add_get("/rf/frames.js", page_frames_js)
    app.router.add_get("/preview", proxy_preview)
    app.router.add_get("/chat-frames", proxy_chat_frames)

    app.router.add_get("/api/meta", api_meta)
    app.router.add_get("/api/health", api_health)
    app.router.add_post("/api/game/new", api_new_game)
    app.router.add_get("/api/game/{sid}/state", api_state)
    app.router.add_post("/api/game/{sid}/advance", api_advance)
    app.router.add_post("/api/game/{sid}/action", api_action)
    app.router.add_post("/api/game/{sid}/audio", api_audio)
    return app


def main():
    parser = argparse.ArgumentParser(description="AI 狼人杀服务")
    parser.add_argument("--host", default=os.environ.get("WEREWOLF_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("WEREWOLF_PORT", "8090")))
    parser.add_argument("--unix-socket", default=os.environ.get("WEREWOLF_SOCKET", ""),
                        help="改用 Unix 域套接字监听（不占 TCP 端口，由同源 Web 服务反向代理）")
    parser.add_argument("--stub", action="store_true", help="不调用 LLM，使用启发式 AI（测试用）")
    parser.add_argument("--no-face", action="store_true", help="不启动 RealFaceXG worker")
    parser.add_argument("--no-tts", action="store_true", help="关闭 TTS 接口")
    parser.add_argument("--prewarm", action="store_true", help="启动时预热旁白音色")
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    stub = args.stub or os.environ.get("WEREWOLF_AI", "llm") == "stub"
    llm_client = None if stub else LLMClient()
    tts_enabled = not args.no_tts and os.environ.get("WEREWOLF_TTS", "1") != "0"
    face_enabled = not args.no_face and os.environ.get("WEREWOLF_FACE", "1") != "0"
    app = build_app(llm_client, tts_enabled=tts_enabled, face_enabled=face_enabled,
                    prewarm=args.prewarm, tts_url=os.environ.get("WEREWOLF_TTS_URL"))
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
              f"tts={'on' if tts_enabled else 'off'}, face={'on' if face_enabled else 'off'})", flush=True)
        # Unix socket 上不能设置 SO_KEEPALIVE（aiohttp 默认会设，每次连接报 Errno 22），关掉
        web.run_app(app, path=str(sock_path), print=None, handle_signals=True, tcp_keepalive=False)
        return
    print(f"AI 狼人杀服务： http://{args.host}:{args.port}  (ai={'stub' if stub else llm_client.model}, "
          f"tts={'on' if tts_enabled else 'off'}, face={'on' if face_enabled else 'off'})", flush=True)
    web.run_app(app, host=args.host, port=args.port, print=None, handle_signals=True)


if __name__ == "__main__":
    main()