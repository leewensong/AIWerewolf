# AI 狼人杀 · RealFaceXG

本机运行的 AI 狼人杀：**1 名人类玩家 + 8 名 AI 玩家**同坐一桌，浏览器直接打开即玩。
AI 玩家各有独立人设、说话风格与 TTS 音色，发言时由 **RealFaceXG** 实时驱动人像口型；
人类玩家输入的文字也会用自己选择的形象「说」出来。

- 多版型（大厅「选择版型」）：**9 人局 · 预女猎**（默认）/ **10 人局 · 预女猎** / **12 人局 · 预女猎守** / **12 人局 · 预女猎白** / **12 人局 · 狼王守卫**；支持守卫、白痴、狼王、狼人自刀与**狼人自爆**（白天发言阶段亮身份出局，当天剩余发言与投票终止，直接进入黑夜；人类狼人可点右上角「💥 自爆」随时打断）
- 可选形象：**12 位角色**（6 女 6 男，不同年龄职业），选定后其余 N-1 位由系统均衡抽取为 AI 玩家
- **赛后复盘**：结算页「本局复盘」标签 / 顶栏「📜 复盘」按钮，公开每晚刀口（含自刀）、守卫守护、女巫用药、预言家查验、投票明细、自爆、翻牌与开枪
- TTS 稳定性：文本清洗（去 emoji / 列表符号 / 箭头）、后台单飞预取队列（同一句只合成一次）、TTS 服务端非流式生成 + 时长/token 上限校验 + 重试/拆分、启动顺序预热开局旁白
- 规则引擎与 AI、TTS、数字人全部本机运行，无外部网络依赖

> 规则细节见 [`docs/游戏规则.md`](docs/游戏规则.md)；开发与测试计划见 [`docs/开发测试计划.md`](docs/开发测试计划.md)；实测结果见 [`docs/测试报告.md`](docs/测试报告.md)。

## 快速开始

### 接入剧本杀大厅（Mac Studio 当前部署方式 · 同源相对路径 · 不新开端口）

AI 狼人杀已挂在公用 web 服务（`../WebXRJubensha/webharness_jubensha/start_preview.py`，8082 端口）的同源子路径下：

- 入口：剧场大厅 `http://<host>:8082/webharness_jubensha/index.html` 的「🐺 AI 狼人杀」导航按钮 / 首屏横幅，`href="werewolf/"`（相对路径）
- 直链：`http://<host>:8082/webharness_jubensha/werewolf/`
- 后端**不监听 TCP 端口**，只监听 Unix socket `../WebXRJubensha/_run/werewolf.sock`（`--unix-socket`）。公用服务收到 `/webharness_jubensha/werewolf/*` 请求时按需自动拉起
  `RealFaceXG/.venv/bin/python server.py --unix-socket <sock> --prewarm`，并同源反代全部 HTTP 接口（含 `/audio` 的 PCM 流式响应）与 `/chat-frames` WebSocket（口型帧），沿用大厅同一套登录 Cookie。
- 前端全部是相对路径（`static/`、`assets/`、`api/`、`../rf/frames.js`、CSS 里 `url('../assets/table-bg.jpg')`），页面挂在任意子路径下都能直接跑。
- 一般无需手动启动后端；需要单独重启时：
  `../RealFaceXG/.venv/bin/python server.py --unix-socket /Users/fxg/Documents/Newproj/2026/WebXRJubensha/_run/werewolf.sock --prewarm`

### 独立运行（开发 / 调试用）

前置（均为本机常驻服务，Mac Studio 上已部署）：

| 依赖 | 地址 | 说明 |
| --- | --- | --- |
| Splash LLM | `http://127.0.0.1:8010/v1` | OpenAI 兼容接口，模型 `unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M` |
| VoiceChat TTS | `http://127.0.0.1:8791` | Qwen3-TTS 1.7B，lock 锚点模式，`POST /v1/speak/stream` 流式返回 24 kHz PCM16 |
| RealFaceXG | `../RealFaceXG`（`studio-v2/server.py`） | 由本项目以独立 worker 进程拉起，无需手动启动 |

