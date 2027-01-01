// ============================================================
// AI 狼人杀 · UI v2（RealFaceXG 风格）主逻辑 —— 原生 ES Module
// 底层逻辑（API / 切片推进 / 事件队列 / 语音播放 / 赛后评选）与 v1 完全一致，
// 只重写渲染层：
//   · 发言时：发言人脸部全屏（手机竖屏基本铺满）+ 玻璃悬浮层（头像轨 / 字幕 / 身份条）
//   · 不发言：牌桌视图（环形座位 / 身份卡 / 底部操作坞 / 法官播报）
//   · 语音优先：大麦克风按钮（说完自动停 + ASR）→ 确认发送；其他操作支持语音指令；
//     键盘输入仅作备用（点键盘图标才出现）
//   · 人物互动（对齐 RealFaceXG）：待机注视/眨眼、拖拽转头、点眼闭眼、点脸微笑、双击回正；
//     发言内容 → 情绪/表情/手势（看向被指认的人、摇头、点头、低头、惊讶等）
// ============================================================
// 标准版 RealFaceXG 的 frames.js 改为按需动态 import（轻量版下不请求 frames.js）
import { Attention } from './attention.js';
import { bindFaceGestures, analyzeSpeech } from './faceacting.js';
import { Presence } from './presence.js';

const API = '../api'; // 页面挂在 /v2/ 下，接口与静态资源全部走同源相对路径
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
// meta 里的资源路径都是相对站点根（assets/...）；v2 页面在 /v2/ 下，统一补 ../
const asset = (p) => `../${String(p || '').replace(/^\.?\//, '')}`;

// ------------------------------ 全局状态 ------------------------------
let meta = null;
const humanSpeechMax = () => (meta && Number(meta.human_speech_max)) || 600;
let health = null;
let sid = null;
let state = null;
let need = null;
let selectedAvatar = null;
let selectedBoard = null;
let selectedLlm = null;
let selectedThinking = null;
// 数字人引擎选择：'lite'（浏览器内轻量渲染）/ 'standard'（RealFaceXG 服务端实时帧）
// 用户在大厅点选后持久化到 localStorage；?face= 仅覆盖当前页面；
// 服务端默认（health.face.mode）作为未选择时的兜底。
const FACE_ENGINE_KEY = 'werewolf.v2.faceEngine';
let selectedFaceEngine = null;
let faceEngineBusy = false;
let faceEngineError = '';
let faceEnsurePromise = null;
let speakDraft = '';
let soundOn = true;
// 历史回放（大厅「📼 回放」列表 / ?replay=<sid> 直达）：复用实时对局的 handleEvent 播放链路
let replayMode = false;
let replaySid = null;
let replayRecord = null;
let replayFrames = [];
let replayFrameIdx = -1;     // 当前正在播放 / 已定位的帧索引；-1 表示尚未开始
let replayPlaying = false;   // 回放循环在运行（暂停时仍为 true，由 replayPaused 区分）
let replayPaused = false;    // 用户暂停：冻结音频时钟与下一帧推进
let replayFinished = false;  // 全部帧播完
let replayRunToken = 0;      // 每次重播/定位/退出自增，旧异步循环据此静默退出
let replayPrefetched = new Set(); // 已触发服务端补合成的语音事件 id（回放按需预取）
// 音量：0–1 应用到播放链路唯一的 masterGain；以 0–100 的整数百分比存到 localStorage，
// 旧版 / V2 同源共用同一个键，切换版本或刷新后保持。
const VOLUME_KEY = 'werewolf.volume';
const clampVolume = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1; };
function storedVolume() {
  try {
    const raw = localStorage.getItem(VOLUME_KEY);
    if (raw === null || raw === '') return 1;
    const n = Number(raw);
    return Number.isFinite(n) ? clampVolume(n / 100) : 1;
  } catch (e) { return 1; }
}
let volume = storedVolume();
let ttsAvailable = false;
let faceReady = false;

let seatsBuilt = false;
let queue = [];
let afterQueue = null;
let processing = false;
let activePlayback = null;
let voteChips = new Map();
let toastTimer = null;
let submitting = false;       // 人类操作提交中（防抖）
let serverBusy = false;       // 后端正在处理动作 / AI 推演
let pollTimer = 0;            // “AI 思考中”轮询 /state 的定时器
let pollGen = 0;              // 轮询代际：重启/停轮询后旧请求回来不再续命
let dockWaitTimer = 0;        // dock 等待秒表
// 切片推进协议：/new、/action 立即返回（more=true），AI 推演由前端循环 POST /advance 一片片拉取
let lastEvId = 0;             // 已消费事件的最大 id
let moreSlice = false;
let pumping = false;
let exploding = false;
let playEpoch = 0;

// 视图（table / face）与人类回合 UI
let currentView = 'table';
let meOpen = false;            // 身份卡展开状态
let speakNeed = null;          // 当前「轮到我发言」的 need
let speakTranscript = '';      // 语音转写结果（待发送）
let speakBusy = false;         // 语音识别中
let speakHintIdle = '点击麦克风开始说话，说完会自动停下';
let vrec = null;               // 当前录音（语音发言 / 语音指令）

// 当前人类操作 UI 状态
let ui = { type: null, candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };

// 赛后评选（本局 VIP + 本局背锅侠）UI 状态
let vipPick = null;
let scapegoatPick = null;
let vipBusy = false;
let vipWatching = false;      // 正在轮询赛后评选进度（AI 后台同时投票 / 等待其他玩家投票）
let vipWatchTimer = 0;

// 状态页在线统计
const presence = new Presence();
function presenceInfo() {
  const chars = (meta && meta.characters) || [];
  if (!state) {
    const c = chars.find((x) => x.id === selectedAvatar);
    return { name: c ? c.name : '未选角', page: 'lobby', chapter: '选角大厅' };
  }
  const name = (state.human && state.human.name) || '玩家';
  if (state.finished) {
    const title = state.winner && state.winner.text ? state.winner.text : '对局结束';
    return { name, page: 'ended', chapter: `结局 · ${title}`.slice(0, 80) };
  }
  const chapter = [`第 ${state.round} 轮`, state.phase_label || ''].filter(Boolean).join(' · ');
  return { name, page: 'game', chapter: chapter.slice(0, 80) };
}
function syncPresence() { if (!replayMode) presence.update(presenceInfo()); }

// ------------------------------ API 封装 ------------------------------
// GET 15s；POST 默认 150s（/advance 可能等一次深度思考）。超时 / 断网返回 { ok:false, status:0 }。
async function api(method, url, body, opts = {}) {
  const timeoutMs = opts.timeout ?? (method === 'GET' ? 15000 : 150000);
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { ctrl.abort(); } catch (e) {} }, timeoutMs);
  const init = { method, headers: {}, signal: ctrl.signal };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let r;
  try {
    r = await fetch(url, init);
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, status: 0, timeout: timedOut, data: { error: timedOut ? '请求超时' : '网络连接失败' } };
  }
  let data = {};
  try {
    data = await r.json();
  } catch (e) {
    clearTimeout(timer);
    if (timedOut) return { ok: false, status: 0, timeout: true, data: { error: '请求超时' } };
    return { ok: r.ok, status: r.status, data: { error: '响应格式错误' } };
  }
  clearTimeout(timer);
  return { ok: r.ok, status: r.status, data };
}

function toast(text, isError = false, ms = 3200) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('error', !!isError);
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

// ------------------------------ 音频与数字人 ------------------------------
let audioCtx = null;
let masterGain = null;
const audio = {
  ensure() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AC();
      masterGain = audioCtx.createGain();
      masterGain.gain.value = volume;
      masterGain.connect(audioCtx.destination);
    }
    if (audioCtx.state === 'suspended' && !replayPaused) audioCtx.resume().catch(() => {});
    return audioCtx;
  },
};

const FACE_BASE = { mood: 'calm', strength: 0.72 };

// ---- 数字人引擎（RealFaceXG）：轻量版（浏览器 WebGL2）/ 标准版（服务端实时帧）----
// 轻量版：浏览器内渲染口型 / 眨眼 / 表情（../rf/game-lite.js），不占用服务端 LivePortrait 人脸算力；
// 标准版：frames.js + /v2/preview + /v2/chat-frames，由服务端 face worker 实时驱动（支持拖拽转头）。
// 大厅可以选择切换；选择标准版时若服务端默认 lite，会按需 POST /api/face/standard 拉起 worker。
const LITE_MODULE_URL = '../rf/game-lite.js';
const STANDARD_MODULE_URL = './frames.js';
let liteModulePromise = null;
let standardModulePromise = null;
function loadLiteModule() {
  if (!liteModulePromise) {
    liteModulePromise = import(LITE_MODULE_URL).catch((e) => { liteModulePromise = null; throw e; });
  }
  return liteModulePromise;
}
function loadStandardModule() {
  if (!standardModulePromise) {
    standardModulePromise = import(STANDARD_MODULE_URL).catch((e) => { standardModulePromise = null; throw e; });
  }
  return standardModulePromise;
}
function faceModeOverride() {
  try {
    const q = new URLSearchParams(location.search).get('face');
    if (q === 'lite' || q === 'standard') return q;
  } catch (e) {}
  return null;
}
function storedFaceEngine() {
  try {
    const v = localStorage.getItem(FACE_ENGINE_KEY);
    return v === 'lite' || v === 'standard' ? v : null;
  } catch (e) { return null; }
}
function persistFaceEngine(mode) {
  try { localStorage.setItem(FACE_ENGINE_KEY, mode); } catch (e) {}
}
function faceServerEnabled() {
  const f = health && health.face;
  if (!f) return true; // health 尚未返回时不阻断大厅点选，真正开局前会再校验
  return f.enabled !== false && f.mode !== 'off';
}
function faceStandardReady(f = health && health.face) {
  if (!f) return false;
  if (typeof f.standard_ready === 'boolean') return !!f.standard_ready;
  // 兼容旧服务端：没有 standard_ready 字段时，仅 standard 模式下的 ready 才代表 worker 就绪
  return !!f.ready && f.mode === 'standard';
}
function effectiveFaceEngine() {
  const f = health && health.face;
  if (f && (f.enabled === false || f.mode === 'off')) return 'off';
  if (selectedFaceEngine === 'lite' || selectedFaceEngine === 'standard') return selectedFaceEngine;
  return f && f.mode === 'standard' ? 'standard' : 'lite';
}
function computeFaceReady() {
  const f = health && health.face;
  if (!f || f.enabled === false || f.mode === 'off') return false;
  const eng = effectiveFaceEngine();
  if (eng === 'lite') return true;             // 轻量版不依赖服务端 worker
  if (eng === 'standard') return faceStandardReady(f);
  return false;
}

const face = {
  person: null,
  renderer: null,
  canvas: null,
  caption: null,
  photo: null,
  inited: false,
  mode: null,        // 'lite' | 'standard'（createRenderer 同步落定，早于任何 2d 上下文调用）
  ready: null,       // buildRenderer() 的 Promise
  attention: null,
  pose: { yaw: 0, pitch: 0 },
  mood: FACE_BASE.mood,
  strength: FACE_BASE.strength,
  lastAct: null,
  moodTimer: 0,
  hintTimer: 0,
  hintShown: false,
  init() {
    if (this.inited) return;
    this.inited = true;
    this.canvas = $('#face-canvas');
    this.caption = document.createElement('div'); // frames.js 的 hold() 需要一个带 hidden 的元素（轻量版不使用）
    this.photo = $('#face-photo');
    this.attention = new Attention(performance.now());
    this.mood = FACE_BASE.mood;
    this.strength = FACE_BASE.strength;
    this.pose.yaw = 0;
    this.pose.pitch = 0;
    // 手势：拖拽转头（仅标准版；轻量版 canDrag=false）/ 点眼睛闭眼 / 点脸微笑 / 双击回正
    const root = $('#view-face');
    if (root) {
      bindFaceGestures(root, {
        canvas: this.canvas,
        getPerson: () => this.person,
        getPose: () => this.pose,
        isEnabled: () => !!faceReady && currentView === 'face'
          && !!$('#overlay-end')?.hidden && !!$('#modal-rules')?.hidden,
        canDrag: () => this.mode !== 'lite',
        setPose: (yaw, pitch) => { this.pose.yaw = yaw; this.pose.pitch = pitch; this.syncPoseUI(); },
        onHead: () => { try { this.renderer.manual('head', performance.now()); } catch (e) {} },
        onReset: () => {
          try { this.renderer.manual('reset', performance.now()); } catch (e) {}
          this.attention?.nudge();
          toast('已回正', false, 1100);
        },
        onTap: (part) => {
          try { this.renderer.tap(part, performance.now()); } catch (e) {}
          this.attention?.nudge();
          if (part === 'left' || part === 'right') toast(`已闭${part === 'left' ? '左' : '右'}眼 · 再点一次睁开`, false, 1100);
          else toast('已微笑 · 再点一次恢复', false, 1100);
        },
      });
    }
    this.syncPoseUI();
    this.ready = this.buildRenderer();
  },
  // 创建渲染器：按大厅所选引擎（effectiveFaceEngine）创建——
  // lite：动态 import ../rf/game-lite.js，浏览器内 WebGL2 渲染（不请求 frames.js / 服务端帧）；
  // standard：动态 import ./frames.js + /v2/preview + /v2/chat-frames 服务端实时帧；
  // off：服务端 --no-face，不创建渲染器，仅保留静态人像 + 字幕。
  async buildRenderer() {
    if (!health) { try { await refreshHealth(); } catch (e) {} }
    const mode = effectiveFaceEngine();
    this.mode = mode;
    const vf = $('#view-face');
    if (mode === 'off') {
      this.renderer = null;
      if (vf) vf.classList.remove('turnable', 'lite-face');
      console.info('[face] 数字人已关闭（face-mode=off），仅保留静态人像');
    } else if (mode === 'lite') {
      try {
        const mod = await loadLiteModule();
        if (!mod || !mod.supportsLite()) throw new Error('当前浏览器不支持 WebGL2');
        // 轻量版只处理点眼睛 / 点脸 / 双击回正，没有拖拽转头；素材按需从 assets/lite-faces/<id>.json 加载并缓存。
        this.renderer = mod.createGameLite({
          canvas: this.canvas,
          getPerson: () => this.person || (state && state.human && state.human.char) || 'linzhixia',
          isVisible: () => currentView === 'face',
          getAudio: () => (audioCtx && masterGain ? { context: audioCtx, output: masterGain } : null),
          faceBase: asset('assets/lite-faces/'),
          report: (msg) => { console.warn('[face:lite]', msg); },
        });
        if (vf) { vf.classList.remove('turnable'); vf.classList.add('lite-face'); }
        console.info('[face] 轻量数字人：浏览器内 WebGL2 渲染（不占用服务端人脸算力）');
      } catch (e) {
        console.warn('[face] 轻量数字人初始化失败，保留静态头像兜底', e);
        this.renderer = null;
      }
    } else {
      try {
        const mod = await loadStandardModule();
        const portrait = mod && mod.portrait;
        if (typeof portrait !== 'function') throw new Error('frames.js 未导出 portrait');
        this.renderer = portrait(
          this.canvas,
          this.caption,
          () => ({
            person: this.person || (state && state.human && state.human.char) || 'linzhixia',
            mood: this.mood,
            strength: this.strength,
            yaw: this.pose.yaw,
            pitch: this.pose.pitch,
            gaze: 'auto',
            vergence: 0,
          }),
          (msg) => { console.warn('[face]', msg); },
          null,
          () => currentView === 'face' && faceReady,   // 只在发言视图且人脸服务就绪时渲染，不浪费 GPU
          () => {},
        );
        if (vf) { vf.classList.remove('lite-face'); vf.classList.add('turnable'); }
        try { this.renderer.setIdleFps(12); } catch (e) {}
        // 待机注视 / 眨眼 / 说话专注：rAF 循环由 frames.js 的 animate 驱动
        this.renderer.animate(this.attention, (head) => {
          if (!head) return;
          if (head.yaw != null) this.pose.yaw = Math.max(-45, Math.min(45, Math.round(head.yaw)));
          if (head.pitch != null) this.pose.pitch = Math.max(-15, Math.min(15, Math.round(head.pitch)));
          this.syncPoseUI();
        });
        console.info('[face] 标准版 RealFaceXG：服务端实时帧渲染');
      } catch (e) {
        console.warn('[face] 标准版 RealFaceXG 初始化失败，保留静态头像兜底', e);
        this.renderer = null;
      }
    }
    this.refreshPreview();
  },
  syncPoseUI() {
    const vf = $('#view-face');
    if (vf) vf.dataset.pose = `${this.pose.yaw},${this.pose.pitch}`;
  },
  setMood(mood, strength) {
    if (this.moodTimer) { clearTimeout(this.moodTimer); this.moodTimer = 0; }
    this.mood = mood || 'calm';
    this.strength = Number.isFinite(strength) ? strength : FACE_BASE.strength;
    const vf = $('#view-face');
    if (vf) vf.dataset.mood = this.mood;
    this.refreshPreview();
  },
  relaxLater(ms = 1200) {
    if (this.moodTimer) clearTimeout(this.moodTimer);
    this.moodTimer = setTimeout(() => {
      this.moodTimer = 0;
      if (currentView !== 'face' || speakNeed) return;
      this.setMood(FACE_BASE.mood, FACE_BASE.strength);
    }, ms);
  },
  show(char) {
    if (!char) return;
    this.init();
    const pic = asset(`assets/portraits/${char}.png`);
    this.photo.hidden = false;
    if (this.photo.getAttribute('src') !== pic) this.photo.src = pic;
    const bg = $('#face-bg');
    if (bg) bg.style.backgroundImage = `url("${pic}")`;
    if (this.person === char) { this.refreshPreview(); return; }
    if (this.moodTimer) { clearTimeout(this.moodTimer); this.moodTimer = 0; }
    this.person = char;
    this.mood = FACE_BASE.mood;
    this.strength = FACE_BASE.strength;
    this.pose.yaw = 0;
    this.pose.pitch = 0;
    try { this.renderer.stop(); } catch (e) {}
    try { this.renderer.clearActions(true); } catch (e) {}
    this.canvas.dataset.person = char;
    // 先清掉上一位发言人的残留帧，避免新人物头像上叠着旧脸。
    // 轻量版（或模式尚未确定）不能碰 2d 上下文：同一 canvas 先拿了 2d 就拿不到 WebGL2。
    if (this.mode === 'standard') {
      try { this.canvas.getContext('2d')?.clearRect(0, 0, this.canvas.width, this.canvas.height); } catch (e) {}
    }
    const vf = $('#view-face');
    if (vf) { vf.dataset.mood = this.mood; vf.dataset.act = ''; vf.dataset.gesture = ''; }
    this.syncPoseUI();
    this.refreshPreview();
  },
  maybeHint() {
    if (this.hintShown) return;
    if (this.mode === 'off') return;
    const el = $('#face-gesture-hint');
    if (!el) return;
    this.hintShown = true;
    // 轻量版在浏览器里画固定正脸，没有拖拽转头；只提示可用的手势
    el.textContent = this.mode === 'lite'
      ? '点眼睛闭眼 · 点脸微笑 · 双击回正'
      : '拖动转头 · 点眼睛闭眼 · 点脸微笑 · 双击回正';
    el.hidden = false;
    clearTimeout(this.hintTimer);
    this.hintTimer = setTimeout(() => { el.hidden = true; }, 4600);
  },
  // 一段 AI 发言开始：设定情绪并挂上表情/手势计划（TTS 就绪时跟随音频时钟，否则立即执行）
  beginSpeech(act, withSpeech) {
    this.init();
    this.lastAct = act || null;
    if (!act) return;
    this.setMood(act.mood, act.strength);
    this.attention?.beginSpeech(performance.now());
    const vf = $('#view-face');
    if (vf) { vf.dataset.act = act.id || ''; vf.dataset.gesture = act.gesture || ''; }
    try { this.renderer.act({ ...act.plan, start: withSpeech ? 'with_speech' : 'now' }, 0); } catch (e) {}
  },
  // TTS 不可用 / 请求失败：把挂在 with_speech 上的动作放到实时时钟立即播放
  fallbackSpeech() {
    try { this.renderer.finishActions(); } catch (e) {}
  },
  endSpeech() {
    this.attention?.endSpeech(performance.now());
    try { this.renderer.clearActions(false); } catch (e) {}
    this.relaxLater(1200);
  },
  // 轮到我发言：专注看着镜头（轻微摆动 + 眨眼），等待我开口 / 操作
  beginTurn() {
    this.init();
    if (this.moodTimer) { clearTimeout(this.moodTimer); this.moodTimer = 0; }
    this.setMood('calm', 0.70);
    this.attention?.beginSpeech(performance.now());
    const vf = $('#view-face');
    if (vf) { vf.dataset.act = 'my-turn'; vf.dataset.gesture = ''; }
  },
  endTurn() {
    if (!this.inited) return;
    this.attention?.endSpeech(performance.now());
    if (this.moodTimer) { clearTimeout(this.moodTimer); this.moodTimer = 0; }
    this.mood = FACE_BASE.mood;
    this.strength = FACE_BASE.strength;
    const vf = $('#view-face');
    if (vf && vf.dataset.act === 'my-turn') { vf.dataset.act = ''; vf.dataset.mood = this.mood; }
  },
  resetAll() {
    if (this.moodTimer) { clearTimeout(this.moodTimer); this.moodTimer = 0; }
    if (this.hintTimer) { clearTimeout(this.hintTimer); this.hintTimer = 0; }
    this.hintShown = false;
    this.person = null;
    this.lastAct = null;
    this.mood = FACE_BASE.mood;
    this.strength = FACE_BASE.strength;
    this.pose.yaw = 0;
    this.pose.pitch = 0;
    if (this.inited) {
      try { this.renderer.stop(); } catch (e) {}
      try { this.renderer.clearActions(true); } catch (e) {}
      this.attention?.reset(performance.now());
    }
    const hint = $('#face-gesture-hint');
    if (hint) hint.hidden = true;
    const vf = $('#view-face');
    if (vf) { vf.dataset.mood = this.mood; vf.dataset.act = ''; vf.dataset.gesture = ''; vf.dataset.pose = '0,0'; }
  },
  refreshPreview() {
    if (!this.inited || !faceReady || !this.person || currentView !== 'face' || !this.renderer) return;
    try { this.renderer.preview(); } catch (e) {}
  },
};

