// ============================================================
// AI 狼人杀 · 前端主逻辑（原生 ES Module）
// 事件驱动播放：speech(TTS + RealFaceXG 口型) / narrator / vote / death / private / game_over
// ============================================================
import { portrait } from '/rf/frames.js';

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
let soundOn = true;
let ttsAvailable = false;
let faceReady = false;

let seatsBuilt = false;
let queue = [];
let afterQueue = null;
let processing = false;
let activePlayback = null;
let voteChips = new Map();
let toastTimer = null;

// 当前人类操作 UI 状态
let ui = { type: null, candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };

// ------------------------------ API 封装 ------------------------------
async function api(method, url, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let r;
  try {
    r = await fetch(url, opts);
  } catch (e) {
    return { ok: false, status: 0, data: { error: '网络连接失败' } };
  }
  let data = {};
  try { data = await r.json(); } catch (e) { data = { error: '响应格式错误' }; }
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
      masterGain.gain.value = 1.0;
      masterGain.connect(audioCtx.destination);
    }
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  },
};

const face = {
  person: null,
  renderer: null,
  canvas: null,
  caption: null,
  photo: null,
  inited: false,
  init() {
    if (this.inited) return;
    this.canvas = $('#stage-face');
    this.caption = $('#frame-caption');
    this.photo = $('#stage-photo');
    this.renderer = portrait(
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
    this.inited = true;
  },
  show(char) {
    if (!char) return;
    this.init();
    this.photo.hidden = false;
    this.photo.src = `/assets/portraits/${char}.png`;
    if (this.person === char) return;
    this.person = char;
    try { this.renderer.stop(); } catch (e) {}
    if (faceReady) { try { this.renderer.preview(); } catch (e) {} }
    this.canvas.dataset.person = char;
  },
  refreshPreview() {
    if (!this.inited || !faceReady) return;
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
  let resp;
  try {
    resp = await fetch(`/api/game/${sid}/audio`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: ev.id }),
      signal: pb.signal,
    });
  } catch (e) {
    return false; // 已被跳过（AbortError）或网络失败
  }
  if (pb.aborted) {
    try { resp.body?.cancel?.().catch?.(() => {}); } catch (e) {}
    return false;
  }
  if (!resp.ok || !resp.body) return false;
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

  if (withFrames) {
    face.init();
    try {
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
    } catch (e) {
      console.warn('[face] start failed', e);
    }
  }
  pb.cleanup(() => {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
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
        try { face.renderer.append(f32, offset / 24000, { idx: 0, text: ev.text }, when); } catch (e) {}
      }
      offset += f32.length;
      nextTime = when + f32.length / 24000;
      gotAudio = true;
    }
  } catch (e) {
    if (!pb.aborted) console.warn('[audio] stream error', e);
  }
  if (!pb.aborted && gotAudio) {
    await pb.waitUntil(() => ctx.currentTime >= nextTime - 0.02);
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
  if (processing) setDockBusy('AI 玩家正在行动…', true);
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
  if (processing) setDockBusy('AI 玩家正在行动…', true);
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
function renderLobby() {
  const grid = $('#char-grid');
  grid.innerHTML = '';
  meta.characters.forEach((c) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'char-card';
    btn.dataset.id = c.id;
    btn.innerHTML = `
      <div class="char-thumb">
        <img src="${c.thumb}" alt="${escapeHtml(c.name)}" loading="lazy">
        <span class="char-check">✓</span>
      </div>
      <div class="char-info">
        <div class="char-name-row">
          <span class="char-name">${escapeHtml(c.name)}</span>
          <span class="char-meta">${c.age}岁 · ${escapeHtml(c.job)}</span>
        </div>
        <div class="char-tagline">${escapeHtml(c.tagline)}</div>
      </div>`;
    btn.addEventListener('click', () => selectAvatar(c.id));
    grid.appendChild(btn);
  });
  $('#lobby-count').textContent = `${meta.characters.length} 位角色 · 你选 1 位，AI 从其余角色中抽 8 位`;
  if (meta.rules_md) $('#rules-text').textContent = meta.rules_md;
}

