// tests/e2e_records_stub.mjs — 完整对局记录 + 接近实况回放 E2E
// 覆盖：① 打完一局并提交赛后双票 → 记录落盘（含 VIP 结果）；② 大厅「📼 回放」列表 → 点击进入回放；
//       ③ 回放控制条（暂停/继续、拖进度到末段重播、播完自动结算只读展示）；④ ?replay=<sid> 直达需点击播放；
//       ⑤ 退出回放回到大厅；全程无页面报错并截图存证。
// 用法：先起 stub 服务：python server.py --port 8198 --stub --no-face --no-tts --no-asr
//   NODE_PATH=<playwright node_modules> node tests/e2e_records_stub.mjs --base http://127.0.0.1:8198 --out docs/screenshots/records_stub
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
import { clickLobbyCharacter } from './e2e_lobby_helpers.mjs';

const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const BASE = arg('base', 'http://127.0.0.1:8198');
const OUT = arg('out', 'docs/screenshots/records_stub');
const HEADLESS = arg('headed', '0') !== '1';
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { base: BASE, ok: false, checks: {}, errors: [], samples: [] };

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

// ---------- 1) 用 stub AI 打完整局并提交赛后双票，让回放记录带完整终态 ----------
let d = (await api('POST', '/api/game/new', { avatar: 'linzhixia' })).data;
if (!d.sid) throw new Error('new game failed: ' + JSON.stringify(d).slice(0, 300));
const sid = d.sid;
let steps = 0;
while (!(d.state && d.state.finished)) {
  steps += 1;
  if (steps > 4000) throw new Error('drive too many steps');
  const st = d.state || {};
  if (d.need) {
    const act = { ...actionFor(d.need), version: st.version };
    const r = await api('POST', `/api/game/${sid}/action`, act);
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
report.sid = sid;
report.drive = { steps, finished: true };

let s0 = (await api('GET', `/api/game/${sid}/state`)).data;
if (s0.state.vip && s0.state.vip.status === 'voting') {
  const cands = s0.state.vip.candidates || [];
  const vipPick = cands[0].seat;
  const sgPick = cands[1].seat;
  await api('POST', `/api/game/${sid}/vip-vote`, { target: vipPick, scapegoat: sgPick });
  for (let i = 0; i < 120; i++) {
    await sleep(60);
    s0 = (await api('GET', `/api/game/${sid}/state`)).data;
    if (s0.state.vip && s0.state.vip.status === 'done') break;
  }
}
if (!s0.state.vip || s0.state.vip.status !== 'done') throw new Error('vip never done');
let rec = null;
for (let i = 0; i < 60; i++) {
  const rr = await api('GET', `/api/records/${sid}`);
  rec = rr.data;
  if (rr.status === 200 && rec && rec.vip_done && rec.finished) break;
  await sleep(80);
}
if (!rec || !rec.vip_done || !rec.finished) throw new Error('record not finalized');
report.record = { frames: rec.frames.length, events: rec.event_count, vip_done: rec.vip_done };
const lastIdx = rec.frames.length - 1;

const browser = await chromium.launch({ channel: 'chrome', headless: HEADLESS, args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
page.on('pageerror', (e) => report.errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') report.errors.push(m.text()); });

// ---------- 2) 大厅 → 历史回放弹窗 → 点击回放 ----------
await page.goto(`${BASE}/v2/`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.lp-tab[data-lp-tab="character"]', { timeout: 20000 });
await clickLobbyCharacter(page, 'linzhixia');
await page.waitForSelector('#btn-start:not([disabled])', { timeout: 8000 });
// 回归：规则弹窗已移出 #screen-game，大厅直接打开时也必须可见
await page.click('#btn-rules-lobby');
await page.waitForFunction(() => {
  const m = document.querySelector('#modal-rules');
  const c = m && m.querySelector('.rules-card');
  if (!m || m.hidden || !c) return false;
  const r = c.getBoundingClientRect();
  return r.height > 100 && r.width > 100 && r.top < innerHeight && r.bottom > 0;
}, null, { timeout: 5000 });
report.checks.rulesLobby = await page.evaluate(() => {
  const c = document.querySelector('#modal-rules .rules-card').getBoundingClientRect();
  return { visible: true, w: Math.round(c.width), h: Math.round(c.height) };
});
await page.click('#btn-rules-close');
await page.waitForFunction(() => document.querySelector('#modal-rules').hidden, null, { timeout: 5000 });
await page.click('#btn-records-lobby');
await page.waitForSelector('#records-list .record-item', { timeout: 10000 });
const itemCount = await page.locator('#records-list .record-item').count();
const playBtn = page.locator(`#records-list [data-play="${sid}"]`);
if (!(await playBtn.count())) throw new Error('record item not in list');
const dlHref = await page.locator(`#records-list .record-item[data-sid="${sid}"] .rec-dl`).getAttribute('href');
report.checks.modal = { itemCount, dlHref, html: (await page.locator('#records-list .record-item').first().innerText()).slice(0, 240) };
await sleep(350);
await page.screenshot({ path: path.join(OUT, 'records_modal.png') });
await playBtn.click();
await page.waitForFunction(() => {
  const r = window.__wwV2 && window.__wwV2.replay && window.__wwV2.replay();
  return r && r.mode && r.playing && r.frameIdx >= 0 && r.audioState !== undefined;
}, null, { timeout: 15000 });
report.checks.entered = await page.evaluate(() => ({
  replay: window.__wwV2.replay(),
  barVisible: !!(document.querySelector('#replay-bar') && !document.querySelector('#replay-bar').hidden && document.querySelector('#replay-bar').offsetParent !== null),
  replayClass: document.body.classList.contains('replay-mode'),
  title: (document.querySelector('#replay-title') || {}).textContent || '',
  progressText: (document.querySelector('#replay-progress-text') || {}).textContent || '',
  hintHidden: !!(document.querySelector('#replay-start-hint') || {}).hidden,
  explodeHidden: [...document.querySelectorAll('#btn-explode,#btn-explode-f')].every((b) => b.hidden || b.offsetParent === null),
  overlayHidden: (() => { const o = document.querySelector('#overlay-end'); return !o || o.hidden; })(),
}));
if (!report.checks.entered.barVisible || !report.checks.entered.replayClass || !report.checks.entered.hintHidden) {
  throw new Error('replay UI not ready: ' + JSON.stringify(report.checks.entered));
}
if (report.checks.entered.explodeHidden !== true) throw new Error('explode button visible in replay');
await page.screenshot({ path: path.join(OUT, 'replay_playing.png') });

// ---------- 3) 暂停 / 继续（无 TTS 模式下也必须在下一帧边界冻结推进） ----------
await page.click('#replay-toggle');
await page.waitForFunction(() => {
  const r = window.__wwV2.replay();
  return r.paused === true;
}, null, { timeout: 5000 });
const pausedSnap = await page.evaluate(() => ({
  replay: window.__wwV2.replay(),
  toggle: (document.querySelector('#replay-toggle') || {}).textContent || '',
  progressText: (document.querySelector('#replay-progress-text') || {}).textContent || '',
}));
await sleep(750);
const pausedSnap2 = await page.evaluate(() => {
  const r = window.__wwV2.replay();
  return { frameIdx: r.frameIdx, paused: r.paused, playing: r.playing };
});
report.checks.paused = { ...pausedSnap, after750: pausedSnap2 };
if (!pausedSnap.replay.paused || !pausedSnap.toggle.includes('继续')) throw new Error('pause toggle failed');
if (pausedSnap2.frameIdx !== pausedSnap.replay.frameIdx) throw new Error('replay advanced while paused');
await page.click('#replay-toggle');
await page.waitForFunction(() => window.__wwV2.replay().paused === false, null, { timeout: 5000 });
report.checks.resumed = await page.evaluate(() => ({
  replay: window.__wwV2.replay(),
  toggle: (document.querySelector('#replay-toggle') || {}).textContent || '',
}));

// ---------- 4) 拖进度条到最后一段：从末段重播到结束，自动弹出只读结算与 VIP 结果 ----------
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
report.checks.finished = await page.evaluate(() => ({
  replay: window.__wwV2.replay(),
  overlayShown: !!(document.querySelector('#overlay-end') && !document.querySelector('#overlay-end').hidden),
  againText: (document.querySelector('#btn-again') || {}).textContent || '',
  toggleText: (document.querySelector('#replay-toggle') || {}).textContent || '',
  progressText: (document.querySelector('#replay-progress-text') || {}).textContent || '',
  vipDoneCards: document.querySelectorAll('#end-vip .vip-card.done').length,
  vipReplayNote: !!document.querySelector('#end-vip .vip-replay-note'),
  vipText: (document.querySelector('#end-vip') || {}).innerText?.slice(0, 180) || '',
  title: (document.querySelector('#end-title') || {}).textContent || '',
}));
if (!report.checks.finished.overlayShown || report.checks.finished.vipDoneCards < 1 || !report.checks.finished.vipReplayNote) {
  throw new Error('finished state wrong: ' + JSON.stringify(report.checks.finished));
}
if (!report.checks.finished.againText.includes('再看一遍')) throw new Error('btn-again should restart replay');
await sleep(350);
await page.screenshot({ path: path.join(OUT, 'replay_end.png') });

// 「再看一遍」：回到开头重新播放
await page.click('#btn-again');
await page.waitForFunction(() => {
  const r = window.__wwV2.replay();
  const o = document.querySelector('#overlay-end');
  return r.playing && !r.finished && r.frameIdx === 0 && o && o.hidden;
}, null, { timeout: 10000 });
report.checks.again = await page.evaluate(() => ({ replay: window.__wwV2.replay() }));

// ---------- 5) ?replay=<sid> 直达：先停在初始牌桌 + 就绪提示，点播放后才开始 ----------
const page2 = await browser.newPage({ viewport: { width: 1360, height: 860 } });
page2.on('pageerror', (e) => report.errors.push('[direct] ' + String(e)));
page2.on('console', (m) => { if (m.type() === 'error') report.errors.push('[direct] ' + m.text()); });
await page2.goto(`${BASE}/v2/?replay=${sid}`, { waitUntil: 'domcontentloaded' });
await page2.waitForFunction(() => {
  const r = window.__wwV2 && window.__wwV2.replay && window.__wwV2.replay();
  return r && r.mode && r.frameIdx === -1 && r.playing === false;
}, null, { timeout: 15000 });
report.checks.direct = await page2.evaluate(() => ({
  replay: window.__wwV2.replay(),
  hintVisible: !!(document.querySelector('#replay-start-hint') && !document.querySelector('#replay-start-hint').hidden),
  toggleText: (document.querySelector('#replay-toggle') || {}).textContent || '',
  progressText: (document.querySelector('#replay-progress-text') || {}).textContent || '',
  url: location.search,
  seats: document.querySelectorAll('#seats .seat').length,
}));
if (!report.checks.direct.hintVisible || report.checks.direct.seats < 9) throw new Error('direct replay initial state wrong');
await page2.click('#replay-toggle');
await page2.waitForFunction(() => {
  const r = window.__wwV2.replay();
  return r.playing && r.frameIdx >= 0;
}, null, { timeout: 8000 });
report.checks.directStarted = await page2.evaluate(() => ({
  replay: window.__wwV2.replay(),
  hintHidden: !!(document.querySelector('#replay-start-hint') || {}).hidden,
}));
if (!report.checks.directStarted.hintHidden) throw new Error('hint should hide after play');

// 退出回放 → 返回大厅且不再带 ?replay
await page2.click('#replay-exit');
await page2.waitForSelector('#screen-lobby.active', { timeout: 15000 });
await page2.waitForFunction(() => !location.search.includes('replay='), null, { timeout: 5000 });
report.checks.exit = await page2.evaluate(() => ({
  search: location.search,
  lobbyActive: !!document.querySelector('#screen-lobby.active'),
  replayBarVisible: !!(document.querySelector('#replay-bar') && !document.querySelector('#replay-bar').hidden && document.querySelector('#replay-bar').offsetParent !== null),
  replayClass: document.body.classList.contains('replay-mode'),
}));
if (report.checks.exit.search.includes('replay=') || !report.checks.exit.lobbyActive) throw new Error('exit replay failed');

report.ok = report.errors.length === 0;
await browser.close();
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
if (!report.ok) process.exit(1);