class Playback {
  constructor() {
    this.aborted = false;
    this._done = false;
    this._abort = new AbortController();
    this._wakeups = new Set();
    this._timers = new Set();
    this._sources = [];
    this._reader = null;
    this._cleanups = [];
  }
  get signal() { return this._abort.signal; }
  abort() {
    if (this.aborted || this._done) return;
    this.aborted = true;
    try { this._abort.abort(); } catch (e) {}
    for (const s of this._sources) { try { s.stop(); } catch (e) {} }
    this._sources = [];
    for (const t of this._timers) { clearTimeout(t); clearInterval(t); }
    this._timers.clear();
    if (this._reader) { try { this._reader.cancel().catch(() => {}); } catch (e) {} }
    this.finish();
  }
  finish() {
    if (this._done) return;
    this._done = true;
    for (const fn of this._cleanups.splice(0)) { try { fn(); } catch (e) {} }
    this._wake();
    if (activePlayback === this) activePlayback = null;
  }
  cleanup(fn) { this._cleanups.push(fn); }
  _wake() {
    const list = [...this._wakeups];
    this._wakeups.clear();
    for (const fn of list) { try { fn(); } catch (e) {} }
  }
  sleep(ms) {
    return new Promise((res) => {
      if (this.aborted) return res();
      let done = false;
      const wake = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        this._timers.delete(t);
        this._wakeups.delete(wake);
        res();
      };
      const t = setTimeout(wake, ms);
      this._timers.add(t);
      this._wakeups.add(wake);
    });
  }
  waitUntil(cond, step = 30) {
    return new Promise((res) => {
      if (this.aborted || cond()) return res();
      let done = false;
      const wake = () => {
        if (done) return;
        done = true;
        clearInterval(t);
        this._wakeups.delete(wake);
        res();
      };
      const t = setInterval(() => {
        if (this.aborted || cond()) wake();
      }, step);
      this._timers.add(t);
      this._wakeups.add(wake);
    });
  }
  trackSource(s) { this._sources.push(s); }
  trackReader(r) { this._reader = r; }
}

/**
 * 从 ../api/game/{sid}/audio 流式读取 PCM16，WebAudio 播放；
 * withFrames=true 时同时驱动 frames.js 的实时口型（RealFaceXG /chat-frames）。
 */
async function streamPCM(ev, pb, withFrames, act) {
  const waitMs = replayMode ? 60000 : (ev.mine ? 40000 : 25000);
  const tctl = new AbortController();
  const waitTimer = setTimeout(() => { try { tctl.abort(); } catch (e) {} }, waitMs);
  let signal = pb.signal;
  try {
    if (typeof AbortSignal !== 'undefined' && AbortSignal.any) signal = AbortSignal.any([pb.signal, tctl.signal]);
  } catch (e) { signal = pb.signal; }
  let resp;
  try {
    const audioUrl = replayMode && replaySid ? `${API}/records/${encodeURIComponent(replaySid)}/audio` : `${API}/game/${sid}/audio`;
    resp = await fetch(audioUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: ev.id }),
      signal,
    });
  } catch (e) {
    clearTimeout(waitTimer);
    return false;
  }
  clearTimeout(waitTimer);
  if (pb.aborted) {
    try { resp.body?.cancel?.().catch?.(() => {}); } catch (e) {}
    return false;
  }
  if (!resp.ok || !resp.body) return false;
  if (ev.mine && !replayMode) setDockBusy('你的发言语音已就绪，正在播放…', true);
  const ctx = audio.ensure();
  const reader = resp.body.getReader();
  pb.trackReader(reader);
  pb.cleanup(() => { try { reader.cancel().catch(() => {}); } catch (e) {} });

  const t0 = ctx.currentTime + 0.08;
  let nextTime = t0;
  let offset = 0;
  let rendererStarted = false;
  let rafId = 0;
  const proxy = { get currentTime() { return ctx.currentTime; }, latency: 0 };
  // 口型分片节流：按播放进度“领跑 ~2s”投喂，并把相邻分片合批（≤4.5s，低于 256KB WS 上限）。
  const feedQ = [];
  const FEED_LEAD_S = 2.0;
  // 口型 WS（face_worker rf.chat_frames）单条消息上限 256KB：按 3.5s=168KB 切块，避免大 TTS 分片打爆连接
  const FEED_MAX_S = 3.5;
  const FEED_MAX_SAMPLES = Math.floor(FEED_MAX_S * 24000);
  const feedFlush = () => {
    if (!withFrames || !rendererStarted || !feedQ.length) return;
    const limit = ctx.currentTime + FEED_LEAD_S;
    if (feedQ[0].when > limit) return;
    // 取队首块；单块超过上限时先切出前 FEED_MAX_SAMPLES 个样本，余量回填队首（offset/when 相应后移）
    const head = feedQ.shift();
    if (head.f32.length > FEED_MAX_SAMPLES) {
      const dt = FEED_MAX_SAMPLES / 24000;
      feedQ.unshift({ offset: head.offset + dt, when: head.when + dt, f32: head.f32.subarray(FEED_MAX_SAMPLES) });
      head.f32 = head.f32.subarray(0, FEED_MAX_SAMPLES);
    }
    let arr = head.f32;
    let samples = arr.length;
    // 领跑窗口内的小分片可以合批，但合并后不得超过单帧样本上限
    while (feedQ.length && feedQ[0].when <= limit && samples + feedQ[0].f32.length <= FEED_MAX_SAMPLES) {
      const next = feedQ.shift();
      const merged = new Float32Array(samples + next.f32.length);
      merged.set(arr, 0);
      merged.set(next.f32, samples);
      arr = merged;
      samples += next.f32.length;
    }
    try {
      face.renderer.append(arr, head.offset, {
        idx: 0, text: ev.text,
        ...(act && { mood: act.mood, strength: act.strength }),
      }, head.when);
    } catch (e) {}
  };
  let feedTimer = 0;

  if (withFrames) {
    face.init();
    // 轻量版渲染器是动态 import 的（/rf/game-lite.js），等它就绪再开这一句，避免第一句没有口型
    try { await face.ready; } catch (e) {}
    try {
      if (!face.renderer) throw new Error('face renderer unavailable');
      face.renderer.start(proxy);
      rendererStarted = true;
      const loop = () => {
        if (pb.aborted) return;
        const dur = offset / 24000;
        const pos = Math.max(0, Math.min(dur, ctx.currentTime - t0));
        try { face.renderer.tick(pos, 0); } catch (e) {}
        rafId = requestAnimationFrame(loop);
      };
      rafId = requestAnimationFrame(loop);
      feedTimer = setInterval(feedFlush, 120);
    } catch (e) {
      console.warn('[face] start failed', e);
    }
  }
  pb.cleanup(() => {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (feedTimer) { clearInterval(feedTimer); feedTimer = 0; }
    if (rendererStarted) {
      try { face.renderer.stop(); } catch (e) {}
      if (faceReady && currentView === 'face') { try { face.renderer.preview(); } catch (e) {} }
    }
  });

  let carry = null;
  let gotAudio = false;
  try {
    while (true) {
      if (pb.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      if (pb.aborted) break;
      let bytes = value;
      if (carry) {
        const merged = new Uint8Array(carry.length + bytes.length);
        merged.set(carry);
        merged.set(bytes, carry.length);
        bytes = merged;
        carry = null;
      }
      if (bytes.length % 2 === 1) {
        carry = bytes.slice(bytes.length - 1);
        bytes = bytes.slice(0, bytes.length - 1);
      }
      if (!bytes.length) continue;
      const i16 = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length >> 1);
      const f32 = new Float32Array(i16.length);
      for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 32768;
      const buf = ctx.createBuffer(1, f32.length, 24000);
      buf.copyToChannel(f32, 0);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(masterGain);
      const when = Math.max(nextTime, ctx.currentTime + 0.03);
      src.start(when);
      pb.trackSource(src);
      if (withFrames && rendererStarted) {
        feedQ.push({ offset: offset / 24000, when, f32 });
        feedFlush();
      }
      offset += f32.length;
      nextTime = when + f32.length / 24000;
      gotAudio = true;
    }
  } catch (e) {
    if (!pb.aborted) console.warn('[audio] stream error', e);
  }
  if (!pb.aborted && gotAudio) {
    await pb.waitUntil(() => ctx.currentTime >= nextTime - 0.02 && !feedQ.length);
    await pb.sleep(70);
  }
  return gotAudio && !pb.aborted;
}

async function playSpeechEvent(ev, act = null) {
  const pb = new Playback();
  activePlayback = pb;
  let ok = false;
  const useTts = soundOn && ttsAvailable;
  if (act) face.beginSpeech(act, useTts);
  if (useTts) {
    try { ok = await streamPCM(ev, pb, true, act); } catch (e) { ok = false; }
  }
  if (pb.aborted) { pb.finish(); face.endSpeech(); return; }
  if (!ok) {
    // TTS 不可用或失败：挂在 with_speech 上的动作改走实时时钟，表情/阅读节奏照常
    if (act && useTts) face.fallbackSpeech();
    await pb.sleep(Math.min(6000, Math.max(1300, 620 + ev.text.length * 48)));
  }
  pb.finish();
  face.endSpeech();
}

async function playNarratorEvent(ev) {
  const pb = new Playback();
  activePlayback = pb;
  let ok = false;
  if (soundOn && ttsAvailable) {
    try { ok = await streamPCM(ev, pb, false); } catch (e) { ok = false; }
  }
  if (pb.aborted) { pb.finish(); return; }
  if (!ok) await pb.sleep(Math.min(4500, Math.max(1100, 520 + ev.text.length * 40)));
  pb.finish();
}

async function waitSkip(ms) {
  const pb = new Playback();
  activePlayback = pb;
  await pb.sleep(ms);
  pb.finish();
}

function skipCurrent() {
  if (activePlayback) activePlayback.abort();
}

// ------------------------------ 视图切换 ------------------------------
function setView(v) {
  const next = v === 'face' ? 'face' : 'table';
  const prev = currentView;
  currentView = next;
  const g = $('#screen-game');
  if (g) g.dataset.view = next;
  if (next === 'face') {
    if (faceReady && face.person) requestAnimationFrame(() => face.refreshPreview());
  } else if (prev === 'face') {
    $('#btn-skip-f').hidden = true;
    face.endTurn();
  }
}

// ------------------------------ 大厅 ------------------------------
function renderLobby() {
  const rail = $('#char-rail');
  rail.innerHTML = '';
  meta.characters.forEach((c) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'char-btn';
    btn.dataset.id = c.id;
    btn.title = `${c.name} · ${c.age}岁 · ${c.job}`;
    btn.setAttribute('aria-label', c.name);
    btn.innerHTML = `<img src="${asset(`assets/thumbs/${c.id}.jpg`)}" alt="${escapeHtml(c.name)}" loading="lazy"><span class="char-nm">${escapeHtml(c.name)}</span>`;
    btn.addEventListener('click', () => { selectAvatar(c.id); setLobbyTab(null); });
    rail.appendChild(btn);
  });
  // 版型选择
  const boards = (meta.boards && meta.boards.length) ? meta.boards : [meta.board];
  selectedBoard = meta.default_board || (boards[0] && boards[0].id) || null;
  const row = $('#board-row');
  row.innerHTML = '';
  boards.forEach((b) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'board-card';
    btn.dataset.board = b.id;
    const roles = (b.seats || []).map((x) => `${escapeHtml(x.name)}×${x.count}`).join(' · ');
    btn.title = roles;
    btn.innerHTML = `
      <span class="board-name">${escapeHtml(b.name)}</span>
      <span class="board-sub">${escapeHtml(b.subtitle || '')}</span>
      <span class="board-roles">${roles}</span>`;
    btn.addEventListener('click', () => { selectedBoard = b.id; renderBoardUI(); setLobbyTab(null); });
    row.appendChild(btn);
  });
  renderBoardUI();
  renderLlmRow();
  renderFaceEngineRow();
  // 默认选中第一位角色（少点一下）
  const first = meta.characters[0];
  if (first) selectAvatar(first.id);
  setLobbyTab(null);
}

// 大厅「人物 / 版型」摘要 Tab：默认只显示当前选择结果，点击展开对应选择面板，再点一次收起
function setLobbyTab(name) {
  const cur = $$('.lp-tab').find((el) => el.getAttribute('aria-expanded') === 'true');
  const next = (name && (!cur || cur.dataset.lpTab !== name)) ? name : null;
  $$('.lp-tab').forEach((el) => {
    const on = el.dataset.lpTab === next;
    el.classList.toggle('active', on);
    el.setAttribute('aria-expanded', on ? 'true' : 'false');
  });
  $$('.lp-pane').forEach((el) => { el.hidden = el.dataset.lpPane !== next; });
  return next;
}

function renderLlmRow() {
  const llms = (meta.llms && meta.llms.length) ? meta.llms : [];
  selectedLlm = meta.default_llm || (llms[0] && llms[0].id) || null;
  if (llms.length && !llms.some((x) => x.id === selectedLlm)) selectedLlm = llms[0].id;
  selectedThinking = meta.default_thinking || 'high';
  const row = $('#llm-row');
  if (!row) return;
  row.innerHTML = '';
  llms.forEach((m) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'llm-card';
    btn.dataset.llm = m.id;
    btn.title = [m.desc, m.model].filter(Boolean).join(' · ');
    btn.innerHTML = `
      <span class="llm-name">${escapeHtml(m.name)}</span>${m.default ? '<span class="llm-def">默认</span>' : ''}
      <span class="llm-sub">${escapeHtml(m.desc || '')}</span>
      <span class="llm-model">${escapeHtml(m.model || '')}</span>`;
    btn.addEventListener('click', () => { selectedLlm = m.id; renderLlmUI(); });
    row.appendChild(btn);
  });
  renderLlmUI();
}

function renderLlmUI() {
  $$('.llm-card').forEach((el) => el.classList.toggle('selected', el.dataset.llm === selectedLlm));
  const lh = $('#llm-hint');
  if (lh && meta) {
    if (meta.ai_mode === 'stub') lh.textContent = '当前为启发式测试模式（未接大模型）';
    else { const llms = meta.llms || []; lh.textContent = llms.length ? `共 ${llms.length} 个可选` : ''; }
  }
  renderThinkRow();
  updateAdvancedSummary();
}

function updateAdvancedSummary() {
  const el = $('#lp-adv-summary');
  if (!el) return;
  const llms = (meta && meta.llms) || [];
  const cur = llms.find((x) => x.id === selectedLlm);
  const parts = [];
  if (cur) parts.push(String(cur.name || cur.id).replace(/\s*·?\s*默认\s*$/, ''));
  else if (selectedLlm) parts.push(selectedLlm);
  const opts = (meta && meta.thinking_options) || [];
  const th = opts.find((x) => x.id === selectedThinking);
  if (cur && cur.thinking && th) parts.push(`思考 ${th.name}`);
  if (typeof effectiveFaceEngine === 'function') {
    const eng = effectiveFaceEngine();
    parts.push(eng === 'standard' ? 'RealFaceXG 标准版' : (eng === 'lite' ? '轻量数字人' : '数字人关闭'));
  }
  el.textContent = parts.join(' · ');
  el.title = el.textContent;
}

function renderThinkRow() {
  const row = $('#think-row');
  if (!row) return;
  const cur = ((meta && meta.llms) || []).find((x) => x.id === selectedLlm);
  const opts = (meta && meta.thinking_options) || [];
  if (!cur || !cur.thinking || !opts.length) { row.hidden = true; row.innerHTML = ''; return; }
  row.hidden = false;
  const def = meta.default_thinking || 'high';
  row.innerHTML = `<span class="think-label">思考强度</span>` + opts.map((o) => `
    <button type="button" class="think-pill${o.id === selectedThinking ? ' selected' : ''}" data-think="${escapeHtml(o.id)}" title="${escapeHtml(o.desc || '')}">
      ${escapeHtml(o.name)}${o.id === def ? ' · 默认' : ''}
    </button>`).join('');
  $$('.think-pill', row).forEach((b) => b.addEventListener('click', () => {
    selectedThinking = b.dataset.think;
    renderThinkRow();
    updateAdvancedSummary();
  }));
}

function currentBoard() {
  if (!meta) return null;
  const boards = (meta.boards && meta.boards.length) ? meta.boards : [meta.board];
  return boards.find((b) => b.id === selectedBoard) || meta.board || boards[0];
}

function renderBoardUI() {
  const b = currentBoard();
  if (!b) return;
  $$('.board-card').forEach((el) => el.classList.toggle('selected', el.dataset.board === b.id));
  const hint = $('#board-hint');
  if (hint) hint.textContent = `${b.players} 人局`;
  const lpBoardName = $('#lp-board-name');
  if (lpBoardName) lpBoardName.textContent = b.name || '';
  const lpBoardMeta = $('#lp-board-meta');
  if (lpBoardMeta) lpBoardMeta.textContent = b.subtitle || `${b.players} 人局`;
  const blurb = $('#lobby-blurb');
  if (blurb) blurb.textContent = `选一个属于你的形象入座。其余 ${b.players - 1} 个席位由系统从剩余角色中均衡抽取 AI 玩家——他们会用自己的性格、声线和实时口型，与你试探、辩论、投票。`;
  const chips = $('#lobby-chips');
  if (chips) chips.innerHTML = (b.chips || []).map((c) => `<span class="chip">${escapeHtml(c)}</span>`).join('');
  const rulesTitle = $('#rules-title');
  if (rulesTitle) rulesTitle.textContent = `${b.name} 规则`;
  const rulesText = $('#rules-text');
  if (rulesText) rulesText.textContent = b.rules_text || meta.rules_md || '';
  updateStartBtn();
}

function updateStartBtn() {
  const btn = $('#btn-start');
  if (!btn || !meta) return;
  const c = selectedAvatar ? meta.characters.find((x) => x.id === selectedAvatar) : null;
  const b = currentBoard();
  btn.disabled = !c;
  if (c && b) btn.textContent = `以 ${c.name} 入座 · ${b.players} 人局`;
  else btn.textContent = '入座开局';
}

function selectAvatar(id) {
  selectedAvatar = id;
  $$('.char-btn').forEach((el) => el.classList.toggle('selected', el.dataset.id === id));
  const c = meta.characters.find((x) => x.id === id);
  if (c) {
    const url = asset(`assets/portraits/${c.id}.png`);
    const faceImg = $('#lobby-face');
    if (faceImg) faceImg.src = url;
    const bg = $('#lobby-bg');
    if (bg) bg.style.backgroundImage = `url("${url}")`;
    const nm = $('#lobby-name');
    if (nm) nm.textContent = c.name;
    const dt = $('#lobby-detail');
    if (dt) dt.textContent = `${c.age}岁 · ${c.job} · ${c.tagline}`;
    const lpName = $('#lp-char-name');
    if (lpName) lpName.textContent = c.name;
    const lpMeta = $('#lp-char-meta');
    if (lpMeta) lpMeta.textContent = `${c.age}岁 · ${c.job}`;
    const lpThumb = $('#lp-char-thumb');
    if (lpThumb) { lpThumb.src = asset(`assets/thumbs/${c.id}.jpg`); lpThumb.alt = c.name; }
  }
  updateStartBtn();
  syncPresence();
}

function renderFaceEngineRow() {
  const row = $('#face-engine-row');
  if (!row) return;
  row.innerHTML = '';
  const opts = [
    { id: 'lite', name: '轻量版', tag: '默认', sub: '浏览器渲染 · 高并发' },
    { id: 'standard', name: '标准版', tag: 'RealFaceXG', sub: '服务端实时口型' },
  ];
  opts.forEach((o) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'face-card';
    btn.dataset.faceEngine = o.id;
    btn.title = `${o.name}${o.tag ? ' · ' + o.tag : ''}：${o.sub}`;
    btn.innerHTML = `<span class="fc-head"><span class="fc-name">${escapeHtml(o.name)}</span>${o.tag ? `<span class="fc-tag">${escapeHtml(o.tag)}</span>` : ''}</span><span class="fc-sub">${escapeHtml(o.sub)}</span>`;
    btn.addEventListener('click', () => selectFaceEngine(o.id));
    row.appendChild(btn);
  });
  renderFaceEngineUI();
}

