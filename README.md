# AI 狼人杀 · RealFaceXG

本机运行的 AI 狼人杀：**1 名人类玩家 + 8 名 AI 玩家**同坐一桌，浏览器直接打开即玩。
AI 玩家各有独立人设、说话风格与 TTS 音色，发言时由 **RealFaceXG** 实时驱动人像口型；
人类玩家输入的文字也会用自己选择的形象「说」出来。

- 多版型（大厅「选择版型」）：**9 人局 · 预女猎**（默认）/ **10 人局 · 预女猎** / **12 人局 · 预女猎守** / **12 人局 · 预女猎白** / **12 人局 · 狼王守卫**，外加 5 个**带警长**版型（大厅里带「·警长」后缀，如 **9 人局 · 预女猎 · 警长**）；支持守卫、白痴、狼王、狼人自刀与**狼人自爆**（白天发言阶段亮身份出局，当天剩余发言与投票终止，直接进入黑夜；人类狼人可点右上角「💥 自爆」随时打断）；原 5 个无警长版型行为完全不变
- **人类狼人先指刀**：你当狼时夜里先由你「指刀」想袭击谁，AI 狼队友再针对你的指刀逐一密聊表态（同意补理由 / 提出不同目标）；队友一致同意直接按指刀结算，有分歧回到最终确认卡（默认预选你的指刀目标，也可改选队友建议）由你拍板；只剩你一只狼时保持一步选择
- **带警长（上警）版型**：`9p_yunvlie_jz` / `10p_yunvlie_jz` / `12p_yunvlieshou_jz` / `12p_yunvliebai_jz` / `12p_langwang_shouwei_jz`（均 `sheriff: True`）。第 1 天天亮后**先竞选警长、再公布昨夜死讯**（首夜死者仍可参选 / 发言 / 退水 / 投票）：所有玩家选「上警 / 不上警」→ 警上玩家按座位顺序做**警上发言**（真预言家报查验与警徽流，狼人可悍跳）→ 警上可**退水** → **警下投票**（可弃票；最高票并列 → 并列者 PK 发言、未参与 PK 的存活玩家重投；再平票或无人上警 / 全员上警 / 全员退水 → 警徽流失）→ 1 人上警自动当选。**警长**：放逐投票计 **1.5 票**（平票 PK 投票同样 1.5 票）；每天发言前选「**警左 / 警右**」——从警长相邻座位环绕、**警长最后发言**；出局时可把**警徽移交**给一名存活玩家或**撕毁警徽**（警长自爆视同撕毁）。警上发言 / 警长 PK 发言阶段狼人可自爆：**警长竞选立即终止、警徽流失**，公布死讯与遗言后跳过当天白天直接进夜。人类玩家各环节（上警、警上发言、退水、投警长、选发言顺序、移交 / 撕徽）都有专门卡片，V1 与 V2 均支持，V2 还可用语音指令「上警 / 不上警 / 退水 / 坚持 / 警左 / 警右 / 移交给 3 号 / 撕毁」；AI 会按身份启发式上警、退水、投警长、选顺序与移交（警上竞选发言、投警长、移交走 LLM 并在失败时降级启发式）。**上警 UI 区分**：警长竞选期间（status=pending），v1/v2 牌桌上**上警玩家**座位头像蓝色描边 + 蓝色「上警」徽标（V2 人脸视图左侧头像列同步「上」角标），已**退水**玩家灰显 + 灰色「退水」徽标；当选警长后自动清除上警 / 退水标记，只保留金色「👮 警长」
- **语音输入 + 狼人杀术语校准**：发言 / 语音指令支持语音输入（本地 Qwen3-ASR 识别）；识别文本返回前经「术语词典快路径 + LLM 语境纠错（本地 Qwen4 ~0.1 s → DeepSeek 关思考兜底，总超时 4 s）」校准同音误识别——「饮水」→「银水」、「冤家 / 姻缘家 / 争议元家」→「预言家」、「艳人 / 彦人」→「验人」、「前知未」→「前置位」、「规票」→「归票」、「宝七号」→「保七号」、「演二号」→「验二号」、「读（dú）」→「毒」等；只放行读音相近的改动（改写语义 / 删人名 / 改座位号一律退回原文），确认框与 toast 提示「已按狼人杀术语校准：饮水→银水…」，不满意可点「重说」或改字后再发送
- 可选形象：**12 位角色**（6 女 6 男，不同年龄职业），选定后其余 N-1 位由系统均衡抽取为 AI 玩家
- **赛后复盘**：结算页「本局复盘」标签 / 顶栏「📜 复盘」按钮，公开每晚刀口（含自刀）、守卫守护、女巫用药、预言家查验、投票明细、自爆、翻牌与开枪；带警长版型还公开上警名单、退水、警长投票明细与 PK、当选 / 警徽流失原因（含警上自爆吞警徽）及警徽移交 / 撕毁记录
- **轻量数字人（默认，浏览器内直接渲染）**：接入 RealFaceXG 轻量版（`studio-v2/ui/game-lite.js`，WebGL2 渲染 + 烘焙姿态帧，340 KB / gzip≈156 KB），由浏览器自己画口型、眨眼和表情，**不再为每个用户启动 RealFaceXG / LivePortrait 面部 worker**，服务端只送 24 kHz PCM 音频；12 位角色素材在 `assets/lite-faces/<id>.json`（打开谁才加载谁，约 160–220 KB/人）。手势：点眼睛闭眼/睁开、点脸微笑、双击回正（无拖拽转头）。**旧版页面（v1，`/`）与 V2（`/v2/`）都已接入并默认 lite**：v1 动态加载 `/rf/game-lite.js`（不再静态 import `frames.js`，lite 下连 `frames.js` 都不请求），画框提示「点眼睛闭眼 · 点脸微笑 · 双击回正」，服务条显示「轻量数字人 · 浏览器渲染」，同样支持点眼/点脸/双击回正。**V1（`/`）、WebXR（`/xr/`）与 V2（`/v2/`）大厅均可选择数字人引擎**：可切「标准版/全量版 · RealFaceXG 服务端实时口型」（支持拖拽转头，选择记忆在 `localStorage`，入座/重载生效；同一画布不能热切 WebGL2/2D，回大厅即可换），即使后端以 `--face-mode lite` 启动也会按需拉起服务端共享的 face worker（`POST /api/face/standard`，约 2–5 秒就绪，不改服务端默认 lite、不影响其他用户；高并发仍走默认 lite，标准版是每服务一个共享 worker，供体验/对照用）。`?face=standard`（单页初始 override，v1/v2 均可）、V2 大厅选标准版或 `WEREWOLF_FACE_MODE=standard`（整服）可回退原帧流；存档与 `--no-face` 互不影响（`--no-face` 时 V2 两张引擎卡禁用）
- TTS 稳定性：文本清洗（去 emoji / 列表符号 / 箭头）、后台单飞预取队列（同一句只合成一次）、TTS 服务端非流式生成 + 时长/token 上限校验 + 重试/拆分、启动顺序预热开局旁白
- **人类发言上限 600 字（AI 保持 200 字）**：人类玩家单次发言（白天发言、上警 / 警长 PK 发言、平票 PK、遗言）上限提升到 **600 字**（原 200 字），V1/V2 的发言输入框、发言草稿箱、语音识别合并与字数计数均按后端 `need.max` / `/api/meta.human_speech_max` 动态显示（`0 / 600`），V1 与 V2 均已在线上生效；AI 玩家发言仍按 200 字清洗上限（提示词目标 60–150 字）不变。进行中的旧存档在读档时自动把待发言 `need.max` 迁移为 600，无需重开
- **V2 极简选角大厅（第34轮，线上已生效）**：首页默认只展示当前选择结果——人物摘要卡（头像/姓名/年龄职业）与版型摘要卡（版型名/一句简介），点击摘要卡像 Tab 一样展开对应选择面板（12 位角色 4 列网格 / 10 个版型 2 列紧凑卡），选定后自动收起回摘要；AI 引擎、思考强度、数字人引擎与服务状态收进默认折叠的「高级设置」（摘要行实时显示当前配置，如「DeepSeek 1214 · 思考 高 · 轻量数字人」）。同时修复旧版 `.lobby-dock` 绝对定位悬浮底栏在部分浏览器（如 Chromium 158）看不见「入座开局」按钮、无法开局的问题：取消悬浮底栏，面板与 CTA 改为普通文档流 flex（`.lp-scroll` 面板内滚动、CTA 固定在面板底部），`#app/.screen` 增加 `100vh/100dvh` 与 inset fallback，桌面、小笔记本、矮屏、手机竖/横屏默认与展开态下开局按钮始终在视口内可见可点。第35轮进一步把经典版 V1（`/`）与 WebXR 版（`/xr/`）首页也改为画廊式极简大厅（见下）。
- **经典版 V1 与 WebXR 极简画廊大厅（第35轮初版，已由第36轮左侧导航 + 主预览大厅替换）**：经典版（`/`）与 WebXR 版（`/xr/`）选角首页统一改为「左侧人物画廊 + 右侧紧凑选择面板」：人物区为 12 位角色的水平 scroll-snap 画廊，当前选中人物居中放大高亮、两侧邻卡露出并变暗，可用左右箭头（首尾循环）、鼠标拖拽、触控滑动、横向滚轮切换，标题区显示「姓名 / 年龄·职业·一句话标签」与 `01 / 12` 计数；右侧面板上部为 10 个版型的同款水平画廊（`01 / 10` 计数 + 左右箭头/拖拽），下部一句版型说明与角色构成 chips；AI 引擎、思考强度、数字人/XR 服务状态收进默认折叠的「高级设置」`<details id="lg-adv">`，摘要行实时显示当前配置（如 `DeepSeek 1214 · 思考 高 · 轻量数字人`）。加载即默认选中首位角色林知夏与首位版型，可直接开局；「以 XX 入座 · N 人局」CTA 改为面板普通文档流底部，不再依赖绝对定位悬浮底栏，修复 Chromium 158 等版本看不见开局按钮的问题；桌面/小笔记本/矮屏/手机竖屏与横屏均有布局适配。
- **经典版 V1 与 WebXR 左侧导航 + 主预览大厅（第36轮，线上已生效）**：按用户反馈，经典版（`/`）与 WebXR 版（`/xr/`）首页重构为「左侧导航按钮 + 右侧主预览」：左侧玻璃面板自上而下是品牌、三个像按钮一样的 Tab「① 选择人物 / ② 选择版型 / ③ 高级设置」（各自带当前选择摘要，如「林知夏 · 心理咨询师」「9 人 · 预女猎」「DeepSeek 1214 · 思考 高 · 轻量数字人」）以及底部当前摘要和普通文档流「以 XX 入座 · N 人局」CTA；点击「选择人物」时，右侧主区顶部是一排可左右横滑的小头像（12 位，箭头/拖拽/横向滚轮浏览，选中金边+✓），中间展示当前人物的放大主视觉与姓名/年龄/职业/一句话标签；点击「选择版型」时，顶部是一排可横滑的小版型卡（10 个，人数徽标 + 可选 ★ 警长），主区左侧为随版型生成的夜景 SVG 插图（月亮/远山/村庄/狼嚎剪影/底部角色 token，狼王·守卫·白痴·警长有不同配色），右侧为版型名、副标题、角色构成胶囊、机制 chips 与介绍；点击「高级设置」不再走预览布局，直接显示常规参数面板（AI 引擎 2 张卡、思考强度 4 档、服务状态列表，内部可滚动）。加载默认进入「选择人物」并选中林知夏与 9 人局预女猎，可直接开局；三个 Tab 切换保留已选人物/版型，窗口缩放与切回 Tab 时自动把选中卡滚入视野。修复第35轮遗留的鼠标点选问题（拖拽只在指针移动超过 5px 后才捕获，普通点击卡片可正常切换），拖拽横滑只浏览、不误改当前选择。第35轮的居中画廊样式和 `<details id="lg-adv">` 已移除，原 `.char-card/.board-card/.llm-card/.think-pill/#btn-start` 等选择器与后端 API 保持不变；桌面/小笔记本/矮屏/手机竖屏/横屏均有响应式适配，360×640 矮屏版型页隐藏长介绍并缩小插图以保证一屏可读与 CTA 可见。
- **经典版（`/`）与 WebXR（`/xr/`）沉浸式选角大厅（第37轮，线上已生效）**：左侧为三个按钮式 Tab（选择人物 / 选择版型 / 高级设置），右侧主预览参考 V2 重做——**选择人物**：顶部玻璃横滑条悬浮在画面前（12 位头像+名字，可点击/箭头/拖拽），主视觉为巨幅人像（桌面 598px、手机竖屏 304px，手机横屏 166px）配角色氛围光、姓名/年龄职业/标签/人设，信息卡下方新增「和 XX 聊聊」按钮，打开全屏 **RealFaceXG 大厅对话**（文字 + 角色音色语音 + 口型动画，12 位角色各自独立上下文互不串台，清空/关闭即重置，语音输入走 ASR 填回输入框；走 `POST /api/lobby/chat` 与 `/api/lobby/chat/audio`，按角色人设回复且完全不携带对局身份/座位/阵营信息，`thinking=none` 低延迟）；**选择版型**：整幅 640×420 星空村落夜景 SVG（狼嚎剪影、月亮、山峦、房屋、松林、河流、雾气），版型小卡悬浮在插画顶部，介绍/角色 token 信息卡悬浮在右下，9 人局 5 枚与 12 人狼王守卫警长 7 枚角色 token 固定左下安全区不裁切不压卡；**高级设置**新增 **RealFace 引擎** 两张卡片：全量版 RealFaceXG（按需 `POST /api/face/standard` 拉起共享 face worker，用于大厅对话更细腻口型）与 **轻量版（默认，浏览器 WebGL2 渲染）**，选择记忆在 `localStorage[werewolf.faceEngine]`，切换即时重建大厅对话渲染器；WebXR 的 3D 牌桌人像固定轻量立体 billboard，高级设置文案已标明「全量版用于大厅对话；3D 牌桌固定轻量立体人像」；`--no-face` 时两张卡禁用并显示「数字人已关闭」。移动端人物页改为竖排大图+信息卡（390×844 304px、360×640 150px），对话遮罩手机角色卡 208px、页脚提示完整不裁切；`/rf/frames.js` 统一注入 `globalThis.__RF_FRAME_BASE__ || location.href` 以兼容子路径部署。**线上默认/当前实际为轻量版**（`/api/health.face.mode='lite'`），全量版可在高级设置随时按需启动，不改变服务端默认与并发能力。V2 `/v2/` 本轮未改动。
- **整局记录保存 + 接近实况回放（V1 / V2 / WebXR 三端统一）**：每局自动保存完整记录到 `data/records/<sid>.json`（开局 `initial_state` + 每次 API 响应的 `events` 与公开 `state` 快照/`need` 帧，原子落盘；结束时补胜方/全员身份/轮数/时长/VIP 终态，另可 `GET /api/records/{sid}/download` 导出），实时 TTS 合成的 PCM 同步缓存到 `data/records/audio/<sid>/<事件id>.pcm` 作为原声。记录额外保存来源 `ui`（`v1` / `v2` / `xr`，旧记录缺省 `v1`）。V1 `/`、V2 `/v2/`、WebXR `/xr/` 大厅均点「📼 回放」打开同一份历史列表（记录带来源版本标签，回放按当前页面版本 UI 完整渲染；旧版 V1 与 WebXR 的回放大厅弹窗、底部控制条、只读结算与 `?replay=<sid>` 直达已补齐，XR 在 `?xrpreview=1`/VR 下由 3D 全息控制台承载回放控件），点「回放」即以原界面原流程重看整局：复用实时牌桌/数字人特写/口型/字幕/原声播放链路，跳过 AI 思考等待，按帧顺序播事件并用快照屏障更新 HUD/座位/阶段/投票/出局，**不会提前剧透死亡或投票结果**；带底部回放控制条：播放/暂停、上一段/下一段、拖动进度、从头重播、退出回放；播放中暂停同时冻结音频时钟与帧推进（继续后原声从暂停处接着播）。回放为只读（不能发言/投票/自爆，不显示操作 dock），播完显示只读结算与真实的 VIP/背锅侠结果（未揭晓时只显示进度说明）；支持 `?replay=<sid>` 直接打开（先停在初始牌桌，点播放开始）。回放语音优先读原声缓存，缺失的事件按记录中的角色/旁白音色按需补合成并回写缓存；TTS 关闭时回退按文本时长朗读。**回放语音缓存防污染**：缓存写入改为原子写 PCM + `.json` sidecar（记录 `text_sha1` 与字节数），读取时校验 sidecar（旧无 sidecar 缓存退回流式 PCM 偶数长度、≥0.4s 与语速上限启发式），不匹配即丢弃重新合成，修复旧回放每句都像固定测试音且很快跳到下一句的问题（根因是默认 `data/records/audio` 曾被旧 `--stub` 假 TTS 输出的 1041 个相同 1.2s/57600 字节占位 PCM 污染）。测试/stub 服务默认不读写生产音频缓存；`--stub` 与真实服务可通过 `WEREWOLF_DATA_DIR` 隔离数据目录（`sessions` / `records` / `presence_visits.json`），服务端支持 `ui` 来源字段与旧缓存清理
- **流程顺序与最多提前 1 片（人类出局后也不剧透、不抢跑）**：`/advance` 切片与当前语音播放并行预取，但三个前端（V1 `/`、V2 `/v2/`、WebXR `/xr/`）统一由 `maybePumpAdvance` 调度——队列里最多保留「当前正在播放的 1 片 + 提前预取的 1 片（约一位 AI 发言 / 一次夜间行动 / 一波投票）」，`queuedSliceCount() >= 2` 时不再请求下一片，人类出局后 AI 也只会一步接一步跟着播报节奏走，不会连续把后一两天推完；同时每个切片末尾的 `state` 快照作为事件队列屏障，排在对应旁白/发言/投票/死亡事件之后，播完才应用到 HUD、座位存活态、身份卡与 WebXR 3D 座位（XR 轮询同样入队走屏障并有 `pollGen` 防旧轮询回写，预言家查验事件即时写回当前查验档案）；被放逐、夜里被刀、天亮死讯和阶段推进都等对应事件播到才显示，不会在听其他玩家发言时提前「死亡」
- **AI 角色上下文隔离 + 首夜刀口去偏置**：`ai_ctx` 每次全新构造，只含公开信息 + 本人角色私有字段（狼队友/狼聊仅狼人、查验仅预言家、女巫/守卫仅本人）；审计线上首夜刀口命中预言家≈随机基线（16/90=17.8% vs 1/6=16.7%），并去掉「首夜总刀 1 号」的提示词与启发式座位号偏置（同分目标随机）
- 规则引擎与 AI、TTS、数字人全部本机运行，无外部网络依赖