启动服务（使用 RealFaceXG 的虚拟环境 Python，内含 aiohttp / numpy / PIL / torch）：

```bash
cd /Users/fxg/Documents/Newproj/2026/AIWerewolf
/Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python server.py --port 8090 --prewarm
```

然后浏览器打开 **http://127.0.0.1:8090/**：
选一位角色 → 点击「以 XX 入座开局」→ 按底部操作栏完成夜晚行动 / 发言 / 投票，直到结算。

首次进入时右上角三项服务会依次变绿（AI 决策 / 语音合成 / RealFaceXG 数字人）。
RealFaceXG worker 冷启动约 2–8 秒完成加载；未就绪时前端用静态人像 + 字幕继续对局，就绪后自动接管。

### 常用启动参数

```bash
# 真实模式（默认）：LLM + TTS + RealFaceXG
python server.py --port 8090

# 启动时预热旁白音色（第一次旁白更快）
python server.py --port 8090 --prewarm

# 离线/无依赖测试模式：启发式 AI，不启数字人，不连 TTS
python server.py --port 8098 --stub --no-face --no-tts

# 只关掉某一项
python server.py --port 8090 --no-face
python server.py --port 8090 --no-tts

# 只监听 Unix socket，不占 TCP 端口（公用 web 服务反代模式）
python server.py --unix-socket ../WebXRJubensha/_run/werewolf.sock --prewarm
```

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `WEREWOLF_HOST` / `WEREWOLF_PORT` | `127.0.0.1` / `8090` | TCP 监听地址（独立运行模式） |
| `WEREWOLF_SOCKET` | 空 | 设为路径等价 `--unix-socket`，只监听 Unix socket（公用服务反代模式） |
| `WEREWOLF_AI` | `llm` | 设为 `stub` 等价 `--stub`（不调用 LLM，用启发式） |
| `WEREWOLF_FACE` | `1` | 设为 `0` 等价 `--no-face` |
| `WEREWOLF_TTS` | `1` | 设为 `0` 等价 `--no-tts` |
| `WEREWOLF_TTS_URL` | `http://127.0.0.1:8791` | TTS 服务地址 |
| `WEREWOLF_LLM_URL` / `WEREWOLF_LLM_MODEL` | `http://127.0.0.1:8010/v1` / Qwen4-35B | LLM 地址与模型 |
| `REALFACEXG_HOME` | `/Users/fxg/Documents/Newproj/2026/RealFaceXG` | RealFaceXG 目录（提供 `studio-v2/server.py` 与 `ui/frames.js`） |

降级策略：LLM 不可用时 AI 自动退化为规则启发式；TTS 不可用时前端以「字幕 + 定时」推进且不请求音频；RealFaceXG 不可用时前端只显示静态人像。任意单项掉线都不阻断对局。

## 玩法与界面

1. **选角大厅**：展示 12 位角色（人像、年龄、职业、一句话标签），右上角实时显示三项本机服务状态；点选角色后底部出现确认栏。
2. **牌桌**：9 个座位环绕圆桌（你的座位带「你」标记，自己的身份牌固定在左上角）。
   - 中央舞台：当前发言者人像 + 实时口型（RealFaceXG 预览/帧流）、座位号、标签、字幕气泡；旁白时顶部出现法官条。
   - 底部 Dock：按当前 `need` 变成对应操作面板——发言输入框、投票/狼刀/查验候选按钮、女巫用药选项、猎人开枪选择。
   - 右侧「对局记录」：旁白、发言、票型与投票结果。
3. **交互**：发言时可以点候选座位或直接在列表里选；播放过程中可点「跳过本句 ⏭」加快节奏；顶部可切换静音、查看规则、离开牌桌。
4. **结算**：显示胜负阵营与原因、全员身份与存活状态；可「再来一局」或「查看牌桌」。
5. **断线恢复**：地址栏带 `#g=<sid>`，刷新页面会通过 `GET /api/game/{sid}/state` 恢复当前对局视图（存档位于 `data/sessions/<sid>.json`）。

