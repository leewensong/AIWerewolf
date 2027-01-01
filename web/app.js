// ============================================================
// AI 狼人杀 · 前端主逻辑（原生 ES Module）
// 事件驱动播放：speech(TTS + 数字人口型) / narrator / vote / death / private / game_over
// 数字人双模式：lite=浏览器内 WebGL2 轻量渲染（/rf/game-lite.js，不占服务端人脸算力）；
//              standard=frames.js + /preview + /chat-frames 服务端帧渲染（动态按需加载，lite 下不请求）。
// ============================================================
import { bindFaceGestures } from './v2/faceacting.js';
import { Presence } from './presence.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// ------------------------------ 全局状态 ------------------------------
let meta = null;
let health = null;
let sid = null;
let state = null;
let need = null;
let selectedAvatar = null;
let selectedBoard = null;
let selectedLlm = null;
let selectedThinking = null;
let speakDraft = '';
let rec = null;              // 正在录音（语音输入）
let soundOn = true;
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
// RealFace 引擎选择（大厅高级设置）：lite=轻量版（浏览器 WebGL2）/ standard=全量标准版（RealFaceXG 服务端帧）
// 与 XR 共用同一个 localStorage 键；地址栏 ?face= 仅作为初始覆盖（优先于已存选择）。
const FACE_ENGINE_KEY = 'werewolf.faceEngine';
let selectedFaceEngine = null;
let faceEngineBusy = false;
let faceEngineError = '';
let faceEnsurePromise = null;

let seatsBuilt = false;
let queue = [];
let afterQueue = null;
let processing = false;
let activePlayback = null;
let voteChips = new Map();
let toastTimer = null;
let submitting = false;       // 人类操作提交中（防抖，避免重复点击叠加请求）
let serverBusy = false;       // 后端正在处理动作 / AI 推演（/state 的 busy 字段）
let pollTimer = 0;            // “AI 思考中”轮询 /state 的定时器
let pollGen = 0;              // 轮询代际：重启/停轮询后旧请求回来不再续命
let dockWaitTimer = 0;        // dock 等待秒表
// 切片推进协议：/new、/action 立即返回（more=true），AI 推演由前端循环 POST /advance 一片片拉取
let lastEvId = 0;             // 已消费事件的最大 id（去重 + /state?since= 增量补齐）
let moreSlice = false;        // 后端还有后续剧情没生成
let pumping = false;          // 正在循环拉取 /advance
let exploding = false;        // 正在自爆（打断式操作：期间不抢跑推进，不处理播报队列）
let playEpoch = 0;            // 播放代际：自爆打断 / 换局时 +1，在途 /advance 的返回按代际作废

// 当前人类操作 UI 状态
let ui = { type: null, candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };

// 赛后评选（本局 VIP + 本局背锅侠）UI 状态
let vipPick = null;
let scapegoatPick = null;
let vipBusy = false;
let vipWatching = false;      // 正在轮询赛后评选进度（AI 后台同时投票 / 等待其他玩家投票）
let vipWatchTimer = 0;

// 历史回放：三个版本共用同一份服务端记录，回放时用当前页面版本的 UI 渲染
let replayMode = false;
let replaySid = null;
let replayRecord = null;
let replayFrames = [];
let replayFrameIdx = -1;
let replayPlaying = false;
let replayPaused = false;
let replayFinished = false;
let replayRunToken = 0;
let replayPrefetched = new Set();

// 状态页在线统计：页面可见时每 10 秒上报心跳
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
function syncPresence() { presence.update(presenceInfo()); }

// ------------------------------ API 封装 ------------------------------
// 所有请求带超时：GET 15s；POST（/advance 可能要等 1 次 DeepSeek 深度思考，最长 150s）默认 150s。
// 超时 / 断网返回 { ok:false, status:0 }，由调用方决定重试或降级，绝不让一个 await 永久挂起。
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

// ---- 轻量数字人（RealFaceXG realface-live/game.js → /rf/game-lite.js）----
// 浏览器内 WebGL2 渲染口型 / 眨眼 / 表情，不占用服务端 LivePortrait 人脸算力，可水平扩展到海量并发。
// /api/health 的 face.mode 决定默认模式（lite=浏览器渲染，standard=服务端帧渲染，off=关闭）；
// 地址栏 ?face=lite / ?face=standard 可强制覆盖（标准模式需要服务端 face worker 在线）。
const LITE_MODULE_URL = '../rf/game-lite.js';
const STANDARD_MODULE_URL = '../rf/frames.js';
let liteModulePromise = null;
function loadLiteModule() {
  if (!liteModulePromise) {
    liteModulePromise = import(LITE_MODULE_URL).catch((e) => { liteModulePromise = null; throw e; });
  }
  return liteModulePromise;
}
let standardModulePromise = null;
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
    return (v === 'lite' || v === 'standard') ? v : null;
  } catch (e) { return null; }
}
function persistFaceEngine(mode) {
  try { localStorage.setItem(FACE_ENGINE_KEY, mode); } catch (e) {}
}
function faceServerEnabled() {
  const f = health && health.face;
  return !(f && (f.enabled === false || f.mode === 'off'));
}
function faceStandardReady(f = health && health.face) {
  if (!f) return false;
  if (typeof f.standard_ready === 'boolean') return f.standard_ready;
  return !!(f.ready && f.mode === 'standard');
}
function effectiveFaceEngine() {
  const f = health && health.face;
  if (f && (f.enabled === false || f.mode === 'off')) return 'off';
  if (selectedFaceEngine === 'lite' || selectedFaceEngine === 'standard') return selectedFaceEngine;
  return f && f.mode === 'standard' ? 'standard' : 'lite';
}
function computeFaceReady() {
  const f = health && health.face;
  const eng = effectiveFaceEngine();
  if (eng === 'off') return false;
  if (eng === 'standard') return faceStandardReady(f);
  if (eng === 'lite') return !(f && (f.enabled === false || f.mode === 'off'));
  return false;
}

const face = {
  person: null,
  renderer: null,
  canvas: null,
  caption: null,
  photo: null,
  frame: null,
  inited: false,
  gesturesBound: false,
  mode: null,        // 'lite' | 'standard' | 'off'
  ready: null,       // buildRenderer() 的 Promise
  hintShown: false,
  hintTimer: 0,
  init() {
    if (this.inited) return;
    this.inited = true;
    this.canvas = $('#stage-face');
    this.caption = $('#frame-caption');
    this.photo = $('#stage-photo');
    this.frame = $('#stage-frame');
    // 手势：轻量版仅点眼睛闭眼 / 点脸微笑 / 双击回正（无拖拽转头）；标准版保持原样不响应
    if (this.frame && !this.gesturesBound) {
      this.gesturesBound = true;
      bindFaceGestures(this.frame, {
        canvas: this.canvas,
        getPerson: () => this.person || (state && state.human && state.human.char) || 'linzhixia',
        getPose: () => ({ yaw: 0, pitch: 0 }),
        isEnabled: () => !!faceReady && this.mode === 'lite',
        canDrag: () => false,
        setPose: () => {},
        onReset: () => {
          try { this.renderer.manual('reset', performance.now()); } catch (e) {}
          toast('已回正', false, 1100);
        },
        onTap: (part) => {
          try { this.renderer.tap(part, performance.now()); } catch (e) {}
          if (part === 'left' || part === 'right') toast(`已闭${part === 'left' ? '左' : '右'}眼 · 再点一次睁开`, false, 1100);
          else toast('已微笑 · 再点一次恢复', false, 1100);
        },
      });
    }
    this.ready = this.buildRenderer();
  },
  // 创建渲染器：health.face.mode === 'lite' 走浏览器内轻量渲染（../rf/game-lite.js + assets/lite-faces/<id>.json），
  // 否则沿用 frames.js + /preview + /chat-frames 的服务端渲染。
  async buildRenderer() {
    if (!health) { try { await refreshHealth(); } catch (e) {} }
    const mode = effectiveFaceEngine();
    this.mode = mode;
    if (this.frame) this.frame.dataset.faceMode = mode;
    if (mode === 'off') { this.renderer = null; return; }
    if (this.mode === 'lite') {
      try {
        const mod = await loadLiteModule();
        if (!mod || !mod.supportsLite()) throw new Error('当前浏览器不支持 WebGL2');
        // 素材按需从 assets/lite-faces/<id>.json 加载并缓存（相对页面 URL，兼容 8082 子路径反代）。
        this.renderer = mod.createGameLite({
          canvas: this.canvas,
          getPerson: () => this.person || (state && state.human && state.human.char) || 'linzhixia',
          isVisible: () => true,
          getAudio: () => (audioCtx && masterGain ? { context: audioCtx, output: masterGain } : null),
          faceBase: 'assets/lite-faces/',
          report: (msg) => { console.warn('[face:lite]', msg); },
        });
        if (this.frame) { this.frame.classList.remove('turnable'); this.frame.classList.add('lite-face'); }
        console.info('[face] 轻量数字人：浏览器内 WebGL2 渲染（不占用服务端人脸算力）');
      } catch (e) {
        console.warn('[face] 轻量数字人初始化失败，保留静态头像兜底', e);
        this.renderer = null;
      }
    } else {
      try {
        globalThis.__RF_FRAME_BASE__ = new URL('./', location.href).href;
        const mod = await loadStandardModule();
        this.renderer = mod.portrait(
          this.canvas,
          this.caption,
          () => ({
            person: this.person || (state && state.human && state.human.char) || 'linzhixia',
            strength: 0.72,
            yaw: 0,
            pitch: 0,
            gaze: 'camera',
            vergence: 0,
          }),
          (msg) => { console.warn('[face]', msg); },
          null,
          () => true,
          () => {},
        );
      } catch (e) {
        console.warn('[face] 标准数字人初始化失败，保留静态头像兜底', e);
        this.renderer = null;
      }
    }
    this.refreshPreview();
  },
  release() {
    try { this.renderer?.stop(); } catch (e) {}
    this.renderer = null; this.inited = false; this.ready = null; this.mode = null; this.person = null;
    this.hintShown = false;
    if (this.canvas) {
      const fresh = this.canvas.cloneNode(false);
      this.canvas.replaceWith(fresh);
      this.canvas = null;
    }
    if (this.frame) { this.frame.classList.remove('turnable', 'lite-face'); delete this.frame.dataset.faceMode; }
    const hint = $('#stage-face-hint');
    if (hint) hint.hidden = true;
  },
  maybeHint() {
    if (this.hintShown || this.mode !== 'lite') return;
    const el = $('#stage-face-hint');
    if (!el) return;
    this.hintShown = true;
    el.hidden = false;
    clearTimeout(this.hintTimer);
    this.hintTimer = setTimeout(() => { el.hidden = true; }, 4600);
  },
  show(char) {
    if (!char) return;
    this.init();
    this.photo.hidden = false;
    this.photo.src = `assets/portraits/${char}.png`;
    if (this.person === char) { this.refreshPreview(); return; }
    this.person = char;
    try { this.renderer?.stop(); } catch (e) {}
    if (faceReady) { try { this.renderer?.preview(); } catch (e) {} }
    this.canvas.dataset.person = char;
    this.maybeHint();
  },
  refreshPreview() {
    if (!this.inited || !faceReady || !this.renderer) return;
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
 * 从 /api/game/{sid}/audio 流式读取 PCM16，WebAudio 播放；
 * withFrames=true 时同时驱动 frames.js 的实时口型（RealFaceXG /chat-frames）。
 * 返回 true 表示确实播放了音频。
 */
async function streamPCM(ev, pb, withFrames) {
  // 等 TTS 结果的保护：服务端队列卡住时最多等 waitMs，之后返回 false → 退回“文字阅读”节奏，
  // 页面继续往下走，不会永远停在「正在准备你的发言语音…」。
  const waitMs = replayMode ? 60000 : (ev.mine ? 40000 : 25000);
  const tctl = new AbortController();
  const waitTimer = setTimeout(() => { try { tctl.abort(); } catch (e) {} }, waitMs);
  let signal = pb.signal;
  try {
    if (typeof AbortSignal !== 'undefined' && AbortSignal.any) signal = AbortSignal.any([pb.signal, tctl.signal]);
  } catch (e) { signal = pb.signal; }
  let resp;
  try {
    const audioUrl = replayMode && replaySid ? `api/records/${encodeURIComponent(replaySid)}/audio` : `api/game/${sid}/audio`;
    resp = await fetch(audioUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: ev.id }),
      signal,
    });
  } catch (e) {
    clearTimeout(waitTimer);
    return false; // 已被跳过（AbortError）/ 等语音超时 / 网络失败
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
  // 口型分片节流：/audio 现在是整段缓冲返回（预取+缓存），若把上百个 32KB 分片瞬间塞给
  // /chat-frames，RealFaceXG 的 LipTrack.append 会每片重算“整段已收音频”（O(总长)），把
  // WebSocket 消息循环堵死数秒，帧时间戳请求得不到响应（口型延迟甚至 0 帧）。
  // 这里改为按播放进度“领跑 ~2s”投喂，并把相邻分片合批（≤4.5s，低于 256KB WS 上限）。
  const feedQ = [];
  const FEED_LEAD_S = 2.0;
  const FEED_MAX_S = 4.5;
  const feedFlush = () => {
    if (!withFrames || !rendererStarted || !feedQ.length) return;
    const limit = ctx.currentTime + FEED_LEAD_S;
    if (feedQ[0].when > limit) return;
    let n = 0;
    let samples = 0;
    while (n < feedQ.length && feedQ[n].when <= limit
      && (n === 0 || samples + feedQ[n].f32.length <= FEED_MAX_S * 24000)) {
      samples += feedQ[n].f32.length;
      n += 1;
    }
    if (!n) return;
    const head = feedQ[0];
    let arr = head.f32;
    if (n > 1) {
      arr = new Float32Array(samples);
      let p = 0;
      for (let i = 0; i < n; i++) { arr.set(feedQ[i].f32, p); p += feedQ[i].f32.length; }
    }
    feedQ.splice(0, n);
    try { face.renderer.append(arr, head.offset, { idx: 0, text: ev.text }, head.when); } catch (e) {}
  };
  let feedTimer = 0;

  if (withFrames) {
    face.init();
    // 渲染器是动态 import 的（lite: ../rf/game-lite.js / standard: ../rf/frames.js），等它就绪再开这一句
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
      // rAF 在后台标签页会暂停，定时器兜底保证分片继续按进度投喂。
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
      if (faceReady) { try { face.renderer.preview(); } catch (e) {} }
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

async function playSpeechEvent(ev) {
  const pb = new Playback();
  activePlayback = pb;
  let ok = false;
  if (soundOn && ttsAvailable) {
    try { ok = await streamPCM(ev, pb, true); } catch (e) { ok = false; }
  }
  if (pb.aborted) { pb.finish(); return; }
  if (!ok) await pb.sleep(Math.min(6000, Math.max(1300, 620 + ev.text.length * 48)));
  pb.finish();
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

// ------------------------------ 大厅 ------------------------------
// ---- 左侧导航 + 主预览大厅（经典 v1 / WebXR 共用） ----
let lobbyTab = 'char';
const LOBBY_TAB_TITLES = { char: '选择人物', board: '选择版型', adv: '高级设置' };
const lobbyAsset = (p) => p || '';

function centerGalleryCard(viewport, target, smooth = true) {
  if (!viewport) return;
  const card = typeof target === 'string' ? viewport.querySelector(target) : target;
  if (!card) return;
  const vr = viewport.getBoundingClientRect();
  const cr = card.getBoundingClientRect();
  if (!vr.width) return;
  const left = Math.max(0, Math.round(viewport.scrollLeft + (cr.left - vr.left) - (vr.width - cr.width) / 2));
  if (Math.abs(viewport.scrollLeft - left) > 1) {
    try { viewport.scrollTo({ left, behavior: smooth ? 'smooth' : 'auto' }); }
    catch (e) { viewport.scrollLeft = left; }
  }
}

function setLobbyTab(name, opts = {}) {
  const tab = ['char', 'board', 'adv'].includes(name) ? name : 'char';
  lobbyTab = tab;
  $$('.lobby-nav-btn').forEach((btn) => {
    const on = btn.dataset.lobbyTab === tab;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  $$('.lobby-pane').forEach((pane) => {
    const on = pane.dataset.pane === tab;
    pane.classList.toggle('active', on);
    pane.hidden = !on;
  });
  const crumb = $('#lobby-crumb-title');
  if (crumb) crumb.textContent = LOBBY_TAB_TITLES[tab] || '';
  const stage = $('.lobby-stage');
  if (stage) stage.dataset.tab = tab;
  if (opts.reveal !== false) {
    requestAnimationFrame(() => {
      if (tab === 'char') centerGalleryCard($('#char-viewport'), '.char-card.selected', opts.smooth !== false);
      else if (tab === 'board') centerGalleryCard($('#board-viewport'), '.board-card.selected', opts.smooth !== false);
    });
  }
}

function stepLobbyGallery(kind, delta) {
  if (!meta) return;
  if (kind === 'char') {
    const chars = meta.characters || [];
    if (!chars.length) return;
    const idx = Math.max(0, chars.findIndex((x) => x.id === selectedAvatar));
    selectAvatar(chars[(idx + delta + chars.length) % chars.length].id);
  } else {
    const boards = (meta.boards && meta.boards.length) ? meta.boards : [meta.board];
    if (!boards.length) return;
    const idx = Math.max(0, boards.findIndex((x) => x.id === selectedBoard));
    selectBoard(boards[(idx + delta + boards.length) % boards.length].id);
  }
}

function selectBoard(id, opts = {}) {
  selectedBoard = id;
  renderBoardUI();
  if (opts.fromScroll !== true) centerGalleryCard($('#board-viewport'), '.board-card.selected', true);
}

function shortBoardLabel(b) {
  return String((b && b.name) || '').replace(/^\d+\s*人局\s*·\s*/, '').replace(/\s*·\s*警长$/, '');
}

function boardHasSheriff(b) {
  return !!(b && (b.sheriff || /警长/.test(b.name || '')));
}

function updateLobbyAdvSummary() {
  const parts = [];
  const llms = (meta && meta.llms) || [];
  const cur = llms.find((x) => x.id === selectedLlm);
  if (cur) parts.push(String(cur.name || cur.id).replace(/\s*·?\s*默认\s*$/, ''));
  else if (selectedLlm) parts.push(selectedLlm);
  const opts = (meta && meta.thinking_options) || [];
  const th = opts.find((x) => x.id === selectedThinking);
  if (cur && cur.thinking && th) parts.push(`思考 ${th.name}`);
  const eng = effectiveFaceEngine();
  if (eng === 'standard') parts.push(faceStandardReady(health && health.face) ? 'RealFace 全量版' : 'RealFace 全量版(启动中)');
  else if (eng === 'lite') parts.push('RealFace 轻量版');
  else parts.push('数字人已关闭');
  const text = parts.join(' · ');
  const el = $('#lg-adv-sum');
  if (el) { el.textContent = text; el.title = text; }
  const nav = $('#nav-adv-val');
  if (nav) nav.textContent = text || 'AI 引擎 · 思考强度 · RealFace 引擎';
}

function setupGalleryScroll(viewport) {
  if (!viewport) return;
  let down = false, moved = false, startX = 0, startLeft = 0, suppressClick = false;
  viewport.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch' || e.button !== 0) return;
    down = true; moved = false; startX = e.clientX; startLeft = viewport.scrollLeft;
  });
  viewport.addEventListener('pointermove', (e) => {
    if (!down) return;
    const dx = e.clientX - startX;
    if (Math.abs(dx) > 5) moved = true;
    if (moved) {
      e.preventDefault();
      if (!viewport.classList.contains('dragging')) {
        viewport.classList.add('dragging');
        try { viewport.setPointerCapture(e.pointerId); } catch (err) {}
      }
      viewport.scrollLeft = startLeft - dx;
    }
  });
  const finishDrag = () => {
    if (!down) return;
    down = false;
    viewport.classList.remove('dragging');
    if (moved) {
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 260);
    }
  };
  viewport.addEventListener('pointerup', finishDrag);
  viewport.addEventListener('pointercancel', finishDrag);
  viewport.addEventListener('lostpointercapture', finishDrag);
  viewport.addEventListener('click', (e) => {
    if (suppressClick) { e.preventDefault(); e.stopPropagation(); }
  }, true);
  viewport.addEventListener('dragstart', (e) => e.preventDefault());
  viewport.addEventListener('wheel', (e) => {
    if (!viewport.scrollWidth || viewport.scrollWidth <= viewport.clientWidth + 2) return;
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (!delta) return;
    e.preventDefault();
    viewport.scrollBy({ left: delta, behavior: 'auto' });
  }, { passive: false });
}

function bindLobbyGalleries() {
  $$('.lobby-nav-btn').forEach((btn) => btn.addEventListener('click', () => setLobbyTab(btn.dataset.lobbyTab)));
  setupGalleryScroll($('#char-viewport'));
  setupGalleryScroll($('#board-viewport'));
  const bindStep = (id, kind, delta) => {
    const btn = $(id);
    if (btn) btn.addEventListener('click', () => stepLobbyGallery(kind, delta));
  };
  bindStep('#char-prev', 'char', -1);
  bindStep('#char-next', 'char', 1);
  bindStep('#board-prev', 'board', -1);
  bindStep('#board-next', 'board', 1);
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const lobby = $('#screen-lobby');
      if (lobby && !lobby.classList.contains('active')) return;
      if (lobbyTab === 'char') centerGalleryCard($('#char-viewport'), '.char-card.selected', false);
      else if (lobbyTab === 'board') centerGalleryCard($('#board-viewport'), '.board-card.selected', false);
    }, 160);
  });
}