> 规则细节见 [`docs/游戏规则.md`](docs/游戏规则.md)；开发与测试计划见 [`docs/开发测试计划.md`](docs/开发测试计划.md)；实测结果见 [`docs/测试报告.md`](docs/测试报告.md)。

## 快速开始

### 接入剧本杀大厅（Mac Studio 当前部署方式 · 同源相对路径 · 不新开端口）

AI 狼人杀已挂在公用 web 服务（`../WebXRJubensha/webharness_jubensha/start_preview.py`，8082 端口）的同源子路径下：

- 入口：剧场大厅 `http://<host>:8082/webharness_jubensha/index.html` 的「🐺 AI 狼人杀」导航按钮 / 首屏横幅，`href="werewolf/"`（相对路径）
- 直链：`http://<host>:8082/webharness_jubensha/werewolf/`
- 后端**不监听 TCP 端口**，只监听 Unix socket `../WebXRJubensha/_run/werewolf.sock`（`--unix-socket`）。公用服务收到 `/webharness_jubensha/werewolf/*` 请求时按需自动拉起
  `RealFaceXG/.venv/bin/python server.py --unix-socket <sock> --prewarm`（ASR 与标准版 RealFaceXG 均由本机 **FleetHarness** 统一提供，不再拉起 ASR/面部 worker；默认 `--face-mode lite`，标准版由大厅 `POST /api/face/standard` 刷新 FleetHarness 的 `components.face` 就绪状态），并同源反代全部 HTTP 接口（含 `/audio` 的 PCM 流式响应）、`/rf/game-lite.js` 与标准模式的 `/chat-frames` WebSocket（口型帧，透传到 FleetHarness），沿用大厅同一套登录 Cookie。