// 数字人引擎选择器状态：selected 高亮 + 右侧提示（轻量渲染 / 标准版加载中 / 已就绪 / 失败）
function renderFaceEngineUI() {
  const row = $('#face-engine-row');
  if (!row) return;
  const usable = faceServerEnabled();
  const eng = effectiveFaceEngine();
  $$('.face-card', row).forEach((el) => {
    const chosen = usable && eng === el.dataset.faceEngine;
    el.classList.toggle('selected', chosen);
    el.disabled = !usable;
    el.setAttribute('aria-pressed', chosen ? 'true' : 'false');
  });
  const hint = $('#face-engine-hint');
  if (!hint) return;
  const f = health && health.face;
  hint.title = '';
  if (f && (f.enabled === false || f.mode === 'off')) {
    hint.textContent = '服务端已关闭数字人';
  } else if (eng === 'standard') {
    if (faceStandardReady(f)) {
      hint.textContent = (f && f.load_s) ? `RealFaceXG 已就绪 · ${Number(f.load_s).toFixed(1)}s` : 'RealFaceXG 已就绪';
    } else if (faceEngineBusy || (f && f.alive)) {
      hint.textContent = '标准版加载中…（首次约 2–8 秒）';
    } else if (faceEngineError || (f && f.error)) {
      hint.textContent = '标准版启动失败，可切回轻量版';
      hint.title = faceEngineError || (f && f.error) || '';
    } else {
      hint.textContent = 'RealFaceXG 服务端实时驱动';
    }
  } else if (eng === 'lite') {
    hint.textContent = '浏览器渲染 · 不占服务端算力';
  } else {
    hint.textContent = '';
  }
  updateAdvancedSummary();
}

function selectFaceEngine(mode) {
  if (mode !== 'lite' && mode !== 'standard') return;
  if (!faceServerEnabled()) return;
  selectedFaceEngine = mode;
  faceEngineError = '';
  persistFaceEngine(mode);
  faceReady = computeFaceReady();
  renderFaceEngineUI();
  renderServices();
  if (mode === 'standard' && !faceStandardReady(health && health.face)) ensureStandardWorker();
}

// 选择标准版时按需拉起服务端 worker（幂等）：默认 lite 服务无需重启；冷启动期间轮询 fresh health，
// 就绪后由 refreshHealth 触发 faceReady=true，随后入座即走 frames.js 服务端实时帧。
function ensureStandardWorker() {
  if (faceEnsurePromise) return faceEnsurePromise;
  faceEnsurePromise = (async () => {
    faceEngineBusy = true;
    faceEngineError = '';
    renderFaceEngineUI();
    try {
      const res = await api('POST', `${API}/face/standard`, {});
      if (!res.ok) {
        faceEngineError = (res.data && res.data.error) || '标准版启动失败';
        return;
      }
      if (res.data && res.data.face) {
        health = { ...(health || {}), face: res.data.face };
        faceReady = computeFaceReady();
        renderServices();
      }
      renderFaceEngineUI();
      const deadline = Date.now() + 90000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 600));
        await refreshHealth({ fresh: true });
        const ff = health && health.face;
        if (ff && faceStandardReady(ff)) break;
        if (ff && ff.error && !ff.alive) { faceEngineError = ff.error; break; }
        if (!ff || ff.enabled === false) { faceEngineError = '服务端已关闭数字人'; break; }
      }
    } catch (e) {
      faceEngineError = String((e && e.message) || e || '标准版启动失败');
    } finally {
      faceEngineBusy = false;
      faceReady = computeFaceReady();
      renderFaceEngineUI();
      renderServices();
    }
  })().finally(() => { faceEnsurePromise = null; });
  return faceEnsurePromise;
}

function maybeAutoEnsureStandard() {
  if (faceEnsurePromise || faceEngineBusy) return;
  if (!health || !health.face || health.face.enabled === false || health.face.mode === 'off') return;
  if (effectiveFaceEngine() !== 'standard') return;
  if (faceStandardReady(health.face)) return;
  if (faceEngineError) return;
  ensureStandardWorker();
}

function renderServices() {
  const el = $('#lobby-services');
  if (!el) return;
  const h = health || {};
  const llm = h.llm || {};
  const llmStub = llm.enabled === false;
  const engines = Array.isArray(h.llms) ? h.llms : [];
  const ttsOk = !!(h.tts && h.tts.available && h.tts.enabled !== false);
  const f = h.face || {};
  const eng = effectiveFaceEngine();
  const stdReady = faceStandardReady(f);
  const stdLoading = !stdReady && (faceEngineBusy || (f.alive === true));
  const faceSvc = (eng === 'off' || f.enabled === false || f.mode === 'off')
    ? `<span class="svc"><span class="dot bad"></span>数字人<b>已关闭</b></span>`
    : (eng === 'standard'
      ? `<span class="svc"><span class="dot ${stdReady ? 'ok' : (stdLoading ? 'wait' : 'bad')}"></span>RealFaceXG<b>${stdReady ? '就绪' : (stdLoading ? '加载中…' : '未启动')}</b></span>`
      : `<span class="svc"><span class="dot ${h.face ? 'ok' : 'wait'}"></span>轻量数字人<b>浏览器渲染</b></span>`);
  const asr = h.asr || {};
  const llmRows = engines.length
    ? engines.map((e) => `<span class="svc"><span class="dot ${e.ok ? 'ok' : 'bad'}"></span>${escapeHtml(e.name || e.id)}<b>${e.ok ? '在线' : '离线'}</b></span>`).join('')
    : `<span class="svc"><span class="dot ${llm.ok ? 'ok' : (llmStub ? 'wait' : 'bad')}"></span>AI 决策<b>${llm.ok ? '在线' : (llmStub ? '启发式模式' : '离线')}</b></span>`;
  const asrTxt = asr.ready ? '就绪' : (asr.enabled === false ? '未启用' : (asr.alive ? '加载中…' : '未启动'));
  el.innerHTML = `${llmRows}
    <span class="svc"><span class="dot ${ttsOk ? 'ok' : 'bad'}"></span>语音合成<b>${ttsOk ? '在线' : '不可用'}</b></span>
    <span class="svc"><span class="dot ${asr.ready ? 'ok' : (asr.alive ? 'wait' : 'bad')}"></span>语音识别<b>${asrTxt}</b></span>
    ${faceSvc}`;
  const dot = $('#lobby-dot');
  if (dot) {
    dot.textContent = health ? '在线' : '连接中…';
    dot.dataset.online = health ? 'true' : 'false';
  }
}

async function refreshHealth(opts = {}) {
  const wasReady = faceReady;
  try {
    const r = await fetch(`${API}/health${opts.fresh ? '?fresh=1' : ''}`);
    health = await r.json();
  } catch (e) {
    health = null;
  }
  ttsAvailable = !!(health && health.tts && health.tts.available && health.tts.enabled !== false);
  faceReady = computeFaceReady();
  if (faceReady && !wasReady && sid) face.refreshPreview();
  renderServices();
  renderFaceEngineUI();
  maybeAutoEnsureStandard();
  updateSoundBtn();
  return health;
}

function updateSoundBtn() {
  ['#btn-sound-t', '#btn-sound-f'].forEach((sel) => {
    const btn = $(sel);
    if (!btn) return;
    btn.textContent = soundOn ? '🔊' : '🔇';
    btn.title = soundOn ? '声音：开' : '声音：关';
    btn.setAttribute('aria-pressed', soundOn ? 'true' : 'false');
  });
}

function toggleSound() {
  soundOn = !soundOn;
  updateSoundBtn();
  if (!soundOn && activePlayback) activePlayback.abort();
}

function syncVolumeUI() {
  const pct = Math.round(volume * 100);
  $$('[data-volume]').forEach((el) => {
    if (el.value !== String(pct)) el.value = String(pct);
    el.setAttribute('aria-valuetext', pct + '%');
  });
  $$('[data-volume-value]').forEach((el) => { el.textContent = pct + '%'; });
}

function setVolume(percent, persist = true) {
  const n = Number(percent);
  if (!Number.isFinite(n)) return;
  volume = clampVolume(n / 100);
  if (masterGain && audioCtx) masterGain.gain.value = volume;
  if (persist) {
    try { localStorage.setItem(VOLUME_KEY, String(Math.round(volume * 100))); } catch (e) {}
  }
  syncVolumeUI();
}

// 自动化测试与跨版本验收只读钩子：当前实际播放增益与设置值
window.__wwAudio = {
  volume: () => volume,
  masterGain: () => (masterGain ? masterGain.gain.value : null),
  audioReady: () => !!audioCtx,
  soundOn: () => soundOn,
};

// ------------------------------ 开局 / 恢复 ------------------------------
async function startGame() {
  if (!selectedAvatar || !meta) return;
  audio.ensure();
  const btn = $('#btn-start');
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = '正在入座…';
  try {
    const res = await api('POST', `${API}/game/new`, {
      avatar: selectedAvatar, board: selectedBoard || undefined, engine: selectedLlm || undefined,
      thinking: selectedThinking || undefined, ui: 'v2',
    });
    if (!res.ok || res.data.error) throw new Error(res.data.error || '开局失败');
    sid = res.data.sid;
    history.replaceState(null, '', `#g=${sid}`);
    resetGameView();
    speakDraft = '';
    persistDraft();
    enterGameScreen();
    applyResponse(res.data);
  } catch (e) {
    toast(e.message || '开局失败', true);
    btn.textContent = oldText;
    btn.disabled = false;
  }
}

function resetGameView() {
  state = null;
  need = null;
  seatsBuilt = false;
  queue = [];
  afterQueue = null;
  processing = false;
  activePlayback = null;
  voteChips = new Map();
  ui = { type: null, candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };
  vipPick = null;
  scapegoatPick = null;
  vipBusy = false;
  stopVipWatch();
  submitting = false;
  serverBusy = false;
  lastEvId = 0;
  moreSlice = false;
  pumping = false;
  exploding = false;
  playEpoch += 1;
  stopPolling();
  clearDockWait();
  cancelVoice();
  hideSpeakDock();
  meOpen = window.innerWidth >= 1280;
  speakTranscript = '';
  speakBusy = false;
  const endVip = $('#end-vip');
  if (endVip) { endVip.hidden = true; endVip.innerHTML = ''; }
  face.resetAll();
  if (face.inited) { try { face.renderer.stop(); } catch (e) {} }
  $('#seats').innerHTML = '';
  $('#face-cast').innerHTML = '';
  $('#log').innerHTML = '';
  $('#dock').innerHTML = '';
  $('#overlay-end').hidden = true;
  $('#narrator').hidden = true;
  $('#narrator-text').textContent = '';
  $('#me-card').innerHTML = '';
  $('#drawer').hidden = true;
  $('#face-caption').hidden = true;
  $('#face-text').textContent = '';
  $('#transcript-text').textContent = '';
  $('#face-transcript').hidden = true;
  $('#face-compose').hidden = true;
  $('#face-dock').hidden = true;
  $('#view-face').classList.remove('my-turn', 'kb');
  $('#btn-skip-f').hidden = true;
  const fp = $('#face-photo');
  fp.hidden = true;
  fp.removeAttribute('src');
  $('#face-bg').style.backgroundImage = '';
  // 轻量版画布由 WebGL2 持有，不能取 2d 上下文（取了会锁死 canvas）；重开新局时直接换新素材重绘即可
  if (face.mode === 'standard') $('#face-canvas').getContext('2d')?.clearRect(0, 0, 448, 448);
  $('#face-name').textContent = '—';
  $('#face-sub').textContent = '';
  setTableStatus('', false);
  currentView = 'table';
  $('#screen-game').dataset.view = 'table';
  const tr = $('#tc-round'); if (tr) tr.textContent = '';
  const tp = $('#tc-phase'); if (tp) tp.textContent = '准备中…';
  const pl = $('#phase-label'); if (pl) pl.textContent = '准备中…';
  const fp2 = $('#face-phase'); if (fp2) fp2.textContent = '';
}

function enterGameScreen() {
  $('#screen-lobby').classList.remove('active');
  $('#screen-game').classList.add('active');
  setView('table');
  face.init();
}

function backToLobby() {
  if (replayMode) { try { abortReplayRun(); } catch (e) {} }
  history.replaceState(null, '', location.pathname);
  location.reload();
}

let resumeRetryTimer = 0;
let resumeRetryCount = 0;

function applyResume(sid0, data) {
  if (resumeRetryTimer) { clearTimeout(resumeRetryTimer); resumeRetryTimer = 0; }
  resumeRetryCount = 0;
  sid = sid0;
  resetGameView();
  state = data.state;
  need = data.need || null;
  serverBusy = !!data.busy;
  lastEvId = typeof data.ev_seq === 'number' ? data.ev_seq : 0;
  enterGameScreen();
  loadDraft();
  buildSeats();
  renderMeCard();
  renderHud();
  renderLogFromState();
  syncSeatsFromState();
  if (state.finished) { setView('table'); hideSpeakDock(); showEndOverlay(); return true; }
  if (serverBusy) {
    setView('table');
    setDockBusy('AI 玩家正在思考中…（可稍候，页面会自动同步）', false, true);
    startPolling();
    return true;
  }
  if (need) { renderNeed(need); return true; }
  setView('table');
  setDockBusy('正在恢复对局…', false, true);
  moreSlice = true;
  pumpAdvance();
  return true;
}

function scheduleResumeRetry(sid0) {
  if (resumeRetryTimer) return;
  const tick = async () => {
    resumeRetryTimer = 0;
    if (sid) return;
    resumeRetryCount += 1;
    const r = await api('GET', `${API}/game/${sid0}/state`);
    if (r.ok && r.data && r.data.state && !r.data.error) {
      applyResume(sid0, r.data);
      toast('已重新连上对局', false, 1800);
      return;
    }
    if (r.status === 404) {
      history.replaceState(null, '', location.pathname);
      location.reload();
      return;
    }
    if (resumeRetryCount % 3 === 0) toast(`仍在重连服务器…（已重试 ${resumeRetryCount} 次）`, true, 2200);
    resumeRetryTimer = setTimeout(tick, 2000);
  };
  resumeRetryTimer = setTimeout(tick, 1500);
}

async function tryResume() {
  const m = location.hash.match(/^#g=([a-z0-9]+)$/);
  if (!m) return false;
  const sid0 = m[1];
  const r = await api('GET', `${API}/game/${sid0}/state`);
  if (r.ok && r.data && r.data.state && !r.data.error) return applyResume(sid0, r.data);
  if (r.status === 404) {
    history.replaceState(null, '', location.pathname);
    return false;
  }
  toast('与服务器的连接中断，正在自动重连…', true, 2500);
  scheduleResumeRetry(sid0);
  return true;
}

// ------------------------------ 响应与事件队列 ------------------------------
function ingestEvents(events) {
  const evs = [];
  for (const ev of events || []) {
    if (!ev) continue;
    if (typeof ev.id === 'number') {
      if (ev.id <= lastEvId) continue;
      lastEvId = ev.id;
    }
    evs.push(ev);
  }
  return evs;
}

function makeSnapshot(res) {
  if (!res || !res.state) return null;
  return { __wwSnapshot: true, state: res.state, hasNeed: 'need' in res, need: res.need || null };
}

// 应用一份状态快照。快照在事件队列里作为“屏障”排队：必须等排在它前面的
// 事件（旁白/发言/投票/死亡…）都播完，才允许更新桌面存活态、阶段与身份卡，
// 防止预取到后面的切片时，把未来的死讯/投票结果提前渲染出来。
function applySnapshot(snap) {
  if (!snap || !snap.state) return;
  state = snap.state;
  if (snap.hasNeed) need = snap.need || null;
  if (!seatsBuilt) buildSeats();
  renderHud();
  renderMeCard();
  syncSeatsFromState();
}

function queuedSliceCount() {
  let n = 0;
  for (const it of queue) if (it && it.__wwSnapshot) n += 1;
  return n;
}

// 最多预取到“当前播放中的一片 + 前面 1 片（约 1 位 AI 发言/行动）”，绝不连续往后推演，
// 否则服务器会把后面一两天都跑完，桌面进度和语音/事件播放完全脱节。
function maybePumpAdvance() {
  if (pumping || exploding || serverBusy || !sid || !state) return;
  if (state.finished || need || !moreSlice) return;
  if (queuedSliceCount() >= 2) return;
  pumpAdvance();
}

function applyResponse(res) {
  if (!res) return;
  if ('busy' in res) serverBusy = !!res.busy;
  if ('more' in res) moreSlice = !!res.more;
  // 首次开局：立即用初始快照建桌（此时尚无后续剧情）；其余状态一律走队列屏障。
  let bootstrapped = false;
  if (res.state && !state) {
    applySnapshot(makeSnapshot(res));
    bootstrapped = true;
  }
  if (serverBusy) {
    if (!bootstrapped) {
      const snap = makeSnapshot(res);
      if (snap) enqueue([snap], afterQueueDrain);
    }
    setDockBusy('AI 玩家正在思考中…', false, true);
    startPolling();
    return;
  }
  const events = ingestEvents(res.events);
  const items = events.slice();
  const snap = makeSnapshot(res);
  if (snap) items.push(snap);   // 状态屏障：排在本片事件之后；同时让队列能数清“当前片 + 预取片”
  if (items.length) {
    enqueue(items, afterQueueDrain);
  } else if (!processing) {
    afterQueueDrain();
  }
  maybePumpAdvance();
}

// 每次只请求一片（≤1 批 LLM），下一片只在本片开始播放后预取（最多提前 1 片）。
async function pumpAdvance() {
  if (pumping || exploding || serverBusy || !sid || !state) return;
  if (state.finished || need || !moreSlice) return;
  const myEpoch = playEpoch;
  const mySid = sid;
  pumping = true;
  try {
    const r = await api('POST', `${API}/game/${sid}/advance`, {});
    if (sid !== mySid || playEpoch !== myEpoch) return;
    if (!r.ok || !r.data || r.data.error) {
      toast((r.data && r.data.error) || '推进失败，正在重试…', true);
      serverBusy = true;
      startPolling(1500);
      return;
    }
    const d = r.data;
    if (d.busy) {
      serverBusy = true;
      startPolling();
      return;
    }
    serverBusy = false;
    moreSlice = false;
    applyResponse(d);
  } finally {
    pumping = false;
    if (sid === mySid && playEpoch === myEpoch) {
      maybePumpAdvance();
    } else if (sid === mySid && playEpoch !== myEpoch && !exploding && state && !state.finished && !need && moreSlice) {
      pumpAdvance();
    }
  }
}

function stopPolling() {
  pollGen += 1;
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = 0; }
}

function startPolling(delay = 1200) {
  stopPolling();
  const myGen = pollGen;
  const mySid = sid;
  const myEpoch = playEpoch;
  const tick = async () => {
    pollTimer = 0;
    if (!sid || sid !== mySid || playEpoch !== myEpoch || myGen !== pollGen) return;
    const r = await api('GET', `${API}/game/${sid}/state?since=${lastEvId}`);
    if (sid !== mySid || playEpoch !== myEpoch || myGen !== pollGen) return;
    if (!r.ok || !r.data || r.data.error) {
      if (myGen === pollGen && sid === mySid && playEpoch === myEpoch) pollTimer = setTimeout(tick, 2000);
      return;
    }
    const d = r.data;
    // 事件 + 状态屏障一起入队：轮询到的最新状态也不能越过尚未播完的语音提前生效
    const evs = ingestEvents(d.events);
    const snap = makeSnapshot(d);
    const items = evs.slice();
    if (snap) items.push(snap);
    serverBusy = !!d.busy && !(d.state && d.state.finished);
    if (items.length) {
      enqueue(items, afterQueueDrain);
    } else if (!processing) {
      afterQueueDrain();
    }
    if (serverBusy && myGen === pollGen) {
      pollTimer = setTimeout(tick, 1200);
    }
  };
  pollTimer = setTimeout(tick, delay);
}

function enqueue(events, cb) {
  queue.push(...events);
  afterQueue = cb;
  if (!processing) processQueue();
}

function eventBusyLabel(ev) {
  if (ev.type === 'speech') {
    if (ev.kind === 'wolf_chat') return `狼队密聊 · ${ev.seat}号 ${ev.name}`;
    if (ev.mine) return '正在准备你的发言语音…（马上播放）';
    return `${ev.seat}号 ${ev.name} 正在发言…`;
  }
  if (ev.type === 'narrator') return '法官正在播报…';
  if (ev.type === 'vote') return '投票统计中…';
  return 'AI 玩家正在行动…';
}

async function processQueue() {
  processing = true;
  while (queue.length) {
    const ev = queue.shift();
    if (ev && ev.__wwSnapshot) {
      try { applySnapshot(ev); } catch (e) { console.error('[snapshot]', e); }
      maybePumpAdvance();     // 本片播完、下一片即将开播：此时才预取再下一片（保持最多提前 1 片）
      continue;
    }
    setDockBusy(eventBusyLabel(ev), true);
    try {
      await handleEvent(ev);
    } catch (e) {
      console.error('[event]', ev, e);
    }
  }
  processing = false;
  const cb = afterQueue;
  afterQueue = null;
  if (cb) {
    try { await cb(); } catch (e) { console.error('[afterQueue]', e); }
  }
}

async function afterQueueDrain() {
  if (!state) return;
  if (exploding) return;
  renderHud();
  renderMeCard();
  syncSeatsFromState();
  if (state.finished) {
    setDockIdle('本局已结束');
    showEndOverlay();
    return;
  }
  if (need) {
    renderNeed(need);
    return;
  }
  if (serverBusy) {
    setDockBusy('AI 玩家正在思考中…', false, true);
    startPolling();
    return;
  }
  if (pumping) {
    setDockBusy('AI 玩家正在思考中…', false, true);
    return;
  }
  if (moreSlice) {
    maybePumpAdvance();
    return;
  }
  moreSlice = true;
  maybePumpAdvance();
}

// ------------------------------ 发言视图（全屏人脸 + 悬浮层） ------------------------------
function setFaceMeta(name, sub) {
  $('#face-name').textContent = name || '—';
  $('#face-sub').textContent = sub || '';
}

function setFaceCaption(text, cls = '') {
  const cap = $('#face-caption');
  cap.className = 'face-caption' + (cls ? ' ' + cls : '');
  const p = $('#face-text');
  p.textContent = text || '';
  cap.hidden = !text;
  p.scrollTop = 0;
}

