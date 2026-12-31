// tests/e2e_records_tts_stub.mjs — 带真实音频流（假 TTS 服务）的回放 E2E
// 覆盖：① ?replay=<sid> 直达 → 播放；② 回放语音走 /api/records/<sid>/audio（PCM 流 + 时长时钟）；
//       ③ 角色发言时数字人特写/名字/字幕正常；④ 播放中暂停：audioCtx 挂起且音频时钟/帧冻结，继续后音频时钟推进；
//       ⑤ 拖到末段播完 → 只读结算与 VIP/背锅侠结果卡、控制条不遮挡；全程无页面报错并截图存证。
// 依赖：stub 服务开启 TTS（如 WEREWOLF_TTS_URL=http://127.0.0.1:8399 server.py --port 8197 --stub --no-face --no-asr），
//       假 TTS 需提供 /v1/speak/stream（分块返回 PCM16 24k 单声道）与 /calls（统计合成次数）。
// 用法：NODE_PATH=<playwright node_modules> node tests/e2e_records_tts_stub.mjs --base http://127.0.0.1:8197 --tts-base http://127.0.0.1:8399 --out docs/screenshots/records_tts_stub
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const BASE = arg('base', 'http://127.0.0.1:8197');
const TTS_BASE = arg('tts-base', 'http://127.0.0.1:8399');
const OUT = arg('out', 'docs/screenshots/records_tts_stub');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { base: BASE, ttsBase: TTS_BASE, ok: false, checks: {}, errors: [] };

async function api(method, p, body) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function actionFor(need) {
  const c = need.candidates || [];
  switch (need.type) {
    case 'wolf_kill': return { target: c[0] };
    case 'witch': return { save: false, poison: null };
    case 'seer_check': return { target: c[0] };
    case 'speak': return { text: '我是好人，先听后面的发言，我过。' };
    case 'vote': return { target: c.length ? c[0] : null };
    case 'hunter_shoot': return { target: null, words: '我是猎人，这轮不开枪。' };
    case 'guard': return { target: c.length ? c[0] : null };
    default: return { target: c.length ? c[0] : null };
  }
}

// ---------- 1) 打完整局（带 TTS 预取与缓存），提交赛后双票 ----------
let d = (await api('POST', '/api/game/new', { avatar: 'linzhixia' })).data;
if (!d.sid) throw new Error('new game failed: ' + JSON.stringify(d).slice(0, 300));
const sid = d.sid;
let steps = 0;
while (!(d.state && d.state.finished)) {
  steps += 1;
  if (steps > 4000) throw new Error('drive too many steps');
  const st = d.state || {};
  if (d.need) {
    const r = await api('POST', `/api/game/${sid}/action`, { ...actionFor(d.need), version: st.version });
    if (r.status === 409) {
      const st2 = (await api('GET', `/api/game/${sid}/state`)).data;
      d = { state: st2.state, need: st2.need };
      await sleep(20);
      continue;
    }
    if (r.status !== 200) throw new Error('action failed: ' + JSON.stringify(r).slice(0, 300));
    d = r.data;
  } else {
    const r = await api('POST', `/api/game/${sid}/advance`, {});
    if (r.status !== 200) throw new Error('advance failed: ' + JSON.stringify(r).slice(0, 300));
    d = r.data;
  }
  if (steps % 50 === 0) await sleep(5);
}
let s0 = (await api('GET', `/api/game/${sid}/state`)).data;
if (s0.state.vip && s0.state.vip.status === 'voting') {
  const c = s0.state.vip.candidates || [];
  if (c.length >= 2) {
    await api('POST', `/api/game/${sid}/vip-vote`, { target: c[0].seat, scapegoat: c[1].seat });
    for (let i = 0; i < 160; i++) {
      await sleep(50);
      s0 = (await api('GET', `/api/game/${sid}/state`)).data;
      if (s0.state.vip && s0.state.vip.status === 'done') break;
    }
  }
}
const rec = (await api('GET', `/api/records/${sid}`)).data;
if (!Array.isArray(rec.frames) || rec.frames.length < 2) throw new Error('record frames missing');
report.sid = sid;
report.record = { frames: rec.frames.length, events: rec.event_count, audioMeta: Object.keys(rec.audio || {}).length };
const lastIdx = rec.frames.length - 1;