- 前端全部是相对路径（`static/`、`assets/`、`api/`、`../rf/frames.js`、CSS 里 `url('../assets/table-bg.jpg')`），页面挂在任意子路径下都能直接跑。
- 一般无需手动启动后端；需要单独重启时：
  `../RealFaceXG/.venv/bin/python server.py --unix-socket /Users/fxg/Documents/Newproj/2026/WebXRJubensha/_run/werewolf.sock --prewarm`

### 独立运行（开发 / 调试用）

前置：**FleetHarness 统一服务器**（一台电脑只跑这一个服务，默认 `http://127.0.0.1:8795`，见 `../RealFaceXG/fleet-harness/README.md`）：

| 依赖 | 地址 | 说明 |
| --- | --- | --- |
| FleetHarness | `http://127.0.0.1:8795` | 统一提供 LLM（OpenAI 兼容 `/v1`：默认 `qwen4:35b-a3b` 离线引擎与 `deepseek-v4.1-flash:1214-cloud` 对局决策引擎）、TTS（`/v1/speak/stream`，24 kHz PCM16）、ASR（`/v1/asr`）、RealFaceXG 标准版 LivePortrait 帧流（`/preview`、`/chat-frames`）与会话/GPU 配额管理 |

AI 狼人杀不再自己拉起 TTS / ASR / RealFaceXG worker 进程：`engine/llm.py`、`engine/tts.py`、`workers/manager.py`、`server.py` 都指向 FleetHarness（`/api/asr` 走 `/v1/asr`，`/preview` 与 `/chat-frames` 由后端双向代理到 FleetHarness，`workers/manager.py` 轮询 FleetHarness `/health` 的 `components.face` / `components.asr`）。`REALFACEXG_HOME`（或 `../RealFaceXG`）只用于读取前端 `studio-v2/ui/frames.js`、`game-lite.js` 与烘焙人像素材。