function selectAvatar(id) {
  selectedAvatar = id;
  $$('.char-card').forEach((el) => el.classList.toggle('selected', el.dataset.id === id));
  const c = meta.characters.find((x) => x.id === id);
  const preview = $('#picked-preview');
  if (c) {
    preview.innerHTML = `<div class="picked-preview">
      <img src="${c.thumb}" alt="">
      <div><div class="pp-name">${escapeHtml(c.name)}</div>
      <div class="pp-sub">${c.age}岁 · ${escapeHtml(c.job)} · ${escapeHtml(c.tagline)}</div></div></div>`;
  }
  const btn = $('#btn-start');
  btn.disabled = false;
  btn.textContent = c ? `以 ${c.name} 入座开局` : '入座开局';
}

function renderServices() {
  const el = $('#lobby-services');
  if (!el) return;
  const h = health || {};
  const llm = h.llm || {};
  const llmOk = !!llm.ok;
  const llmStub = llm.enabled === false;
  const ttsOk = !!(h.tts && h.tts.available && h.tts.enabled !== false);
  const f = h.face || {};
  el.innerHTML = `
    <div class="svc"><span class="dot ${llmOk ? 'ok' : (llmStub ? 'wait' : 'bad')}"></span>
      AI 决策<b>${llmOk ? 'Qwen4 · 在线' : (llmStub ? '启发式模式' : '离线')}</b></div>
    <div class="svc"><span class="dot ${ttsOk ? 'ok' : 'bad'}"></span>
      语音合成<b>${ttsOk ? 'Qwen3-TTS · 在线' : '不可用'}</b></div>
    <div class="svc"><span class="dot ${f.ready ? 'ok' : (f.alive ? 'wait' : 'bad')}"></span>
      RealFaceXG<b>${f.ready ? '数字人 · 就绪' : (f.alive ? '加载中…' : '未启动')}</b></div>`;
}

async function refreshHealth() {
  const wasReady = faceReady;
  try {
    const r = await fetch('/api/health');
    health = await r.json();
  } catch (e) {
    health = null;
  }
  ttsAvailable = !!(health && health.tts && health.tts.available && health.tts.enabled !== false);
  faceReady = !!(health && health.face && health.face.ready);
  if (faceReady && !wasReady && sid) face.refreshPreview();
  renderServices();
  updateSoundBtn();
  return health;
}

function updateSoundBtn() {
  const btn = $('#btn-sound');
  if (btn) btn.textContent = soundOn ? '🔊 声音' : '🔇 静音';
}