// ---------- 2) 浏览器打开直达回放，验证真实音频播放 / 数字人字幕 / 暂停恢复 ----------
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
page.on('pageerror', (e) => report.errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') report.errors.push(m.text()); });
const audioResponses = [];
page.on('response', (r) => {
  if (r.url().includes(`/api/records/${sid}/audio`)) {
    audioResponses.push({ status: r.status(), bytes: Number(r.headers()['x-tts-bytes'] || 0), ct: r.headers()['content-type'] || '' });
  }
});
await page.goto(`${BASE}/v2/?replay=${sid}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const r = window.__wwV2 && window.__wwV2.replay && window.__wwV2.replay();
  return r && r.mode && r.frameIdx === -1 && !r.playing;
}, null, { timeout: 15000 });
report.checks.direct = await page.evaluate(() => ({
  replay: window.__wwV2.replay(),
  hintVisible: !!(document.querySelector('#replay-start-hint') && !document.querySelector('#replay-start-hint').hidden),
  title: (document.querySelector('#replay-title') || {}).textContent || '',
}));
if (!report.checks.direct.hintVisible) throw new Error('direct hint missing');

await page.click('#replay-toggle');
await page.waitForFunction(() => {
  const r = window.__wwV2.replay();
  return r.playing && r.frameIdx >= 0 && r.audioState === 'running' && r.audioTime > 0.1;
}, null, { timeout: 20000 });
report.checks.playing = await page.evaluate(() => window.__wwV2.replay());
await page.screenshot({ path: path.join(OUT, 'tts_play.png') });

// 等到角色发言（view=face）且音频时钟在推进
await page.waitForFunction(() => {
  const r = window.__wwV2.replay();
  return r.finished || (r.view === 'face' && r.playing && r.audioState === 'running' && r.audioTime > 0);
}, null, { timeout: 40000 });
report.checks.speech = await page.evaluate(() => ({
  replay: window.__wwV2.replay(),
  name: (document.querySelector('#face-name') || {}).textContent || '',
  sub: (document.querySelector('#face-sub') || {}).textContent || '',
  caption: (document.querySelector('#face-text') || {}).textContent || '',
  capHidden: !!(document.querySelector('#face-caption') || {}).hidden,
  skipVisible: !!(document.querySelector('#btn-skip-f') && !document.querySelector('#btn-skip-f').hidden),
}));
if (report.checks.speech.replay.finished || report.checks.speech.replay.view !== 'face') {
  throw new Error('did not reach speech view: ' + JSON.stringify(report.checks.speech));
}
if (report.checks.speech.capHidden || !report.checks.speech.caption || !report.checks.speech.name) {
  throw new Error('face caption missing: ' + JSON.stringify(report.checks.speech));
}
await sleep(250);
await page.screenshot({ path: path.join(OUT, 'tts_speech.png') });

// 暂停：音频时钟与帧都要冻结
await page.click('#replay-toggle');
await page.waitForFunction(() => window.__wwV2.replay().paused === true, null, { timeout: 5000 });
const p1 = await page.evaluate(() => window.__wwV2.replay());
await sleep(650);
const p2 = await page.evaluate(() => window.__wwV2.replay());
report.checks.paused = { before: p1, after: p2 };
if (p1.audioState !== 'suspended' || p2.audioState !== 'suspended') throw new Error('audio context not suspended while paused');
if (p2.audioTime !== p1.audioTime) throw new Error(`audio clock moved while paused: ${p1.audioTime} -> ${p2.audioTime}`);
if (p2.frameIdx !== p1.frameIdx) throw new Error('frame advanced while paused');
await page.screenshot({ path: path.join(OUT, 'tts_pause.png') });

// 继续：音频时钟恢复推进、播放在继续
await page.click('#replay-toggle');
await page.waitForFunction(() => window.__wwV2.replay().paused === false, null, { timeout: 5000 });
await sleep(500);
const p3 = await page.evaluate(() => window.__wwV2.replay());
report.checks.resumed = p3;
if (p3.audioState !== 'running' || !(p3.audioTime > p2.audioTime)) throw new Error('audio clock did not resume');

// ---------- 3) 拖到末段播完：只读结算卡 + VIP/背锅侠结果 ----------
await page.evaluate((last) => {
  const r = document.querySelector('#replay-progress');
  r.value = String(last);
  r.dispatchEvent(new Event('input', { bubbles: true }));
  r.dispatchEvent(new Event('change', { bubbles: true }));
}, lastIdx);
await page.waitForFunction(() => window.__wwV2.replay().finished === true, null, { timeout: 30000 });
await page.waitForFunction(() => {
  const o = document.querySelector('#overlay-end');
  return !!o && !o.hidden;
}, null, { timeout: 8000 });
await sleep(400);
report.checks.finished = await page.evaluate(() => {
  const card = document.querySelector('#overlay-end .end-card');
  const bar = document.querySelector('#replay-bar');
  const cr = card ? card.getBoundingClientRect() : null;
  const br = bar ? bar.getBoundingClientRect() : null;
  return {
    replay: window.__wwV2.replay(),
    overlayShown: !!(document.querySelector('#overlay-end') && !document.querySelector('#overlay-end').hidden),
    cardVisible: !!cr && cr.height > 100 && cr.top >= 0 && cr.bottom <= (br ? br.top + 1 : 0),
    vipDoneCards: document.querySelectorAll('#end-vip .vip-card.done').length,
    vipReplayNote: !!document.querySelector('#end-vip .vip-replay-note'),
    againText: (document.querySelector('#btn-again') || {}).textContent || '',
  };
});
if (!report.checks.finished.overlayShown || !report.checks.finished.cardVisible || report.checks.finished.vipDoneCards < 1 || !report.checks.finished.vipReplayNote) {
  throw new Error('finished state wrong: ' + JSON.stringify(report.checks.finished));
}
await page.screenshot({ path: path.join(OUT, 'tts_end.png') });

// ---------- 4) 音频响应与合成统计 ----------
const ttsCalls = await (await fetch(`${TTS_BASE}/calls`)).json().catch(() => ({ count: -1 }));
report.checks.audio = {
  responses: audioResponses.length,
  all200: audioResponses.every((r) => r.status === 200 && r.bytes > 0 && r.ct.startsWith('audio/L16')),
  sample: audioResponses.slice(0, 4),
  ttsCalls: ttsCalls.count,
};
if (!audioResponses.length || !report.checks.audio.all200) throw new Error('replay audio responses wrong: ' + JSON.stringify(report.checks.audio));
report.ok = report.errors.length === 0;
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ok: report.ok, sid, frames: report.record.frames, audio: report.checks.audio, speech: { name: report.checks.speech.name, sub: report.checks.speech.sub, skip: report.checks.speech.skipVisible }, paused: { state: p2.audioState, t1: p1.audioTime, t2: p2.audioTime }, resumed: { state: p3.audioState, t: p3.audioTime }, finished: { card: report.checks.finished.cardVisible, vip: report.checks.finished.vipDoneCards }, errors: report.errors }, null, 2));
await browser.close();
if (!report.ok) process.exit(1);