启动服务（使用 RealFaceXG 的虚拟环境 Python，内含 aiohttp / numpy / PIL / torch）：

```bash
cd /Users/fxg/Documents/Newproj/2026/AIWerewolf
/Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python server.py --port 8090 --prewarm

# 指定 FleetHarness 地址（默认 http://127.0.0.1:8795，也可用 WEREWOLF_FLEET_URL / FLEET_HARNESS_URL）
/Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python server.py --port 8090 --fleet-url http://127.0.0.1:8795
```

然后浏览器打开 **http://127.0.0.1:8090/**：
选一位角色 → 点击「以 XX 入座开局」→ 按底部操作栏完成夜晚行动 / 发言 / 投票，直到结算。

首次进入时右上角三项服务会依次变绿（AI 决策 / 语音合成 / 轻量数字人 · 浏览器渲染）。
轻量数字人不需要服务端加载：`/api/health` 的 `face` 直接是 `{ready:true, mode:'lite', alive:false, port:null, standard_available:true, standard_ready:false}`（`standard_ready` 反映 FleetHarness `components.face` 是否就绪），v1（`/`）与 V2（`/v2/`）页面都只请求 `/rf/game-lite.js` 和当前角色的 `assets/lite-faces/<id>.json`。V2/经典版/XR 大厅选「标准版/全量版」时前端调 `POST /api/face/standard` 刷新 FleetHarness 健康状态（不再拉起本地子进程），并每 600 ms 带 `?fresh=1` 轮询 `/api/health` 直到 `standard_ready:true`（此时 `mode` 仍为 `lite`、`port`/`load_s` 来自 FleetHarness 的 face worker）；FleetHarness 的 LivePortrait worker 未就绪时前端用静态人像 + 字幕继续对局，就绪后自动接管。若后端本来就是 `--face-mode standard`，直接使用 FleetHarness 标准版帧流，V2 默认选中标准版。

### 常用启动参数

```bash
# 真实模式（默认）：LLM + TTS + RealFaceXG
python server.py --port 8090

# 启动时预热旁白音色（第一次旁白更快）
python server.py --port 8090 --prewarm

# 离线/无依赖测试模式：启发式 AI，不启数字人，不连 TTS
python server.py --port 8098 --stub --no-face --no-tts

# 只关掉某一项 / 切换人像链路
python server.py --port 8090 --no-face              # 静态人像（等 face-mode off）
python server.py --port 8090 --face-mode standard  # 启动即走 FleetHarness RealFaceXG 标准版帧流
python server.py --port 8090 --no-tts
python server.py --port 8090 --fleet-url http://127.0.0.1:8795  # 指定 FleetHarness 地址

# 只监听 Unix socket，不占 TCP 端口（公用 web 服务反代模式）
python server.py --unix-socket ../WebXRJubensha/_run/werewolf.sock --prewarm
```

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `WEREWOLF_HOST` / `WEREWOLF_PORT` | `127.0.0.1` / `8090` | TCP 监听地址（独立运行模式） |
| `WEREWOLF_SOCKET` | 空 | 设为路径等价 `--unix-socket`，只监听 Unix socket（公用服务反代模式） |
| `WEREWOLF_AI` | `llm` | 设为 `stub` 等价 `--stub`（不调用 LLM，用启发式） |
| `WEREWOLF_FACE_MODE` | `lite` | `lite` 浏览器内渲染轻量数字人（默认；V2 用户在大厅选标准版时可经 `POST /api/face/standard` 刷新 FleetHarness `components.face` 状态并切用其标准版帧流）/ `standard` 启动即使用 FleetHarness RealFaceXG 标准版帧流 / `off` 静态人像（V2 禁用引擎选择）；命令行 `--face-mode` 等价 |
| `WEREWOLF_FLEET_URL` / `FLEET_HARNESS_URL` | `http://127.0.0.1:8795` | FleetHarness 统一服务器地址（LLM / TTS / ASR / RealFaceXG 都从这里派生）；命令行 `--fleet-url` 等价 |
| `WEREWOLF_FACE` | `1` | 设为 `0` 等价 `--no-face`（`face-mode off`），仍优先于默认 lite |
| `WEREWOLF_TTS` | `1` | 设为 `0` 等价 `--no-tts` |
| `WEREWOLF_TTS_URL` | `http://127.0.0.1:8795` | TTS 地址（默认 FleetHarness `/v1/speak/stream`；可单独覆盖） |
| `WEREWOLF_LLM_URL` / `WEREWOLF_LLM_MODEL` | `http://127.0.0.1:8795/v1` / `qwen4:35b-a3b` | 覆盖 LLM 网关地址与模型（需为 FleetHarness `/v1/models` 中可用模型） |
| `WEREWOLF_DEEPSEEK_MODEL` / `WEREWOLF_DEEPSEEK_URL` | `deepseek-v4.1-flash:1214-cloud` / FleetHarness `/v1` | 对局决策引擎（默认）的模型与地址覆盖（可选 `WEREWOLF_DEEPSEEK_REASONING` / `_TIMEOUT`） |
| `REALFACEXG_HOME` | `/Users/fxg/Documents/Newproj/2026/RealFaceXG` | RealFaceXG 目录（提供 `studio-v2/ui/frames.js`、`game-lite.js` 前端资源；不再用于拉起 worker） |
| `WEREWOLF_ASR_CALIBRATE` | `1` | 设为 `0` 关闭 ASR 术语校准（原样返回识别文本） |
| `WEREWOLF_ASR_CALIBRATE_ENGINES` | `qwen,deepseek` | ASR 校准引擎链（按序尝试，开思考的引擎自动关思考；`dict` = 只用术语词典） |
| `WEREWOLF_ASR_CALIBRATE_TIMEOUT` | `4.0` | 整次 ASR 校准的 LLM 总超时（秒）；超时 / 失败回退词典结果或原文 |