function buildCast() {
  const wrap = $('#face-cast');
  if (!wrap) return;
  wrap.innerHTML = '';
  if (!state) return;
  state.seats.forEach((p) => {
    const el = document.createElement('div');
    el.className = 'cast-item' + (p.human ? ' is-human' : '');
    el.dataset.seat = p.seat;
    el.title = `${p.seat}号 ${p.name}`;
    el.innerHTML = `<img src="${asset(`assets/thumbs/${p.char}.jpg`)}" alt="" loading="lazy"><span class="ci-num">${p.seat}</span>`;
    wrap.appendChild(el);
  });
}

function syncCast() {
  if (!state) return;
  const shc = sheriffCandidateSets(state.sheriff);
  for (const p of state.seats) {
    const el = $(`.cast-item[data-seat="${p.seat}"]`);
    if (!el) continue;
    el.classList.toggle('is-dead', !p.alive);
    el.classList.toggle('is-human', !!p.human);
    el.classList.toggle('is-sheriff', !!p.sheriff);
    const withdrew = shc.active && shc.withdrawn.has(p.seat);
    el.classList.toggle('is-withdrawn', withdrew);
    el.classList.toggle('is-candidate', shc.active && shc.cands.has(p.seat) && !withdrew);
  }
}

function markSpeaking(seat) {
  const el = seatEl(seat);
  if (el) el.classList.add('is-speaking');
  const c = $(`.cast-item[data-seat="${seat}"]`);
  if (c) {
    c.classList.add('is-speaking');
    try { c.scrollIntoView({ block: 'nearest', inline: 'center' }); } catch (e) {}
  }
}

function clearSpeaking() {
  $$('.seat.is-speaking, .cast-item.is-speaking').forEach((el) => el.classList.remove('is-speaking'));
}

// 隐藏「轮到我发言」的麦克风 / 转写 / 键盘面板（不隐藏全屏人脸本身）
function hideSpeakDock() {
  const vf = $('#view-face');
  if (vf) vf.classList.remove('my-turn', 'kb');
  const d = $('#face-dock'); if (d) d.hidden = true;
  const t = $('#face-transcript'); if (t) t.hidden = true;
  const c = $('#face-compose'); if (c) c.hidden = true;
  speakNeed = null;
  speakTranscript = '';
  speakBusy = false;
  if (vrec && vrec.mode === 'speak') cancelVoice();
  face.endTurn();
}

// ------------------------------ 事件播放 ------------------------------
function seatEl(seat) {
  return $(`.seat[data-seat="${seat}"]`);
}

function seatName(seat) {
  if (!state) return '';
  const p = state.seats.find((x) => x.seat === seat);
  return p ? p.name : '';
}

function clearVotes() {
  voteChips = new Map();
  $$('.seat').forEach((el) => {
    el.classList.remove('has-vote');
    const v = $('.seat-vote', el);
    if (v) v.textContent = '';
  });
}

function showVoteChips() {
  $$('.seat').forEach((el) => {
    const seat = Number(el.dataset.seat);
    const chip = $('.seat-vote', el);
    if (voteChips.has(seat)) {
      el.classList.add('has-vote');
      const to = voteChips.get(seat);
      chip.textContent = to ? `→${to}号` : '弃票';
    } else {
      el.classList.remove('has-vote');
      chip.textContent = '';
    }
  });
}

async function handleEvent(ev) {
  switch (ev.type) {
    case 'narrator': return handleNarrator(ev);
    case 'speech': return handleSpeech(ev);
    case 'death': return handleDeath(ev);
    case 'vote': return handleVote(ev);
    case 'hunter_shot': return;
    case 'idiot_reveal': return handleIdiotReveal(ev);
    case 'explode': return handleExplode(ev);
    case 'sheriff_signup': case 'sheriff_withdraw': case 'sheriff_order': return handleSheriffRefresh(ev);
    case 'sheriff_elected': return handleSheriffElected(ev);
    case 'sheriff_lost': return handleSheriffLost(ev);
    case 'sheriff_transfer': return handleSheriffTransfer(ev);
    case 'private': return handlePrivate(ev);
    case 'game_over': return;
    default: return;
  }
}

function showNarratorCard(tag, text) {
  const n = $('#narrator');
  const t = $('.narrator-tag', n);
  if (t) t.textContent = tag;
  $('#narrator-text').textContent = text;
  n.hidden = false;
}

async function handleNarrator(ev) {
  clearSpeaking();
  setView('table');
  hideSpeakDock();
  if (ev.text.includes('天黑请闭眼')) clearVotes();
  showNarratorCard('法官', ev.text);
  appendLog(`[第${ev.round}轮] ${ev.text}`, 'l-narrator');
  await playNarratorEvent(ev);
  $('#narrator').hidden = true;
}

function speechLogLine(ev) {
  const labels = { speech: '发言', pk: 'PK发言', last_words: '遗言', hunter_shot: '猎人宣言',
    sheriff: '警上发言', sheriff_pk: '警长PK发言' };
  if (ev.kind === 'wolf_chat') return `狼队密聊 ${ev.seat}号 ${ev.name}：${ev.text}`;
  const label = ev.kind === 'hunter_shot' && ev.rname ? `${ev.rname}宣言` : (labels[ev.kind] || '发言');
  return `第${ev.round}天 ${label} ${ev.seat}号 ${ev.name}：${ev.text}`;
}

async function handleSpeech(ev) {
  $('#narrator').hidden = true;
  clearSpeaking();
  hideSpeakDock();
  // 进入全屏人脸发言视图：发言人脸部尽量大（手机竖屏基本铺满），其余 UI 悬浮叠加其上
  setView('face');
  markSpeaking(ev.seat);
  face.show(ev.char);
  face.maybeHint();
  const tagMap = { speech: '正在发言', pk: 'PK 发言', last_words: '遗言', hunter_shot: '猎人宣言', wolf_chat: '狼人密语',
    sheriff: '警上发言', sheriff_pk: '警长PK发言' };
  const tag = ev.kind === 'hunter_shot' && ev.rname ? `${ev.rname}宣言` : (tagMap[ev.kind] || '正在发言');
  const c = meta.characters.find((x) => x.id === ev.char) || {};
  setFaceMeta(ev.name + (ev.mine ? '（你）' : ''), `${ev.seat}号 · ${c.job || ''} · ${tag}`);
  setFaceCaption(ev.text, ev.kind === 'wolf_chat' ? 'whisper' : '');
  appendLog(speechLogLine(ev), ev.kind === 'wolf_chat' ? 'l-whisper' : 'l-speech');
  const canSkip = soundOn && ttsAvailable;
  $('#btn-skip-f').hidden = !canSkip;
  // 根据发言内容决定表情 / mood / 手势（看向被提到的人、摇头、点头、低头、惊讶…）
  const act = analyzeSpeech(ev, { total: (state && state.seats && state.seats.length) || 9 });
  await playSpeechEvent(ev, act);
  $('#btn-skip-f').hidden = true;
  clearSpeaking();
}

async function handleDeath(ev) {
  setView('table');
  if (state) {
    const p = state.seats.find((x) => x.seat === ev.seat);
    if (p) p.alive = false;
  }
  const el = seatEl(ev.seat);
  if (el) el.classList.add('is-dead');
  syncSeatsFromState();
  await waitSkip(320);
}

async function handleIdiotReveal(ev) {
  setView('table');
  const el = seatEl(ev.seat);
  if (el) el.classList.add('is-revealed', 'is-idiot');
  if (state) {
    const p = state.seats.find((x) => x.seat === ev.seat);
    if (p) { p.role = 'idiot'; p.role_name = '白痴'; p.role_camp = 'good'; p.idiot_revealed = true; }
  }
  syncSeatsFromState();
  appendLog(`第${ev.round}天 ${ev.seat}号 ${seatName(ev.seat)} 翻开【白痴】身份牌：免除本次放逐，但从此失去投票权`, 'l-system');
  await waitSkip(420);
}

// 狼人自爆：亮明身份立即出局 → 当天剩余发言与投票终止 → 直接进入黑夜
async function handleExplode(ev) {
  clearSpeaking();
  setView('table');
  hideSpeakDock();
  if (state) {
    const p = state.seats.find((x) => x.seat === ev.seat);
    if (p) { p.role = ev.role; p.role_name = ev.role_name; p.role_camp = 'wolf'; p.alive = false; }
  }
  const el = seatEl(ev.seat);
  if (el) el.classList.add('is-dead', 'is-revealed');
  syncSeatsFromState();
  showNarratorCard('💥 自爆', `💥 ${ev.seat}号 ${ev.name} 自爆——亮明身份【${ev.role_name}】！当天剩余发言与投票全部终止，直接进入黑夜。`);
  appendLog(`第${ev.round}天 ${ev.seat}号 ${ev.name} 自爆（身份：${ev.role_name}）→ 当天剩余发言与投票终止，直接进入黑夜`, 'l-explode');
  await waitSkip(1600);
  $('#narrator').hidden = true;
}

async function handleVote(ev) {
  setView('table');
  voteChips = new Map();
  for (const v of ev.votes || []) voteChips.set(v.from, v.to);
  showVoteChips();
  const parts = (ev.votes || []).map((v) => (v.to ? `${v.from}号→${v.to}号` : `${v.from}号弃票`));
  const label = ev.sheriff
    ? (ev.pk ? '第1天 警长 PK 投票' : '第1天 警长投票')
    : `第${ev.round}天${ev.pk ? ' PK ' : ''}投票`;
  appendLog(`${label}：${parts.join('，')}`, 'l-vote');
  await waitSkip(1500);
}

// 警长竞选事件：座次徽标状态由 state 同步（含警长卸任 / 移交 / 撕毁）
async function handleSheriffRefresh(ev) {
  if (ev && state && state.sheriff) {
    if (ev.type === 'sheriff_signup') state.sheriff.candidates = ev.candidates || [];
    if (ev.type === 'sheriff_withdraw') state.sheriff.withdrawn = ev.withdrawn || [];
  }
  syncSeatsFromState();
}

// 警长竞选进行中（status=pending）返回上警 / 已退水座位集合；选举结束后不再标记
function sheriffCandidateSets(sh) {
  const info = sh || {};
  const active = !!info.enabled && info.status === 'pending';
  const cands = new Set(active ? (info.candidates || []) : []);
  const withdrawn = new Set(active ? (info.withdrawn || []) : []);
  return { active, cands, withdrawn };
}

async function handleSheriffElected(ev) {
  setView('table');
  if (state) {
    if (!state.sheriff) state.sheriff = {};
    state.sheriff.seat = ev.seat;
    const p = state.seats.find((x) => x.seat === ev.seat);
    if (p) p.sheriff = true;
  }
  const el = seatEl(ev.seat);
  if (el) el.classList.add('is-sheriff');
  if (state && state.sheriff) state.sheriff.status = 'elected';
  syncSeatsFromState();
  showNarratorCard('👮 警长', `${ev.seat}号 ${ev.name || seatName(ev.seat)} 当选警长！`);
  await waitSkip(700);
  $('#narrator').hidden = true;
}

async function handleSheriffLost(ev) {
  setView('table');
  if (state && state.sheriff) { state.sheriff.seat = null; state.sheriff.status = 'lost'; }
  $$('.seat').forEach((el) => el.classList.remove('is-sheriff'));
  syncSeatsFromState();
  await waitSkip(300);
}

async function handleSheriffTransfer(ev) {
  setView('table');
  $$('.seat').forEach((el) => el.classList.remove('is-sheriff'));
  if (state) {
    if (!state.sheriff) state.sheriff = {};
    state.sheriff.seat = ev.to || null;
    for (const p of state.seats) p.sheriff = (p.seat === ev.to);
  }
  if (ev.to) {
    const el = seatEl(ev.to);
    if (el) el.classList.add('is-sheriff');
  }
  syncSeatsFromState();
  await waitSkip(500);
}

function handlePrivate(ev) {
  setView('table');
  toast(ev.text, false, 4200);
  appendLog(`【私密信息】${ev.text}`, 'l-system');
}

// ------------------------------ 日志 ------------------------------
function appendLog(text, cls = '') {
  const log = $('#log');
  if (!log) return;
  const empty = $('.log-empty', log);
  if (empty) empty.remove();
  const div = document.createElement('div');
  div.className = 'log-line' + (cls ? ' ' + cls : '');
  div.textContent = text;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

function classifyLogLine(line) {
  if (line.startsWith('[')) return 'l-narrator';
  if (line.includes('自爆')) return 'l-explode';
  if (line.includes('投票')) return 'l-vote';
  if (line.includes('警长') || line.includes('上警') || line.includes('退水')) return 'l-vote';
  return '';
}

function renderLogFromState() {
  const log = $('#log');
  log.innerHTML = '';
  const lines = (state && state.log) || [];
  if (!lines.length) {
    log.innerHTML = '<div class="log-empty">法官尚未开口……</div>';
    return;
  }
  for (const line of lines) {
    const div = document.createElement('div');
    div.className = 'log-line ' + classifyLogLine(line);
    div.textContent = line;
    log.appendChild(div);
  }
  log.scrollTop = log.scrollHeight;
}

function toggleDrawer(open) {
  const d = $('#drawer');
  if (!d) return;
  d.hidden = !open;
  if (open) {
    const log = $('#log');
    if (log) log.scrollTop = log.scrollHeight;
  }
}

// ------------------------------ 牌桌：座位 / HUD / 身份卡 ------------------------------
function buildSeats() {
  const wrap = $('#seats');
  wrap.innerHTML = '';
  const total = state.seats.length;
  wrap.classList.toggle('many', total >= 10);
  const step = 360 / total;
  state.seats.forEach((p, i) => {
    const angle = (-90 + i * step) * Math.PI / 180;
    const x = 50 + 38 * Math.cos(angle);
    const y = 50 + 36 * Math.sin(angle);
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'seat' + (p.human ? ' is-human' : '');
    el.dataset.seat = p.seat;
    el.style.left = `${x.toFixed(2)}%`;
    el.style.top = `${y.toFixed(2)}%`;
    el.innerHTML = `
      <span class="seat-ava">
        <img src="${asset(`assets/thumbs/${p.char}.jpg`)}" alt="${escapeHtml(p.name)}" loading="lazy">
        <span class="seat-num">${p.seat}</span>
        ${p.human ? '<span class="seat-you">你</span>' : ''}
        <span class="seat-sheriff">👮 警长</span>
        <span class="seat-candidate">上警</span>
        <span class="seat-withdrawn">退水</span>
        <span class="seat-dead-tag">出局</span>
      </span>
      <span class="seat-nm">${escapeHtml(p.name)}</span>
      <span class="seat-meta"><span class="seat-role"></span><span class="seat-vote"></span></span>`;
    el.addEventListener('click', () => onSeatClick(p.seat));
    wrap.appendChild(el);
  });
  buildCast();
  seatsBuilt = true;
}

function syncSeatsFromState() {
  if (!state) return;
  const shc = sheriffCandidateSets(state.sheriff);
  for (const p of state.seats) {
    const el = seatEl(p.seat);
    if (!el) continue;
    el.classList.toggle('is-human', !!p.human);
    el.classList.toggle('is-dead', !p.alive);
    el.classList.toggle('is-idiot', !!p.idiot_revealed);
    el.classList.toggle('is-sheriff', !!p.sheriff);
    const withdrew = shc.active && shc.withdrawn.has(p.seat);
    el.classList.toggle('is-withdrawn', withdrew);
    el.classList.toggle('is-candidate', shc.active && shc.cands.has(p.seat) && !withdrew);
    if (p.role) {
      el.classList.add('is-revealed');
      const roleEl = $('.seat-role', el);
      const camp = p.role_camp === 'wolf' ? 'wolf' : campClass(p.role);
      roleEl.className = 'seat-role ' + camp;
      roleEl.textContent = p.idiot_revealed && p.role === 'idiot' ? '白痴·已翻牌' : (p.role_name || p.role);
    }
  }
  syncCast();
}

function renderHud() {
  if (!state) return;
  const phase = state.phase_label || '';
  const pl = $('#phase-label'); if (pl) pl.textContent = phase;
  const fp = $('#face-phase');
  if (fp) { fp.textContent = phase || '对局中'; fp.dataset.online = 'true'; }
  const parts = phase.split(' · ');
  const tr = $('#tc-round');
  if (tr) tr.textContent = state.finished ? '对局结束' : (parts.length > 1 ? parts[0] : `第 ${state.round} 轮`);
  const tp = $('#tc-phase');
  if (tp) tp.textContent = state.finished ? '游戏结束' : (parts[1] || parts[0] || '');
  const sr = $('#side-round');
  if (sr) {
    let srt = state.finished ? '已结束' : `第 ${state.round} 轮`;
    if (state.sheriff && state.sheriff.enabled) {
      if (state.sheriff.seat) srt += ` · 👮${state.sheriff.seat}号警长`;
      else if (state.sheriff.status === 'lost') srt += ' · 警徽流失';
    }
    sr.textContent = srt;
  }
  // 狼人自爆按钮：仅存活狼人 + 白天发言阶段显示（牌桌 / 全屏发言页都有）；回放只读不显示
  const can = !!state.can_explode && !replayMode;
  ['#btn-explode', '#btn-explode-f'].forEach((sel) => {
    const b = $(sel);
    if (b) b.hidden = !can;
  });
  syncPresence();
}

function campClass(role) {
  if (role === 'wolf' || role === 'wolfking') return 'wolf';
  if (role === 'villager') return 'villager';
  return 'god';
}

function renderMeCard() {
  if (!state || !state.human) return;
  const h = state.human;
  const c = meta.characters.find((x) => x.id === h.char) || {};
  let priv = '';
  if ((h.role === 'wolf' || h.role === 'wolfking') && h.teammates) {
    const mates = h.teammates.map((m) => `${m.seat}号 ${escapeHtml(m.name)}${m.role_name && m.role_name !== '狼人' ? `（${escapeHtml(m.role_name)}）` : ''}${m.alive ? '' : '（出局）'}`).join('、');
    priv = `<div class="me-private"><b>狼队友</b>：${mates || '无'}</div>`;
  } else if (h.role === 'seer') {
    const checks = (h.checks || []).map((ck) =>
      `<div>第${ck.round}晚 查验 ${ck.target}号 ${escapeHtml(ck.name)} → <span class="${ck.wolf ? 'chk-wolf' : 'chk-good'}">${ck.wolf ? '狼人' : '好人'}</span></div>`).join('');
    priv = `<div class="me-private"><b>查验记录</b>${checks || '<div>还没有查验过任何人</div>'}</div>`;
  } else if (h.role === 'witch' && h.potions) {
    priv = `<div class="me-private"><b>药水</b>：解药 ${h.potions.antidote ? '✓ 可用' : '✗ 已用'} · 毒药 ${h.potions.poison ? '✓ 可用' : '✗ 已用'}</div>`;
  } else if (h.role === 'guard') {
    const g = h.guard || { last: null, history: [] };
    const lastTxt = g.last ? `${g.last}号 ${escapeHtml(seatName(g.last))}` : '无（空守）';
    const hist = (g.history || []).map((x) =>
      `<div>第${x.round}晚 ${x.target ? `守护 ${x.target}号 ${escapeHtml(x.name || '')}` : '空守'}</div>`).join('');
    priv = `<div class="me-private"><b>上一晚守护</b>：${lastTxt}（不能连续两晚守同一人）${hist}</div>`;
  } else if (h.role === 'idiot') {
    priv = h.idiot_revealed
      ? '<div class="me-private"><b>白痴</b>：已翻牌，留在场上但失去投票权</div>'
      : '<div class="me-private"><b>白痴</b>：被投票放逐时可翻牌免死（仅一次），之后失去投票权</div>';
  }
  const card = $('#me-card');
  card.innerHTML = `
    <button type="button" class="me-sum" id="me-toggle" aria-expanded="${meOpen ? 'true' : 'false'}">
      <img class="me-avatar" src="${asset(`assets/thumbs/${h.char}.jpg`)}" alt="">
      <span class="me-who">
        <span class="me-name">${escapeHtml(h.name)}${h.alive ? '' : ' · 出局'}</span>
        <span class="me-seat">${h.seat}号 · 你 · ${escapeHtml(c.job || '')}</span>
        <span class="role-badge ${campClass(h.role)}">${escapeHtml(h.role_name)}</span>
        ${h.sheriff ? '<span class="role-badge sheriff-badge">👮 警长</span>' : ''}
      </span>
      <span class="me-chev">▾</span>
    </button>
    <div class="me-body">
      <div class="me-desc">${escapeHtml(h.role_short || h.role_desc || '')}</div>
      ${priv}
    </div>`;
  card.classList.toggle('open', meOpen);
}

// ------------------------------ 发言草稿（仅键盘备用输入时使用） ------------------------------
function draftKey() { return `ww_draft_${sid || ''}`; }

function loadDraft() {
  try { speakDraft = (sid && localStorage.getItem(draftKey())) || ''; } catch (e) { speakDraft = ''; }
}

function persistDraft() {
  try { if (sid) localStorage.setItem(draftKey(), speakDraft || ''); } catch (e) {}
}

// ------------------------------ 语音输入（ASR：录音 → VAD 自动停 → 16k PCM → ../api/asr） ------------------------------
function setMicUI(mode, hint) {
  const btn = $('#btn-mic-big');
  if (btn) {
    btn.classList.toggle('rec', mode === 'rec');
    btn.classList.toggle('busy', mode === 'busy');
    btn.setAttribute('aria-pressed', mode === 'rec' ? 'true' : 'false');
    if (mode !== 'rec') btn.style.removeProperty('--lvl');
  }
  if (hint != null) {
    const h = $('#fd-hint');
    if (h) h.textContent = hint;
  }
}

async function blobToPcm16k(blob) {
  const buf = await blob.arrayBuffer();
  const AC = window.AudioContext || window.webkitAudioContext;
  const dec = new AC();
  let audioBuf;
  try { audioBuf = await dec.decodeAudioData(buf); } finally { try { dec.close(); } catch (e) {} }
  const sr = 16000;
  const n = Math.max(1, Math.round(audioBuf.duration * sr));
  const off = new OfflineAudioContext(1, n, sr);
  const src = off.createBufferSource();
  src.buffer = audioBuf;
  src.connect(off.destination);
  src.start(0);
  const rendered = await off.startRendering();
  const f = rendered.getChannelData(0);
  const i16 = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) {
    const v = Math.max(-1, Math.min(1, f[i]));
    i16[i] = v < 0 ? v * 32768 : v * 32767;
  }
  return i16.buffer;
}