// ------------------------------ 开局 / 恢复 ------------------------------
async function startGame() {
  if (!selectedAvatar || !meta) return;
  audio.ensure();
  const btn = $('#btn-start');
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = '正在入座…';
  try {
    const res = await api('POST', '/api/game/new', { avatar: selectedAvatar });
    if (!res.ok || res.data.error) throw new Error(res.data.error || '开局失败');
    sid = res.data.sid;
    history.replaceState(null, '', `#g=${sid}`);
    resetGameView();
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
  face.person = null;
  if (face.inited) { try { face.renderer.stop(); } catch (e) {} }
  $('#seats').innerHTML = '';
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
  $('#stage-face').getContext('2d')?.clearRect(0, 0, 448, 448);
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

async function tryResume() {
  const m = location.hash.match(/^#g=([a-z0-9]+)$/);
  if (!m) return false;
  const r = await api('GET', `/api/game/${m[1]}/state`);
  if (!r.ok || r.data.error) { history.replaceState(null, '', location.pathname); return false; }
  sid = m[1];
  state = r.data.state;
  need = r.data.need || null;
  resetGameView();
  state = r.data.state;
  need = r.data.need || null;
  enterGameScreen();
  face.show(state.human.char);
  buildSeats();
  renderMeCard();
  renderHud();
  renderLogFromState();
  syncSeatsFromState();
  if (state.finished) { showEndOverlay(); return true; }
  if (need) { renderNeed(need); return true; }
  setDockBusy('正在恢复对局…', false);
  const adv = await api('POST', `/api/game/${sid}/advance`, {});
  if (adv.ok) applyResponse(adv.data);
  else toast(adv.data.error || '恢复失败', true);
  return true;
}

// ------------------------------ 响应与事件队列 ------------------------------
function applyResponse(res) {
  if (!res) return;
  if (res.state) {
    state = res.state;
    if ('need' in res) need = res.need || null;
    renderHud();
    renderMeCard();
    if (!seatsBuilt) buildSeats();
  }
  const events = Array.isArray(res.events) ? res.events : [];
  if (events.length) {
    enqueue(events, afterQueueDrain);
  } else {
    afterQueueDrain();
  }
}

function enqueue(events, cb) {
  queue.push(...events);
  afterQueue = cb;
  if (!processing) processQueue();
}

async function processQueue() {
  processing = true;
  setDockBusy('AI 玩家正在行动…', true);
  while (queue.length) {
    const ev = queue.shift();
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
  setDockBusy('正在推进剧情…', false);
  const res = await api('POST', `/api/game/${sid}/advance`, {});
  if (!res.ok || res.data.error) {
    toast(res.data.error || '推进失败', true);
    setDockIdle('推进失败，请刷新页面重试');
    return;
  }
  applyResponse(res.data);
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
  const labels = { speech: '发言', pk: 'PK发言', last_words: '遗言', hunter_shot: '猎人宣言' };
  if (ev.kind === 'wolf_chat') return `狼队密聊 ${ev.seat}号 ${ev.name}：${ev.text}`;
  const label = labels[ev.kind] || '发言';
  return `第${ev.round}天 ${label} ${ev.seat}号 ${ev.name}：${ev.text}`;
}

async function handleSpeech(ev) {
  $('#narrator-banner').hidden = true;
  clearSpeaking();
  const el = seatEl(ev.seat);
  if (el) el.classList.add('is-speaking');
  face.show(ev.char);
  const tagMap = { speech: '正在发言', pk: 'PK 发言', last_words: '遗言', hunter_shot: '猎人宣言', wolf_chat: '狼人密语' };
  setStageMeta(`${ev.seat}号`, ev.name + (ev.mine ? '（你）' : ''), tagMap[ev.kind] || '正在发言');
  setBubble(ev.text, ev.kind === 'wolf_chat' ? 'whisper' : '');
  appendLog(speechLogLine(ev), ev.kind === 'wolf_chat' ? 'l-whisper' : 'l-speech');
  await playSpeechEvent(ev);
  clearSpeaking();
}

async function handleDeath(ev) {
  const el = seatEl(ev.seat);
  if (el) el.classList.add('is-dead');
  await waitSkip(320);
}

async function handleVote(ev) {
  voteChips = new Map();
  for (const v of ev.votes || []) voteChips.set(v.from, v.to);
  showVoteChips();
  const parts = (ev.votes || []).map((v) => (v.to ? `${v.from}号→${v.to}号` : `${v.from}号弃票`));
  appendLog(`第${ev.round}天${ev.pk ? ' PK ' : ''}投票：${parts.join('，')}`, 'l-vote');
  await waitSkip(1500);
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
  if (line.includes('投票')) return 'l-vote';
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
  state.seats.forEach((p, i) => {
    const angle = (-90 + i * 40) * Math.PI / 180;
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
        <img src="/assets/thumbs/${p.char}.jpg" alt="${escapeHtml(p.name)}">
        <span class="seat-num">${p.seat}</span>
        ${p.human ? '<span class="seat-you">你</span>' : ''}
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
  for (const p of state.seats) {
    const el = seatEl(p.seat);
    if (!el) continue;
    el.classList.toggle('is-human', !!p.human);
    el.classList.toggle('is-dead', !p.alive);
    if (p.role) {
      el.classList.add('is-revealed');
      const roleEl = $('.seat-role', el);
      const camp = p.role === 'wolf' ? 'wolf' : (p.role === 'villager' ? 'villager' : 'god');
      roleEl.className = 'seat-role ' + camp;
      roleEl.textContent = p.role_name || p.role;
    }
  }
}

function renderHud() {
  if (!state) return;
  $('#phase-label').textContent = state.phase_label || '';
  $('#side-round').textContent = state.finished ? '已结束' : `第 ${state.round} 轮`;
}

function campClass(role) {
  if (role === 'wolf') return 'wolf';
  if (role === 'villager') return 'villager';
  return 'god';
}

function renderMeCard() {
  if (!state || !state.human) return;
  const h = state.human;
  const c = meta.characters.find((x) => x.id === h.char) || {};
  let priv = '';
  if (h.role === 'wolf' && h.teammates) {
    const mates = h.teammates.map((m) => `${m.seat}号 ${escapeHtml(m.name)}${m.alive ? '' : '（出局）'}`).join('、');
    priv = `<div class="me-private"><b>狼队友</b>：${mates || '无'}</div>`;
  } else if (h.role === 'seer') {
    const checks = (h.checks || []).map((ck) =>
      `<div>第${ck.round}晚 查验 ${ck.target}号 ${escapeHtml(ck.name)} → <span class="${ck.wolf ? 'chk-wolf' : 'chk-good'}">${ck.wolf ? '狼人' : '好人'}</span></div>`).join('');
    priv = `<div class="me-private"><b>查验记录</b>${checks || '<div>还没有查验过任何人</div>'}</div>`;
  } else if (h.role === 'witch' && h.potions) {
    priv = `<div class="me-private"><b>药水</b>：解药 ${h.potions.antidote ? '✓ 可用' : '✗ 已用'} · 毒药 ${h.potions.poison ? '✓ 可用' : '✗ 已用'}</div>`;
  }
  $('#me-card').innerHTML = `
    <div class="me-top">
      <img class="me-avatar" src="/assets/thumbs/${h.char}.jpg" alt="">
      <div class="me-who">
        <div class="me-name">${escapeHtml(h.name)}${h.alive ? '' : ' · 出局'}</div>
        <div class="me-seat">${h.seat}号 · 你 · ${escapeHtml(c.job || '')}</div>
        <span class="role-badge ${campClass(h.role)}">${escapeHtml(h.role_name)}</span>
      </div>
    </div>
    <div class="me-desc">${escapeHtml(h.role_short || h.role_desc || '')}</div>
    ${priv}`;
}

// ------------------------------ Dock：空闲 / 人类操作 ------------------------------
function setDockIdle(text) {
  ui = { type: null, candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };
  clearSeatHighlights();
  $('#dock').innerHTML = `<div class="dock-idle"><span>${escapeHtml(text)}</span></div>`;
}

function setDockBusy(text, showSkip) {
  $('#dock').innerHTML = `<div class="dock-idle">
    <span class="spinner"></span>
    <span>${escapeHtml(text)}</span>
    ${showSkip ? '<button type="button" class="skip-btn" data-skip="1">跳过本句 ⏭</button>' : ''}
  </div>`;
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
  if (ui.type === 'vote' || ui.type === 'wolf_kill' || ui.type === 'seer_check') return ui.pick != null;
  if (ui.type === 'hunter_shoot') return ui.pick != null || ui.skipPicked;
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
  clearSeatHighlights();
  ui = { type: n.type, candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };
  if (n.type === 'speak') return renderSpeakNeed(n);
  if (n.type === 'vote') return renderVoteNeed(n);
  if (n.type === 'wolf_kill') return renderWolfNeed(n);
  if (n.type === 'seer_check') return renderSeerNeed(n);
  if (n.type === 'witch') return renderWitchNeed(n);
  if (n.type === 'hunter_shoot') return renderHunterNeed(n);
  $('#dock').innerHTML = '';
}

function renderSpeakNeed(n) {
  const max = n.max || 200;
  const min = n.min || 10;
  const descMap = {
    speech: '结合前面的发言与你的身份，说出你的判断。',
    pk: '用简短有力的话争取其他玩家改票。',
    last_words: '你已出局，可以公布身份、留下判断或关键信息。',
  };
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <span class="need-title">${escapeHtml(n.prompt || '轮到你发言')}</span>
      <span class="need-desc">${descMap[n.kind] || ''}</span>
    </div>
    <div class="dock-input-row">
      <textarea class="dock-input" id="speak-input" maxlength="${max}"
        placeholder="输入你的发言（${min}–${max} 字），例如：我是 ${n.seat || ''} 号，我觉得……"></textarea>
      <button type="button" class="primary-btn small" id="need-confirm" disabled>发送发言</button>
    </div>
    <div class="dock-actions">
      <span class="dock-hint">发送后，你的角色会用你选择的形象与音色把这段话<b>说出来</b></span>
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
  input.addEventListener('input', refresh);
  btn.addEventListener('click', () => submitAction({ text: input.value }));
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

function renderWolfNeed(n) {
  const sug = n.suggestions || {};
  const votes = Object.entries(sug);
  const sugText = votes.length
    ? '队友建议：' + votes.map(([seat, target]) => `${seat}号 → ${target}号`).join('，')
    : '选择今晚要袭击的玩家。';
  const tags = {};
  for (const [seat, target] of votes) {
    tags[target] = tags[target] ? `${tags[target]}·${seat}号` : `${seat}号建议`;
  }
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <span class="need-title">${escapeHtml(n.prompt || '狼人请睁眼')}</span>
      <span class="need-desc">${escapeHtml(sugText)}</span>
    </div>
    <div class="cand-grid">${seatCandHtml(n.candidates, { tags })}</div>
    <div class="dock-actions">
      <span class="dock-hint">已选择：<b id="pick-label">未选择</b>（你的决定为狼队最终决定）</span>
      <div class="dock-btns">
        <button type="button" class="primary-btn small" id="need-confirm" disabled>确认袭击</button>
      </div>
    </div>
  </div>`;
  markSelectable(n.candidates);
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
  $('#dock').innerHTML = `<div class="dock-need">
    <div class="need-head">
      <span class="need-title">${escapeHtml(n.prompt || '是否发动猎人技能？')}</span>
      <span class="need-desc">选择一名存活玩家带走，或选择不开枪；可附一句开枪宣言。</span>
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
  } else if (action === 'hunter-none') {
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
  } else if (type === 'witch') {
    const mode = ui.witchMode;
    if (mode === 'save') submitAction({ save: true, poison: null });
    else if (mode === 'poison') {
      if (ui.witchPoison == null) return;
      submitAction({ save: false, poison: ui.witchPoison });
    } else submitAction({ save: false, poison: null });
  }
}

async function submitAction(payload) {
  if (!sid || !state) return;
  clearSeatHighlights();
  ui = { type: null, candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };
  setDockBusy('正在处理你的行动…', false);
  const res = await api('POST', `/api/game/${sid}/action`, { ...payload, version: state.version });
  if (!res.ok || res.data.error) {
    toast(res.data.error || '操作失败', true);
    if (res.data && res.data.state) {
      applyResponse(res.data);
    } else if (need) {
      renderNeed(need);
    } else {
      afterQueueDrain();
    }
    return;
  }
  applyResponse(res.data);
}

// ------------------------------ 结算 ------------------------------
function showEndOverlay() {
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
      <img src="/assets/thumbs/${p.char}.jpg" alt="">
      <div>
        <div class="er-name">${p.seat}号 ${escapeHtml(p.name)}${p.human ? ' · 你' : ''}</div>
        <div class="er-sub">${p.alive ? '存活' : '出局'} · ${escapeHtml((chars[p.char] || {}).job || '')}</div>
      </div>
      <span class="er-role ${camp}">${escapeHtml(p.role_name || role)}</span>`;
    rolesEl.appendChild(div);
  });
  ov.hidden = false;
}

// ------------------------------ 规则弹窗 ------------------------------
function openRules() { $('#modal-rules').hidden = false; }
function closeRules() { $('#modal-rules').hidden = true; }

// ------------------------------ 初始化 ------------------------------
async function init() {
  // 绑定静态事件
  $('#btn-start').addEventListener('click', startGame);
  $('#btn-rules-lobby').addEventListener('click', openRules);
  $('#btn-rules').addEventListener('click', openRules);
  $('#btn-rules-close').addEventListener('click', closeRules);
  $('#modal-rules').addEventListener('click', (e) => { if (e.target.id === 'modal-rules') closeRules(); });
  $('#btn-sound').addEventListener('click', () => {
    soundOn = !soundOn;
    updateSoundBtn();
    if (!soundOn && activePlayback) activePlayback.abort();
  });
  $('#btn-leave').addEventListener('click', backToLobby);
  $('#btn-again').addEventListener('click', backToLobby);
  $('#btn-view-table').addEventListener('click', () => { $('#overlay-end').hidden = true; });
  $('#dock').addEventListener('click', (e) => {
    if (e.target.closest('#need-confirm')) { onDockConfirm(); return; }
    onDockClick(e);
  });

  try {
    const r = await api('GET', '/api/meta');
    if (!r.ok) throw new Error('加载角色资料失败');
    meta = r.data;
  } catch (e) {
    toast('加载失败：' + e.message, true);
    return;
  }
  renderLobby();

  const resumed = await tryResume();
  if (!resumed) {
    renderServices();
  }
  updateSoundBtn();
  await refreshHealth();
  setInterval(refreshHealth, 4000);
}

init();