降级策略：FleetHarness 未启动时 LLM 退化为规则启发式、TTS 不可用时前端以「字幕 + 定时」推进且不请求音频、ASR 返回「语音识别服务暂时不可用」；轻量数字人默认不需要 FleetHarness，WebGL2 不可用（或素材 404）时前端只显示静态人像；standard 模式下 FleetHarness RealFaceXG 不可用同样退回静态人像。任意单项掉线都不阻断对局。

默认 AI 引擎为 **DeepSeek-V4.1 Flash 1214**，默认思考强度 **high（高）**（`GET /api/meta` 的 `default_thinking="high"`）；大厅与 `POST /api/game/new` 的 `thinking` 仍可手动选 `max / high / medium / low`（缺省 `high`）。

## 玩法与界面

1. **选角大厅（V2 极简版）**：左侧全屏展示当前人物主视觉（姓名/年龄/职业/一句话标签），右侧「入座准备」面板默认只显示两张摘要卡：**人物**（头像/姓名/年龄职业）与 **版型**（版型名/简介）；点击任一卡片像 Tab 一样展开 12 位角色网格或 10 个版型卡，选定后自动收起回摘要。AI 引擎、思考强度、数字人引擎与服务状态默认收在「高级设置」折叠行中（摘要显示当前配置），底部普通流内固定「以 XX 入座 · N 人局」开局按钮（不再悬浮，兼容各版本 Chromium）。
   - **经典版（`/`）与 WebXR 版（`/xr/`）左侧导航 + 主预览大厅（第36轮）**：左侧三个按钮式 Tab「选择人物 / 选择版型 / 高级设置」；人物页顶部横滑头像条 + 中央放大当前人物与资料，版型页顶部横滑小版型卡 + 主区 SVG 插图与版型介绍/角色构成，高级设置页为常规参数面板（AI 引擎 / 思考强度 / 服务状态）；左下角普通文档流「以 XX 入座 · N 人局」按钮始终可见可点，加载默认选中林知夏与首位版型。
2. **牌桌**：9 个座位环绕圆桌（你的座位带「你」标记，自己的身份牌固定在左上角）。
   - 中央舞台：当前发言者人像 + 实时口型（RealFaceXG 预览/帧流）、座位号、标签、字幕气泡；旁白时顶部出现法官条。
   - 底部 Dock：按当前 `need` 变成对应操作面板——发言输入框、投票/狼刀/查验候选按钮、女巫用药选项、猎人开枪选择。
   - 你是狼人时的夜晚 Dock：先显示「狼人请先指刀」卡片（队友席位标「队友」、自己标「你自己」，按钮「指刀 · 提交给队友」）；提交后 AI 队友的密聊会依次播报并记入右侧「狼队密聊」；若队友有不同意见，会弹出「队友已发表意见」的最终确认卡，预选你的指刀目标并带「你指刀」标签，直接点「确认袭击」按指刀落刀，也可改选队友建议。
   - 右侧「对局记录」：旁白、发言、票型与投票结果。
3. **交互**：发言时可以点候选座位或直接在列表里选；播放过程中可点「跳过本句 ⏭」加快节奏；顶部可切换静音、调节音量（0–100%，发言/旁白/玩家语音共用，旧版与 V2 使用同一份保存设置并在刷新后保留）、查看规则、离开牌桌。
4. **结算**：显示胜负阵营与原因、全员身份与存活状态；赛后全体玩家（人类 + AI）再投一次票——**本局 VIP**（你认为这局谁玩得最好）与**本局背锅侠**（你认为这局谁玩得最差）两票同时投出，各自得票最多者当选（最高票并列则并列）；不能投自己，VIP 与背锅侠不能是同一人。AI 玩家在对局结束瞬间就在后台**同时开投**，结算页选人卡底部实时显示「已有 X 个玩家投票 / 共 N 人」；你提交两票后若还有 AI 没投完，会进入等待卡片显示「你已投出两票，正在等待其他玩家投票……」，进度自动刷新，全员投完自动揭晓两张结果卡。可「再来一局」或「查看牌桌」。
5. **断线恢复**：地址栏带 `#g=<sid>`，刷新页面会通过 `GET /api/game/{sid}/state` 恢复当前对局视图（存档位于 `data/sessions/<sid>.json`）。

## 架构

```
浏览器 web/ (原生 ES Module，无构建)
  ├─ 选角 → POST /api/game/new {avatar}
  ├─ 事件播放器：按序消费服务端返回的 events
  │    ├─ narrator / speech → POST /api/game/{sid}/audio {event} → 24kHz PCM 流
  │    │      └─ WebAudio 播放 + 轻量数字人 /rf/game-lite.js（lite：浏览器 WebGL2，读 assets/lite-faces/<id>.json）
  │    │         或 standard：/rf/frames.js 的 portrait().start/append/tick → GET /preview、WS /chat-frames → FleetHarness RealFaceXG
  │    ├─ vote / death / private → 票型标记、出局样式、私密信息提示
  │    └─ 队列播完 → 若有 need 显示操作面板；否则 POST /api/game/{sid}/advance
  └─ 人类操作 → POST /api/game/{sid}/action { …字段, version }
服务端 server.py (aiohttp)
  ├─ engine.Game 状态机（每局一个，线程内推进；LLM 调用与状态机隔离，提交 version 防并发覆盖）
  ├─ engine.LocalAI：LLM 提示词 + JSON 校验 + 启发式兜底
  ├─ engine.llm.LLMClient → FleetHarness /v1（Qwen4 离线 + DeepSeek 对局决策）
  ├─ engine.TtsClient → FleetHarness /v1/speak/stream（8795）
  ├─ /api/asr → FleetHarness /v1/asr；/preview、WS /chat-frames → FleetHarness（双向代理）
  └─ workers/manager.py：FaceWorker / AsrWorker 轮询 FleetHarness /health（不拉起本地子进程）
```