function stopVoice() {
  const cur = vrec;
  if (!cur || cur.stopped) return;
  cur.stopped = true;
  if (cur.raf) { cancelAnimationFrame(cur.raf); cur.raf = 0; }
  try { cur.mr.stop(); } catch (e) { finalizeVoice(cur); }
}

function cancelVoice() {
  const cur = vrec;
  if (!cur) return;
  cur.discard = true;
  stopVoice();
}

async function startVoice({ btn, mode, onText }) {
  if (vrec) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
    toast('当前浏览器不支持录音，请用按钮选择或用键盘输入', true);
    if (mode === 'speak') setComposeOpen(true);
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
  } catch (e) {
    toast('无法打开麦克风：' + (e && e.name ? e.name : e), true);
    if (mode === 'speak') setComposeOpen(true);
    return;
  }
  if (vrec) { try { stream.getTracks().forEach((t) => t.stop()); } catch (e) {} return; }
  let mime = '';
  for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']) {
    if (window.MediaRecorder.isTypeSupported && window.MediaRecorder.isTypeSupported(m)) { mime = m; break; }
  }
  let mr;
  try {
    mr = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
  } catch (e) {
    try { stream.getTracks().forEach((t) => t.stop()); } catch (e2) {}
    toast('录音初始化失败：' + e.message, true);
    return;
  }
  const cur = {
    mr, stream, mime, chunks: [], btn, mode, onText, t0: performance.now(),
    ac: null, raf: 0, spoke: false, lastLoud: 0, stopped: false, discard: false, nospeech: false, floor: 0.006,
  };
  vrec = cur;
  mr.ondataavailable = (e) => { if (e.data && e.data.size) cur.chunks.push(e.data); };
  mr.onstop = () => finalizeVoice(cur);
  mr.start();
  if (mode === 'speak') {
    setMicUI('rec', '正在聆听… 说完会自动停下（再点一下可手动结束）');
  } else if (btn) {
    btn.classList.add('rec');
    btn.textContent = '⏹ 正在听…说指令';
  }
  // VAD：检测到开口后，静音 1.3s 自动停；9s 没开口自动停（避免一直录）
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    cur.ac = new AC();
    const src = cur.ac.createMediaStreamSource(stream);
    const an = cur.ac.createAnalyser();
    an.fftSize = 1024;
    src.connect(an);
    const buf = new Float32Array(an.fftSize);
    const tick = () => {
      if (vrec !== cur || cur.stopped) return;
      an.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      const now = performance.now();
      // 自适应底噪：安静帧缓慢跟踪环境噪声；阈值 = max(0.03, 底噪*2.5+0.006)
      const thr = Math.max(0.03, cur.floor * 2.5 + 0.006);
      const loud = rms > thr;
      if (loud) {
        cur.spoke = true;
        cur.lastLoud = now;
        if (cur.btn && cur.btn.isConnected && mode === 'speak') {
          cur.btn.style.setProperty('--lvl', Math.min(1, rms * 6).toFixed(2));
        }
      } else if (rms < thr * 0.85) {
        cur.floor = cur.floor * 0.96 + rms * 0.04;
      }
      if (cur.spoke && now - cur.lastLoud > 1350) { stopVoice(); return; }
      if (!cur.spoke && now - cur.t0 > 9000) { cur.nospeech = true; stopVoice(); return; }
      if (now - cur.t0 > 60000) { stopVoice(); return; }
      cur.raf = requestAnimationFrame(tick);
    };
    cur.raf = requestAnimationFrame(tick);
  } catch (e) { /* VAD 不可用：手动再点一下停止 */ }
}

// ASR 术语校准提示：把后端返回的 fixes（[{from,to}]）拼成「饮水→银水、冤家→预言家」
function asrFixText(fixes, n = 3) {
  if (!Array.isArray(fixes) || !fixes.length) return '';
  const parts = fixes.slice(0, n).map((f) => `${String(f.from || '').trim()}→${String(f.to || '').trim()}`);
  const more = fixes.length > n ? ` 等 ${fixes.length} 处` : '';
  return parts.join('、') + more;
}