function renderLobby() {
  const grid = $('#char-grid');
  grid.innerHTML = '';
  meta.characters.forEach((c) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'char-card';
    btn.dataset.id = c.id;
    btn.title = `${c.name} · ${c.age}岁 · ${c.job}`;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', 'false');
    btn.setAttribute('aria-label', `${c.name}，${c.age}岁，${c.job}`);
    btn.innerHTML = `
      <span class="char-thumb">
        <img src="${lobbyAsset(c.thumb)}" alt="" loading="lazy">
        <span class="char-check">✓</span>
      </span>
      <span class="char-icon-name">${escapeHtml(c.name)}</span>`;
    btn.addEventListener('click', () => selectAvatar(c.id));
    grid.appendChild(btn);
  });
  const boards = (meta.boards && meta.boards.length) ? meta.boards : [meta.board];
  selectedBoard = meta.default_board || (boards[0] && boards[0].id) || null;
  const row = $('#board-row');
  row.innerHTML = '';
  boards.forEach((b) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'board-card';
    btn.dataset.board = b.id;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', 'false');
    btn.setAttribute('aria-label', b.name);
    const sheriff = boardHasSheriff(b);
    btn.innerHTML = `
      <span class="board-top"><span class="board-badge">${b.players} 人</span>${sheriff ? '<span class="board-sheriff">★ 警长</span>' : ''}</span>
      <span class="board-name">${escapeHtml(shortBoardLabel(b))}</span>`;
    btn.addEventListener('click', () => selectBoard(b.id));
    row.appendChild(btn);
  });
  renderBoardUI();
  renderLlmRow();
  renderFaceEngineRow();
  const first = meta.characters[0];
  if (first) selectAvatar(first.id, { snap: false });
  else updateStartBtn();
  setLobbyTab(lobbyTab, { smooth: false });
  requestAnimationFrame(() => centerGalleryCard($('#char-viewport'), '.char-card.selected', false));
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
    btn.innerHTML = `
      <div class="llm-name">${escapeHtml(m.name)}${m.default ? '<span class="llm-def">默认</span>' : ''}</div>
      <div class="llm-sub">${escapeHtml(m.desc || '')}</div>
      <div class="llm-model">${escapeHtml(m.model || '')}</div>`;
    btn.addEventListener('click', () => { selectedLlm = m.id; renderLlmUI(); });
    row.appendChild(btn);
  });
  renderLlmUI();
}

function renderLlmUI() {
  $$('.llm-card').forEach((el) => el.classList.toggle('selected', el.dataset.llm === selectedLlm));
  const lc = $('#llm-count');
  if (lc && meta && meta.ai_mode === 'stub') lc.textContent = '当前为启发式测试模式（未接大模型）';
  renderThinkRow();
  updateLobbyAdvSummary();
}

function renderThinkRow() {
  const row = $('#think-row');
  if (!row) return;
  const cur = ((meta && meta.llms) || []).find((x) => x.id === selectedLlm);
  const opts = (meta && meta.thinking_options) || [];
  if (!cur || !cur.thinking || !opts.length) { row.hidden = true; row.innerHTML = ''; updateLobbyAdvSummary(); return; }
  row.hidden = false;
  const def = meta.default_thinking || 'high';
  row.innerHTML = `<span class="think-label">思考强度</span>` + opts.map((o) => `
    <button type="button" class="think-pill${o.id === selectedThinking ? ' selected' : ''}" data-think="${escapeHtml(o.id)}" title="${escapeHtml(o.desc || '')}">
      ${escapeHtml(o.name)}${o.id === def ? ' · 默认' : ''}
    </button>`).join('');
  $$('.think-pill', row).forEach((b) => b.addEventListener('click', () => {
    selectedThinking = b.dataset.think;
    renderThinkRow();
    updateLobbyAdvSummary();
  }));
}

function renderFaceEngineRow() {
  const row = $('#face-engine-row');
  if (!row) return;
  const opts = [
    { id: 'standard', name: '全量版', tag: 'RealFaceXG', sub: '服务端实时口型 · 表情更细腻', state: '按需启动' },
    { id: 'lite', name: '轻量版', tag: '默认', sub: '浏览器 WebGL2 渲染 · 高并发省算力', state: '浏览器渲染' },
  ];
  row.innerHTML = opts.map((o) => `
    <button type="button" class="face-card" data-face-engine="${o.id}" aria-pressed="false">
      <span class="fc-title">${o.name}<span class="fc-tag">${o.tag}</span></span>
      <span class="fc-sub">${o.sub}</span>
      <span class="fc-state" id="fc-state-${o.id}">${o.state}</span>
    </button>`).join('');
  $$('.face-card', row).forEach((b) => b.addEventListener('click', () => selectFaceEngine(b.dataset.faceEngine)));
  renderFaceEngineUI();
}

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
  const f = health && health.face;
  const ready = faceStandardReady(f);
  const stStd = $('#fc-state-standard');
  if (stStd) stStd.textContent = ready ? '已就绪' : (faceEngineBusy || (f && f.alive) ? '加载中…' : ((faceEngineError || (f && f.error)) ? '启动失败' : '按需启动'));
  const stLite = $('#fc-state-lite');
  if (stLite) stLite.textContent = '浏览器渲染';
  const hint = $('#face-engine-hint');
  if (hint) {
    hint.title = '';
    if (!usable) {
      hint.textContent = '服务端已关闭数字人（--no-face）';
    } else if (eng === 'standard') {
      if (ready) hint.textContent = (f && f.load_s) ? `全量版 · RealFaceXG 已就绪（${Number(f.load_s).toFixed(1)}s）` : '全量版 · RealFaceXG 已就绪';
      else if (faceEngineBusy || (f && f.alive)) hint.textContent = '全量版加载中…（首次约 2–8 秒）';
      else if (faceEngineError || (f && f.error)) { hint.textContent = '全量版启动失败，可切回轻量版'; hint.title = faceEngineError || (f && f.error) || ''; }
      else hint.textContent = '全量版 · 服务端实时口型';
    } else {
      hint.textContent = '轻量版 · 浏览器 WebGL2 渲染';
    }
  }
  updateLobbyAdvSummary();
}

function selectFaceEngine(mode) {
  if (mode !== 'lite' && mode !== 'standard') return;
  if (!faceServerEnabled()) return;
  selectedFaceEngine = mode;
  faceEngineError = '';
  persistFaceEngine(mode);
  faceReady = computeFaceReady();
  if (face.inited) face.release();
  renderFaceEngineUI();
  renderServices();
  if (typeof rebuildChatFaceForEngine === 'function') rebuildChatFaceForEngine();
  if (mode === 'standard' && !faceStandardReady(health && health.face)) ensureStandardWorker();
}