设计要点：

- **事件驱动 + `need` 协议**：`advance()` 一直推进到「需要人类操作」或「对局结束」，一次返回期间的全部事件、`need` 与 `state`。前端把事件当队列逐条播放，播完再展示操作面板，天然与语音/口型串行。
- **服务端持有语音文本**：事件生成时登记到 `event_store`，前端凭 `sid + event id` 请求音频，不接受任意文本合成。
- **信息隔离**：AI 提示词只由 `Game.ai_ctx(seat)` 构造；狼人夜聊、查验结果、女巫药水不会出现在非本人的提示词与人类客户端事件里（`tests/test_isolation.py` 强制校验）。
- **LLM 兜底与熔断**：对局 AI 默认走 DeepSeek 1214 云端（`GameStore.llm_for` 在应用对局思考档位后附带本地 `qwen` 兜底）；云端返回 429/500/502/503/504、超时或空返回时自动切到 Qwen4（仍带相同的人设/上下文提示词），瞬时故障同时熔断主引擎 `WEREWOLF_LLM_COOLDOWN` 秒（默认 45s，期间直接走兜底不再白等），主引擎成功一次即恢复；`GET /api/health` 的 `llm_runtime` 暴露 `degraded` 与各引擎熔断原因/剩余时间；`tests/test_llm_fallback.py` 覆盖。
- **可恢复**：每次行动/推进后写 `data/sessions/<sid>.json`（含事件存储、日志、随机种子与 need），重启服务后凭 `sid` 恢复对局。

### 项目结构

```
AIWerewolf/
├── server.py                 # 入口：静态站点 + REST API + TTS 流 + RealFaceXG 代理
├── engine/
│   ├── roster.py             # 12 位角色：人设、风格、TTS 音色 + 抽取 8 名 AI 的均衡规则
│   ├── rules.py              # 角色定义、板子配置 BOARDS（10 个版型：5 常规 + 5 带警长）、胜负判定
│   ├── game.py               # 对局状态机：阶段推进、行动校验、视图/快照、事件
│   ├── ai.py                 # AI 提示词、输出清理与校验、启发式决策
│   ├── llm.py                # FleetHarness OpenAI 兼容网关客户端（Qwen4 / DeepSeek 引擎注册表、兜底与熔断）
│   ├── asr_fix.py            # ASR 转写文本的狼人杀术语校准（词典快路径 + LLM 语境纠错 + 读音/座位号护栏）
│   └── tts.py                # FleetHarness TTS 客户端（/v1/speak/stream）
├── workers/
│   ├── manager.py            # FaceWorker / AsrWorker：轮询 FleetHarness /health 的组件状态客户端（不启动本地进程）
│   └── face_worker.py        # [旧版遗留，未再被 server 拉起] 原 RealFaceXG 本地 worker 脚本
├── web/                      # index.html / style.css / app.js
├── assets/                   # portraits/*.png（448×448）、thumbs/*.jpg、table-bg.jpg、lite-faces/<id>.json（12 人轻量数字人素材，2.0 MB）
├── docs/                     # 游戏规则、开发测试计划、测试报告、screenshots/
├── scripts/
│   ├── warm_voices.py        # 预热/体检 12 个角色音色 + 旁白（记录 TTFB 与锚点）
│   └── smoke_live.py         # 真实链路冒烟：health/preview/chat-frames/整局/音频探测
├── tests/
│   ├── test_rules.py         # 规则单元测试
│   ├── test_isolation.py     # 信息隔离测试
│   ├── test_game_flow.py     # stub AI 全流程与存档恢复
│   ├── test_wolf_nominate.py # 人类狼人先指刀 / AI 队友表态 / 恢复与切片
│   ├── test_asr_fix.py       # ASR 术语校准：词典 / LLM 校验 / 读音护栏 / 超时回退
│   ├── test_sheriff.py       # 带警长版型：竞选 / 退水 / 投票 / PK / 1.5 票 / 发言顺序 / 移交 / 警上自爆
│   ├── test_records.py       # 完整对局记录：帧/事件/音频索引、列表/详情/导出、回放原声缓存与补合成
│   ├── test_api.py           # aiohttp 进程内 API 集成测试
│   ├── e2e_ui.mjs            # Playwright + 系统 Chrome 浏览器 E2E
│   ├── e2e_v1_lite_stub.mjs  # V1 轻量数字人 E2E（desktop/mobile：假 TTS + lite 服务，出画/口型/手势/资源检查）
│   ├── e2e_v2_lite_stub.mjs  # V2 轻量数字人 E2E（desktop/mobile：自起假 TTS + --face-mode lite）
│   ├── e2e_v2_face_switch.mjs # V2 大厅引擎切换 E2E（lite→按需拉起标准版 worker→标准对局→重载记忆→切回 lite）
│   ├── e2e_wolf_stub.mjs     # 人类狼人指刀与最终确认 UI E2E（v1/v2）
│   ├── e2e_sheriff_stub.mjs  # 带警长版型 UI E2E（v1/v2：上警→警上发言→退水→当选→警右顺序→白天发言）
│   ├── e2e_lobby_gallery_stub.mjs # V1/XR 沉浸式选角大厅 E2E（6 视口响应式/轮播/版型 token/大厅 RealFaceXG 闲聊/RealFace 引擎全量与轻量切换/入座开局）
│   ├── e2e_records_stub.mjs  # V2 完整记录 + 回放 E2E（无 TTS stub：大厅列表/回放控制/只读结算/直达/退出/规则弹窗回归）
│   ├── e2e_records_tts_stub.mjs # V2 回放音频 E2E（假 TTS：PCM 原声流/数字人字幕/暂停冻结音频时钟/恢复/结算）
│   ├── e2e_replay_all_stub.mjs # 三端统一回放 E2E（V1/V2/WebXR 大厅弹窗/直达/回放条/就绪音频随文本变化/暂停/结算与 XR preview 3D 控制台）
│   └── e2e_playback_sync_stub.mjs # V1/V2/WebXR 播放/推进同步 E2E（合成 3 片 mock /advance：最多提前预取 1 片、旁白期间不提前出现出局、阶段随快照屏障推进）
├── data/sessions/            # 对局存档
├── data/records/            # 完整回放记录 <sid>.json + audio/<sid>/<ev_id>.pcm 原声缓存（新版本结束的对局自动生成）
└── logs/                     # 运行日志与测试输出
```