async function finalizeVoice(cur) {
  if (vrec === cur) vrec = null;
  if (cur.raf) { cancelAnimationFrame(cur.raf); cur.raf = 0; }
  try { cur.stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
  try { cur.ac && cur.ac.close(); } catch (e) {}
  const wasSpeak = cur.mode === 'speak';
  const dur = (performance.now() - cur.t0) / 1000;
  const resetBtn = () => {
    if (wasSpeak) {
      if (cur.btn && cur.btn.isConnected) cur.btn.style.removeProperty('--lvl');
    } else if (cur.btn && cur.btn.isConnected) {
      cur.btn.classList.remove('rec');
      cur.btn.textContent = '🎤 说出指令';
      cur.btn.disabled = false;
    }
  };
  if (cur.discard) { resetBtn(); if (wasSpeak && speakNeed) setMicUI('idle', speakHintIdle); return; }
  if (cur.nospeech) {
    resetBtn();
    if (wasSpeak && speakNeed) setMicUI('idle', '没有听到声音，再点麦克风说一次');
    toast('没有听到声音，请再试一次', true);
    return;
  }
  if (wasSpeak) { speakBusy = true; setMicUI('busy', '正在识别你的语音…'); }
  else if (cur.btn && cur.btn.isConnected) { cur.btn.disabled = true; cur.btn.textContent = '识别中…'; }
  try {
    if (dur < 0.4) throw new Error('录音太短');
    const blob = new Blob(cur.chunks, { type: cur.mime || 'audio/webm' });
    const pcm = await blobToPcm16k(blob);
    if (!pcm || pcm.byteLength < 6400) throw new Error('录音太短');
    const resp = await fetch(`${API}/asr${sid ? `?sid=${encodeURIComponent(sid)}` : ''}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: pcm,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.error) throw new Error(data.error || '识别失败');
    const text = String(data.text || '').trim();
    if (!text) throw new Error('没有听清');
    const fixTxt = asrFixText(data.fixes);
    if (wasSpeak) speakBusy = false;
    resetBtn();
    if (wasSpeak) face.attention?.nudge();   // 听到你的话了：轻点一下头回应
    if (wasSpeak && speakNeed) {
      setMicUI('idle', fixTxt ? '已按狼人杀术语校准，确认后发送；不满意可以点「重说」'
        : '已识别：确认后发送；不满意可以点「重说」');
    }
    cur.onText(text, data);
  } catch (e) {
    const msg = (e && e.message) ? e.message : String(e);
    if (wasSpeak) {
      speakBusy = false;
      resetBtn();
      if (speakNeed) {
        setMicUI('idle', speakHintIdle);
        toast('语音识别失败：' + msg + '，已切换到键盘输入，可直接打字', true, 3200);
        setComposeOpen(true);
      }
    } else {
      resetBtn();
      toast((msg === '没有听清' || msg === '录音太短') ? '没有听清，请再说一次（例如：投给3号）' : '语音识别失败：' + msg, true);
    }
  }
}

// ------------------------------ 我的发言回合（全屏人脸 + 大麦克风） ------------------------------
function renderSpeakNeed(n) {
  speakNeed = n;
  setView('face');
  const h = state.human;
  const c = meta.characters.find((x) => x.id === h.char) || {};
  hideSpeakDock();
  speakNeed = n;
  clearSpeaking();
  markSpeaking(h.seat);
  face.show(h.char);
  face.maybeHint();
  face.beginTurn();
  setFaceMeta(`${h.name}（你）`, `${h.seat}号 · ${c.job || ''} · 轮到你发言`);
  setFaceCaption('', '');
  const descMap = {
    speech: '结合前面的发言与你的身份，说出你的判断。',
    pk: '用简短有力的话争取其他玩家改票。',
    last_words: '你已出局，可以公布身份、留下判断或关键信息。',
    sheriff: '第1天警长竞选：说明你为什么适合当警长（真预言家请报查验与警徽流；狼人可以悍跳）。',
    sheriff_pk: '警长竞选平票 PK：简短有力地说明为什么该选你当警长。',
  };
  const min = n.min || 10;
  const max = n.max || humanSpeechMax();
  loadDraft();
  const ta = $('#speak-input');
  ta.maxLength = max;
  ta.value = speakDraft || '';
  speakTranscript = '';
  speakBusy = false;
  speakHintIdle = `${descMap[n.kind] || ''} 点击麦克风开始说话（${min}–${max} 字，说完自动停下）`;
  const vf = $('#view-face');
  vf.classList.add('my-turn');
  vf.classList.remove('kb');
  $('#face-caption').hidden = true;
  $('#face-transcript').hidden = true;
  $('#face-compose').hidden = true;
  $('#face-dock').hidden = false;
  setMicUI('idle', speakHintIdle);
  updateComposeUI();
  $('#btn-skip-f').hidden = true;
  $('#dock').innerHTML = '';
  setTableStatus('', false);
  appendLog(`—— ${escapeHtml(n.prompt || '轮到你发言')} ——`, 'l-system');
}

function updateComposeUI() {
  const ta = $('#speak-input');
  if (!ta) return;
  const max = (speakNeed && speakNeed.max) || humanSpeechMax();
  const min = (speakNeed && speakNeed.min) || 10;
  const len = [...ta.value.trim()].length;
  const c = $('#speak-counter');
  if (c) c.textContent = `${len} / ${max}`;
  const btn = $('#btn-compose-send');
  if (btn) btn.disabled = len < min || len > max;
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(116, Math.max(40, ta.scrollHeight))}px`;
}

function onComposeInput() {
  const ta = $('#speak-input');
  if (!ta) return;
  speakDraft = ta.value;
  persistDraft();
  updateComposeUI();
}

function setComposeOpen(open) {
  if (!speakNeed) return;
  const vf = $('#view-face');
  if (open) {
    if (vrec) cancelVoice();
    vf.classList.add('kb');
    $('#face-dock').hidden = true;
    $('#face-transcript').hidden = true;
    $('#face-compose').hidden = false;
    const ta = $('#speak-input');
    if (!ta.value.trim() && speakTranscript) ta.value = speakTranscript;
    updateComposeUI();
    setTimeout(() => { try { ta.focus(); } catch (e) {} }, 40);
  } else {
    vf.classList.remove('kb');
    $('#face-compose').hidden = true;
    $('#face-dock').hidden = false;
    setMicUI('idle', speakHintIdle);
  }
}

function onSpeechText(text, meta) {
  if (!speakNeed) return;
  const max = speakNeed.max || humanSpeechMax();
  const min = speakNeed.min || 10;
  const t = [...String(text || '').trim()].slice(0, max).join('');
  if (!t) return;
  speakTranscript = t;
  $('#transcript-text').textContent = t;
  const fx = $('#transcript-fix');
  if (fx) {
    const note = asrFixText(meta && meta.fixes);
    fx.textContent = note ? `已按狼人杀术语校准：${note}` : '';
    fx.hidden = !note;
  }
  const tr = $('#face-transcript');
  tr.hidden = false;
  const sendBtn = $('#btn-send-speak');
  if (sendBtn) sendBtn.disabled = [...t].length < min;
  if ([...t].length < min) toast(`再多说一点点（至少 ${min} 字），可以点「重说」或打开键盘补充`, true, 2600);
}

function onMicBigClick() {
  if (replayMode) return;
  if (vrec) { stopVoice(); return; }
  if (!speakNeed || speakBusy) return;
  $('#face-transcript').hidden = true;
  speakTranscript = '';
  startVoice({ btn: $('#btn-mic-big'), mode: 'speak', onText: onSpeechText });
}

function onRetrySpeak() {
  if (!speakNeed) return;
  $('#face-transcript').hidden = true;
  speakTranscript = '';
  startVoice({ btn: $('#btn-mic-big'), mode: 'speak', onText: onSpeechText });
}

function onSendSpeak() {
  if (!speakNeed) return;
  const fromCompose = !$('#face-compose').hidden;
  const text = (fromCompose
    ? ($('#speak-input')?.value || '')
    : ($('#transcript-text')?.textContent || speakTranscript)).trim();
  const min = speakNeed.min || 10;
  const max = speakNeed.max || humanSpeechMax();
  const len = [...text].length;
  if (len < min) { toast(`至少 ${min} 个字：可以点「重说」，或打开键盘补充`, true, 2600); return; }
  if (len > max) { toast(`最多 ${max} 个字，请精简一下`, true, 2600); return; }
  submitAction({ text });
}

// ------------------------------ 语音指令（投票 / 刀人 / 查验 / 女巫 / 守卫 / 猎人） ------------------------------
const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function cnToDigits(text) {
  return String(text || '')
    .replace(/幺/g, '1')
    .replace(/[零〇一二两三四五六七八九十]{1,3}(?=\s*号)/g, (m) => {
      let v = 0;
      if (m.includes('十')) {
        const [a, b] = m.split('十');
        v = (a ? (CN_DIGIT[a] ?? 0) : 1) * 10 + (b ? (CN_DIGIT[b] ?? 0) : 0);
      } else {
        for (const ch of m) v = v * 10 + (CN_DIGIT[ch] ?? 0);
      }
      return String(v);
    });
}

function extractSeat(text, candidates) {
  const norm = cnToDigits(text);
  let m = norm.match(/(\d{1,2})\s*号/);
  if (!m) m = norm.match(/(?:投给?|投|票给|给|刀|杀|袭击|干掉|查验|查|毒杀|毒|守护|守|带走|开枪打|开枪|打)\s*(\d{1,2})/);
  if (!m) return 0;
  const n = Number(m[1]);
  if ((candidates || []).includes(n)) return n;
  return -1; // 提到了号码但不在候选范围
}

function startCommandVoice(btn) {
  if (vrec) { stopVoice(); return; }
  if (!need || need.type === 'speak') return;
  startVoice({
    btn, mode: 'cmd',
    onText: (text, meta) => {
      const fixTxt = asrFixText(meta && meta.fixes);
      toast(`🎤 ${text.slice(0, 48)}${text.length > 48 ? '…' : ''}${fixTxt ? `（校准：${fixTxt}）` : ''}`, false, 2000);
      handleVoiceCommand(text);
    },
  });
}

function handleVoiceCommand(text) {
  if (!need || need.type === 'speak') return;
  const raw = String(text || '').trim();
  const norm = cnToDigits(raw);
  const confirm = /(确认|确定|就这样|就这个|是的|没错|提交|发送|ok)/i.test(norm);
  const type = need.type;
  const cands = (need.candidates || []).slice();

  if (type === 'vote' || type === 'sheriff_vote') {
    if (/(弃票|弃权|不投|放弃)/.test(norm)) {
      if (need.allow_abstain) { submitAction({ target: null }); return; }
      toast('本轮不能弃票，请说一个号码', true); return;
    }
    const seat = extractSeat(norm, cands);
    if (seat > 0) {
      ui.pick = seat; ui.skipPicked = false; refreshPickUI();
      toast(`已选择 ${seat}号 ${seatName(seat)} · 说「确认」或点确认按钮`);
      return;
    }
    if (seat < 0) { toast('语音：该号码不在可选范围', true); return; }
  } else if (type === 'wolf_kill' || type === 'seer_check') {
    const seat = extractSeat(norm, cands);
    if (seat > 0) {
      ui.pick = seat; ui.skipPicked = false; refreshPickUI();
      toast(`已选择 ${seat}号 ${seatName(seat)} · 说「确认」或点确认按钮`);
      return;
    }
    if (seat < 0) { toast('语音：该号码不在可选范围', true); return; }
  } else if (type === 'guard') {
    if (/(空守|不守|放弃|不守护)/.test(norm)) {
      ui.pick = null; ui.skipPicked = true; refreshPickUI();
      toast('已选择：空守 · 说「确认」或点确认按钮'); return;
    }
    const seat = extractSeat(norm, cands);
    if (seat > 0) {
      ui.pick = seat; ui.skipPicked = false; refreshPickUI();
      toast(`已选择守护 ${seat}号 ${seatName(seat)} · 说「确认」或点确认按钮`); return;
    }
    if (seat < 0) { toast('语音：该号码不在可选范围', true); return; }
  } else if (type === 'hunter_shoot') {
    if (/(不开枪|不带走|放弃|不杀)/.test(norm)) {
      ui.pick = null; ui.skipPicked = true; refreshPickUI();
      toast('已选择：不开枪 · 说「确认」或点确认按钮'); return;
    }
    const seat = extractSeat(norm, cands);
    if (seat > 0) {
      ui.pick = seat; ui.skipPicked = false; refreshPickUI();
      toast(`已选择带走 ${seat}号 ${seatName(seat)} · 说「确认」或点确认按钮`); return;
    }
    if (seat < 0) { toast('语音：该号码不在可选范围', true); return; }
  } else if (type === 'sheriff_signup') {
    if (/(不上警|不上|不选|不参|不竞选|放弃)/.test(norm)) { submitAction({ run: false }); return; }
    if (/(上警|竞选|参选|我要|要上)/.test(norm)) { submitAction({ run: true }); return; }
  } else if (type === 'sheriff_withdraw') {
    if (/(不退|坚持|继续|留下)/.test(norm)) { submitAction({ withdraw: false }); return; }
    if (/(退水|退出|退)/.test(norm)) { submitAction({ withdraw: true }); return; }
  } else if (type === 'sheriff_order') {
    if (/左/.test(norm)) { submitAction({ dir: 'left' }); return; }
    if (/右/.test(norm)) { submitAction({ dir: 'right' }); return; }
  } else if (type === 'sheriff_transfer') {
    if (/(撕|毁|不要了)/.test(norm)) {
      ui.pick = null; ui.skipPicked = true; refreshPickUI();
      toast('已选择：撕毁警徽 · 说「确认」或点确认按钮'); return;
    }
    const seat = extractSeat(norm, cands);
    if (seat > 0) {
      ui.pick = seat; ui.skipPicked = false; refreshPickUI();
      toast(`已选择移交给 ${seat}号 ${seatName(seat)} · 说「确认」或点确认按钮`); return;
    }
    if (seat < 0) { toast('语音：该号码不在可选范围', true); return; }
  } else if (type === 'witch') {
    const canSave = !!need.can_save;
    const canPoison = !!need.can_poison;
    if (/(不用药|不用|不救|不毒|放弃)/.test(norm)) {
      ui.witchMode = 'none'; ui.witchPoison = null; renderWitchNeed(need);
      toast('已选择：不用药 · 说「确认」或点确认按钮'); return;
    }
    if (/毒/.test(norm)) {
      if (!canPoison) { toast('毒药已用完，不可用', true); return; }
      const seat = extractSeat(norm, cands);
      if (seat > 0) {
        ui.witchMode = 'poison'; ui.witchPoison = seat; renderWitchNeed(need);
        toast(`已选择：毒杀 ${seat}号 ${seatName(seat)} · 说「确认」或点确认按钮`); return;
      }
      if (seat < 0) { toast('语音：该号码不在可选范围', true); return; }
      ui.witchMode = 'poison'; ui.witchPoison = null; renderWitchNeed(need);
      toast('已选择：使用毒药 · 再说「毒X号」或点选目标'); return;
    }
    if (/(解药|救人|救)/.test(norm)) {
      if (!canSave) { toast('解药已用完或今晚不可用', true); return; }
      ui.witchMode = 'save'; ui.witchPoison = null; renderWitchNeed(need);
      toast('已选择：使用解药救人 · 说「确认」或点确认按钮'); return;
    }
  }

  if (confirm) {
    if (!confirmReady()) { toast('还没有选择目标，请先说号码（例如：投给3号）', true); return; }
    onDockConfirm();
    return;
  }
  toast('没听清指令：可以说「投给3号」「弃票」「确认」', true, 2800);
}

// ------------------------------ Dock：空闲 / 人类操作 ------------------------------
function clearDockWait() {
  if (dockWaitTimer) { clearInterval(dockWaitTimer); dockWaitTimer = 0; }
}

function setTableStatus(text, spinner) {
  const el = $('#tc-status');
  if (!el) return;
  if (!text) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  el.innerHTML = `${spinner ? '<span class="spinner"></span>' : ''}<span>${escapeHtml(text)}</span>`;
}

function setDockIdle(text) {
  clearDockWait();
  if (vrec) cancelVoice();
  ui = { type: null, candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };
  clearSeatHighlights();
  $('#dock').innerHTML = `<div class="dock-idle"><span>${escapeHtml(text)}</span></div>`;
  setTableStatus(text, false);
}

// withElapsed=true 时显示“已等待 N 秒…”
function setDockBusy(text, showSkip, withElapsed = false) {
  clearDockWait();
  if (vrec) cancelVoice();
  $('#dock').innerHTML = `<div class="dock-idle">
    <span class="spinner"></span>
    <span>${escapeHtml(text)}</span>
    <span class="dock-elapsed" id="dock-elapsed"></span>
    ${showSkip ? '<button type="button" class="skip-btn" data-skip="1">跳过本句 ⏭</button>' : ''}
  </div>`;
  if (withElapsed) {
    const t0 = Date.now();
    dockWaitTimer = setInterval(() => {
      const el = $('#dock-elapsed');
      if (!el) return;
      const s = Math.floor((Date.now() - t0) / 1000);
      el.textContent = s >= 2 ? `已等待 ${s} 秒…` : '';
    }, 500);
  }
  setTableStatus(text, true);
}

function clearSeatHighlights() {
  $$('.seat').forEach((el) => el.classList.remove('is-selectable', 'is-picked'));
}

function markSelectable(cands) {
  ui.candidates = cands || [];
  $$('.seat').forEach((el) => {
    const s = Number(el.dataset.seat);
    el.classList.toggle('is-selectable', ui.candidates.includes(s));
    el.classList.remove('is-picked');
  });
}

function seatCandHtml(cands, opts = {}) {
  const checked = opts.checked || [];
  const tags = opts.tags || {};
  return (cands || []).map((s) => {
    const p = state.seats.find((x) => x.seat === s);
    const isChecked = checked.includes(s);
    return `<button type="button" class="cand-btn ${isChecked ? 'checked' : ''}" data-cand="${s}">
      ${p ? `<img src="${asset(`assets/thumbs/${p.char}.jpg`)}" alt="" loading="lazy">` : ''}
      <span class="cand-seat">${s}</span>
      <span class="cand-name">${escapeHtml(p ? p.name : '')}</span>
      ${isChecked ? '<span class="cand-tag">已查</span>' : (tags[s] ? `<span class="cand-tag">${escapeHtml(tags[s])}</span>` : '')}
    </button>`;
  }).join('');
}

function confirmReady() {
  if (ui.type === 'vote' || ui.type === 'wolf_kill' || ui.type === 'seer_check' || ui.type === 'sheriff_vote') return ui.pick != null;
  if (ui.type === 'hunter_shoot' || ui.type === 'guard' || ui.type === 'sheriff_transfer') return ui.pick != null || ui.skipPicked;
  if (ui.type === 'witch') {
    if (ui.witchMode === 'save') return true;
    if (ui.witchMode === 'poison') return ui.witchPoison != null;
    return true;
  }
  return false;
}

function refreshPickUI() {
  const isWitchPoison = ui.type === 'witch' && ui.witchMode === 'poison';
  $$('.seat').forEach((el) => {
    const s = Number(el.dataset.seat);
    const picked = isWitchPoison ? s === ui.witchPoison : s === ui.pick;
    el.classList.toggle('is-picked', picked);
  });
  $$('.cand-btn').forEach((el) => {
    const s = Number(el.dataset.cand);
    const picked = isWitchPoison ? s === ui.witchPoison : s === ui.pick;
    el.classList.toggle('picked', picked);
  });
  const label = $('#pick-label');
  if (label) {
    const s = isWitchPoison ? ui.witchPoison : ui.pick;
    label.textContent = s ? `${s}号 ${seatName(s)}` : '未选择';
  }
  const btn = $('#need-confirm');
  if (btn) btn.disabled = !confirmReady();
  const noneBtn = $('[data-act="hunter-none"]');
  if (noneBtn) noneBtn.classList.toggle('picked', !!ui.skipPicked);
  const guardNone = $('[data-act="guard-none"]');
  if (guardNone) guardNone.classList.toggle('picked', !!ui.skipPicked);
  const tearBtn = $('[data-act="sheriff-tear"]');
  if (tearBtn) tearBtn.classList.toggle('picked', !!ui.skipPicked);
}

function pickCandidate(seat) {
  if (!ui.type) return;
  if (ui.type === 'witch') {
    if (ui.witchMode !== 'poison') return;
    ui.witchPoison = seat;
  } else {
    ui.pick = seat;
    ui.skipPicked = false;
  }
  refreshPickUI();
}

function onSeatClick(seat) {
  if (replayMode) return;
  if (!ui.type) return;
  if (ui.type === 'witch') {
    if (ui.witchMode === 'poison' && ui.candidates.includes(seat)) pickCandidate(seat);
    return;
  }
  if (ui.candidates.includes(seat)) pickCandidate(seat);
}

function renderNeed(n) {
  clearDockWait();
  clearSeatHighlights();
  setTableStatus('', false);
  if (vrec) cancelVoice();
  ui = { type: n.type, candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };
  if (n.type === 'speak') return renderSpeakNeed(n);
  // 非发言回合：回到牌桌视图，显示环形座位与其他元素
  setView('table');
  hideSpeakDock();
  $('#narrator').hidden = true;
  if (n.type === 'vote') renderVoteNeed(n);
  else if (n.type === 'sheriff_vote') renderSheriffVoteNeed(n);
  else if (n.type === 'sheriff_signup') renderSheriffSignupNeed(n);
  else if (n.type === 'sheriff_withdraw') renderSheriffWithdrawNeed(n);
  else if (n.type === 'sheriff_order') renderSheriffOrderNeed(n);
  else if (n.type === 'sheriff_transfer') renderSheriffTransferNeed(n);
  else if (n.type === 'wolf_kill') renderWolfNeed(n);
  else if (n.type === 'seer_check') renderSeerNeed(n);
  else if (n.type === 'witch') renderWitchNeed(n);
  else if (n.type === 'hunter_shoot') renderHunterNeed(n);
  else if (n.type === 'guard') renderGuardNeed(n);
  else $('#dock').innerHTML = '';
}

function renderVoteNeed(n) {
  const desc = n.pk
    ? '平票 PK：从并列玩家中选出一人放逐（不可弃票）。'
    : '选出你要放逐的玩家；也可以弃票。';
  const tip = `也可以点 🎤 说「投给3号」${n.allow_abstain ? '或「弃票」' : ''}`;
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <div class="need-title">${escapeHtml(n.prompt || '投票放逐')}</div>
      <div class="need-desc">${desc} <span class="voice-tip">${tip}</span></div>
    </div>
    <div class="cand-grid">${seatCandHtml(n.candidates)}</div>
    <div class="dock-actions">
      <div class="dock-hint">已选择：<b id="pick-label">未选择</b></div>
      <div class="dock-btns">
        <button type="button" class="voice-cmd" id="btn-voice-cmd">🎤 说出指令</button>
        ${n.allow_abstain ? '<button type="button" class="opt-btn" data-act="abstain">弃票</button>' : ''}
        <button type="button" class="primary-btn" id="need-confirm" disabled>确认投票</button>
      </div>
    </div>
  </div>`;
  markSelectable(n.candidates);
}

// ------------------------------ 警长竞选（上警）-----------------------------
function renderSheriffSignupNeed(n) {
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <div class="need-title">${escapeHtml(n.prompt || '是否上警竞选警长？')}</div>
      <div class="need-desc">警长放逐投票 1.5 票，并决定每天的发言顺序；出局时可移交警徽或撕毁警徽。<span class="voice-tip">也可以点 🎤 说「上警」或「不上警」</span></div>
    </div>
    <div class="dock-actions">
      <div class="dock-hint">${escapeHtml(n.desc || '')}</div>
      <div class="dock-btns">
        <button type="button" class="voice-cmd" id="btn-voice-cmd">🎤 说出指令</button>
        <button type="button" class="opt-btn" data-act="sheriff-no">不上警（留在警下投票）</button>
        <button type="button" class="primary-btn" data-act="sheriff-yes">上警竞选</button>
      </div>
    </div>
  </div>`;
  clearSeatHighlights();
}

function renderSheriffWithdrawNeed(n) {
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <div class="need-title">${escapeHtml(n.prompt || '是否退水（退出警长竞选）？')}</div>
      <div class="need-desc">${escapeHtml(n.desc || '退水后不再参与警长竞选，也不参与警长投票。')} <span class="voice-tip">也可以点 🎤 说「退水」或「坚持」</span></div>
    </div>
    <div class="dock-actions">
      <div class="dock-hint">警上发言已经结束：</div>
      <div class="dock-btns">
        <button type="button" class="voice-cmd" id="btn-voice-cmd">🎤 说出指令</button>
        <button type="button" class="opt-btn" data-act="sheriff-withdraw">退水</button>
        <button type="button" class="primary-btn" data-act="sheriff-stay">坚持竞选</button>
      </div>
    </div>
  </div>`;
  clearSeatHighlights();
}

function renderSheriffVoteNeed(n) {
  const desc = n.pk
    ? '警长 PK 投票：平票候选人二选一（不可弃票）。'
    : '把警徽投给你认为适合当警长的人（可弃票）；警长放逐投票计 1.5 票。';
  const tip = `也可以点 🎤 说「投给3号」${n.allow_abstain ? '或「弃票」' : ''}`;
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <div class="need-title">${escapeHtml(n.prompt || '投票选出警长')}</div>
      <div class="need-desc">${desc} <span class="voice-tip">${tip}</span></div>
    </div>
    <div class="cand-grid">${seatCandHtml(n.candidates)}</div>
    <div class="dock-actions">
      <div class="dock-hint">已选择：<b id="pick-label">未选择</b></div>
      <div class="dock-btns">
        <button type="button" class="voice-cmd" id="btn-voice-cmd">🎤 说出指令</button>
        ${n.allow_abstain ? '<button type="button" class="opt-btn" data-act="abstain">弃票</button>' : ''}
        <button type="button" class="primary-btn" id="need-confirm" disabled>确认投票</button>
      </div>
    </div>
  </div>`;
  markSelectable(n.candidates);
}

function renderSheriffOrderNeed(n) {
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <div class="need-title">${escapeHtml(n.prompt || '你是警长：今天从警左还是警右开始发言？')}</div>
      <div class="need-desc">${escapeHtml(n.desc || '')} <span class="voice-tip">也可以点 🎤 说「警左」或「警右」</span></div>
    </div>
    <div class="dock-actions">
      <div class="dock-hint">你是 ${n.seat || ''}号 警长：由你决定今天的发言顺序，你最后发言。</div>
      <div class="dock-btns">
        <button type="button" class="voice-cmd" id="btn-voice-cmd">🎤 说出指令</button>
        <button type="button" class="opt-btn" data-act="sheriff-left">警左（下一位开始）</button>
        <button type="button" class="primary-btn" data-act="sheriff-right">警右（上一位开始）</button>
      </div>
    </div>
  </div>`;
  clearSeatHighlights();
}

function renderSheriffTransferNeed(n) {
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <div class="need-title">${escapeHtml(n.prompt || '你是警长，已经出局：把警徽移交给谁，还是撕毁？')}</div>
      <div class="need-desc">${escapeHtml(n.desc || '')} <span class="voice-tip">也可以点 🎤 说「移交给3号」或「撕毁」</span></div>
    </div>
    <div class="cand-grid">${seatCandHtml(n.candidates)}</div>
    <div class="dock-actions">
      <div class="dock-hint">已选择：<b id="pick-label">未选择</b>（选「撕毁警徽」则本局不再有警长）</div>
      <div class="dock-btns">
        <button type="button" class="voice-cmd" id="btn-voice-cmd">🎤 说出指令</button>
        <button type="button" class="opt-btn" data-act="sheriff-tear">撕毁警徽</button>
        <button type="button" class="primary-btn" id="need-confirm" disabled>确认移交</button>
      </div>
    </div>
  </div>`;
  markSelectable(n.candidates);
  refreshPickUI();
}

function renderWolfNeed(n) {
  const isNominate = n.step === 'nominate';
  const sug = n.suggestions || {};
  const votes = Object.entries(sug);
  const mates = n.mates || [];
  const bits = [];
  const tags = {};
  if (isNominate) {
    if (mates.length) bits.push('狼队友：' + mates.map((m) => `${m}号 ${seatName(m)}`).join('、'));
    bits.push('先选出你想刀的人，队友随后发表意见');
    if (n.self_kill_allowed) bits.push('可以刀狼队友或自己（自刀）');
    for (const m of mates) tags[m] = tags[m] ? `${tags[m]}·队友` : '队友';
    if (n.self_kill_allowed) tags[n.seat] = tags[n.seat] ? `${tags[n.seat]}·你自己` : '你自己';
  } else {
    if (n.nominee != null) bits.push(`你指刀：${n.nominee}号 ${seatName(n.nominee)}`);
    if (mates.length) bits.push('狼队友：' + mates.map((m) => `${m}号 ${seatName(m)}`).join('、'));
    if (votes.length) bits.push('队友建议：' + votes.map(([seat, target]) => `${seat}号 → ${target}号`).join('，'));
    if (n.self_kill_allowed) bits.push('可以袭击狼队友或自己（自刀）');
    for (const [seat, target] of votes) {
      tags[target] = tags[target] ? `${tags[target]}·${seat}号` : `${seat}号建议`;
    }
    if (n.nominee != null) tags[n.nominee] = tags[n.nominee] ? `${tags[n.nominee]}·你指刀` : '你指刀';
    for (const m of mates) tags[m] = tags[m] ? `${tags[m]}·自刀` : '自刀';
  }
  const sugText = bits.length ? bits.join('；') : (isNominate ? '先选出你想刀的人，队友随后发表意见。' : '选择今晚要袭击的玩家。');
  const hint = isNominate
    ? '已选择：<b id="pick-label">未选择</b>（先指刀，队友随后发表意见）'
    : (n.nominee != null
        ? '已选择：<b id="pick-label">未选择</b>（默认按你的指刀，也可改选；你的决定为狼队最终决定）'
        : '已选择：<b id="pick-label">未选择</b>（你的决定为狼队最终决定）');
  const btnText = isNominate ? '指刀 · 提交给队友' : '确认袭击';
  const voiceTip = isNominate ? '也可以点 🎤 说「刀3号」先指刀' : '也可以点 🎤 说「刀3号」';
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <div class="need-title">${escapeHtml(n.prompt || (isNominate ? '狼人请先指刀' : '狼人请睁眼'))}</div>
      <div class="need-desc">${escapeHtml(sugText)} <span class="voice-tip">${voiceTip}</span></div>
    </div>
    <div class="cand-grid">${seatCandHtml(n.candidates, { tags })}</div>
    <div class="dock-actions">
      <div class="dock-hint">${hint}</div>
      <div class="dock-btns">
        <button type="button" class="voice-cmd" id="btn-voice-cmd">🎤 说出指令</button>
        <button type="button" class="primary-btn" id="need-confirm" disabled>${btnText}</button>
      </div>
    </div>
  </div>`;
  markSelectable(n.candidates);
  if (!isNominate && n.nominee != null && n.candidates.includes(n.nominee)) ui.pick = n.nominee;
  refreshPickUI();
}

function renderGuardNeed(n) {
  const lastTxt = n.last
    ? `上一晚你守护了 ${n.last}号 ${escapeHtml(seatName(n.last))}（今晚不能连守同一人）`
    : '上一晚没有守护任何人（可以自守，也可以空守）。';
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <div class="need-title">${escapeHtml(n.prompt || '守卫请睁眼')}</div>
      <div class="need-desc">${lastTxt} <span class="voice-tip">也可以点 🎤 说「守2号」或「空守」</span></div>
    </div>
    <div class="cand-grid">${seatCandHtml(n.candidates)}</div>
    <div class="dock-actions">
      <div class="dock-hint">已选择：<b id="pick-label">未选择</b>（同守同救：被守卫守住的人又被女巫救活，则仍然出局）</div>
      <div class="dock-btns">
        <button type="button" class="voice-cmd" id="btn-voice-cmd">🎤 说出指令</button>
        <button type="button" class="opt-btn" data-act="guard-none">空守</button>
        <button type="button" class="primary-btn" id="need-confirm" disabled>确认守护</button>
      </div>
    </div>
  </div>`;
  markSelectable(n.candidates);
  refreshPickUI();
}

function renderSeerNeed(n) {
  const checked = n.checked || [];
  const checkedText = checked.length ? `已查验过：${checked.join('、')}号` : '还没有查验记录';
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <div class="need-title">${escapeHtml(n.prompt || '预言家请睁眼')}</div>
      <div class="need-desc">选择一名玩家查验身份（${checkedText}）。 <span class="voice-tip">也可以点 🎤 说「查验5号」</span></div>
    </div>
    <div class="cand-grid">${seatCandHtml(n.candidates, { checked })}</div>
    <div class="dock-actions">
      <div class="dock-hint">已选择：<b id="pick-label">未选择</b></div>
      <div class="dock-btns">
        <button type="button" class="voice-cmd" id="btn-voice-cmd">🎤 说出指令</button>
        <button type="button" class="primary-btn" id="need-confirm" disabled>查验</button>
      </div>
    </div>
  </div>`;
  markSelectable(n.candidates);
}

function renderWitchNeed(n) {
  let victimText;
  if (n.victim != null) {
    victimText = `今晚被狼人袭击的是 <b>${n.victim}号 ${escapeHtml(seatName(n.victim))}</b>。`;
  } else if (n.knows_victim) {
    victimText = '今晚无人被袭击。';
  } else {
    victimText = '解药已用，今晚看不到刀口。';
  }
  const canSave = !!n.can_save;
  const canPoison = !!n.can_poison;
  const mode = ui.witchMode;
  const poisonPanel = (mode === 'poison' && canPoison)
    ? `<div class="cand-grid">${seatCandHtml(n.candidates)}</div>`
    : '';
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <div class="need-title">${escapeHtml(n.prompt || '女巫请睁眼')}</div>
      <div class="need-desc">${victimText} 每晚最多用一瓶药，仅首夜可自救。 <span class="voice-tip">也可以点 🎤 说「救人」「毒3号」或「不用药」</span></div>
    </div>
    <div class="dock-options">
      <span class="opt-label">选择：</span>
      <button type="button" class="opt-btn ${mode === 'save' ? 'picked' : ''}" data-act="witch-save" ${canSave ? '' : 'disabled'}>使用解药救人</button>
      <button type="button" class="opt-btn ${mode === 'poison' ? 'picked' : ''}" data-act="witch-poison" ${canPoison ? '' : 'disabled'}>使用毒药</button>
      <button type="button" class="opt-btn ${mode === 'none' ? 'picked' : ''}" data-act="witch-none">不用药</button>
    </div>
    ${poisonPanel}
    <div class="dock-actions">
      <div class="dock-hint">${mode === 'save' ? '将使用解药。' : mode === 'poison' ? '毒杀目标：<b id="pick-label">未选择</b>' : '本夜不使用药水。'}</div>
      <div class="dock-btns">
        <button type="button" class="voice-cmd" id="btn-voice-cmd">🎤 说出指令</button>
        <button type="button" class="primary-btn" id="need-confirm" ${confirmReady() ? '' : 'disabled'}>确认</button>
      </div>
    </div>
  </div>`;
  if (mode === 'poison' && canPoison) markSelectable(n.candidates);
  else clearSeatHighlights();
  refreshPickUI();
}

function renderHunterNeed(n) {
  const rname = n.role_name || '猎人';
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <div class="need-title">${escapeHtml(n.prompt || `是否发动${rname}技能？`)}</div>
      <div class="need-desc">${rname === '狼王' ? '你是狼王：被放逐或被猎人带走时可以开枪带走一名存活玩家（被毒杀时不能开枪）。' : '选择一名存活玩家带走，或选择不开枪（被毒杀时不能开枪）；可附一句开枪宣言。'} <span class="voice-tip">也可以点 🎤 说「带走3号」或「不开枪」</span></div>
    </div>
    <div class="cand-grid">${seatCandHtml(n.candidates)}</div>
    <div class="dock-options">
      <button type="button" class="opt-btn" data-act="hunter-none">不开枪</button>
      <input class="dock-input" id="hunter-words" maxlength="60" placeholder="开枪宣言（可选，60 字以内）">
    </div>
    <div class="dock-actions">
      <div class="dock-hint">已选择：<b id="pick-label">未选择</b></div>
      <div class="dock-btns">
        <button type="button" class="voice-cmd" id="btn-voice-cmd">🎤 说出指令</button>
        <button type="button" class="primary-btn" id="need-confirm" disabled>确认</button>
      </div>
    </div>
  </div>`;
  markSelectable(n.candidates);
}

function onDockClick(e) {
  const cand = e.target.closest('[data-cand]');
  if (cand) { pickCandidate(Number(cand.dataset.cand)); return; }
  const skip = e.target.closest('[data-skip]');
  if (skip) { skipCurrent(); return; }
  const act = e.target.closest('[data-act]');
  if (!act) return;
  const action = act.dataset.act;
  if (action === 'abstain') {
    submitAction({ target: null });
  } else if (action === 'hunter-none' || action === 'guard-none') {
    ui.pick = null;
    ui.skipPicked = !ui.skipPicked;
    refreshPickUI();
  } else if (action === 'witch-save') {
    ui.witchMode = ui.witchMode === 'save' ? 'none' : 'save';
    ui.witchPoison = null;
    renderWitchNeed(need);
  } else if (action === 'witch-poison') {
    ui.witchMode = ui.witchMode === 'poison' ? 'none' : 'poison';
    ui.witchPoison = null;
    renderWitchNeed(need);
  } else if (action === 'witch-none') {
    ui.witchMode = 'none';
    ui.witchPoison = null;
    renderWitchNeed(need);
  } else if (action === 'sheriff-yes') {
    submitAction({ run: true });
  } else if (action === 'sheriff-no') {
    submitAction({ run: false });
  } else if (action === 'sheriff-withdraw') {
    submitAction({ withdraw: true });
  } else if (action === 'sheriff-stay') {
    submitAction({ withdraw: false });
  } else if (action === 'sheriff-left') {
    submitAction({ dir: 'left' });
  } else if (action === 'sheriff-right') {
    submitAction({ dir: 'right' });
  } else if (action === 'sheriff-tear') {
    ui.pick = null;
    ui.skipPicked = !ui.skipPicked;
    refreshPickUI();
  }
}

function onDockConfirm() {
  if (!need) return;
  const type = need.type;
  if (type === 'vote') {
    if (ui.pick == null) return;
    submitAction({ target: ui.pick });
  } else if (type === 'wolf_kill') {
    if (ui.pick == null) return;
    submitAction({ target: ui.pick });
  } else if (type === 'seer_check') {
    if (ui.pick == null) return;
    submitAction({ target: ui.pick });
  } else if (type === 'hunter_shoot') {
    if (!confirmReady()) return;
    const words = ($('#hunter-words')?.value || '').trim();
    submitAction({ target: ui.skipPicked ? null : ui.pick, words });
  } else if (type === 'guard') {
    if (!confirmReady()) return;
    submitAction({ target: ui.skipPicked ? null : ui.pick });
  } else if (type === 'witch') {
    const mode = ui.witchMode;
    if (mode === 'save') submitAction({ save: true, poison: null });
    else if (mode === 'poison') {
      if (ui.witchPoison == null) return;
      submitAction({ save: false, poison: ui.witchPoison });
    } else submitAction({ save: false, poison: null });
  } else if (type === 'sheriff_vote') {
    if (ui.pick == null) return;
    submitAction({ target: ui.pick });
  } else if (type === 'sheriff_transfer') {
    if (!confirmReady()) return;
    submitAction({ target: ui.skipPicked ? null : ui.pick });
  }
}

async function submitAction(payload) {
  if (replayMode || !sid || !state || submitting) return;
  submitting = true;
  clearSeatHighlights();
  cancelVoice();
  const isText = !!(payload && typeof payload.text === 'string');
  ui = { type: null, candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };
  if (isText) hideSpeakDock();
  setDockBusy(isText ? '正在发送你的发言…' : '正在处理你的行动…', false, true);
  try {
    const res = await api('POST', `${API}/game/${sid}/action`, { ...payload, version: state.version });
    if (!res.ok || res.data.error) {
      toast(res.data.error || '操作失败', true);
      if (res.data && res.data.state) {
        applyResponse(res.data);
      } else {
        const s = await api('GET', `${API}/game/${sid}/state`);
        if (s.ok && s.data && s.data.state && !s.data.error) applyResponse(s.data);
        else if (need) renderNeed(need);
        else afterQueueDrain();
      }
      return;
    }
    if (isText) { speakDraft = ''; speakTranscript = ''; persistDraft(); }
    applyResponse(res.data);
  } finally {
    submitting = false;
  }
}

// ------------------------------ 狼人自爆 ------------------------------
async function explodeNow() {
  if (replayMode || !sid || !state || !state.can_explode || exploding || submitting) return;
  const ok = window.confirm('确认自爆？\n\n你将亮明【狼人】身份立即出局，当天剩余发言与投票全部终止，直接进入黑夜。');
  if (!ok) return;
  exploding = true;
  submitting = true;
  cancelVoice();
  hideSpeakDock();
  playEpoch += 1;
  queue = [];
  afterQueue = null;
  moreSlice = false;
  serverBusy = false;
  stopPolling();
  skipCurrent();
  clearSeatHighlights();
  setView('table');
  ui = { type: null, candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };
  setDockBusy('💥 正在自爆…', false, true);
  const btns = ['#btn-explode', '#btn-explode-f'].map((s) => $(s)).filter(Boolean);
  btns.forEach((b) => { b.disabled = true; });
  try {
    const res = await api('POST', `${API}/game/${sid}/explode`, {});
    exploding = false;
    submitting = false;
    btns.forEach((b) => { b.disabled = false; });
    if (!res.ok || res.data.error) {
      toast(res.data.error || '自爆失败', true);
      let d = res.data && res.data.state ? res.data : null;
      if (!d) {
        const s = await api('GET', `${API}/game/${sid}/state?since=${lastEvId}`);
        if (s.ok && s.data && s.data.state && !s.data.error) d = { ...s.data, more: true };
      }
      if (d) applyResponse(d);
      else if (need) renderNeed(need);
      else afterQueueDrain();
      return;
    }
    applyResponse(res.data);
  } catch (e) {
    exploding = false;
    submitting = false;
    btns.forEach((b) => { b.disabled = false; });
    toast('自爆失败，请重试', true);
  }
}

// ------------------------------ 结算 ------------------------------
function renderReview(review) {
  const el = $('#end-review');
  if (!el) return;
  if (!review || !review.rounds || !review.rounds.length) {
    el.innerHTML = '<div class="log-empty">暂无复盘数据</div>';
    return;
  }
  const html = [];
  if (review.secrets && review.secrets.length) {
    html.push(`<div class="review-secrets">
      <div class="rv-title">🔍 夜晚隐藏信息速览</div>
      ${review.secrets.map((t) => `<div class="rv-secret">${escapeHtml(t)}</div>`).join('')}
    </div>`);
  }
  for (const r of review.rounds) {
    for (const b of r.blocks) {
      html.push(`<div class="rv-block ${b.kind}">
        <div class="rv-block-title">${b.kind === 'night' ? '🌙' : '☀️'} ${escapeHtml(b.title)}</div>
        ${(b.items || []).map((it) => `<div class="rv-item tone-${escapeHtml(it.tone || '')}">
          <span class="rv-icon">${escapeHtml(it.icon || '')}</span>
          <span class="rv-text">${escapeHtml(it.text || '')}</span>
        </div>`).join('')}
      </div>`);
    }
  }
  el.innerHTML = html.join('');
}

function switchEndTab(tab) {
  const cur = tab === 'review' ? 'review' : 'roles';
  $$('.end-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === cur));
  const pr = $('#end-panel-roles');
  const pv = $('#end-panel-review');
  if (pr) pr.hidden = cur !== 'roles';
  if (pv) pv.hidden = cur !== 'review';
}

// ------------------------------ 赛后评选：本局 VIP + 本局背锅侠 ------------------------------
function vipSeatName(seat) {
  const p = state && state.seats ? state.seats.find((x) => x.seat === seat) : null;
  return p ? p.name : '';
}

// 评选结果卡片（type: 'vip' | 'scapegoat'）
function vipResultCard(vip, type) {
  const sg = type === 'scapegoat';
  const total = (vip.votes || []).length || 1;
  const winners = new Set((sg ? vip.scapegoat_winners : vip.winners) || []);
  const bars = ((sg ? vip.scapegoat_tally : vip.tally) || []).map((t) => {
    const win = winners.has(t.seat);
    const pct = Math.max(8, Math.round((t.votes / total) * 100));
    return `<div class="vip-bar${win ? ' is-win' : ''}">
        <span class="vip-bar-name">${win ? (sg ? '🍳 ' : '🏆 ') : ''}${t.seat}号 ${escapeHtml(t.name)}</span>
        <span class="vip-bar-track"><i style="width:${pct}%"></i></span>
        <span class="vip-bar-num">${t.votes} 票</span>
      </div>`;
  }).join('');
  const votes = (vip.votes || []).filter((v) => !sg || v.scapegoat != null);
  const voters = votes.map((v) => {
    const to = sg ? v.scapegoat : v.target;
    const toName = sg ? (v.scapegoat_name || vipSeatName(to)) : (v.target_name || vipSeatName(to));
    const why = sg ? v.scapegoat_reason : v.reason;
    return `<div class="vip-voter${v.human ? ' is-me' : ''}">
        <span class="vip-voter-from">${v.seat}号 ${escapeHtml(v.name)}${v.human ? '（你）' : ''}</span>
        <span class="vip-voter-arrow">→</span>
        <span class="vip-voter-to">${to}号 ${escapeHtml(toName || '')}</span>
        ${why ? `<span class="vip-voter-why">「${escapeHtml(why)}」</span>` : ''}
      </div>`;
  }).join('');
  return `<div class="vip-card done${sg ? ' scapegoat' : ''}">
      <div class="vip-title">${sg ? '🍳 本局背锅侠评选结果' : '🏆 本局 VIP 评选结果'}</div>
      <div class="vip-winner-line">${escapeHtml((sg ? vip.scapegoat_text : vip.text) || '')}</div>
      <div class="vip-bars">${bars}</div>
      <div class="vip-voters-title">全体投票明细（${total} 人）</div>
      <div class="vip-voters">${voters}</div>
    </div>`;
}

function vipProgressHtml(vip) {
  const voted = Math.max(0, Number(vip && vip.voted) || 0);
  const total = Number(vip && vip.total) || (state && state.seats ? state.seats.length : 0);
  return `已有 <b>${voted}</b> 个玩家投票` + (total ? `<span class="vip-progress-total"> / 共 ${total} 人</span>` : '');
}

// 只更新进度文字，不整卡重绘（避免打断玩家正在点选候选人）
function applyVipProgress(vip) {
  const el = $('#vip-progress');
  if (el && vip && vip.status === 'voting') el.innerHTML = vipProgressHtml(vip);
}

// 赛后评选进度轮询：AI 的票在对局结束时就已在后台同时投出，这里轻量轮询 /state 刷新「已有 X 个玩家投票」，
// 全部投完（status=done）后自动切到两张结果卡片。
function stopVipWatch() {
  vipWatching = false;
  if (vipWatchTimer) { clearTimeout(vipWatchTimer); vipWatchTimer = 0; }
}

function ensureVipWatch(delay = 900) {
  if (replayMode || vipWatching) return;
  if (!state || !state.finished || !state.vip || state.vip.status !== 'voting') return;
  vipWatching = true;
  const mySid = sid;
  const tick = async () => {
    vipWatchTimer = 0;
    if (!vipWatching || !sid || sid !== mySid) return;
    const r = await api('GET', `${API}/game/${sid}/state`);
    if (!vipWatching || !sid || sid !== mySid) return;
    if (r.ok && r.data && r.data.state && !r.data.error) {
      state = r.data.state;
      const vip = state.vip;
      if (vip && vip.status === 'done') {
        stopVipWatch();
        vipBusy = false;
        renderVip(vip);
        toast('本局 VIP 与背锅侠评选结果已揭晓');
        return;
      }
      if (vip) {
        applyVipProgress(vip);
        // 另一个标签页已提交 / 刷新后回到结算页：切到等待卡片（只重绘一次）
        if (vip.human_voted && !vipBusy && !$('#vip-waiting')) {
          vipBusy = true;
          renderVip(vip);
        }
      }
    }
    if (vipWatching) vipWatchTimer = setTimeout(tick, 1100);
  };
  vipWatchTimer = setTimeout(tick, delay);
}

function renderVip(vip) {
  const el = $('#end-vip');
  if (!el) return;
  if (!vip) { stopVipWatch(); el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  if (replayMode) {
    stopVipWatch();
    vipPick = null;
    scapegoatPick = null;
    vipBusy = false;
    if (vip.status === 'done') {
      const hasSg = !!(vip.scapegoat_text || (vip.scapegoat_winners || []).length);
      el.innerHTML = `<div class="vip-replay-note">📼 回放只读展示：以下为实时对局保存的赛后评选结果</div>`
        + vipResultCard(vip, 'vip') + (hasSg ? vipResultCard(vip, 'scapegoat') : '');
    } else {
      const voted = Math.max(0, Number(vip.voted) || 0);
      const total = Number(vip.total) || (state && state.seats ? state.seats.length : 0);
      el.innerHTML = `<div class="vip-card vip-waiting">
          <div class="vip-title">🏆 本局 VIP / 🍳 本局背锅侠 评选</div>
          <div class="vip-loading">📼 回放只读：实时对局保存到此时，赛后评选尚未全部完成${total ? `（已有 ${voted} / ${total} 人投票）` : ''}，暂无完整结果。</div>
        </div>`;
    }
    return;
  }
  if (vip.status === 'done') {
    stopVipWatch();
    vipPick = null;
    scapegoatPick = null;
    vipBusy = false;
    const hasSg = !!(vip.scapegoat_text || (vip.scapegoat_winners || []).length);
    el.innerHTML = vipResultCard(vip, 'vip') + (hasSg ? vipResultCard(vip, 'scapegoat') : '');
    return;
  }
  ensureVipWatch();
  if (vipBusy || vip.human_voted) {
    el.innerHTML = `<div class="vip-card vip-waiting"${vip.human_voted ? ' id="vip-waiting"' : ''}>
        <div class="vip-title">🏆 本局 VIP / 🍳 本局背锅侠 评选</div>
        <div class="vip-loading"><span class="spinner"></span>${vip.human_voted ? '你已投出两票，正在等待其他玩家投票……' : '正在提交你的两票……'}</div>
        <div class="vip-progress-row"><span class="vip-progress-label">实时进度</span><span class="vip-progress" id="vip-progress">${vipProgressHtml(vip)}</span></div>
      </div>`;
    return;
  }
  const cands = vip.candidates || [];
  const candBtn = (c, kind) => {
    const picked = kind === 'vip' ? vipPick === c.seat : scapegoatPick === c.seat;
    return `<button type="button" class="vip-cand${kind === 'sg' ? ' sg' : ''}${picked ? ' picked' : ''}" data-${kind === 'vip' ? 'vip' : 'scapegoat'}="${c.seat}">
        <img src="${asset(`assets/thumbs/${c.char}.jpg`)}" alt="">
        <span class="vip-cand-name">${c.seat}号 ${escapeHtml(c.name)}</span>
        <span class="vip-cand-role">${escapeHtml(c.role_name || '')}</span>
      </button>`;
  };
  const same = vipPick != null && scapegoatPick != null && vipPick === scapegoatPick;
  const canSubmit = vipPick != null && scapegoatPick != null && !same;
  const hint = (vipPick != null ? `VIP：<b>${vipPick}号 ${escapeHtml(vipSeatName(vipPick))}</b>` : 'VIP：未选')
    + ' · '
    + (scapegoatPick != null ? `背锅侠：<b>${scapegoatPick}号 ${escapeHtml(vipSeatName(scapegoatPick))}</b>` : '背锅侠：未选')
    + (same ? ' <span class="vip-warn">VIP 和背锅侠不能是同一人</span>' : '');
  el.innerHTML = `<div class="vip-card">
      <div class="vip-title">🏆 本局 VIP 评选 · 请投出你的一票</div>
      <div class="vip-sub">本局已结束：全体玩家（人类 + AI）再投一次票——<b>你认为这局谁玩得最好，就投给谁</b>；得票最多者当选<b>本局 VIP</b>。不能投自己。</div>
      <div class="vip-cands" data-kind="vip">${cands.map((c) => candBtn(c, 'vip')).join('')}</div>
      <div class="vip-title vip-title-sg">🍳 本局背锅侠评选 · 请投出你的一票</div>
      <div class="vip-sub">同一轮再选一位——<b>你认为这局谁玩得最差，就投给谁</b>；得票最多者当选<b>本局背锅侠</b>。不能投自己，也不能和你的 VIP 是同一人。</div>
      <div class="vip-cands" data-kind="scapegoat">${cands.map((c) => candBtn(c, 'sg')).join('')}</div>
      <div class="vip-actions">
        <span class="vip-hint" id="vip-hint">${hint}</span>
        <button type="button" class="primary-btn small" id="vip-submit" ${canSubmit ? '' : 'disabled'}>提交两票 · 确认</button>
      </div>
      <div class="vip-progress-row"><span class="spinner tiny"></span><span class="vip-progress-label">AI 玩家正在同步投票</span><span class="vip-progress" id="vip-progress">${vipProgressHtml(vip)}</span></div>
    </div>`;
}

async function submitVipVote() {
  if (replayMode) return;
  if (!sid || !state || !state.vip || state.vip.status !== 'voting' || vipPick == null || scapegoatPick == null
      || vipPick === scapegoatPick || vipBusy) return;
  vipBusy = true;
  renderVip(state.vip);
  try {
    const res = await api('POST', `${API}/game/${sid}/vip-vote`, { target: vipPick, scapegoat: scapegoatPick });
    const body = (res && res.data) || {};
    if (body.state) {
      state = body.state;
      renderHud();
      renderMeCard();
      syncSeatsFromState();
    }
    const vip = state ? state.vip : null;
    if (body.code === 'conflict' && vip) {
      // 另一个标签页 / 上一次点击已经提交过：直接同步状态，继续看进度或结果
      vipBusy = false;
      renderVip(vip);
      if (vip.status === 'done') toast('本局 VIP 与背锅侠评选结果已揭晓');
      else ensureVipWatch(600);
      return;
    }
    if (!res.ok || body.error) {
      toast(body.error || '赛后评选失败', true);
      vipBusy = false;
      renderVip(vip);
      return;
    }
    if (vip && vip.status === 'done') {
      vipBusy = false;
      renderVip(vip);
      toast('本局 VIP 与背锅侠评选结果已揭晓');
      return;
    }
    // 你的两票已记录，AI 还没投完：切到等待卡片（human_voted=true），轮询进度直到 done 自动出结果
    vipBusy = false;
    renderVip(vip);
    ensureVipWatch(400);
  } catch (e) {
    vipBusy = false;
    toast('赛后评选失败：' + ((e && e.message) || e), true);
    renderVip(state ? state.vip : null);
  }
}

function onEndVipClick(e) {
  if (replayMode) return;
  const cand = e.target.closest('[data-vip]');
  if (cand && !vipBusy) {
    vipPick = Number(cand.dataset.vip);
    renderVip(state ? state.vip : null);
    return;
  }
  const sg = e.target.closest('[data-scapegoat]');
  if (sg && !vipBusy) {
    scapegoatPick = Number(sg.dataset.scapegoat);
    renderVip(state ? state.vip : null);
    return;
  }
  if (e.target.closest('#vip-submit')) submitVipVote();
}

function showEndOverlay(tab = 'roles') {
  if (!state || !state.finished || !state.winner) return;
  setView('table');
  hideSpeakDock();
  const ov = $('#overlay-end');
  const card = ov.querySelector('.end-card');
  const side = state.winner.side || 'good';
  card.classList.remove('good', 'wolf');
  card.classList.add(side);
  $('#end-eyebrow').textContent = side === 'good' ? 'GOOD VICTORY' : 'WEREWOLF VICTORY';
  $('#end-title').textContent = state.winner.text || '游戏结束';
  $('#end-reason').textContent = state.winner.reason || '';
  const chars = Object.fromEntries(meta.characters.map((c) => [c.id, c]));
  const rolesEl = $('#end-roles');
  rolesEl.innerHTML = '';
  state.seats.forEach((p) => {
    const role = p.role || 'villager';
    const camp = campClass(role);
    const div = document.createElement('div');
    div.className = `end-role-card${p.human ? ' is-human' : ''}${p.alive ? '' : ' is-dead'}`;
    div.innerHTML = `
      <img src="${asset(`assets/thumbs/${p.char}.jpg`)}" alt="">
      <div>
        <div class="er-name">${p.seat}号 ${escapeHtml(p.name)}${p.human ? ' · 你' : ''}</div>
        <div class="er-sub">${p.alive ? '存活' : '出局'} · ${escapeHtml((chars[p.char] || {}).job || '')}</div>
      </div>
      <span class="er-role ${camp}">${escapeHtml(p.role_name || role)}</span>`;
    rolesEl.appendChild(div);
  });
  renderReview(state.review);
  renderVip(state.vip);
  switchEndTab(tab);
  const again = $('#btn-again');
  if (again) again.textContent = replayMode ? '🔁 再看一遍' : '再来一局';
  ov.hidden = false;
}

// ------------------------------ 历史回放（完整记录 → 接近实况重播） ------------------------------
function replayClone(obj) {
  if (obj == null) return obj;
  try {
    if (typeof structuredClone === 'function') return structuredClone(obj);
  } catch (e) {}
  return JSON.parse(JSON.stringify(obj));
}

function fmtReplayTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '时间未知';
  const d = new Date(n * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtReplayDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const sec = Math.max(1, Math.round(n / 1000));
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

// ---- 大厅「历史回放」弹窗列表 ----
async function openRecordsModal() {
  const m = $('#modal-records');
  if (!m) return;
  m.hidden = false;
  await loadRecordsList();
}
function closeRecordsModal() {
  const m = $('#modal-records');
  if (m) m.hidden = true;
}

async function loadRecordsList() {
  const list = $('#records-list');
  if (!list) return;
  list.innerHTML = '<div class="log-empty">加载中…</div>';
  const r = await api('GET', `${API}/records?limit=50`, undefined, { timeout: 15000 });
  if (!r.ok || !r.data || r.data.error) {
    list.innerHTML = '<div class="log-empty">加载回放记录失败，请稍后重试</div>';
    return;
  }
  const arr = r.data.records || [];
  if (!arr.length) {
    list.innerHTML = '<div class="log-empty">还没有可回放的历史记录<br><span class="records-empty-sub">打完一局并结算后，整局过程会自动保存在这里</span></div>';
    return;
  }
  list.innerHTML = arr.map((it) => {
    const isWolf = !!(it.winner && it.winner.side === 'wolf');
    const sideText = isWolf ? '狼人胜' : '好人胜';
    const winText = (it.winner && it.winner.text) || sideText;
    const human = it.human || {};
    const humanTxt = human.seat ? ` · 你扮演 ${human.seat}号 ${escapeHtml(human.name || '')}` : '';
    const boardLabel = it.board_name || it.board || '';
    const countLabel = `${Number(it.player_count) || 0} 人局`;
    const boardTxt = boardLabel ? (String(boardLabel).includes('人局') ? boardLabel : `${boardLabel} · ${countLabel}`) : countLabel;
    const uiLabel = ({ v1: '经典版', v2: '新版 UI', xr: 'WebXR' })[it.ui] || '经典版';
    return `<div class="record-item" data-sid="${escapeHtml(it.sid || '')}">
        <div class="rec-main">
          <div class="rec-title">${escapeHtml(winText)}<span class="rec-side ${isWolf ? 'wolf' : 'good'}">${sideText}</span><span class="rec-ui-tag">${escapeHtml(uiLabel)}记录</span></div>
          <div class="rec-meta">${escapeHtml(fmtReplayTime(it.finished_at || it.created))} · ${escapeHtml(boardTxt)}${humanTxt}</div>
          <div class="rec-sub">${it.rounds ? `${it.rounds} 轮` : '—'} · 时长 ${escapeHtml(fmtReplayDuration(it.duration_ms))} · ${Number(it.event_count) || 0} 条事件 · ${Number(it.frame_count) || 0} 段${it.vip_done ? ' · VIP 已揭晓' : ' · 未含 VIP 结果'}</div>
        </div>
        <div class="rec-actions">
          <button type="button" class="rec-play" data-play="${escapeHtml(it.sid || '')}">▶ 回放</button>
          <a class="rec-dl" href="${API}/records/${encodeURIComponent(it.sid || '')}/download" download title="导出完整回放记录 JSON">导出</a>
        </div>
      </div>`;
  }).join('');
}

function onRecordsListClick(e) {
  const btn = e.target.closest('[data-play]');
  if (!btn) return;
  const s = btn.dataset.play;
  if (!s) return;
  closeRecordsModal();
  try { audio.ensure(); } catch (err) {} // 在点击手势内创建/恢复音频上下文，保证回放自动出声
  startReplay(s, { autoplay: true });
}

// ---- 回放控制条 ----
function renderReplayBarMeta() {
  const el = $('#replay-title');
  if (!el) return;
  const rec = replayRecord || {};
  const human = rec.human || {};
  const boardLabel = rec.board_name || rec.board || '';
  const countLabel = rec.player_count ? `${rec.player_count} 人局` : '';
  const boardTxt = boardLabel ? (String(boardLabel).includes('人局') || !countLabel ? boardLabel : `${boardLabel} · ${countLabel}`) : countLabel;
  const uiLabel = ({ v1: '经典版', v2: '新版 UI', xr: 'WebXR' })[rec.ui] || '经典版';
  const parts = ['历史回放', `${uiLabel}记录`, boardTxt, human.seat ? `你：${human.seat}号 ${human.name || ''}` : ''];
  el.textContent = parts.filter(Boolean).join(' · ');
}

function updateReplayBar() {
  if (!replayMode) return;
  const bar = $('#replay-bar');
  if (bar) bar.hidden = false;
  const total = replayFrames.length;
  const idx = replayFrameIdx;
  const range = $('#replay-progress');
  if (range) {
    range.max = String(Math.max(0, total - 1));
    range.value = String(idx >= 0 ? Math.min(idx, Math.max(0, total - 1)) : 0);
    range.disabled = total <= 1;
  }
  const prev = $('#replay-prev');
  const next = $('#replay-next');
  if (prev) prev.disabled = total <= 1 || idx <= 0 || (replayFinished && total <= 1);
  if (next) next.disabled = total <= 1 || idx >= total - 1;
  let label = '▶ 播放';
  if (replayFinished) label = '🔁 重播';
  else if (replayPlaying) label = replayPaused ? '▶ 继续' : '⏸ 暂停';
  const toggle = $('#replay-toggle');
  if (toggle) {
    toggle.textContent = label;
    toggle.title = replayPaused ? '继续回放' : (replayPlaying ? '暂停回放' : '开始回放');
  }
  const hint = $('#replay-start-hint');
  if (hint) hint.hidden = !(idx < 0 && !replayPlaying && !replayFinished);
  const txt = $('#replay-progress-text');
  if (txt) {
    if (!total) txt.textContent = '暂无可回放内容';
    else if (idx < 0) txt.textContent = `准备就绪 · 共 ${total} 段`;
    else {
      const st = (replayFrames[idx] && replayFrames[idx].state) || {};
      const phase = st.phase_label || (st.finished ? '对局结束' : '');
      const status = replayFinished ? '回放完成' : (replayPaused ? '已暂停' : (replayPlaying ? '播放中' : '已定位'));
      txt.textContent = `第 ${idx + 1} / ${total} 段 · ${status}${phase ? ` · ${phase}` : ''}`;
    }
  }
}

// 回放按需预取后续 1–2 帧的语音，让服务端提前补合成/写缓存；不阻塞播放
function prefetchReplayAround(index) {
  if (!replayMode || !replaySid || !soundOn || !ttsAvailable) return;
  let added = 0;
  const end = Math.min(replayFrames.length - 1, index + 2);
  for (let k = index; k <= end && added < 4; k++) {
    for (const ev of (replayFrames[k] && replayFrames[k].events) || []) {
      if (!ev || !ev.text || (ev.type !== 'narrator' && ev.type !== 'speech')) continue;
      const key = String(ev.id);
      if (replayPrefetched.has(key)) continue;
      replayPrefetched.add(key);
      added += 1;
      fetch(`${API}/records/${encodeURIComponent(replaySid)}/audio`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: ev.id }),
      }).then((r) => r.arrayBuffer()).catch(() => { replayPrefetched.delete(key); });
      if (added >= 4) break;
    }
  }
}

function replayBaseline(index) {
  if (!replayRecord) return null;
  if (index <= 0) {
    return replayClone(replayRecord.initial_state || (replayFrames[0] && replayFrames[0].state) || null);
  }
  const prev = replayFrames[index - 1];
  return replayClone(prev && prev.state ? prev.state : replayRecord.initial_state || null);
}

// 把界面重置到第 index 帧播放前的基线状态（重播、定位、上一段/下一段共用）
function prepareReplayAt(index) {
  const base = replayBaseline(index);
  resetGameView();
  state = base || null;
  need = null;
  let maxId = 0;
  for (let k = 0; k < index && k < replayFrames.length; k++) {
    for (const ev of (replayFrames[k] && replayFrames[k].events) || []) {
      if (typeof ev.id === 'number' && ev.id > maxId) maxId = ev.id;
    }
  }
  lastEvId = maxId;
  currentView = 'table';
  const g = $('#screen-game');
  if (g) g.dataset.view = 'table';
  if (state) {
    buildSeats();
    renderMeCard();
    renderHud();
    syncSeatsFromState();
    renderLogFromState();
  }
  updateReplayBar();
}

function abortReplayRun() {
  replayRunToken += 1;
  replayPlaying = false;
  replayPaused = false;
  replayFinished = false;
  if (activePlayback) { try { activePlayback.abort(); } catch (e) {} }
  if (audioCtx && audioCtx.state === 'suspended') { try { audioCtx.resume().catch(() => {}); } catch (e) {} }
  if (replayMode) updateReplayBar();
}

// 暂停时每隔 80ms 检查一次；token 变化（重播/定位/退出）立即返回 false 让旧循环静默退出
function awaitReplayGate(token) {
  return new Promise((resolve) => {
    const check = () => {
      if (!replayMode || token !== replayRunToken || !replayPlaying) { resolve(false); return; }
      if (!replayPaused) { resolve(true); return; }
      setTimeout(check, 80);
    };
    check();
  });
}

async function runReplayLoop(startIdx, token) {
  const total = replayFrames.length;
  for (let i = startIdx; i < total; i++) {
    if (token !== replayRunToken || !replayMode) return;
    if (!(await awaitReplayGate(token))) return;
    replayFrameIdx = i;
    updateReplayBar();
    prefetchReplayAround(i);
    const frame = replayFrames[i] || {};
    for (const ev of frame.events || []) {
      if (token !== replayRunToken || !replayMode) return;
      if (!(await awaitReplayGate(token))) return;
      try {
        await handleEvent(ev);
      } catch (e) {
        console.error('[replay event]', ev, e);
      }
    }
    if (token !== replayRunToken || !replayMode) return;
    if (!(await awaitReplayGate(token))) return;
    if (frame.state) {
      applySnapshot({ __wwSnapshot: true, state: replayClone(frame.state), hasNeed: false, need: null });
    }
    if (i < total - 1) {
      await new Promise((res) => setTimeout(res, 160));
      if (token !== replayRunToken || !replayMode) return;
    }
  }
  if (token !== replayRunToken || !replayMode) return;
  if (!(await awaitReplayGate(token))) return;
  replayFrameIdx = Math.max(0, total - 1);
  replayPlaying = false;
  replayPaused = false;
  replayFinished = true;
  if (audioCtx && audioCtx.state === 'suspended') { try { audioCtx.resume().catch(() => {}); } catch (e) {} }
  updateReplayBar();
  setDockIdle('回放结束');
  showEndOverlay();
}

function playReplayFrom(startIdx) {
  if (!replayMode || !replayFrames.length) return;
  const idx = Math.max(0, Math.min(replayFrames.length - 1, Number(startIdx) || 0));
  abortReplayRun();
  const token = replayRunToken;
  prepareReplayAt(idx);
  replayFrameIdx = idx;
  replayPlaying = true;
  replayPaused = false;
  replayFinished = false;
  try { audio.ensure(); } catch (e) {}
  updateReplayBar();
  runReplayLoop(idx, token).catch((e) => {
    console.error('[replay]', e);
    if (token === replayRunToken) {
      replayPlaying = false;
      replayPaused = false;
      updateReplayBar();
      toast('回放中断：' + ((e && e.message) || e), true);
    }
  });
}

// 拖进度条且当前不在播放：跳到目标帧并直接展示该帧结束时的牌桌/阶段/结果（只读静态定位）
function showReplaySnapshotAt(index) {
  if (!replayMode || !replayFrames.length) return;
  const idx = Math.max(0, Math.min(replayFrames.length - 1, Number(index) || 0));
  abortReplayRun();
  prepareReplayAt(idx);
  const frame = replayFrames[idx];
  if (frame && frame.state) {
    applySnapshot({ __wwSnapshot: true, state: replayClone(frame.state), hasNeed: false, need: null });
    renderLogFromState();
  }
  replayFrameIdx = idx;
  replayPlaying = false;
  replayPaused = false;
  replayFinished = false;
  updateReplayBar();
}

function seekReplayFrame(index, { autoplay = false } = {}) {
  if (!replayMode || !replayFrames.length) return;
  const idx = Math.max(0, Math.min(replayFrames.length - 1, Number(index) || 0));
  if (autoplay) playReplayFrom(idx);
  else showReplaySnapshotAt(idx);
}

function restartReplay() {
  if (!replayMode) return;
  playReplayFrom(0);
}

function pauseReplay() {
  if (!replayMode || !replayPlaying || replayPaused) return;
  replayPaused = true;
  if (audioCtx && audioCtx.state === 'running') { try { audioCtx.suspend().catch(() => {}); } catch (e) {} }
  updateReplayBar();
}

function resumeReplay() {
  if (!replayMode || !replayPaused) return;
  replayPaused = false;
  try { audio.ensure(); } catch (e) {}
  updateReplayBar();
}

function onReplayToggle() {
  if (!replayMode) return;
  if (replayFinished) { playReplayFrom(0); return; }
  if (replayPlaying) {
    if (replayPaused) resumeReplay(); else pauseReplay();
    return;
  }
  playReplayFrom(Math.max(0, replayFrameIdx));
}

function onReplayPrev() {
  if (!replayMode || !replayFrames.length) return;
  const target = replayFinished ? Math.max(0, replayFrames.length - 2) : Math.max(0, replayFrameIdx - 1);
  playReplayFrom(target);
}

function onReplayNext() {
  if (!replayMode || !replayFrames.length || replayFinished) return;
  const target = replayFrameIdx < 0 ? 0 : Math.min(replayFrames.length - 1, replayFrameIdx + 1);
  playReplayFrom(target);
}

function onReplayRangeInput() {
  if (!replayMode || !replayFrames.length) return;
  const range = $('#replay-progress');
  const txt = $('#replay-progress-text');
  if (!range || !txt) return;
  const idx = Math.max(0, Math.min(replayFrames.length - 1, Number(range.value) || 0));
  txt.textContent = `定位到第 ${idx + 1} / ${replayFrames.length} 段（松开后跳转）`;
}

function onReplayRangeChange() {
  if (!replayMode || !replayFrames.length) return;
  const range = $('#replay-progress');
  if (!range) return;
  const idx = Math.max(0, Math.min(replayFrames.length - 1, Number(range.value) || 0));
  const wasPlaying = replayPlaying && !replayPaused;
  seekReplayFrame(idx, { autoplay: wasPlaying });
}

function onAgainClick() {
  if (replayMode) { playReplayFrom(0); return; }
  backToLobby();
}

// 进入回放：拉取完整记录 → 隐藏大厅 → 显示回放控制条；autoplay=false 时先停在初始牌桌等用户点击播放
async function startReplay(sid0, opts = {}) {
  if (!sid0) return false;
  const r = await api('GET', `${API}/records/${encodeURIComponent(sid0)}`, undefined, { timeout: 20000 });
  if (!r.ok || !r.data || r.data.error) {
    toast((r.data && r.data.error) || '加载回放失败', true);
    return false;
  }
  const frames = Array.isArray(r.data.frames) ? r.data.frames : [];
  if (!frames.length) {
    toast('这份记录没有可回放的内容', true);
    return false;
  }
  replayRunToken += 1;
  replayPlaying = false;
  replayPaused = false;
  replayFinished = false;
  replayFrameIdx = -1;
  replayMode = true;
  replaySid = sid0;
  replayRecord = r.data;
  replayFrames = frames;
  replayPrefetched = new Set();
  sid = sid0;
  document.body.classList.add('replay-mode');
  history.replaceState(null, '', `?replay=${encodeURIComponent(sid0)}`);
  const lobby = $('#screen-lobby');
  const game = $('#screen-game');
  if (lobby) lobby.classList.remove('active');
  if (game) game.classList.add('active');
  const m = $('#modal-records');
  if (m) m.hidden = true;
  const bar = $('#replay-bar');
  if (bar) bar.hidden = false;
  renderReplayBarMeta();
  if (opts.autoplay !== false) {
    playReplayFrom(0);
  } else {
    prepareReplayAt(0);
    replayFrameIdx = -1;
    replayPlaying = false;
    replayPaused = false;
    replayFinished = false;
    updateReplayBar();
  }
  return true;
}

// ------------------------------ 规则弹窗 ------------------------------
function openRules() { $('#modal-rules').hidden = false; }
function closeRules() { $('#modal-rules').hidden = true; }

// ------------------------------ 事件绑定 / 初始化 ------------------------------
function bindEvents() {
  $('#btn-start').addEventListener('click', startGame);
  $$('.lp-tab').forEach((btn) => btn.addEventListener('click', () => setLobbyTab(btn.dataset.lpTab)));
  $('#btn-rules-lobby').addEventListener('click', openRules);
  const recBtn = $('#btn-records-lobby');
  if (recBtn) recBtn.addEventListener('click', openRecordsModal);
  const recClose = $('#btn-records-close');
  if (recClose) recClose.addEventListener('click', closeRecordsModal);
  const recRefresh = $('#btn-records-refresh');
  if (recRefresh) recRefresh.addEventListener('click', loadRecordsList);
  const recList = $('#records-list');
  if (recList) recList.addEventListener('click', onRecordsListClick);
  const recModal = $('#modal-records');
  if (recModal) recModal.addEventListener('click', (e) => { if (e.target.id === 'modal-records') closeRecordsModal(); });
  const rbRestart = $('#replay-restart');
  if (rbRestart) rbRestart.addEventListener('click', restartReplay);
  const rbPrev = $('#replay-prev');
  if (rbPrev) rbPrev.addEventListener('click', onReplayPrev);
  const rbToggle = $('#replay-toggle');
  if (rbToggle) rbToggle.addEventListener('click', onReplayToggle);
  const rbNext = $('#replay-next');
  if (rbNext) rbNext.addEventListener('click', onReplayNext);
  const rbExit = $('#replay-exit');
  if (rbExit) rbExit.addEventListener('click', backToLobby);
  const rbRange = $('#replay-progress');
  if (rbRange) {
    rbRange.addEventListener('input', onReplayRangeInput);
    rbRange.addEventListener('change', onReplayRangeChange);
  }
  $('#btn-rules-close').addEventListener('click', closeRules);
  $('#modal-rules').addEventListener('click', (e) => { if (e.target.id === 'modal-rules') closeRules(); });
  ['#btn-sound-t', '#btn-sound-f'].forEach((sel) => {
    const b = $(sel);
    if (b) b.addEventListener('click', toggleSound);
  });
  document.addEventListener('input', (e) => {
    const el = e.target && e.target.closest ? e.target.closest('[data-volume]') : null;
    if (el) setVolume(el.value);
  });
  ['#btn-leave', '#btn-leave-f'].forEach((sel) => {
    const b = $(sel);
    if (b) b.addEventListener('click', backToLobby);
  });
  ['#btn-explode', '#btn-explode-f'].forEach((sel) => {
    const b = $(sel);
    if (b) b.addEventListener('click', explodeNow);
  });
  ['#btn-log', '#btn-log-f'].forEach((sel) => {
    const b = $(sel);
    if (b) b.addEventListener('click', () => toggleDrawer(true));
  });
  $('#btn-drawer-close').addEventListener('click', () => toggleDrawer(false));
  $('#btn-skip-f').addEventListener('click', skipCurrent);
  $('#btn-again').addEventListener('click', onAgainClick);
  $('#btn-view-table').addEventListener('click', () => { $('#overlay-end').hidden = true; });
  $$('.end-tab').forEach((b) => b.addEventListener('click', () => switchEndTab(b.dataset.tab)));
  if ($('#end-vip')) $('#end-vip').addEventListener('click', onEndVipClick);

  $('#dock').addEventListener('click', (e) => {
    if (e.target.closest('#need-confirm')) { onDockConfirm(); return; }
    const vbtn = e.target.closest('#btn-voice-cmd');
    if (vbtn) { startCommandVoice(vbtn); return; }
    onDockClick(e);
  });

  $('#me-card').addEventListener('click', (e) => {
    if (!e.target.closest('#me-toggle')) return;
    meOpen = !meOpen;
    $('#me-card').classList.toggle('open', meOpen);
    const t = $('#me-toggle');
    if (t) t.setAttribute('aria-expanded', meOpen ? 'true' : 'false');
  });

  // 我的发言回合：大麦克风 / 键盘备用 / 转写确认
  $('#btn-mic-big').addEventListener('click', onMicBigClick);
  $('#btn-kb').addEventListener('click', () => setComposeOpen(true));
  $('#btn-kb-back').addEventListener('click', () => setComposeOpen(false));
  $('#btn-retry').addEventListener('click', onRetrySpeak);
  $('#btn-send-speak').addEventListener('click', onSendSpeak);
  $('#btn-compose-send').addEventListener('click', onSendSpeak);
  $('#speak-input').addEventListener('input', onComposeInput);
  $('#speak-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); onSendSpeak(); }
  });
}

async function init() {
  bindEvents();
  syncVolumeUI();
  selectedFaceEngine = faceModeOverride() || storedFaceEngine() || null;
  try {
    const r = await api('GET', `${API}/meta`);
    if (!r.ok || (r.data && r.data.error)) throw new Error((r.data && r.data.error) || '加载角色资料失败');
    meta = r.data;
  } catch (e) {
    toast('加载失败：' + ((e && e.message) || e), true);
    return;
  }
  renderLobby();
  let replayParam = null;
  try { replayParam = new URLSearchParams(location.search).get('replay'); } catch (e) {}
  if (!replayParam) syncPresence();
  updateSoundBtn();
  await refreshHealth();
  setInterval(refreshHealth, 4000);
  if (replayParam) {
    // 直达历史回放：先停在初始牌桌，用户点「▶ 播放」后开始（符合浏览器自动播放策略，声音能正常出）
    const ok = await startReplay(replayParam, { autoplay: false });
    if (!ok) history.replaceState(null, '', location.pathname);
    return;
  }
  const resumed = await tryResume();
  if (!resumed) renderServices();
}

init();

// 调试 / 自动化测试钩子（只读暴露纯函数，不影响正常流程）
window.__wwV2 = {
  cnToDigits, extractSeat, handleVoiceCommand, analyzeSpeech, getView: () => currentView, getState: () => state,
  face: () => ({
    ready: !!faceReady, mode: face.mode, lite: face.mode === 'lite', person: face.person, pose: { ...face.pose }, mood: face.mood, strength: face.strength,
    engine: effectiveFaceEngine(), selected: selectedFaceEngine,
    serverMode: (health && health.face && health.face.mode) || null,
    standardReady: faceStandardReady(health && health.face), busy: faceEngineBusy, error: faceEngineError,
    act: face.lastAct ? { id: face.lastAct.id, gesture: face.lastAct.gesture, label: face.lastAct.label, yaw: face.lastAct.yaw, steps: face.lastAct.plan.steps.length } : null,
    attention: face.attention ? { playing: face.attention.playing, waiting: face.attention.waiting } : null,
    canvasTick: face.canvas ? face.canvas.dataset.time || '' : '',
  }),
  voice: () => ({
    hasRec: !!vrec, stopped: vrec ? vrec.stopped : null, spoke: vrec ? vrec.spoke : null,
    age: vrec ? Math.round(performance.now() - vrec.t0) : null, raf: vrec ? vrec.raf : null,
    speakNeed: !!speakNeed, speakBusy, speakTranscript,
  }),
  replay: () => ({
    mode: replayMode, sid: replaySid, frameIdx: replayFrameIdx, frameCount: replayFrames.length,
    playing: replayPlaying, paused: replayPaused, finished: replayFinished,
    eventCount: replayRecord ? replayRecord.event_count : 0,
    audioState: audioCtx ? audioCtx.state : null, audioTime: audioCtx ? audioCtx.currentTime : 0,
    view: currentView, endShown: !!(($('#overlay-end') || {}).hidden === false),
  }),
  startReplay, restartReplay, pauseReplay, resumeReplay, seekReplayFrame,
};