function ensureStandardWorker() {
  if (faceEnsurePromise) return faceEnsurePromise;
  faceEnsurePromise = (async () => {
    faceEngineBusy = true;
    faceEngineError = '';
    renderFaceEngineUI();
    try {
      const res = await api('POST', 'api/face/standard', {});
      if (!res.ok) {
        faceEngineError = (res.data && res.data.error) || '全量版启动失败';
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
      faceEngineError = String((e && e.message) || e || '全量版启动失败');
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
  const f = health && health.face;
  if (!f || f.enabled === false || f.mode === 'off') return;
  if (effectiveFaceEngine() !== 'standard') return;
  if (faceStandardReady(f)) return;
  if (faceEngineError) return;
  ensureStandardWorker();
}

function currentBoard() {
  if (!meta) return null;
  const boards = (meta.boards && meta.boards.length) ? meta.boards : [meta.board];
  return boards.find((b) => b.id === selectedBoard) || meta.board || boards[0];
}

function roleTone(name) {
  const s = String(name || '');
  if (/狼/.test(s)) return 'wolf';
  if (/狼人|狼王/.test(s)) return 'wolf';
  if (/平民|村民/.test(s)) return 'civ';
  return 'god';
}

function boardIllustration(b) {
  const seats = b.seats || [];
  const hasWolfKing = seats.some((x) => /狼王/.test(x.name));
  const hasGuard = seats.some((x) => /守卫/.test(x.name));
  const hasIdiot = seats.some((x) => /白痴/.test(x.name));
  const sheriff = boardHasSheriff(b);
  const accent = hasWolfKing ? '#f08f7c' : hasGuard ? '#8ec5ff' : hasIdiot ? '#b7a6ff' : sheriff ? '#f0c36e' : '#e8b96a';
  const sky1 = hasWolfKing ? '#1e0b15' : sheriff ? '#141126' : '#071023';
  const sky2 = hasWolfKing ? '#3d1d2d' : sheriff ? '#282043' : '#183057';
  const roleMeta = {
    '狼人': ['狼', '#f08f7c'], '狼王': ['狼王', '#ff9a83'], '预言家': ['预', '#f3d8a8'],
    '女巫': ['巫', '#c4b1ff'], '猎人': ['猎', '#f0b084'], '守卫': ['守', '#8ec5ff'],
    '白痴': ['白', '#d5c8ff'], '平民': ['民', '#b9c4d8'],
  };
  const n = seats.length;
  const perRow = n > 6 ? 4 : Math.max(1, Math.ceil(n / 2));
  const tokens = seats.map((s, i) => {
    const m = roleMeta[s.name] || [String(s.name || '?').slice(0, 1), '#b9c4d8'];
    const size = m[0].length > 1 ? 10 : 15;
    const row = Math.floor(i / perRow);
    const col = i % perRow;
    const x = 140 + col * 52;
    const y = 326 + row * 54;
    return `<g class="role-token" transform="translate(${x} ${y})">
      <circle cy="2" r="19" fill="#04070d" opacity="0.55"/>
      <circle r="18" fill="rgba(7,10,18,.9)" stroke="${m[1]}" stroke-width="1.6"/>
      <text y="${m[0].length > 1 ? 4 : 5}" text-anchor="middle" font-size="${size}" font-weight="700" fill="${m[1]}" font-family="'Songti SC','STSong','Noto Serif SC',serif">${escapeHtml(m[0])}</text>
      <text y="27" text-anchor="middle" font-size="10" fill="#c3cee1">×${s.count}</text>
    </g>`;
  }).join('');
  const starPts = [[32,42,1.2,.5],[74,84,1.7,.7],[112,34,1,.38],[150,66,1.3,.58],[196,26,1.1,.45],[236,78,1.5,.58],
    [276,40,1.2,.5],[312,94,1,.4],[350,30,1.3,.48],[392,70,1.1,.4],[438,34,1.5,.55],[486,182,1.2,.35],
    [556,52,1.4,.5],[604,92,1.2,.5],[618,38,1,.36],[576,142,1,.34],[48,132,1.2,.42],[98,176,1.4,.36],
    [276,138,1.1,.34],[348,110,1.1,.3],[526,208,1,.3],[152,112,1,.32],[612,182,1.1,.3],[330,188,1,.26]]
    .map(([x, y, r, o]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="#e6efff" opacity="${o}"/>`).join('');
  const embers = [[446,196,2],[468,236,1.5],[398,250,1.4],[554,178,1.6],[372,292,1.5],[590,244,1.2],[418,264,1.2],[332,224,1.1]]
    .map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${accent}" opacity=".45"/>`).join('');
  return `<svg viewBox="0 0 640 420" preserveAspectRatio="xMidYMax slice" role="img" aria-label="${escapeHtml(b.name)} 版型插图">
    <defs>
      <linearGradient id="bdSky" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${sky1}"/><stop offset=".52" stop-color="${sky2}"/><stop offset="1" stop-color="#060a13"/>
      </linearGradient>
      <radialGradient id="bdMoonGlow"><stop offset="0" stop-color="${accent}" stop-opacity=".45"/><stop offset=".42" stop-color="${accent}" stop-opacity=".14"/><stop offset="1" stop-color="${accent}" stop-opacity="0"/></radialGradient>
      <radialGradient id="bdMoon" cx=".36" cy=".34" r=".72"><stop offset="0" stop-color="#fff9e6"/><stop offset=".62" stop-color="#f3d8a8"/><stop offset="1" stop-color="#d8a655"/></radialGradient>
      <linearGradient id="bdFar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1b2d52"/><stop offset="1" stop-color="#0a1325"/></linearGradient>
      <linearGradient id="bdMid" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0d1830"/><stop offset="1" stop-color="#070d1a"/></linearGradient>
      <linearGradient id="bdHill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0b1425"/><stop offset="1" stop-color="#04070e"/></linearGradient>
      <linearGradient id="bdFade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#05070e" stop-opacity="0"/><stop offset="1" stop-color="#05070e" stop-opacity=".92"/></linearGradient>
      <linearGradient id="bdRiver" x1="0" y1="0" x2=".7" y2="1"><stop offset="0" stop-color="${accent}" stop-opacity=".34"/><stop offset=".55" stop-color="#7ea9df" stop-opacity=".14"/><stop offset="1" stop-color="#7ea9df" stop-opacity="0"/></linearGradient>
      <radialGradient id="bdVig" cx=".5" cy=".44" r=".78"><stop offset=".55" stop-color="#03060c" stop-opacity="0"/><stop offset="1" stop-color="#03060c" stop-opacity=".6"/></radialGradient>
    </defs>
    <rect width="640" height="420" fill="url(#bdSky)"/>
    ${starPts}
    <ellipse cx="404" cy="98" rx="230" ry="104" fill="${accent}" opacity=".055"/>
    <circle cx="492" cy="112" r="142" fill="url(#bdMoonGlow)"/>
    <circle cx="492" cy="112" r="54" fill="none" stroke="${accent}" stroke-opacity=".24" stroke-width="1.2"/>
    <circle cx="492" cy="112" r="46" fill="url(#bdMoon)"/>
    <circle cx="474" cy="96" r="11" fill="#c18e45" opacity=".16"/>
    <circle cx="508" cy="128" r="15" fill="#c18e45" opacity=".13"/>
    <circle cx="502" cy="86" r="7" fill="#c18e45" opacity=".14"/>
    <circle cx="470" cy="130" r="5" fill="#c18e45" opacity=".12"/>
    <g fill="#dfe9ff" opacity=".09">
      <path d="M356 136 Q388 122 424 132 Q456 140 494 132 Q520 126 548 136 Q516 148 478 146 Q438 144 400 148 Q372 150 356 136 Z"/>
      <path d="M60 190 Q104 178 148 188 Q186 196 224 188 Q190 204 142 200 Q102 198 60 190 Z"/>
    </g>
    <path d="M0 270 L54 216 L104 250 L162 192 L222 244 L282 204 L344 250 L406 202 L468 242 L528 210 L640 262 L640 420 L0 420 Z" fill="url(#bdFar)" opacity=".92"/>
    <path d="M0 298 L92 258 L178 284 L262 250 L346 288 L432 254 L520 286 L640 256 L640 420 L0 420 Z" fill="url(#bdMid)" opacity=".98"/>
    <g fill="#080e1b">
      <rect x="146" y="286" width="52" height="36"/><path d="M137 288 L172 258 L207 288 Z"/><rect x="189" y="266" width="8" height="18"/>
      <rect x="212" y="298" width="46" height="30"/><path d="M204 300 L235 274 L266 300 Z"/>
      <rect x="264" y="272" width="26" height="58"/><path d="M260 274 L277 228 L294 274 Z"/><rect x="275" y="214" width="4" height="16"/>
      <rect x="298" y="290" width="56" height="36"/><path d="M290 292 L326 260 L362 292 Z"/><rect x="342" y="258" width="7" height="20"/>
    </g>
    <g fill="#f3c56e" opacity=".86">
      <rect x="158" y="296" width="8" height="11" rx="1"/><rect x="178" y="296" width="8" height="11" rx="1"/>
      <rect x="224" y="308" width="7" height="10" rx="1"/><rect x="242" y="308" width="7" height="10" rx="1"/>
      <rect x="272" y="286" width="6" height="12" rx="1"/>
      <rect x="312" y="302" width="8" height="10" rx="1"/><rect x="334" y="302" width="8" height="10" rx="1"/>
    </g>
    <g fill="#070d18">
      <path d="M20 318 L34 270 L48 318 Z"/><path d="M14 296 L34 244 L54 296 Z"/>
      <path d="M52 322 L68 264 L84 322 Z"/><path d="M46 294 L68 232 L90 294 Z"/>
      <path d="M88 326 L100 286 L112 326 Z"/>
      <path d="M374 318 L386 278 L398 318 Z"/><path d="M402 324 L412 292 L422 324 Z"/>
      <path d="M112 330 L122 296 L132 330 Z"/>
    </g>
    <path d="M0 318 Q112 290 236 312 Q360 336 492 300 Q570 280 640 292 L640 360 Q540 346 420 352 Q240 362 0 346 Z" fill="#a9c1e8" opacity=".05"/>
    <path d="M0 334 Q130 300 258 326 Q390 352 640 306 L640 420 L0 420 Z" fill="url(#bdHill)"/>
    <path d="M332 332 Q346 348 324 365 Q306 380 326 420 L388 420 Q350 386 372 368 Q394 350 356 332 Z" fill="url(#bdRiver)"/>
    <path d="M342 344 Q350 362 334 380 Q320 396 344 420 L356 420 Q334 394 348 378 Q366 358 350 344 Z" fill="${accent}" opacity=".1"/>
    <path d="M452 334 Q496 314 556 306 L640 294 L640 420 L424 420 Z" fill="#04070d"/>
    <g fill="#04070d">
      <path d="M542 300 Q566 288 588 268 Q596 288 578 306 Q562 322 546 318 Z"/>
      <path d="M500 296 Q512 270 536 268 Q556 270 562 288 Q566 300 558 314 L562 338 L550 338 L545 314 Q528 318 512 304 L508 338 L495 338 L499 312 Q491 308 486 298 L476 292 L491 290 L494 278 Z"/>
      <path d="M514 274 Q507 254 498 238 L484 220 L495 222 L479 198 L499 208 Q520 218 530 238 Q535 250 526 266 Z"/>
      <path d="M494 212 L496 188 L511 210 Z"/>
      <path d="M479 218 L456 214 L477 230 Z"/>
    </g>
    <circle cx="512" cy="236" r="2.1" fill="${accent}" opacity=".95"/>
    <path d="M0 340 Q150 376 306 358 Q470 338 640 352 L640 420 L0 420 Z" fill="url(#bdFade)"/>
    ${embers}
    <rect width="640" height="420" fill="url(#bdVig)" pointer-events="none"/>
    ${tokens}
  </svg>`;
}

function renderBoardUI() {
  const b = currentBoard();
  if (!b) return;
  $$('.board-card').forEach((el) => {
    const on = el.dataset.board === b.id;
    el.classList.toggle('selected', on);
    el.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  const boards = (meta.boards && meta.boards.length) ? meta.boards : [meta.board];
  const bIdx = Math.max(0, boards.findIndex((x) => x.id === b.id));
  const bCounter = $('#board-counter');
  if (bCounter) bCounter.textContent = `${String(bIdx + 1).padStart(2, '0')} / ${String(boards.length).padStart(2, '0')}`;
  const bCount = $('#board-count');
  if (bCount) bCount.textContent = `左右滑动 · ${boards.length} 个版型`;
  const eyebrow = $('#lobby-eyebrow');
  if (eyebrow) eyebrow.textContent = b.eyebrow || b.name || '';
  const title = $('#board-title');
  if (title) title.textContent = b.name || '';
  const subtitle = $('#board-subtitle');
  if (subtitle) subtitle.textContent = b.subtitle || '';
  const roster = $('#board-roster');
  if (roster) {
    roster.innerHTML = (b.seats || []).map((x) => `<span class="roster-pill ${roleTone(x.name)}">${escapeHtml(x.name)}<em>×${x.count}</em></span>`).join('');
  }
  const art = $('#board-art');
  if (art) {
    art.innerHTML = boardIllustration(b);
    art.setAttribute('aria-label', `${b.name} 版型插图`);
  }
  const blurb = $('#lobby-blurb');
  if (blurb) {
    const mechanics = (b.chips || []).join('；');
    blurb.textContent = `${b.subtitle || b.eyebrow || b.name}。${mechanics ? `核心机制：${mechanics}。` : ''}本局共 ${b.players} 名玩家，你与其余 ${b.players - 1} 位 AI 玩家同桌，拿到隐藏身份后即可开始推理。`;
  }
  const chips = $('#lobby-chips');
  if (chips) chips.innerHTML = (b.chips || []).map((c) => `<span class="chip">${escapeHtml(c)}</span>`).join('');
  const sub = $('#lobby-sub');
  if (sub) sub.textContent = `1 名玩家 + ${b.players - 1} 名 AI 玩家 · RealFaceXG 实时数字人 · ${b.players} 人局`;
  const rulesTitle = $('#rules-title');
  if (rulesTitle) rulesTitle.textContent = `${b.name} 规则`;
  const rulesText = $('#rules-text');
  if (rulesText) rulesText.textContent = b.rules_text || meta.rules_md || '';
  const cCount = $('#lobby-count');
  if (cCount) cCount.textContent = `左右滑动选人 · ${meta.characters.length} 位`;
  const navBoard = $('#nav-board-val');
  if (navBoard) navBoard.textContent = `${b.players} 人 · ${shortBoardLabel(b)}${boardHasSheriff(b) ? ' · 警长' : ''}`;
  const spMeta = $('#side-picked-meta');
  if (spMeta) spMeta.textContent = `${b.players} 人局 · ${shortBoardLabel(b)}${boardHasSheriff(b) ? ' · 警长' : ''}`;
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

function selectAvatar(id, opts = {}) {
  selectedAvatar = id;
  const chars = (meta && meta.characters) || [];
  const idx = chars.findIndex((x) => x.id === id);
  $$('.char-card').forEach((el) => {
    const on = el.dataset.id === id;
    el.classList.toggle('selected', on);
    el.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  const c = chars.find((x) => x.id === id);
  const preview = $('#picked-preview');
  if (c) {
    if (preview) {
      preview.innerHTML = `<div class="picked-preview">
        <img src="${lobbyAsset(c.thumb)}" alt="">
        <div><div class="pp-name">${escapeHtml(c.name)}</div>
        <div class="pp-sub">${c.age}岁 · ${escapeHtml(c.job)} · ${escapeHtml(c.tagline)}</div></div></div>`;
    }
    const nameEl = $('#char-name');
    if (nameEl) nameEl.textContent = c.name;
    const metaEl = $('#char-meta');
    if (metaEl) metaEl.textContent = `${c.age}岁 · ${escapeHtml(c.job)} · ${escapeHtml(c.tagline)}`;
    const heroImg = $('#char-hero-img');
    if (heroImg) {
      heroImg.src = lobbyAsset(c.portrait || c.thumb);
      heroImg.alt = c.name;
    }
    const ambient = $('#char-ambient');
    if (ambient) ambient.style.backgroundImage = `url("${lobbyAsset(c.portrait || c.thumb)}")`;
    const personaEl = $('#char-persona');
    if (personaEl) {
      personaEl.textContent = c.persona || c.style || '';
      personaEl.title = [c.persona, c.style].filter(Boolean).join('\n');
    }
    const chatLabel = $('#btn-char-chat-label');
    if (chatLabel) chatLabel.textContent = `和 ${c.name} 聊聊`;
    const chatBtn = $('#btn-char-chat');
    if (chatBtn) chatBtn.setAttribute('aria-label', `和 ${c.name} 对话`);
    const sideImg = $('#side-picked-img');
    if (sideImg) { sideImg.src = lobbyAsset(c.thumb); sideImg.alt = ''; }
    const sideName = $('#side-picked-name');
    if (sideName) sideName.textContent = c.name;
    const navChar = $('#nav-char-val');
    if (navChar) navChar.textContent = `${c.name} · ${c.job}`;
  }
  const counter = $('#char-counter');
  if (counter && idx >= 0) counter.textContent = `${String(idx + 1).padStart(2, '0')} / ${String(chars.length).padStart(2, '0')}`;
  if (opts.snap !== false) centerGalleryCard($('#char-viewport'), '.char-card.selected', true);
  updateStartBtn();
  syncPresence();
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
  const stdLoading = !stdReady && (faceEngineBusy || f.alive === true);
  const faceSvc = (eng === 'off' || f.enabled === false || f.mode === 'off')
    ? `<div class="svc"><span class="dot bad"></span>数字人<b>已关闭</b></div>`
    : (eng === 'standard'
      ? `<div class="svc"><span class="dot ${stdReady ? 'ok' : (stdLoading ? 'wait' : 'bad')}"></span>RealFace 全量版<b>${stdReady ? '就绪' : (stdLoading ? '加载中…' : '未启动')}</b></div>`
      : `<div class="svc"><span class="dot ${h.face ? 'ok' : 'wait'}"></span>RealFace 轻量版<b>浏览器渲染</b></div>`);
  const asr = h.asr || {};
  const llmRows = engines.length
    ? engines.map((e) => `<div class="svc"><span class="dot ${e.ok ? 'ok' : 'bad'}"></span>${escapeHtml(e.name || e.id)}<b>${e.ok ? '在线' : '离线'}</b></div>`).join('')
    : `<div class="svc"><span class="dot ${llm.ok ? 'ok' : (llmStub ? 'wait' : 'bad')}"></span>
      AI 决策<b>${llm.ok ? 'Qwen4 · 在线' : (llmStub ? '启发式模式' : '离线')}</b></div>`;
  const asrTxt = asr.ready ? 'Qwen3-ASR · 就绪' : (asr.enabled === false ? '未启用' : (asr.alive ? '加载中…' : '未启动'));
  el.innerHTML = `${llmRows}
    <div class="svc"><span class="dot ${ttsOk ? 'ok' : 'bad'}"></span>
      语音合成<b>${ttsOk ? 'Qwen3-TTS · 在线' : '不可用'}</b></div>
    <div class="svc"><span class="dot ${asr.ready ? 'ok' : (asr.alive ? 'wait' : 'bad')}"></span>
      语音识别<b>${asrTxt}</b></div>
    ${faceSvc}`;
  updateLobbyAdvSummary();
}

async function refreshHealth(opts = {}) {
  const wasReady = faceReady;
  try {
    const r = await fetch(opts.fresh ? 'api/health?fresh=1' : 'api/health');
    health = await r.json();
  } catch (e) {
    health = null;
  }
  ttsAvailable = !!(health && health.tts && health.tts.available && health.tts.enabled !== false);
  faceReady = computeFaceReady();
  if (faceReady && !wasReady && sid) face.refreshPreview();
  renderFaceEngineUI();
  renderServices();
  maybeAutoEnsureStandard();
  if (typeof syncChatFaceEngine === 'function') syncChatFaceEngine();
  updateSoundBtn();
  return health;
}

function updateSoundBtn() {
  const btn = $('#btn-sound');
  if (btn) btn.textContent = soundOn ? '🔊 声音' : '🔇 静音';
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

// ------------------------------ 开局 / 恢复 ------------------------------
async function startGame() {
  if (!selectedAvatar || !meta) return;
  if (chatState.open) closeLobbyChat();
  audio.ensure();
  const btn = $('#btn-start');
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = '正在入座…';
  try {
    const res = await api('POST', 'api/game/new', {
      avatar: selectedAvatar, board: selectedBoard || undefined, engine: selectedLlm || undefined,
      thinking: selectedThinking || undefined, ui: 'v1',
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
  const endVip = $('#end-vip');
  if (endVip) { endVip.hidden = true; endVip.innerHTML = ''; }
  face.person = null;
  cancelRecording();
  if (face.inited) { try { face.renderer?.stop(); } catch (e) {} }
  const hint = $('#stage-face-hint');
  if (hint) hint.hidden = true;
  $('#seats').innerHTML = '';
  if ($('#draft-wrap')) $('#draft-wrap').hidden = true;
  $('#log').innerHTML = '';
  $('#dock').innerHTML = '';
  $('#overlay-end').hidden = true;
  $('#narrator-banner').hidden = true;
  $('#me-card').innerHTML = '';
  $('#stage-bubble').className = 'stage-bubble';
  $('#stage-text').textContent = '天黑请闭眼……';
  $('#stage-seat').textContent = '—';
  $('#stage-name').textContent = '等待开局';
  $('#stage-tag').hidden = true;
  const sp = $('#stage-photo');
  sp.hidden = true;
  sp.removeAttribute('src');
  // 轻量版画布由 WebGL2 持有，不能取 2d 上下文（取了会锁死 canvas）；模式未定前也不碰。
  if (face.mode === 'standard') $('#stage-face').getContext('2d')?.clearRect(0, 0, 448, 448);
}

function enterGameScreen() {
  $('#screen-lobby').classList.remove('active');
  $('#screen-game').classList.add('active');
  face.init();
}

function backToLobby() {
  history.replaceState(null, '', location.pathname);
  location.reload();
}

let resumeRetryTimer = 0;
let resumeRetryCount = 0;

// 恢复成功：用 /state 的返回把整个牌桌重新铺开（刷新 / 断线重连共用）
function applyResume(sid0, data) {
  if (resumeRetryTimer) { clearTimeout(resumeRetryTimer); resumeRetryTimer = 0; }
  resumeRetryCount = 0;
  sid = sid0;
  resetGameView();
  state = data.state;
  need = data.need || null;
  serverBusy = !!data.busy;
  // 历史事件不重放语音：从当前事件序号开始只接收之后的新事件（轮询用 ?since= 补齐）
  lastEvId = typeof data.ev_seq === 'number' ? data.ev_seq : 0;
  enterGameScreen();
  loadDraft();
  face.show(state.human.char);
  buildSeats();
  renderMeCard();
  renderHud();
  renderLogFromState();
  syncSeatsFromState();
  if (state.finished) { showEndOverlay(); return true; }
  if (serverBusy) {
    // 上次的动作 / AI 推演还在后端进行：不重复发 advance，进入轮询等待结果（新事件按 since 补齐）
    setDockBusy('AI 玩家正在思考中…（可稍候，页面会自动同步）', false, true);
    startPolling();
    return true;
  }
  if (need) { renderNeed(need); return true; }
  setDockBusy('正在恢复对局…', false, true);
  moreSlice = true;
  pumpAdvance();
  return true;
}

// 刷新 / 重连时遇到网络抖动、代理 5xx、超时：保留 #g= 不清 hash，后台每 2s 自动重试，直到恢复或对局 404。
function scheduleResumeRetry(sid0) {
  if (resumeRetryTimer) return;
  const tick = async () => {
    resumeRetryTimer = 0;
    if (sid) return; // 已恢复
    resumeRetryCount += 1;
    const r = await api('GET', `api/game/${sid0}/state`);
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
  const r = await api('GET', `api/game/${sid0}/state`);
  if (r.ok && r.data && r.data.state && !r.data.error) return applyResume(sid0, r.data);
  // 只有后端明确说“对局不存在”（404）才清 hash 回大厅；
  // 网络瞬断（status 0）/ 5xx 不清 hash —— 否则刷新一下就掉回大厅，看起来就是“刷新无法恢复”。
  if (r.status === 404) {
    history.replaceState(null, '', location.pathname);
    return false;
  }
  toast('与服务器的连接中断，正在自动重连…', true, 2500);
  scheduleResumeRetry(sid0);
  return true;
}

// ------------------------------ 响应与事件队列 ------------------------------
// 按事件 id 去重：同一个事件可能同时出现在 /action、/advance 的响应与 /state?since= 轮询里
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

// 最多预取到“当前播放中的一片 + 前面 1 片（约 1 位 AI 发言/行动）”，绝不连续往后推演：
// 真 AI 对局里一片就是一次发言/行动/投票波，预取两片以上就会让服务器进度远远跑在语音前面。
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
    // 后端还在推演（别的请求在途 / 刷新后碰到）：进入轮询，不再叠发请求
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

// 切片推进泵：每次只请求一片（≤1 批 LLM），事件到手后先排队播放；
// 下一片只在本片开始播放后预取（最多提前 1 片），不会连续把后面几天都推完。
async function pumpAdvance() {
  if (pumping || exploding || serverBusy || !sid || !state) return;
  if (state.finished || need || !moreSlice) return;
  const myEpoch = playEpoch;
  const mySid = sid;
  pumping = true;
  try {
    const r = await api('POST', `api/game/${sid}/advance`, {});
    // 已被自爆打断 / 换局：这一片（属于被终止的白天）的返回直接作废，不再播放
    if (sid !== mySid || playEpoch !== myEpoch) return;
    if (!r.ok || !r.data || r.data.error) {
      // 网络抖动 / 代理超时：后端可能仍在推演，交给轮询恢复（期间新事件可用 ?since 补发）
      toast((r.data && r.data.error) || '推进失败，正在重试…', true);
      serverBusy = true;
      startPolling(1500);
      return;
    }
    const d = r.data;
    if (d.busy) {           // 别的请求（另一标签页 / 旧页面）正在推进：轮询等它的结果
      serverBusy = true;
      startPolling();
      return;
    }
    serverBusy = false;
    moreSlice = false;
    applyResponse(d);       // 事件 + 状态屏障入队；下一次预取在快照应用/队列处理时触发
  } finally {
    pumping = false;
    if (sid === mySid && playEpoch === myEpoch) {
      maybePumpAdvance();
    } else if (sid === mySid && playEpoch !== myEpoch && !exploding && state && !state.finished && !need && moreSlice) {
      // 自爆打断：在途切片作废后若当前局势仍需推进（例如自爆响应先到、旧切片返回后到），在这里补泵一次
      pumpAdvance();
    }
  }
}

// 后端思考中轮询：每 1.2s 拉一次 /state?since=<lastEvId>，把在途切片新产生的事件补上；
// busy=False 后按最新状态继续主流程（没轮到人类就继续切片推进）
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
    const r = await api('GET', `api/game/${sid}/state?since=${lastEvId}`);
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
  if (exploding) return;      // 自爆打断中：由 explodeNow 的响应接手推进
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
    // 播放队列放完了，但后端下一片还在生成：显示等待提示，生成完会自动入队继续播
    setDockBusy('AI 玩家正在思考中…', false, true);
    return;
  }
  if (moreSlice) {
    maybePumpAdvance();
    return;
  }
  // 兜底（恢复对局 / 旧状态没带 more 标记）：没轮到人类也没结束 → 主动拉一片推进
  moreSlice = true;
  maybePumpAdvance();
}

// ------------------------------ 事件播放 ------------------------------
function setStageMeta(seatLabel, name, tag) {
  $('#stage-seat').textContent = seatLabel;
  $('#stage-name').textContent = name;
  const tagEl = $('#stage-tag');
  if (tag) { tagEl.textContent = tag; tagEl.hidden = false; } else { tagEl.hidden = true; }
}

function setBubble(text, cls = '') {
  const bubble = $('#stage-bubble');
  bubble.className = 'stage-bubble' + (cls ? ' ' + cls : '');
  $('#stage-text').textContent = text;
  bubble.scrollTop = 0;
}

function seatEl(seat) {
  return $(`.seat[data-seat="${seat}"]`);
}

function seatName(seat) {
  if (!state) return '';
  const p = state.seats.find((x) => x.seat === seat);
  return p ? p.name : '';
}

function clearSpeaking() {
  $$('.seat.is-speaking').forEach((el) => el.classList.remove('is-speaking'));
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

async function handleNarrator(ev) {
  clearSpeaking();
  if (ev.text.includes('天黑请闭眼')) clearVotes();
  $('#narrator-banner').hidden = false;
  $('#narrator-text').textContent = ev.text;
  setStageMeta('法官', '播报', null);
  setBubble(ev.text, 'narrator');
  appendLog(`[第${ev.round}轮] ${ev.text}`, 'l-narrator');
  await playNarratorEvent(ev);
  $('#narrator-banner').hidden = true;
}

function speechLogLine(ev) {
  const labels = { speech: '发言', pk: 'PK发言', last_words: '遗言', hunter_shot: '猎人宣言',
    sheriff: '警上发言', sheriff_pk: '警长PK发言' };
  if (ev.kind === 'wolf_chat') return `狼队密聊 ${ev.seat}号 ${ev.name}：${ev.text}`;
  const label = ev.kind === 'hunter_shot' && ev.rname ? `${ev.rname}宣言` : (labels[ev.kind] || '发言');
  return `第${ev.round}天 ${label} ${ev.seat}号 ${ev.name}：${ev.text}`;
}

async function handleSpeech(ev) {
  $('#narrator-banner').hidden = true;
  clearSpeaking();
  const el = seatEl(ev.seat);
  if (el) el.classList.add('is-speaking');
  face.show(ev.char);
  const tagMap = { speech: '正在发言', pk: 'PK 发言', last_words: '遗言', hunter_shot: '猎人宣言', wolf_chat: '狼人密语',
    sheriff: '警上发言', sheriff_pk: '警长PK发言' };
  const tag = ev.kind === 'hunter_shot' && ev.rname ? `${ev.rname}宣言` : (tagMap[ev.kind] || '正在发言');
  setStageMeta(`${ev.seat}号`, ev.name + (ev.mine ? '（你）' : ''), tag);
  setBubble(ev.text, ev.kind === 'wolf_chat' ? 'whisper' : '');
  appendLog(speechLogLine(ev), ev.kind === 'wolf_chat' ? 'l-whisper' : 'l-speech');
  await playSpeechEvent(ev);
  clearSpeaking();
}

async function handleDeath(ev) {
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
  const el = seatEl(ev.seat);
  if (el) el.classList.add('is-revealed', 'is-idiot');
  if (state) {
    const p = state.seats.find((x) => x.seat === ev.seat);
    if (p) { p.role = 'idiot'; p.role_name = '白痴'; p.role_camp = 'good'; p.idiot_revealed = true; }
  }
  appendLog(`第${ev.round}天 ${ev.seat}号 ${seatName(ev.seat)} 翻开【白痴】身份牌：免除本次放逐，但从此失去投票权`, 'l-system');
  await waitSkip(420);
}

// 狼人自爆：亮明身份立即出局 → 当天剩余发言与投票终止 → 直接进入黑夜
async function handleExplode(ev) {
  clearSpeaking();
  $('#narrator-banner').hidden = true;
  if (state) {
    const p = state.seats.find((x) => x.seat === ev.seat);
    if (p) { p.role = ev.role; p.role_name = ev.role_name; p.role_camp = 'wolf'; p.alive = false; }
  }
  const el = seatEl(ev.seat);
  if (el) el.classList.add('is-dead', 'is-revealed');
  syncSeatsFromState();
  setStageMeta(`${ev.seat}号`, ev.name + (ev.human ? '（你）' : ''), '💥 自爆');
  setBubble(`💥 ${ev.seat}号 ${ev.name} 自爆——亮明身份【${ev.role_name}】！当天剩余发言与投票全部终止，直接进入黑夜。`, 'explode');
  appendLog(`第${ev.round}天 ${ev.seat}号 ${ev.name} 自爆（身份：${ev.role_name}）→ 当天剩余发言与投票终止，直接进入黑夜`, 'l-explode');
  await waitSkip(1600);
}

async function handleVote(ev) {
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
  setStageMeta(`${ev.seat}号`, ev.name || seatName(ev.seat), '👮 当选警长');
  await waitSkip(500);
}

async function handleSheriffLost(ev) {
  if (state && state.sheriff) { state.sheriff.seat = null; state.sheriff.status = 'lost'; }
  $$('.seat').forEach((el) => el.classList.remove('is-sheriff'));
  syncSeatsFromState();
  await waitSkip(300);
}

async function handleSheriffTransfer(ev) {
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

// ------------------------------ 座位 / HUD / 身份卡 ------------------------------
function buildSeats() {
  const wrap = $('#seats');
  wrap.innerHTML = '';
  const chars = Object.fromEntries(meta.characters.map((c) => [c.id, c]));
  const total = state.seats.length;
  wrap.classList.toggle('many', total >= 10);
  const step = 360 / total;
  state.seats.forEach((p, i) => {
    const angle = (-90 + i * step) * Math.PI / 180;
    const x = 50 + 38 * Math.cos(angle);
    const y = 50 + 36 * Math.sin(angle);
    const c = chars[p.char] || { job: '' };
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'seat' + (p.human ? ' is-human' : '');
    el.dataset.seat = p.seat;
    el.style.left = `${x.toFixed(2)}%`;
    el.style.top = `${y.toFixed(2)}%`;
    el.innerHTML = `
      <div class="seat-portrait">
        <img src="assets/thumbs/${p.char}.jpg" alt="${escapeHtml(p.name)}">

        <span class="seat-num">${p.seat}</span>
        ${p.human ? '<span class="seat-you">你</span>' : ''}
        <span class="seat-sheriff">👮 警长</span>
        <span class="seat-candidate">上警</span>
        <span class="seat-withdrawn">退水</span>
        <span class="seat-dead-tag">出局</span>
      </div>
      <div class="seat-name">${escapeHtml(p.name)}</div>
      <div class="seat-sub">${escapeHtml(c.job || '')}</div>
      <div class="seat-meta"><span class="seat-role"></span><span class="seat-vote"></span></div>`;
    el.addEventListener('click', () => onSeatClick(p.seat));
    wrap.appendChild(el);
  });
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
}

function renderHud() {
  if (!state) return;
  $('#phase-label').textContent = state.phase_label || '';
  $('#side-round').textContent = state.finished ? '已结束' : `第 ${state.round} 轮`;
  const tb = $('.top-board');
  if (tb && state.board_info) {
    let txt = state.board_info.name || '';
    const llm = ((meta && meta.llms) || []).find((x) => x.id === state.engine);
    if (llm) txt += ` · ${llm.short || llm.name} AI`;
    const th = ((meta && meta.thinking_options) || []).find((o) => o.id === state.thinking);
    if (llm && th) txt += ` · 思考${th.name}`;
    if (state.sheriff && state.sheriff.enabled) {
      if (state.sheriff.seat) txt += ` · 👮${state.sheriff.seat}号警长`;
      else if (state.sheriff.status === 'lost') txt += ' · 警徽流失';
    }
    tb.textContent = txt;
  }
  const rv = $('#btn-review');
  if (rv) rv.hidden = !state.finished;
  // 狼人自爆按钮：仅存活狼人 + 白天发言阶段（含 AI 发言时）显示
  const eb = $('#btn-explode');
  if (eb) eb.hidden = replayMode || !state.can_explode;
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
  $('#me-card').innerHTML = `
    <div class="me-top">
      <img class="me-avatar" src="assets/thumbs/${h.char}.jpg" alt="">
      <div class="me-who">
        <div class="me-name">${escapeHtml(h.name)}${h.alive ? '' : ' · 出局'}</div>
        <div class="me-seat">${h.seat}号 · 你 · ${escapeHtml(c.job || '')}</div>
        <span class="role-badge ${campClass(h.role)}">${escapeHtml(h.role_name)}</span>
        ${h.sheriff ? '<span class="role-badge sheriff-badge">👮 警长</span>' : ''}
      </div>
    </div>
    <div class="me-desc">${escapeHtml(h.role_short || h.role_desc || '')}</div>
    ${priv}`;
}

// ------------------------------ 发言草稿（可提前编辑，但未到回合不能发） ------------------------------
function humanSpeechMax() { return (meta && Number(meta.human_speech_max)) || 600; }
function draftKey() { return `ww_draft_${sid || ''}`; }

function loadDraft() {
  try { speakDraft = (sid && localStorage.getItem(draftKey())) || ''; } catch (e) { speakDraft = ''; }
  renderDraftBox();
}

function persistDraft() {
  try { if (sid) localStorage.setItem(draftKey(), speakDraft || ''); } catch (e) {}
}

function renderDraftBox() {
  const wrap = $('#draft-wrap');
  if (!wrap) return;
  // 只要发言输入框还没真正出现在 dock 上（即使在排队播放、或 need 已是发言但轮次未到），草稿框都可用
  const isSpeakTurn = !!$('#speak-input');
  const show = !!(state && sid && !state.finished && !isSpeakTurn
    && $('#screen-game') && $('#screen-game').classList.contains('active'));
  wrap.hidden = !show;
  const el = $('#draft-input');
  const hmax = humanSpeechMax();
  if (el) { el.maxLength = hmax; if (el.value !== speakDraft) el.value = speakDraft; }
  const c = $('#draft-counter');
  if (c) c.textContent = `${[...(speakDraft || '')].length} / ${hmax}`;
}

// ------------------------------ 语音输入（ASR：录音 → 16k PCM → api/asr） ------------------------------
function cancelRecording() {
  if (!rec) return;
  const r = rec;
  rec = null;
  try { r.mr.onstop = null; r.mr.stop(); } catch (e) {}
  try { r.stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
  if (r.btn && r.btn.isConnected) {
    r.btn.textContent = '🎤 语音输入';
    r.btn.classList.remove('recording');
    r.btn.disabled = false;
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

function appendSpeechText(cur, add, max) {
  const base = (cur || '').trim();
  const out = base ? `${base}${/[。！？!?，,.;；]$/.test(base) ? '' : '，'}${add}` : add;
  const chars = [...out];
  return chars.length > max ? chars.slice(0, max).join('') : out;
}

// ASR 术语校准提示：把后端返回的 fixes（[{from,to}]）拼成「饮水→银水、冤家→预言家」
function asrFixText(fixes, n = 3) {
  if (!Array.isArray(fixes) || !fixes.length) return '';
  const parts = fixes.slice(0, n).map((f) => `${String(f.from || '').trim()}→${String(f.to || '').trim()}`);
  const more = fixes.length > n ? ` 等 ${fixes.length} 处` : '';
  return parts.join('、') + more;
}

async function toggleMic(input, max, refresh) {
  if (rec) { try { rec.mr.stop(); } catch (e) {} return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
    toast('当前浏览器不支持录音，请用 Chrome / Edge 或手动输入', true);
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
  } catch (e) {
    toast('无法打开麦克风：' + (e && e.name ? e.name : e), true);
    return;
  }
  const btn = $('#btn-mic');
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
  const cur = { mr, stream, chunks: [], btn, input, t0: Date.now() };
  rec = cur;
  mr.ondataavailable = (e) => { if (e.data && e.data.size) cur.chunks.push(e.data); };
  mr.onstop = async () => {
    if (rec === cur) rec = null;
    try { stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
    const secs = (Date.now() - cur.t0) / 1000;
    if (btn && btn.isConnected) { btn.disabled = true; btn.classList.remove('recording'); btn.textContent = '识别中…'; }
    try {
      if (secs < 0.4) throw new Error('录音太短');
      const blob = new Blob(cur.chunks, { type: mime || 'audio/webm' });
      const pcm = await blobToPcm16k(blob);
      if (!pcm || pcm.byteLength < 6400) throw new Error('录音太短');
      const resp = await fetch(`api/asr${sid ? `?sid=${encodeURIComponent(sid)}` : ''}`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: pcm,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.error) throw new Error(data.error || '识别失败');
      const text = String(data.text || '').trim();
      if (!text) { toast('没有听清你的话，请再说一次', true); return; }
      const fixTxt = asrFixText(data.fixes);
      const merged = appendSpeechText((input && input.isConnected) ? input.value : speakDraft, text, max || humanSpeechMax());
      speakDraft = merged;
      persistDraft();
      if (input && input.isConnected) { input.value = merged; if (refresh) refresh(); }
      else renderDraftBox();
      toast(`已识别：${text.slice(0, 40)}${text.length > 40 ? '…' : ''}${fixTxt ? `（已校准：${fixTxt}）` : ''}`,
        false, fixTxt ? 2600 : 1800);
    } catch (e) {
      toast('语音识别失败：' + (e && e.message ? e.message : e), true);
    } finally {
      if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = '🎤 语音输入'; }
    }
  };
  mr.start();
  if (btn) { btn.textContent = '⏹ 停止并识别'; btn.classList.add('recording'); }
  toast('正在录音…说完点击「停止并识别」', false, 2200);
}

// ------------------------------ Dock：空闲 / 人类操作 ------------------------------
function clearDockWait() {
  if (dockWaitTimer) { clearInterval(dockWaitTimer); dockWaitTimer = 0; }
}

function setDockIdle(text) {
  clearDockWait();
  cancelRecording();
  ui = { type: null, candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };
  clearSeatHighlights();
  $('#dock').innerHTML = `<div class="dock-idle"><span>${escapeHtml(text)}</span></div>`;
  renderDraftBox();
}

// withElapsed=true 时显示“已等待 N 秒…”，让等待 AI 的玩家知道服务仍在工作
function setDockBusy(text, showSkip, withElapsed = false) {
  clearDockWait();
  cancelRecording();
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
  renderDraftBox();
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
  return cands.map((s) => {
    const p = state.seats.find((x) => x.seat === s);
    const isChecked = checked.includes(s);
    return `<button type="button" class="cand-btn ${isChecked ? 'checked' : ''}" data-cand="${s}">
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
  ui = { type: n.type, candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };
  if (n.type === 'speak') return renderSpeakNeed(n);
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
  renderDraftBox();
}

function renderSpeakNeed(n) {
  const max = n.max || humanSpeechMax();
  const min = n.min || 10;
  const descMap = {
    speech: '结合前面的发言与你的身份，说出你的判断。',
    pk: '用简短有力的话争取其他玩家改票。',
    last_words: '你已出局，可以公布身份、留下判断或关键信息。',
    sheriff: '第1天警长竞选：说明你为什么适合当警长（真预言家请报查验与警徽流；狼人可以悍跳）。',
    sheriff_pk: '警长竞选平票 PK：简短有力地说明为什么该选你当警长。',
  };
  const explodeHint = (state && state.can_explode && n.kind !== 'last_words')
    ? (n.kind === 'sheriff' || n.kind === 'sheriff_pk'
        ? '；你是狼人：警上发言阶段也可以点右上角「💥 自爆」——警长竞选立即终止、警徽流失，公布死讯后直接进入黑夜'
        : '；你是狼人：白天发言阶段可随时点右上角「💥 自爆」——亮明身份出局，当天剩余发言与投票立即终止，直接进入黑夜')
    : '';
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <span class="need-title">${escapeHtml(n.prompt || '轮到你发言')}</span>
      <span class="need-desc">${descMap[n.kind] || ''}</span>
    </div>
    <div class="dock-input-row">
      <textarea class="dock-input" id="speak-input" maxlength="${max}"
        placeholder="输入你的发言（${min}–${max} 字），例如：我是 ${n.seat || ''} 号，我觉得……">${escapeHtml(speakDraft || '')}</textarea>
      <div class="dock-input-btns">
        <button type="button" class="mic-btn" id="btn-mic" title="语音输入：点击开始录音，再点一次停止并自动转成文字">🎤 语音输入</button>
        <button type="button" class="primary-btn small" id="need-confirm" disabled>发送发言</button>
      </div>
    </div>
    <div class="dock-actions">
      <span class="dock-hint" id="speak-hint">可手动输入或点「🎤 语音输入」说话；发送后，你的角色会用你选择的形象与音色把这段话<b>说出来</b>${explodeHint}</span>
      <span class="counter" id="speak-counter">0 / ${max}</span>
    </div>
  </div>`;
  const input = $('#speak-input');
  const btn = $('#need-confirm');
  const counter = $('#speak-counter');
  const refresh = () => {
    const len = [...input.value.trim()].length;
    counter.textContent = `${len} / ${max}`;
    counter.classList.toggle('warn', len > max);
    btn.disabled = len < min || len > max;
  };
  input.addEventListener('input', () => { speakDraft = input.value; persistDraft(); refresh(); });
  if (input.value) refresh();
  const mic = $('#btn-mic');
  if (mic) mic.addEventListener('click', () => toggleMic(input, max, refresh));
  btn.addEventListener('click', () => { speakDraft = input.value; submitAction({ text: input.value }); });
  renderDraftBox();
  setTimeout(() => input.focus(), 30);
}

function renderVoteNeed(n) {
  const desc = n.pk
    ? '平票 PK：从并列玩家中选出一人放逐（不可弃票）。'
    : '选出你要放逐的玩家；也可以弃票。';
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <span class="need-title">${escapeHtml(n.prompt || '投票放逐')}</span>
      <span class="need-desc">${desc}</span>
    </div>
    <div class="cand-grid">${seatCandHtml(n.candidates)}</div>
    <div class="dock-actions">
      <span class="dock-hint">已选择：<b id="pick-label">未选择</b></span>
      <div class="dock-btns">
        ${n.allow_abstain ? '<button type="button" class="opt-btn" data-act="abstain">弃票</button>' : ''}
        <button type="button" class="primary-btn small" id="need-confirm" disabled>确认投票</button>
      </div>
    </div>
  </div>`;
  markSelectable(n.candidates);
}

// ------------------------------ 警长竞选（上警）-----------------------------
function renderSheriffSignupNeed(n) {
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <span class="need-title">${escapeHtml(n.prompt || '是否上警竞选警长？')}</span>
      <span class="need-desc">警长放逐投票 1.5 票，并决定每天的发言顺序；出局时可移交警徽或撕毁警徽。</span>
    </div>
    <div class="dock-options">
      <span class="dock-hint">${escapeHtml(n.desc || '')}</span>
    </div>
    <div class="dock-actions">
      <span class="dock-hint">现在选择：</span>
      <div class="dock-btns">
        <button type="button" class="opt-btn" data-act="sheriff-no">不上警（留在警下投票）</button>
        <button type="button" class="primary-btn small" data-act="sheriff-yes">上警竞选</button>
      </div>
    </div>
  </div>`;
  clearSeatHighlights();
  renderDraftBox();
}

function renderSheriffWithdrawNeed(n) {
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <span class="need-title">${escapeHtml(n.prompt || '是否退水（退出警长竞选）？')}</span>
      <span class="need-desc">${escapeHtml(n.desc || '退水后不再参与警长竞选，也不参与警长投票。')}</span>
    </div>
    <div class="dock-actions">
      <span class="dock-hint">警上发言已经结束：</span>
      <div class="dock-btns">
        <button type="button" class="opt-btn" data-act="sheriff-withdraw">退水</button>
        <button type="button" class="primary-btn small" data-act="sheriff-stay">坚持竞选</button>
      </div>
    </div>
  </div>`;
  clearSeatHighlights();
  renderDraftBox();
}

function renderSheriffVoteNeed(n) {
  const desc = n.pk
    ? '警长 PK 投票：平票候选人二选一（不可弃票）。'
    : '把警徽投给你认为适合当警长的人（可弃票）；警长放逐投票计 1.5 票。';
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <span class="need-title">${escapeHtml(n.prompt || '投票选出警长')}</span>
      <span class="need-desc">${desc}</span>
    </div>
    <div class="cand-grid">${seatCandHtml(n.candidates)}</div>
    <div class="dock-actions">
      <span class="dock-hint">已选择：<b id="pick-label">未选择</b></span>
      <div class="dock-btns">
        ${n.allow_abstain ? '<button type="button" class="opt-btn" data-act="abstain">弃票</button>' : ''}
        <button type="button" class="primary-btn small" id="need-confirm" disabled>确认投票</button>
      </div>
    </div>
  </div>`;
  markSelectable(n.candidates);
}

function renderSheriffOrderNeed(n) {
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <span class="need-title">${escapeHtml(n.prompt || '你是警长：今天从警左还是警右开始发言？')}</span>
      <span class="need-desc">${escapeHtml(n.desc || '')}</span>
    </div>
    <div class="dock-actions">
      <span class="dock-hint">你是 ${n.seat || ''}号 警长：由你决定今天的发言顺序，你最后发言。</span>
      <div class="dock-btns">
        <button type="button" class="opt-btn" data-act="sheriff-left">警左（下一位开始）</button>
        <button type="button" class="opt-btn" data-act="sheriff-right">警右（上一位开始）</button>
      </div>
    </div>
  </div>`;
  clearSeatHighlights();
  renderDraftBox();
}

function renderSheriffTransferNeed(n) {
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <span class="need-title">${escapeHtml(n.prompt || '你是警长，已经出局：把警徽移交给谁，还是撕毁？')}</span>
      <span class="need-desc">${escapeHtml(n.desc || '')}</span>
    </div>
    <div class="cand-grid">${seatCandHtml(n.candidates)}</div>
    <div class="dock-actions">
      <span class="dock-hint">已选择：<b id="pick-label">未选择</b>（选「撕毁警徽」则本局不再有警长）</span>
      <div class="dock-btns">
        <button type="button" class="opt-btn" data-act="sheriff-tear">撕毁警徽</button>
        <button type="button" class="primary-btn small" id="need-confirm" disabled>确认移交</button>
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
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <span class="need-title">${escapeHtml(n.prompt || (isNominate ? '狼人请先指刀' : '狼人请睁眼'))}</span>
      <span class="need-desc">${escapeHtml(sugText)}</span>
    </div>
    <div class="cand-grid">${seatCandHtml(n.candidates, { tags })}</div>
    <div class="dock-actions">
      <span class="dock-hint">${hint}</span>
      <div class="dock-btns">
        <button type="button" class="primary-btn small" id="need-confirm" disabled>${btnText}</button>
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
      <span class="need-title">${escapeHtml(n.prompt || '守卫请睁眼')}</span>
      <span class="need-desc">${lastTxt}</span>
    </div>
    <div class="cand-grid">${seatCandHtml(n.candidates)}</div>
    <div class="dock-actions">
      <span class="dock-hint">已选择：<b id="pick-label">未选择</b>（同守同救：被守卫守住的人又被女巫救活，则仍然出局）</span>
      <div class="dock-btns">
        <button type="button" class="opt-btn" data-act="guard-none">空守</button>
        <button type="button" class="primary-btn small" id="need-confirm" disabled>确认守护</button>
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
      <span class="need-title">${escapeHtml(n.prompt || '预言家请睁眼')}</span>
      <span class="need-desc">选择一名玩家查验身份（${checkedText}）。</span>
    </div>
    <div class="cand-grid">${seatCandHtml(n.candidates, { checked })}</div>
    <div class="dock-actions">
      <span class="dock-hint">已选择：<b id="pick-label">未选择</b></span>
      <div class="dock-btns">
        <button type="button" class="primary-btn small" id="need-confirm" disabled>查验</button>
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
      <span class="need-title">${escapeHtml(n.prompt || '女巫请睁眼')}</span>
      <span class="need-desc">${victimText} 每晚最多用一瓶药，仅首夜可自救。</span>
    </div>
    <div class="dock-options">
      <span class="opt-label">选择：</span>
      <button type="button" class="opt-btn ${mode === 'save' ? 'picked' : ''}" data-act="witch-save" ${canSave ? '' : 'disabled'}>使用解药救人</button>
      <button type="button" class="opt-btn ${mode === 'poison' ? 'picked' : ''}" data-act="witch-poison" ${canPoison ? '' : 'disabled'}>使用毒药</button>
      <button type="button" class="opt-btn ${mode === 'none' ? 'picked' : ''}" data-act="witch-none">不用药</button>
      <span class="opt-sep"></span>
      <span class="dock-hint" id="witch-hint"></span>
    </div>
    ${poisonPanel}
    <div class="dock-actions">
      <span class="dock-hint">${mode === 'save' ? '将使用解药。' : mode === 'poison' ? '毒杀目标：<b id="pick-label">未选择</b>' : '本夜不使用药水。'}</span>
      <div class="dock-btns">
        <button type="button" class="primary-btn small" id="need-confirm" ${confirmReady() ? '' : 'disabled'}>确认</button>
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
      <span class="need-title">${escapeHtml(n.prompt || `是否发动${rname}技能？`)}</span>
      <span class="need-desc">${rname === '狼王' ? '你是狼王：被放逐或被猎人带走时可以开枪带走一名存活玩家（被毒杀时不能开枪）。' : '选择一名存活玩家带走，或选择不开枪（被毒杀时不能开枪）；可附一句开枪宣言。'}</span>
    </div>
    <div class="cand-grid">${seatCandHtml(n.candidates)}</div>
    <div class="dock-options">
      <button type="button" class="opt-btn" data-act="hunter-none">不开枪</button>
      <input class="dock-input" id="hunter-words" maxlength="60" placeholder="开枪宣言（可选，60 字以内）" style="flex:1;min-height:34px;padding:6px 12px;">
    </div>
    <div class="dock-actions">
      <span class="dock-hint">已选择：<b id="pick-label">未选择</b></span>
      <div class="dock-btns">
        <button type="button" class="primary-btn small" id="need-confirm" disabled>确认</button>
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
  if (!sid || !state || submitting) return;
  submitting = true;
  clearSeatHighlights();
  cancelRecording();
  ui = { type: null, candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };
  const isText = !!(payload && typeof payload.text === 'string');
  setDockBusy(isText ? '正在发送你的发言…' : '正在处理你的行动…', false, true);
  try {
    const res = await api('POST', `api/game/${sid}/action`, { ...payload, version: state.version });
    if (!res.ok || res.data.error) {
      toast(res.data.error || '操作失败', true);
      if (res.data && res.data.state) {
        applyResponse(res.data);
      } else {
        // 网络抖动 / 代理超时等情况：重新同步一次状态（后端可能仍在思考，或进度已变）
        const s = await api('GET', `api/game/${sid}/state`);
        if (s.ok && s.data && s.data.state && !s.data.error) applyResponse(s.data);
        else if (need) renderNeed(need);
        else afterQueueDrain();
      }
      return;
    }
    if (isText) { speakDraft = ''; persistDraft(); }
    applyResponse(res.data);
  } finally {
    submitting = false;
  }
}

// ------------------------------ 狼人自爆 ------------------------------
// 规则：存活狼人白天发言阶段（含 AI 正在发言 / PK 发言）随时可自爆——亮明身份立即出局，
// 当天剩余发言与投票全部终止，直接进入黑夜（最后一狼自爆 → 好人直接获胜）。
// 前端要点（“阻止听发言”）：点击即打断当前语音播报、清空未播事件队列，并用 playEpoch
// 把在途 /advance 切片（属于被终止的白天）的返回作废，随后由 /explode 的响应接手进夜。
async function explodeNow() {
  if (!sid || !state || !state.can_explode || exploding || submitting) return;
  const ok = window.confirm('确认自爆？\n\n你将亮明【狼人】身份立即出局，当天剩余发言与投票全部终止，直接进入黑夜。');
  if (!ok) return;
  exploding = true;
  submitting = true;
  cancelRecording();
  playEpoch += 1;             // 作废在途切片返回
  queue = [];                 // 清空尚未播放的事件（剩下的发言不再听）
  afterQueue = null;
  moreSlice = false;
  serverBusy = false;
  stopPolling();
  skipCurrent();              // 立刻中止正在播放的语音 / 等待
  clearSeatHighlights();
  ui = { type: null, candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };
  setDockBusy('💥 正在自爆…', false, true);
  const eb = $('#btn-explode');
  if (eb) eb.disabled = true;
  try {
    const res = await api('POST', `api/game/${sid}/explode`, {});
    exploding = false;
    submitting = false;
    if (eb) eb.disabled = false;
    if (!res.ok || res.data.error) {
      toast(res.data.error || '自爆失败', true);
      let d = res.data && res.data.state ? res.data : null;
      if (!d) {
        const s = await api('GET', `api/game/${sid}/state?since=${lastEvId}`);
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
    if (eb) eb.disabled = false;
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
  if (replayMode) return;
  if (vipWatching) return;
  if (!state || !state.finished || !state.vip || state.vip.status !== 'voting') return;
  vipWatching = true;
  const mySid = sid;
  const tick = async () => {
    vipWatchTimer = 0;
    if (!vipWatching || !sid || sid !== mySid) return;
    const r = await api('GET', `api/game/${sid}/state`);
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
    vipBusy = false;
    if (vip.status === 'done') {
      const hasSg = !!(vip.scapegoat_text || (vip.scapegoat_winners || []).length);
      el.innerHTML = vipResultCard(vip, 'vip') + (hasSg ? vipResultCard(vip, 'scapegoat') : '');
      return;
    }
    el.innerHTML = `<div class="vip-card vip-waiting">
        <div class="vip-title">🏆 本局 VIP / 🍳 本局背锅侠 评选</div>
        <div class="vip-replay-note">${vip.status === 'voting' ? '历史回放为只读：本局结束时赛后评选尚未揭晓，回放中不参与投票。' : '本局未进行赛后评选。'}</div>
      </div>`;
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
        <img src="assets/thumbs/${c.char}.jpg" alt="">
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
    const res = await api('POST', `api/game/${sid}/vip-vote`, { target: vipPick, scapegoat: scapegoatPick });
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
      <img src="assets/thumbs/${p.char}.jpg" alt="">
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
  renderDraftBox();
}

// ------------------------------ 大厅 RealFaceXG 对话 ------------------------------
// 每个角色独立的内存对话线程：切换角色互不串线，绝不把对局状态/身份带给大厅闲聊后端。
const LOBBY_CHAT_MAX_HISTORY = 12;
const LOBBY_CHAT_MAX_INPUT = 500;
const lobbyChats = new Map();
const chatState = {
  open: false,
  char: null,
  pending: false,
  reqSeq: 0,
  faceGen: 0,
  faceModeWanted: null,
  engineSeen: null,
  facePromise: null,
  renderer: null,
  rendererMode: null,
  caption: null,
  playGen: 0,
  audioCtrl: null,
  source: null,
  raf: 0,
  pendingSpeak: false,
  speaking: false,
  finishSpeech: null,
  rec: null,
  micBusy: false,
};

function chatChar(id) {
  return ((meta && meta.characters) || []).find((x) => x.id === id) || null;
}
function chatGreeting(c) {
  if (!c) return '你好。';
  const tag = String(c.tagline || '').trim();
  const tagLine = tag ? (/[。.!！?？]$/.test(tag) ? tag : `${tag}。`) : '';
  const job = String(c.job || '').trim();
  return `你好，我是${c.name}${job ? `，${job}` : ''}。${tagLine}今天想聊点什么？`;
}
function setChatStatus(text) {
  const el = $('#chat-status');
  if (el) el.textContent = text;
}
function setChatFaceDot(kind) {
  const dot = $('#chat-face-dot');
  if (!dot) return;
  dot.classList.toggle('speaking', kind === 'speaking');
  dot.classList.toggle('waiting', kind === 'waiting');
}
function updateChatFaceBadge(mode, ready = false) {
  const label = $('#chat-face-mode');
  const canvas = $('#chat-face');
  let text = 'RealFaceXG';
  if (mode === 'lite') text = 'RealFaceXG · 轻量版';
  else if (mode === 'standard') text = ready ? 'RealFaceXG · 全量版' : 'RealFaceXG · 全量版连接中…';
  else if (mode === 'standard-loading') text = 'RealFaceXG · 全量版启动中…';
  else if (mode === 'lite-fallback') text = 'RealFaceXG · 轻量版（回退）';
  else if (mode === 'off') text = '数字人已关闭';
  else if (mode === 'fallback') text = 'RealFaceXG · 静态人像';
  if (label) label.textContent = text;
  if (canvas) canvas.hidden = !ready;
  if (mode === 'off' || mode === 'fallback' || mode === 'lite-fallback' && !ready) setChatFaceDot('idle');
  else if (!ready) setChatFaceDot('waiting');
  else if (!chatState.speaking) setChatFaceDot('idle');
}
function appendChatBubble(role, text, opts = {}) {
  const log = $('#chat-log');
  if (!log) return null;
  let el;
  if (opts.typing) {
    el = document.createElement('div');
    el.className = 'chat-msg assistant typing';
    el.innerHTML = '<i></i><i></i><i></i>';
  } else if (role === 'error') {
    el = document.createElement('div');
    el.className = 'chat-msg error';
    el.textContent = text;
  } else {
    el = document.createElement('div');
    el.className = `chat-msg ${role === 'user' ? 'user' : 'assistant'}`;
    el.textContent = text;
  }
  log.appendChild(el);
  log.scrollTop = log.scrollHeight;
  return el;
}
function renderChatThread(charId) {
  const log = $('#chat-log');
  if (!log) return;
  log.innerHTML = '';
  const thread = lobbyChats.get(charId) || [];
  if (!thread.length) {
    appendChatBubble('assistant', chatGreeting(chatChar(charId)));
    return;
  }
  thread.forEach((m) => appendChatBubble(m.role, m.content));
}
function disposeChatRenderer() {
  const r = chatState.renderer;
  chatState.renderer = null;
  chatState.rendererMode = null;
  if (chatState.raf) { cancelAnimationFrame(chatState.raf); chatState.raf = 0; }
  if (r) { try { r.stop(); } catch (e) {} }
  const old = $('#chat-face');
  if (old) {
    const fresh = old.cloneNode(false);
    fresh.hidden = false;
    old.replaceWith(fresh);
  }
}
function destroyChatFace() {
  chatState.faceGen += 1;
  disposeChatRenderer();
  chatState.faceModeWanted = null;
  chatState.facePromise = null;
}
async function initChatFace() {
  const charId = chatState.char;
  if (!charId) return;
  const gen = ++chatState.faceGen;
  disposeChatRenderer();
  let wanted = effectiveFaceEngine();
  chatState.faceModeWanted = wanted;
  updateChatFaceBadge(wanted, false);
  if (wanted === 'off') return;
  if (wanted === 'standard' && !faceStandardReady(health && health.face)) {
    updateChatFaceBadge('standard-loading', false);
    try { await ensureStandardWorker(); } catch (e) {}
    if (gen !== chatState.faceGen || !chatState.open || chatState.char !== charId) return;
    if (!faceStandardReady(health && health.face)) {
      wanted = 'lite';
      chatState.faceModeWanted = 'lite';
      updateChatFaceBadge('lite-fallback', false);
    }
  }
  const canvas = $('#chat-face');
  if (!canvas) return;
  const wantVisible = () => chatState.open && chatState.char === charId && chatState.faceGen === gen;
  try {
    let renderer = null;
    if (wanted === 'lite') {
      audio.ensure();
      const mod = await loadLiteModule();
      if (gen !== chatState.faceGen) return;
      if (!mod || !mod.supportsLite()) throw new Error('当前浏览器不支持 WebGL2');
      renderer = mod.createGameLite({
        canvas,
        getPerson: () => charId,
        isVisible: wantVisible,
        getAudio: () => (audioCtx && masterGain ? { context: audioCtx, output: masterGain } : null),
        faceBase: 'assets/lite-faces/',
        report: (msg) => { console.warn('[chat:lite]', msg); },
      });
    } else {
      audio.ensure();
      globalThis.__RF_FRAME_BASE__ = new URL('./', location.href).href;
      const mod = await loadStandardModule();
      if (gen !== chatState.faceGen) return;
      if (!chatState.caption) {
        chatState.caption = document.createElement('span');
        chatState.caption.hidden = true;
      }
      renderer = mod.portrait(
        canvas,
        chatState.caption,
        () => ({ person: charId, strength: 0.72, yaw: 0, pitch: 0, gaze: 'camera', vergence: 0 }),
        (msg) => { console.warn('[chat:std]', msg); },
        null,
        () => wantVisible(),
        () => { if (gen === chatState.faceGen) updateChatFaceBadge('standard', true); },
      );
    }
    if (gen !== chatState.faceGen || !chatState.open || chatState.char !== charId) {
      try { renderer && renderer.stop && renderer.stop(); } catch (e) {}
      return;
    }
    chatState.renderer = renderer;
    chatState.rendererMode = wanted;
    updateChatFaceBadge(wanted, true);
    const badge = $('#chat-face-mode');
    if (badge && wanted === 'lite' && chatState.faceModeWanted === 'lite' && !faceServerEnabled()) badge.textContent = 'RealFaceXG · 轻量版';
    try { renderer.preview && renderer.preview(); } catch (e) {}
    console.info(`[chat] RealFaceXG 对话渲染器：${wanted}`);
  } catch (e) {
    if (gen !== chatState.faceGen) return;
    console.warn('[chat] 数字人初始化失败，保留静态人像', e);
    chatState.renderer = null;
    updateChatFaceBadge('fallback', false);
  }
}
function rebuildChatFaceForEngine() {
  if (!chatState.open) return;
  chatState.engineSeen = effectiveFaceEngine();
  stopChatSpeech();
  setChatStatus('RealFaceXG 对话');
  chatState.facePromise = initChatFace();
}
function syncChatFaceEngine() {
  if (!chatState.open) return;
  const eff = effectiveFaceEngine();
  if (chatState.engineSeen !== null && chatState.engineSeen !== eff) rebuildChatFaceForEngine();
}
function openLobbyChat() {
  if (!selectedAvatar) { toast('请先选择一个人物', true); return; }
  const c = chatChar(selectedAvatar);
  if (!c) return;
  audio.ensure();
  chatState.open = true;
  chatState.char = c.id;
  chatState.engineSeen = effectiveFaceEngine();
  chatState.pending = false;
  chatState.reqSeq += 1;
  chatState.pendingSpeak = false;
  chatState.speaking = false;
  const ov = $('#lobby-chat');
  if (!ov) return;
  const thumb = lobbyAsset(c.thumb);
  const portrait = lobbyAsset(c.portrait || c.thumb);
  const whoImg = $('#chat-who-img'); if (whoImg) { whoImg.src = thumb; whoImg.alt = ''; }
  const nameEl = $('#chat-char-name'); if (nameEl) nameEl.textContent = c.name;
  const metaEl = $('#chat-char-meta');
  if (metaEl) metaEl.textContent = `${c.age}岁 · ${c.job} · ${c.tagline}`;
  const photo = $('#chat-photo');
  if (photo) { photo.src = portrait; photo.alt = c.name; photo.hidden = false; }
  const bg = $('#chat-bg'); if (bg) bg.style.backgroundImage = `url("${portrait}")`;
  const input = $('#chat-input');
  if (input) { input.value = ''; input.placeholder = `和 ${c.name} 说点什么…`; input.disabled = false; }
  const send = $('#chat-send'); if (send) send.disabled = false;
  setChatStatus('RealFaceXG 对话');
  setChatFaceDot('idle');
  renderChatThread(c.id);
  ov.hidden = false;
  document.body.classList.add('chat-open');
  chatState.facePromise = initChatFace();
  setTimeout(() => { if (chatState.open && input) input.focus(); }, 80);
}
function closeLobbyChat() {
  if (!chatState.open) return;
  stopChatSpeech();
  cancelChatMic();
  chatState.reqSeq += 1;
  chatState.pending = false;
  chatState.open = false;
  chatState.char = null;
  chatState.engineSeen = null;
  destroyChatFace();
  const ov = $('#lobby-chat'); if (ov) ov.hidden = true;
  document.body.classList.remove('chat-open');
  const btn = $('#btn-char-chat'); if (btn) btn.focus();
}
function clearLobbyChat() {
  if (!chatState.open || !chatState.char) return;
  const charId = chatState.char;
  chatState.reqSeq += 1;
  chatState.pending = false;
  const send = $('#chat-send'); if (send) send.disabled = false;
  stopChatSpeech();
  setChatStatus('RealFaceXG 对话');
  lobbyChats.set(charId, []);
  renderChatThread(charId);
  const input = $('#chat-input'); if (input) input.focus();
}
async function sendLobbyChat() {
  const input = $('#chat-input');
  const message = String((input && input.value) || '').trim();
  if (!message || chatState.pending) return;
  const charId = chatState.char;
  if (!charId || !chatState.open) return;
  const text = [...message].slice(0, LOBBY_CHAT_MAX_INPUT).join('');
  const thread = lobbyChats.get(charId) || [];
  const history = thread.slice(-LOBBY_CHAT_MAX_HISTORY).map((m) => ({ role: m.role, content: m.content }));
  const reqId = ++chatState.reqSeq;
  chatState.pending = true;
  stopChatSpeech();
  if (input) input.value = '';
  const sendBtn = $('#chat-send'); if (sendBtn) sendBtn.disabled = true;
  appendChatBubble('user', text);
  thread.push({ role: 'user', content: text });
  lobbyChats.set(charId, thread);
  const typing = appendChatBubble('assistant', '', { typing: true });
  setChatStatus('正在思考…');
  setChatFaceDot('waiting');
  try {
    const res = await api('POST', 'api/lobby/chat', { char: charId, message: text, history }, { timeout: 90000 });
    if (chatState.reqSeq === reqId) { if (typing) typing.remove(); }
    if (!res.ok) throw new Error((res.data && res.data.error) || `请求失败（${res.status}）`);
    const reply = String((res.data && res.data.reply) || '').trim() || '（对方沉默了一会儿）';
    if (lobbyChats.get(charId) === thread) thread.push({ role: 'assistant', content: reply });
    if (chatState.open && chatState.char === charId && chatState.reqSeq === reqId) {
      appendChatBubble('assistant', reply);
      speakChatReply(charId, reply);
    }
  } catch (e) {
    if (chatState.reqSeq === reqId) {
      if (typing) typing.remove();
      appendChatBubble('error', `回复失败：${(e && e.message) || e}`);
      setChatFaceDot('idle');
    }
  } finally {
    if (chatState.reqSeq === reqId) {
      chatState.pending = false;
      if (sendBtn && sendBtn.isConnected) sendBtn.disabled = false;
      if (!chatState.speaking && !chatState.pendingSpeak && chatState.open && chatState.char === charId) {
        setChatStatus('RealFaceXG 对话');
        setChatFaceDot('idle');
      }
    }
  }
}
function endChatSpeechUi() {
  if (chatState.raf) { cancelAnimationFrame(chatState.raf); chatState.raf = 0; }
  const r = chatState.renderer;
  if (r) { try { r.stop(); r.preview && r.preview(); } catch (e) {} }
  chatState.source = null;
  chatState.pendingSpeak = false;
  chatState.speaking = false;
  chatState.audioCtrl = null;
  chatState.finishSpeech = null;
  setChatFaceDot('idle');
  if (chatState.open) setChatStatus('RealFaceXG 对话');
}
function stopChatSpeech() {
  chatState.playGen += 1;
  if (chatState.audioCtrl) { try { chatState.audioCtrl.abort(); } catch (e) {} chatState.audioCtrl = null; }
  if (chatState.finishSpeech) { try { chatState.finishSpeech(); } catch (e) {} chatState.finishSpeech = null; }
  if (chatState.source) {
    try { chatState.source.onended = null; chatState.source.stop(); } catch (e) {}
    chatState.source = null;
  }
  if (chatState.raf) { cancelAnimationFrame(chatState.raf); chatState.raf = 0; }
  const r = chatState.renderer;
  if (r) { try { r.stop(); r.preview && r.preview(); } catch (e) {} }
  chatState.pendingSpeak = false;
  chatState.speaking = false;
  if (chatState.open) setChatFaceDot('idle');
}
async function speakChatReply(charId, text) {
  const playGen = ++chatState.playGen;
  chatState.pendingSpeak = true;
  chatState.speaking = false;
  setChatFaceDot('waiting');
  setChatStatus('正在生成语音…');
  const ctrl = new AbortController();
  chatState.audioCtrl = ctrl;
  try {
    const resp = await fetch('api/lobby/chat/audio', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ char: charId, text }), signal: ctrl.signal,
    });
    if (playGen !== chatState.playGen) return;
    if (!resp.ok) {
      let msg = '';
      try { msg = (await resp.json()).error || ''; } catch (e) {}
      throw new Error(msg || `语音合成失败（${resp.status}）`);
    }
    const ab = await resp.arrayBuffer();
    if (playGen !== chatState.playGen) return;
    const len = Math.floor(ab.byteLength / 2) * 2;
    if (!len) throw new Error('没有收到语音数据');
    const i16 = new Int16Array(ab, 0, len >> 1);
    const f32 = new Float32Array(i16.length);
    for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 32768;
    if (chatState.facePromise) { try { await chatState.facePromise; } catch (e) {} }
    if (playGen !== chatState.playGen || !chatState.open || chatState.char !== charId) return;
    const ctx = audio.ensure();
    const buf = ctx.createBuffer(1, f32.length, 24000);
    buf.copyToChannel(f32, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(masterGain);
    const t0 = ctx.currentTime + 0.06;
    src.start(t0);
    chatState.source = src;
    chatState.pendingSpeak = false;
    chatState.speaking = true;
    setChatFaceDot('speaking');
    setChatStatus('正在说话…');
    const r = chatState.renderer;
    if (r) {
      const proxy = { get currentTime() { return ctx.currentTime; }, latency: 0 };
      try { r.start(proxy); } catch (e) {}
      const CHUNK = 72000; // 3s @24k，低于 chat-frames WebSocket 单帧上限
      for (let off = 0; off < f32.length; off += CHUNK) {
        const chunk = f32.subarray(off, Math.min(f32.length, off + CHUNK));
        try { r.append(chunk, off / 24000, { idx: 0, text }, t0 + off / 24000); } catch (e) {}
      }
      const dur = f32.length / 24000;
      const tick = () => {
        if (playGen !== chatState.playGen) return;
        const pos = Math.max(0, Math.min(dur, ctx.currentTime - t0));
        try { r.tick(pos, 0); } catch (e) {}
        chatState.raf = requestAnimationFrame(tick);
      };
      chatState.raf = requestAnimationFrame(tick);
    }
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; resolve(); };
      chatState.finishSpeech = finish;
      src.onended = finish;
      setTimeout(finish, Math.ceil(buf.duration * 1000) + 1500);
    });
    if (playGen !== chatState.playGen) return;
    endChatSpeechUi();
  } catch (e) {
    if (playGen !== chatState.playGen) return;
    chatState.pendingSpeak = false;
    chatState.speaking = false;
    const r = chatState.renderer;
    if (r) { try { r.stop(); r.preview && r.preview(); } catch (e2) {} }
    setChatFaceDot('idle');
    setChatStatus('语音不可用，文字已回复');
    console.warn('[chat] TTS 失败', e);
  }
}
function cancelChatMic() {
  const cur = chatState.rec;
  if (cur) {
    cur.cancelled = true;
    try { cur.mr.stop(); } catch (e) {}
    try { cur.stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
    chatState.rec = null;
  }
  chatState.micBusy = false;
  const btn = $('#chat-mic');
  if (btn) { btn.disabled = false; btn.classList.remove('recording'); btn.textContent = '🎤'; btn.setAttribute('aria-label', '语音输入'); }
}
async function toggleChatMic() {
  const cur = chatState.rec;
  if (cur) { try { cur.mr.stop(); } catch (e) {} return; }
  if (chatState.micBusy) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
    toast('当前浏览器不支持录音，请用 Chrome / Edge 或手动输入', true);
    return;
  }
  const btn = $('#chat-mic');
  const input = $('#chat-input');
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch (e) {
    toast('无法打开麦克风：' + (e && e.name ? e.name : e), true);
    return;
  }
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
  const recObj = { mr, stream, chunks: [], t0: Date.now(), cancelled: false };
  chatState.rec = recObj;
  mr.ondataavailable = (e) => { if (e.data && e.data.size) recObj.chunks.push(e.data); };
  mr.onstop = async () => {
    if (chatState.rec === recObj) chatState.rec = null;
    try { recObj.stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
    if (recObj.cancelled) return;
    chatState.micBusy = true;
    if (btn && btn.isConnected) { btn.disabled = true; btn.classList.remove('recording'); btn.textContent = '…'; }
    try {
      if ((Date.now() - recObj.t0) / 1000 < 0.4) throw new Error('录音太短');
      const blob = new Blob(recObj.chunks, { type: mime || 'audio/webm' });
      const pcm = await blobToPcm16k(blob);
      if (!pcm || pcm.byteLength < 6400) throw new Error('录音太短');
      const resp = await fetch('api/asr', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: pcm });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.error) throw new Error(data.error || '识别失败');
      const text = String(data.text || '').trim();
      if (!text) { toast('没有听清你的话，请再说一次', true); return; }
      if (input && input.isConnected) {
        input.value = appendSpeechText(input.value, text, LOBBY_CHAT_MAX_INPUT);
        input.focus();
      }
      setChatStatus('已识别语音，可编辑后发送');
    } catch (e) {
      toast('语音识别失败：' + (e && e.message ? e.message : e), true);
    } finally {
      chatState.micBusy = false;
      if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = '🎤'; btn.setAttribute('aria-label', '语音输入'); }
    }
  };
  mr.start();
  if (btn) { btn.textContent = '⏹'; btn.classList.add('recording'); btn.setAttribute('aria-label', '停止录音'); }
  toast('正在录音…说完点击停止', false, 2000);
}
function bindLobbyChat() {
  const chatBtn = $('#btn-char-chat');
  if (chatBtn) chatBtn.addEventListener('click', openLobbyChat);
  const closeBtn = $('#chat-close'); if (closeBtn) closeBtn.addEventListener('click', closeLobbyChat);
  const clearBtn = $('#chat-clear'); if (clearBtn) clearBtn.addEventListener('click', clearLobbyChat);
  const form = $('#chat-form');
  if (form) form.addEventListener('submit', (e) => { e.preventDefault(); sendLobbyChat(); });
  const mic = $('#chat-mic'); if (mic) mic.addEventListener('click', toggleChatMic);
  const ov = $('#lobby-chat');
  if (ov) ov.addEventListener('click', (e) => { if (e.target === ov) closeLobbyChat(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && chatState.open) { e.preventDefault(); closeLobbyChat(); }
  });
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

function replayUiLabel(ui) {
  const map = { v1: '经典版', v2: '新版 UI', xr: 'WebXR' };
  return map[ui] || '经典版';
}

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
  const r = await api('GET', 'api/records?limit=50', undefined, { timeout: 15000 });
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
    const uiLabel = replayUiLabel(it.ui);
    return `<div class="record-item" data-sid="${escapeHtml(it.sid || '')}">
        <div class="rec-main">
          <div class="rec-title">${escapeHtml(winText)}<span class="rec-side ${isWolf ? 'wolf' : 'good'}">${sideText}</span><span class="rec-ui-tag">${escapeHtml(uiLabel)}记录</span></div>
          <div class="rec-meta">${escapeHtml(fmtReplayTime(it.finished_at || it.created))} · ${escapeHtml(boardTxt)}${humanTxt}</div>
          <div class="rec-sub">${it.rounds ? `${it.rounds} 轮` : '—'} · 时长 ${escapeHtml(fmtReplayDuration(it.duration_ms))} · ${Number(it.event_count) || 0} 条事件 · ${Number(it.frame_count) || 0} 段${it.vip_done ? ' · VIP 已揭晓' : ' · 未含 VIP 结果'}</div>
        </div>
        <div class="rec-actions">
          <button type="button" class="rec-play" data-play="${escapeHtml(it.sid || '')}">▶ 回放</button>
          <a class="rec-dl" href="api/records/${encodeURIComponent(it.sid || '')}/download" download title="导出完整回放记录 JSON">导出</a>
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
  try { audio.ensure(); } catch (err) {}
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
  const parts = ['历史回放', `${replayUiLabel(rec.ui)}记录`, boardTxt, human.seat ? `你：${human.seat}号 ${human.name || ''}` : ''];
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
      fetch(`api/records/${encodeURIComponent(replaySid)}/audio`, {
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
  if (state) {
    buildSeats();
    renderMeCard();
    renderHud();
    syncSeatsFromState();
    renderLogFromState();
    if (state.human && state.human.char) face.show(state.human.char);
    setStageMeta('—', '历史回放', null);
    setBubble(state.phase_label ? `回放 · ${state.phase_label}` : '历史回放，点击播放开始', 'narrator');
    const nb = $('#narrator-banner');
    if (nb) nb.hidden = true;
  }
  setDockIdle('历史回放');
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

async function startReplay(sid0, opts = {}) {
  if (!sid0) return false;
  const r = await api('GET', `api/records/${encodeURIComponent(sid0)}`, undefined, { timeout: 20000 });
  if (!r.ok || !r.data || r.data.error) {
    toast((r.data && r.data.error) || '加载回放失败', true);
    return false;
  }
  const frames = Array.isArray(r.data.frames) ? r.data.frames : [];
  if (!frames.length) {
    toast('这份记录没有可回放的内容', true);
    return false;
  }
  abortReplayRun();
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

// ------------------------------ 初始化 ------------------------------
async function init() {
  // 绑定静态事件
  syncVolumeUI();
  selectedFaceEngine = faceModeOverride() || storedFaceEngine() || null;
  bindLobbyGalleries();
  bindLobbyChat();
  $('#btn-start').addEventListener('click', startGame);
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
  $('#btn-rules-lobby').addEventListener('click', openRules);
  $('#btn-rules').addEventListener('click', openRules);
  $('#btn-rules-close').addEventListener('click', closeRules);
  $('#modal-rules').addEventListener('click', (e) => { if (e.target.id === 'modal-rules') closeRules(); });
  $('#btn-sound').addEventListener('click', () => {
    soundOn = !soundOn;
    updateSoundBtn();
    if (!soundOn && activePlayback) activePlayback.abort();
  });
  document.addEventListener('input', (e) => {
    const el = e.target && e.target.closest ? e.target.closest('[data-volume]') : null;
    if (el) setVolume(el.value);
  });
  $('#btn-leave').addEventListener('click', backToLobby);
  const explodeBtn = $('#btn-explode');
  if (explodeBtn) explodeBtn.addEventListener('click', explodeNow);
  $('#btn-again').addEventListener('click', onAgainClick);
  $('#btn-view-table').addEventListener('click', () => { $('#overlay-end').hidden = true; });
  $('#btn-review').addEventListener('click', () => showEndOverlay('review'));
  $$('.end-tab').forEach((b) => b.addEventListener('click', () => switchEndTab(b.dataset.tab)));
  if ($('#end-vip')) $('#end-vip').addEventListener('click', onEndVipClick);
  $('#dock').addEventListener('click', (e) => {
    if (e.target.closest('#need-confirm')) { onDockConfirm(); return; }
    onDockClick(e);
  });
  const draftEl = $('#draft-input');
  if (draftEl) {
    draftEl.addEventListener('input', () => {
      speakDraft = draftEl.value;
      const c = $('#draft-counter');
      if (c) c.textContent = `${[...speakDraft].length} / ${humanSpeechMax()}`;
      persistDraft();
    });
  }

  try {
    const r = await api('GET', 'api/meta');
    if (!r.ok) throw new Error('加载角色资料失败');
    meta = r.data;
  } catch (e) {
    toast('加载失败：' + e.message, true);
    return;
  }
  renderLobby();
  let replayParam = null;
  try { replayParam = new URLSearchParams(location.search).get('replay'); } catch (e) {}
  if (!replayParam) syncPresence();

  if (replayParam) {
    const ok = await startReplay(replayParam, { autoplay: false });
    if (!ok) history.replaceState(null, '', location.pathname);
  } else {
    const resumed = await tryResume();
    if (!resumed) {
      renderServices();
    }
  }
  updateSoundBtn();
  await refreshHealth();
  setInterval(refreshHealth, 4000);
}

// 自动化测试与验收只读钩子：设置值与实际播放增益
window.__wwAudio = {
  volume: () => volume,
  masterGain: () => (masterGain ? masterGain.gain.value : null),
  audioReady: () => !!audioCtx,
  soundOn: () => soundOn,
};
window.__ww = {
  get state() { return state; },
  get sid() { return sid; },
  get meta() { return meta; },
  get replay() {
    return {
      mode: replayMode, sid: replaySid, frame: replayFrameIdx, total: replayFrames.length,
      playing: replayPlaying, paused: replayPaused, finished: replayFinished,
    };
  },
  startReplay: (s, opts) => startReplay(s, opts),
  seekReplayFrame: (i, opts) => seekReplayFrame(i, opts),
  playReplayFrom: (i) => playReplayFrom(i),
  pauseReplay: () => pauseReplay(),
  resumeReplay: () => resumeReplay(),
  restartReplay: () => restartReplay(),
  onReplayToggle: () => onReplayToggle(),
  onReplayNext: () => onReplayNext(),
  onReplayPrev: () => onReplayPrev(),
};

init();