## API 速览

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/meta` | 12 位角色公开资料、当前板子信息、规则全文 |
| `GET /api/health` | 服务状态：`llm` / `tts` / `face`（`mode: lite/standard/off`、`alive`、`port`、`load_s`、`standard_available`、`standard_ready`；lite 默认 `{ready:true, alive:false, port:null, standard_available:true, standard_ready:false}`，按需拉起 worker 后 `mode` 仍 `lite` 但 `alive:true, standard_ready:true`）/ `asr`（ready、port、load_s…）与 `asr_calibrate`（校准开关、引擎链、命中统计）；`?fresh=1` 跳过 2 秒健康缓存（V1/XR/V2 等待 worker 就绪用） |
| `POST /api/face/standard` | V1/XR/V2 大厅按需拉起标准版/全量版 face worker（幂等，不改变服务端默认 `mode`）：成功返回 `{face: status()}`；`--no-face`/off 返回 409；worker 启动失败 503 |
| `POST /api/lobby/chat` | 选角大厅 RealFaceXG 闲聊：`{char, message, history?}` → `{char, reply, engine, model, elapsed_ms}`；system 由该角色 `name/age/gender/job/tagline/persona/style` 生成，**不携带任何对局状态、身份、座位或阵营信息**；`history` 仅取最近 12 条 user/assistant、每条截 600 字；使用当前 AI 引擎但 `thinking=none`，回复要求第一人称口语化 1–3 句（目标 20–90 字，上限 500 字，清理 Markdown/角色名前缀）；未知角色 / 空消息 / 超过 500 字 400，启发式测试模式（未接大模型）503，上游失败/空回复 502 |
| `POST /api/lobby/chat/audio` | 选角大厅闲聊语音：`{char, text}` → `application/octet-stream` 24 kHz PCM16 单声道流式音频（按角色 `voice` 音色，先 `tts_text` 清洗文本）；`--no-tts` 503；未知角色 / 空文本 400 |
| `POST /api/game/new` | `{avatar}` → `{sid, events, need, state}`，并把对局推进到第一个人工操作点 |
| `GET /api/game/{sid}/state` | 当前 `{sid, events:[], need, state}`，用于刷新恢复 |
| `POST /api/game/{sid}/advance` | 当前无需人工操作时继续推进（如异步 AI/无 need 状态） |
| `POST /api/game/{sid}/action` | 提交人类操作（字段随 `need.type` 变化，需带 `version`）；过期返回 `409 {code:'conflict', state, need}` |
| `POST /api/game/{sid}/explode` | 狼人自爆（人类存活狼人 + 白天发言阶段，含 AI 正在发言 / PK 发言时）：等锁打断，亮明身份出局 → 当天剩余发言与投票终止 → 直接进入黑夜；阶段不符 `409`、非狼人 `400` |
| `POST /api/game/{sid}/vip-vote` | 赛后评选：`{target, scapegoat}` = 本局 VIP（玩得最好）+ 本局背锅侠（玩得最差），须为两个不同且非自己的合法座位；记录人类两票不阻塞——AI 的票在对局结束时已由后台线程池同时投出，若尚未全员投完返回 `status:"voting"`（`voted / total / human_voted` 进度，不公布票型），全部落定自动结算 `done`；未结束 / 非法 `400`、已提交或已完成 `409` |
| `POST /api/game/{sid}/audio` | `{event: <id>}` → `audio/L16; rate=24000; channels=1` 流式 PCM |
| `GET /api/records?limit=30` | 历史回放列表：仅已结束对局摘要（`sid`、`finished_at`、`board_name`/`board`、`player_count`、`winner`、`rounds`、`duration_ms`、`event_count`、`frames_count`、`vip_done`、`human{seat,name,char}`，按记录文件修改时间倒序；进行中记录不列出） |
| `GET /api/records/{sid}` | 完整回放记录：`initial_state` + 每段 `frames[{seq, at, kind, events, need, state}]` + `audio{ev_id:{text,char}}` 语音索引 + 终局 `winner/players/vip_done`；缺失/非法 `sid` 404 |
| `GET /api/records/{sid}/download` | 下载完整记录 JSON（`attachment; filename="werewolf-{sid}.json"`）；缺失 404 |
| `POST /api/records/{sid}/audio` | 回放语音：`{event: <id>}` → 优先读 `data/records/audio/<sid>/<ev_id>.pcm` 实时原声；没有缓存时按记录文本与原角色音色补合成、原子写入缓存后返回 `audio/L16; rate=24000; channels=1` 流式 PCM；TTS 关闭 503、未知事件/未知角色 404/400 |
| `POST /api/asr` | 语音识别 + 狼人杀术语校准：body 为 16 kHz 单声道 PCM16（或 WAV），可选 `?sid=` 带对局上下文（板子 / 阶段 / 存活座位）；返回 `{text（校准后，前端直接用）, raw, changed, source: llm/dict/none, engine, fixes: [{from,to}], elapsed_ms, duration}`；词典快路径「饮水→银水 / 冤家→预言家…」+ LLM 语境纠错（`llm.engine` 为 qwen / deepseek），超时或校验不过退回词典结果，不影响识别返回 |
| `GET /rf/game-lite.js` | 轻量数字人浏览器 bundle（来自 `RealFaceXG/studio-v2/ui/game-lite.js`，no-cache） |
| `GET /preview` / `WS /chat-frames` | 代理到 FleetHarness 的 RealFaceXG 标准版（`/preview`、`/chat-frames`）：standard 模式或 V1/XR/V2 用户经 `POST /api/face/standard` 刷新 FleetHarness `components.face` 就绪后可用；FleetHarness 不可用/off 返回 503 |

`need` 类型：`wolf_kill`（`{target}`；`step` 区分阶段——`nominate`=人类狼人先指刀，`final`=最终确认，此时 `nominee` 为人类指刀目标、`suggestions` 为 AI 队友建议，前端据此预选）、`witch`（`{save, poison}`）、`seer_check`（`{target}`）、`speak`（`{text}`，人类 10–600 字，上限由 `need.max` 下发、`/api/meta.human_speech_max` 同步；AI 发言仍按 200 字上限；带警长版型另有 `kind: "sheriff"` 警上发言 / `"sheriff_pk"` 警长 PK 发言）、`vote`（`{target:int|null}`）、`hunter_shoot`（`{target:int|null, words}`）、`guard`（`{target:int|null}`）、`sheriff_signup`（`{run: bool}` 是否上警）、`sheriff_withdraw`（`{withdraw: bool}` 是否退水）、`sheriff_vote`（`{target:int|null}`，`pk`/`allow_abstain` 区分轮次）、`sheriff_order`（`{dir: "left"|"right"}` 警左 / 警右）、`sheriff_transfer`（`{target:int|null}`，`null` = 撕毁警徽）。

带警长版型第 1 天阶段链：`night_resolve → sheriff_signup → sheriff_speech → sheriff_withdraw → sheriff_vote →（平票）sheriff_pk_speech → sheriff_pk_vote → dawn（公布死讯）→（猎人/狼王开枪）→（警长死亡）sheriff_transfer → last_words →（每天，警长存活）sheriff_order → day_speech → day_vote …`；`state.sheriff = {enabled, seat, status(elected/lost/pending/none/disabled), candidates, withdrawn, remaining, vote, pk, history}`，`state.seats[].sheriff` 标出当前警长。

`state.human` 仅向本人公开自己的身份与私有信息（狼队友 / 查验记录 / 药水）；终局后 `state.seats` 才揭示全员身份。

## 测试

```bash
# 0) 轻量数字人 E2E（自起假 TTS + lite 服务；desktop+mobile 两档，各 ~15–40 s）
NODE_PATH=/Users/fxg/Documents/Newproj/2026/RealFaceXG/node_modules node tests/e2e_v1_lite_stub.mjs   # V1 旧版页面 /
NODE_PATH=/Users/fxg/Documents/Newproj/2026/RealFaceXG/node_modules node tests/e2e_v2_lite_stub.mjs   # V2 页面 /v2/
NODE_PATH=/Users/fxg/Documents/Newproj/2026/RealFaceXG/node_modules node tests/e2e_v2_face_switch.mjs # V2 大厅切换轻量版/标准版（含按需 worker）
NODE_PATH=/Users/fxg/Documents/Newproj/2026/RealFaceXG/node_modules node tests/e2e_lobby_ui_stub.mjs # V2 极简大厅 UI（默认收起/Tab 展开/摘要同步/多视口开局按钮可见）
# V1/XR 沉浸式选角大厅（第37轮；需 stub 8199：--stub --face-mode lite --no-tts --no-asr）
NODE_PATH=/Users/fxg/Documents/Newproj/2026/RealFaceXG/node_modules node tests/e2e_lobby_gallery_stub.mjs --base http://127.0.0.1:8199 --out docs/screenshots/lobby_studio_stub