## 架构

```
浏览器 web/ (原生 ES Module，无构建)
  ├─ 选角 → POST /api/game/new {avatar}
  ├─ 事件播放器：按序消费服务端返回的 events
  │    ├─ narrator / speech → POST /api/game/{sid}/audio {event} → 24kHz PCM 流
  │    │      └─ WebAudio 播放 + /rf/frames.js 的 portrait().start/append/tick
  │    │      └─ GET /preview、WS /chat-frames → face worker → RealFaceXG studio-v2
  │    ├─ vote / death / private → 票型标记、出局样式、私密信息提示
  │    └─ 队列播完 → 若有 need 显示操作面板；否则 POST /api/game/{sid}/advance
  └─ 人类操作 → POST /api/game/{sid}/action { …字段, version }
服务端 server.py (aiohttp)
  ├─ engine.Game 状态机（每局一个，线程内推进；LLM 调用与状态机隔离，提交 version 防并发覆盖）
  ├─ engine.LocalAI：Splash LLM 提示词 + JSON 校验 + 启发式兜底
  ├─ engine.TtsClient → VoiceChat 8791
  └─ workers/manager.py → workers/face_worker.py（独立进程，注册 12 张自定义人像）
```

设计要点：

- **事件驱动 + `need` 协议**：`advance()` 一直推进到「需要人类操作」或「对局结束」，一次返回期间的全部事件、`need` 与 `state`。前端把事件当队列逐条播放，播完再展示操作面板，天然与语音/口型串行。
- **服务端持有语音文本**：事件生成时登记到 `event_store`，前端凭 `sid + event id` 请求音频，不接受任意文本合成。
- **信息隔离**：AI 提示词只由 `Game.ai_ctx(seat)` 构造；狼人夜聊、查验结果、女巫药水不会出现在非本人的提示词与人类客户端事件里（`tests/test_isolation.py` 强制校验）。
- **可恢复**：每次行动/推进后写 `data/sessions/<sid>.json`（含事件存储、日志、随机种子与 need），重启服务后凭 `sid` 恢复对局。

### 项目结构

```
AIWerewolf/
├── server.py                 # 入口：静态站点 + REST API + TTS 流 + RealFaceXG 代理
├── engine/
│   ├── roster.py             # 12 位角色：人设、风格、TTS 音色 + 抽取 8 名 AI 的均衡规则
│   ├── rules.py              # 角色定义、板子配置 BOARDS（9 人局）、胜负判定
│   ├── game.py               # 对局状态机：阶段推进、行动校验、视图/快照、事件
│   ├── ai.py                 # AI 提示词、输出清理与校验、启发式决策
│   ├── llm.py                # Splash（OpenAI 兼容）客户端
│   └── tts.py                # TTS 客户端
├── workers/
│   ├── manager.py            # face worker 启动 / 探活 / 状态
│   └── face_worker.py        # 独立进程运行 RealFaceXG studio-v2，注册 12 张人像
├── web/                      # index.html / style.css / app.js
├── assets/                   # portraits/*.png（448×448）、thumbs/*.jpg、table-bg.jpg
├── docs/                     # 游戏规则、开发测试计划、测试报告、screenshots/
├── scripts/
│   ├── warm_voices.py        # 预热/体检 12 个角色音色 + 旁白（记录 TTFB 与锚点）
│   └── smoke_live.py         # 真实链路冒烟：health/preview/chat-frames/整局/音频探测
├── tests/
│   ├── test_rules.py         # 规则单元测试
│   ├── test_isolation.py     # 信息隔离测试
│   ├── test_game_flow.py     # stub AI 全流程与存档恢复
│   ├── test_api.py           # aiohttp 进程内 API 集成测试
│   └── e2e_ui.mjs            # Playwright + 系统 Chrome 浏览器 E2E
├── data/sessions/            # 对局存档
└── logs/                     # 运行日志与测试输出
```