# 1) 规则 / 隔离 / 流程 / API / 记录回放集成（全量 16 个模块 224 例，秒级；含 test_sheriff、test_records）
cd tests && /Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python -W ignore -m unittest test_rules test_isolation test_game_flow test_boards_review test_api test_rules_edge test_vip test_busy test_slice test_audio_queue test_llm_fallback test_explode test_asr_fix test_wolf_nominate test_sheriff test_records test_fleet_integration

# 1.1) 整局记录 + 回放 E2E（见脚本头注释；无 TTS 用 8198，带假 TTS 用 8197 + 8399）
#   cd /Users/fxg/Documents/Newproj/2026/AIWerewolf && /Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python server.py --port 8198 --stub --no-face --no-tts --no-asr
#   NODE_PATH=/Users/fxg/Documents/Newproj/2026/RealFaceXG/node_modules node tests/e2e_records_stub.mjs --base http://127.0.0.1:8198 --out docs/screenshots/records_stub
#   NODE_PATH=/Users/fxg/Documents/Newproj/2026/RealFaceXG/node_modules node tests/e2e_records_tts_stub.mjs --base http://127.0.0.1:8197 --tts-base http://127.0.0.1:8399 --out docs/screenshots/records_tts_stub
#   # 三端统一回放（隔离数据目录 + 假 TTS，详见脚本头注释）：
#   NODE_PATH=/Users/fxg/Documents/Newproj/2026/RealFaceXG/node_modules node tests/e2e_replay_all_stub.mjs --base http://127.0.0.1:8299 --out docs/screenshots/replay_all_stub

# 1.2) 播放/推进同步 E2E（V1/V2/WebXR；需 stub 8199：--stub --face-mode lite --no-tts --no-asr）
#   NODE_PATH=/Users/fxg/Documents/Newproj/2026/RealFaceXG/node_modules node tests/e2e_playback_sync_stub.mjs --base http://127.0.0.1:8199 --web / --out /tmp/ww38_sync
#   NODE_PATH=... node tests/e2e_playback_sync_stub.mjs --base http://127.0.0.1:8199 --web /v2/ --out /tmp/ww38_sync
#   NODE_PATH=... node tests/e2e_playback_sync_stub.mjs --base http://127.0.0.1:8199 --web /xr/ --out /tmp/ww38_sync

# 2) 浏览器 E2E（stub 服务；Playwright 使用系统 Chrome）
cd .. && /Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python server.py --port 8098 --stub --no-face --no-tts --no-asr &
NODE_PATH="/Users/fxg/Library/Application Support/Doubao/sandbox_runtime/.cache/node/npm-cache/_npx/9833c18b2d85bc59/node_modules" \
  node tests/e2e_ui.mjs --url http://127.0.0.1:8098 --out docs/screenshots --games 2

# 2.1) 带警长版型 UI E2E（v1 与 v2 各跑一遍；stub 服务同上 8098）
NODE_PATH=".../node_modules" node tests/e2e_sheriff_stub.mjs --base http://127.0.0.1:8098 --out docs/screenshots/sheriff_stub/v1 --web /
NODE_PATH=".../node_modules" node tests/e2e_sheriff_stub.mjs --base http://127.0.0.1:8098 --out docs/screenshots/sheriff_stub/v2 --web /v2/

# 3) 真实链路冒烟（需已启动 FleetHarness 8795 与 8090 真实服务）
/Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python scripts/warm_voices.py
/Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python scripts/smoke_live.py --url http://127.0.0.1:8090

# 4) 真实模式下浏览器 E2E（可选：真语音 + 真口型 + LLM）
NODE_PATH="..." node tests/e2e_ui.mjs --url http://127.0.0.1:8090 --out docs/screenshots/live --games 1
```

## 扩展：新增板子（后续 12 人局等）

规则与板子集中在 `engine/rules.py`：

- `ROLES`：角色定义（名称、阵营、简介、夜晚行动顺序等）。
- `BOARDS`：每个板子的 `roles` 人数配置、`rules_text`、`players` 等；`sheriff: True` 表示带警长版型（5 个 `*_jz` 板；`SHERIFF_ENABLED` / `SHERIFF_VOTE_WEIGHT = 1.5` 在 `rules.py`）；`DEFAULT_BOARD` 指向默认板子（目前 `9p_yunvlie`）。

`engine/game.py` 的夜晚流程按「狼 → 女巫 → 预言家 → 结算 → 天亮」实现，新增神职（守卫、白痴等）或 12 人局时在同一状态机上按 `board["roles"]` 条件分支扩展阶段，并在 `tests/test_rules.py` 增加对应规则用例；前端通过 `GET /api/meta` 自动适配板子文案，无需改版。

## 已知边界

- 仅支持单机单人（一个浏览器标签页一局）；多人联机 / 账号体系不在 v1 范围。
- 对局存档在服务重启后可恢复，但进行中的音频不会自动重放（恢复后从当前 `need` 继续）。
- 首夜之后夜里出局没有遗言；被放逐的猎人「开枪（含宣言）→ 遗言」两步都会播报（详见 `docs/游戏规则.md`）。
- 人物形象为 AI 生成（seedream 5.5），仅用于本机演示；RealFaceXG 对输入人像的要求见 `workers/face_worker.py` 顶部注释。