## API 速览

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/meta` | 12 位角色公开资料、当前板子信息、规则全文 |
| `GET /api/health` | 服务状态：`llm` / `tts` / `face`（ready、port、load_s…） |
| `POST /api/game/new` | `{avatar}` → `{sid, events, need, state}`，并把对局推进到第一个人工操作点 |
| `GET /api/game/{sid}/state` | 当前 `{sid, events:[], need, state}`，用于刷新恢复 |
| `POST /api/game/{sid}/advance` | 当前无需人工操作时继续推进（如异步 AI/无 need 状态） |
| `POST /api/game/{sid}/action` | 提交人类操作（字段随 `need.type` 变化，需带 `version`）；过期返回 `409 {code:'conflict', state, need}` |
| `POST /api/game/{sid}/explode` | 狼人自爆（人类存活狼人 + 白天发言阶段，含 AI 正在发言 / PK 发言时）：等锁打断，亮明身份出局 → 当天剩余发言与投票终止 → 直接进入黑夜；阶段不符 `409`、非狼人 `400` |
| `POST /api/game/{sid}/audio` | `{event: <id>}` → `audio/L16; rate=24000; channels=1` 流式 PCM |
| `GET /preview` / `WS /chat-frames` | 代理到 RealFaceXG face worker |

`need` 类型：`wolf_kill`（`{target}`）、`witch`（`{save, poison}`）、`seer_check`（`{target}`）、`speak`（`{text}`，10–200 字）、`vote`（`{target:int|null}`）、`hunter_shoot`（`{target:int|null, words}`）。

`state.human` 仅向本人公开自己的身份与私有信息（狼队友 / 查验记录 / 药水）；终局后 `state.seats` 才揭示全员身份。

## 测试

```bash
# 1) 规则 / 隔离 / 流程 / API 集成（34 项，秒级）
cd tests && /Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python -m unittest test_rules test_isolation test_game_flow test_api

# 2) 浏览器 E2E（stub 服务；Playwright 使用系统 Chrome）
cd .. && /Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python server.py --port 8098 --stub --no-face --no-tts &
NODE_PATH="/Users/fxg/Library/Application Support/Doubao/sandbox_runtime/.cache/node/npm-cache/_npx/9833c18b2d85bc59/node_modules" \
  node tests/e2e_ui.mjs --url http://127.0.0.1:8098 --out docs/screenshots --games 2

# 3) 真实链路冒烟（需 8010 LLM + 8791 TTS，并已启动 8090 真实服务）
/Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python scripts/warm_voices.py
/Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python scripts/smoke_live.py --url http://127.0.0.1:8090

# 4) 真实模式下浏览器 E2E（可选：真语音 + 真口型 + LLM）
NODE_PATH="..." node tests/e2e_ui.mjs --url http://127.0.0.1:8090 --out docs/screenshots/live --games 1
```

## 扩展：新增板子（后续 12 人局等）

规则与板子集中在 `engine/rules.py`：

- `ROLES`：角色定义（名称、阵营、简介、夜晚行动顺序等）。
- `BOARDS`：每个板子的 `roles` 人数配置、`rules_text`、`players` 等；`DEFAULT_BOARD` 指向默认板子（目前 `9p_yunvlie`）。

`engine/game.py` 的夜晚流程按「狼 → 女巫 → 预言家 → 结算 → 天亮」实现，新增神职（守卫、白痴等）或 12 人局时在同一状态机上按 `board["roles"]` 条件分支扩展阶段，并在 `tests/test_rules.py` 增加对应规则用例；前端通过 `GET /api/meta` 自动适配板子文案，无需改版。

## 已知边界

- 仅支持单机单人（一个浏览器标签页一局）；多人联机 / 账号体系不在 v1 范围。
- 对局存档在服务重启后可恢复，但进行中的音频不会自动重放（恢复后从当前 `need` 继续）。
- 首夜之后夜里出局没有遗言；被放逐的猎人「开枪（含宣言）→ 遗言」两步都会播报（详见 `docs/游戏规则.md`）。
- 人物形象为 AI 生成（seedream 5.5），仅用于本机演示；RealFaceXG 对输入人像的要求见 `workers/face_worker.py` 顶部注释。