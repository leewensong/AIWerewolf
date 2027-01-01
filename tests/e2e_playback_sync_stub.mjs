// tests/e2e_playback_sync_stub.mjs — 播放/推进同步回归（V1 / V2 / WebXR 通用）
// 验证两件事：
//   ① 自动推进最多只提前预取 1 片（约 1 位 AI 发言/行动），不会在语音播放期间连续把后面几天推完；
//   ② 切片末尾的状态快照（存活/死亡/阶段）必须等本片旁白+死亡事件播完才生效，桌面不会提前出现死讯。
// 做法：真 `/api/game/new` 建局后，拦截 `/advance` 返回 3 片合成剧情（第 1 片含长旁白 + 死亡事件，
//   第 2 片为一段长发言，第 3 片进入人类发言回合），观察播放过程中的 DOM/3D 存活态、阶段与 /advance 次数。
// 用法：先起 stub 服务：python server.py --port 8199 --stub --no-face --no-tts --no-asr
//   NODE_PATH=<playwright node_modules> node tests/e2e_playback_sync_stub.mjs --base http://127.0.0.1:8199 --web /xr/
//   --web 可选 /（经典版）、/v2/、/xr/；--out <dir> 写 report.json 与截图。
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
const BASE = arg('base', 'http://127.0.0.1:8199');
const WEB = arg('web', '/xr/');
const OUT = arg('out', '');
const IS_XR = WEB.startsWith('/xr');
const IS_V2 = WEB.startsWith('/v2');
const TAG = IS_XR ? 'xr' : IS_V2 ? 'v2' : 'v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (OUT) fs.mkdirSync(OUT, { recursive: true });

const report = {
  base: BASE, web: WEB, tag: TAG, ok: false, checks: {}, samples: [], bad: [], errors: [],
};

// 让 fallback（无 TTS）旁白/发言足够长，便于稳定观察播放期间的阶段与预取次数
const DAWN_MARK = '天亮了，昨晚出局的是';
const DAWN_TEXT = `${DAWN_MARK}3号。` + '法官正在依次核对昨晚的夜间行动与死亡情况。'.repeat(6);
const SPEECH_MARK = '接下来我重点听一听大家的发言';
const SPEECH_TEXT = `${SPEECH_MARK}，` + '好人先沉住气把逻辑盘清楚，不要急着跟票。'.repeat(6);

let newData = null;
const advanceCalls = [];
let advanceSeq = 0;

const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
page.on('pageerror', (e) => report.errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') report.errors.push(m.text()); });

await page.route('**/api/game/new', async (route) => {
  const resp = await route.fetch();
  const body = await resp.text();
  try { newData = JSON.parse(body); } catch (e) { /* ignore */ }
  await route.fulfill({ status: resp.status(), headers: resp.headers(), body });
});

await page.route('**/api/game/*/advance', async (route) => {
  advanceCalls.push(Date.now());
  advanceSeq += 1;
  if (!newData || !newData.state) {
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'no base state' }) });
    return;
  }
  const base = newData.state;
  const sid = newData.sid;
  const deadSeat = base.seats.find((x) => !x.human).seat;
  const speaker = base.seats.find((x) => !x.human && x.seat !== deadSeat);
  const mkState = (phaseLabel, stage, version, extra = {}) => {
    const st = JSON.parse(JSON.stringify(base));
    st.phase_label = phaseLabel;
    st.phase = stage.startsWith('night') ? 'night' : 'day';
    st.stage = stage;
    st.round = 1;
    st.version = version;
    const dp = st.seats.find((x) => x.seat === deadSeat);
    if (dp) {
      dp.alive = false;
      dp.death = { round: 1, phase: 'night' };
    }
    st.alive_seats = st.seats.filter((x) => x.alive).map((x) => x.seat);
    return Object.assign(st, extra);
  };
  const S1 = mkState('第1天 · 白天发言', 'day_speech', 2);
  const S2 = mkState('第1天 · 投票放逐', 'day_vote', 3);
  const S3 = mkState('第1天 · 白天发言', 'day_speech', 4);
  const speakNeed = {
    type: 'speak', seat: base.human.seat, kind: 'speech', prompt: '轮到你发言',
    min: 10, max: 600, order: stOrder(base), index: 0,
  };
  function stOrder(st) { return st.seats.filter((x) => x.alive).map((x) => x.seat); }
  let payload;
  if (advanceSeq === 1) {
    payload = {
      sid, busy: false, more: true, need: null, state: S1,
      events: [
        { id: 2, type: 'narrator', round: 1, text: DAWN_TEXT },
        { id: 3, type: 'death', round: 1, seat: deadSeat },
      ],
    };
  } else if (advanceSeq === 2) {
    payload = {
      sid, busy: false, more: true, need: null, state: S2,
      events: [
        { id: 4, type: 'speech', round: 1, kind: 'speech', seat: speaker.seat,
          char: speaker.char, name: speaker.name, text: SPEECH_TEXT, mine: false },
      ],
    };
  } else if (advanceSeq === 3) {
    payload = { sid, busy: false, more: false, need: speakNeed, state: S3, events: [] };
  } else {
    payload = { sid, busy: false, more: false, need: speakNeed, state: S3, events: [] };
  }
  await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
});

await page.route('**/api/game/*/audio', async (route) => {
  // 统一走无语音时的节奏 fallback（与 --no-tts 真局一致），保证长旁白/发言时序可复现
  await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'test no tts' }) });
});

await page.goto(`${BASE}${WEB}`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#btn-start:not([disabled])', { timeout: 20000 }).catch(() => {});
if (await page.locator('.char-btn[data-id="linzhixia"]').count()) {
  await clickLobbyCharacter(page, 'linzhixia');
  await sleep(120);
} else if (await page.locator('.char-card[data-id="linzhixia"]').count()) {
  await page.click('.char-card[data-id="linzhixia"]');
  await sleep(120);
}
await page.waitForSelector('#btn-start:not([disabled])', { timeout: 15000 });
await page.click('#btn-start');
await page.waitForSelector('#screen-game.active', { timeout: 15000 });

const readDom = () => page.evaluate(() => {
  const phase = (document.querySelector('#phase-label') || {}).textContent || '';
  const logEl = document.querySelector('#log');
  const lines = logEl ? [...logEl.querySelectorAll('.log-line')].map((e) => e.textContent || '') : [];
  let dead = [];
  let xrStatePhase = '';
  if (window.__wwXR) {
    const dbg = window.__wwXR.sceneDebug ? window.__wwXR.sceneDebug() : null;
    dead = ((dbg && dbg.seats) || []).filter((s) => s.flags && s.flags.dead).map((s) => s.seat).sort((a, b) => a - b);
    xrStatePhase = (window.__wwXR.state && window.__wwXR.state.phase_label) || '';
  } else {
    dead = [...document.querySelectorAll('#seats .seat.is-dead')].map((el) => Number(el.dataset.seat)).sort((a, b) => a - b);
  }
  const stageText = (document.querySelector('#stage-text') || {}).textContent || '';
  const faceText = (document.querySelector('#face-text') || {}).textContent || '';
  return { phase, xrStatePhase, dead, logTail: lines.length ? lines[lines.length - 1] : '', stageText, faceText };
});

// 等初始状态稳定（XR 3D 场景建好 9 个座位）
let basePhase = '';
const deadSeatGlobal = newData && newData.state ? newData.state.seats.find((x) => !x.human).seat : -1;
for (let i = 0; i < 100; i++) {
  const s = await readDom();
  const xrReady = !IS_XR || await page.evaluate(() => {
    const dbg = window.__wwXR && window.__wwXR.sceneDebug ? window.__wwXR.sceneDebug() : null;
    return !!(dbg && dbg.seatCount === 9);
  });
  if (s.phase && xrReady) { basePhase = s.phase; break; }
  await sleep(80);
}
report.checks.basePhase = basePhase;

const t0 = Date.now();
let dawnStart = 0, deathAt = 0, speechStart = 0;
let dawnSamples = 0, speechSamples = 0;
let checkedSpeech = false;
const timeline = [];
while (Date.now() - t0 < 24000) {
  const s = await readDom();
  const t = Date.now() - t0;
  if (report.samples.length < 1200) {
    report.samples.push({ t, phase: s.phase, xrStatePhase: s.xrStatePhase, dead: s.dead, calls: advanceCalls.length, tail: s.logTail.slice(0, 28) });
  }
  if (s.logTail.includes(DAWN_MARK)) {
    if (!dawnStart) { dawnStart = t; timeline.push({ t, what: 'dawn-start', phase: s.phase, dead: s.dead, calls: advanceCalls.length }); }
    if (!deathAt) {
      if (s.dead.includes(deadSeatGlobal ?? -1)) {
        // 死亡事件紧跟在旁白之后：它出现就代表旁白已经播完
        deathAt = t;
        timeline.push({ t, what: 'death-appear', phase: s.phase, dead: s.dead, calls: advanceCalls.length });
      } else {
        dawnSamples += 1;
        if (s.dead.length) report.bad.push(`旁白播放期间提前出现出局座位 ${JSON.stringify(s.dead)}`);
        if (s.phase !== basePhase) report.bad.push(`旁白播放期间阶段提前变为「${s.phase}」（应为「${basePhase}」）`);
        if (s.xrStatePhase && s.xrStatePhase !== basePhase) report.bad.push(`XR state 快照提前变为「${s.xrStatePhase}」`);
        if (advanceCalls.length > 2) report.bad.push(`旁白播放期间连续预取 ${advanceCalls.length} 片（最多只允许提前 1 片）`);
      }
    }
  }
  if (!deathAt && s.dead.length) {
    // 记录死亡首次出现（可能在旁白结束后，logTail 仍为旁白行）
    const xr = IS_XR ? await page.evaluate(() => !!window.__wwXR) : true;
    if (xr) deathAt = t;
  }
  if (s.logTail.includes(SPEECH_MARK)) {
    if (!speechStart) { speechStart = t; timeline.push({ t, what: 'speech-start', phase: s.phase, dead: s.dead, calls: advanceCalls.length }); }
    speechSamples += 1;
    if (s.phase !== '第1天 · 白天发言') report.bad.push(`发言播放期间阶段为「${s.phase}」（应保持上片快照「第1天 · 白天发言」）`);
    if (!s.dead.includes(deadSeatGlobal ?? -1)) report.bad.push(`发言播放期间未正确显示已出局座位 ${deadSeatGlobal}`);
    if (advanceCalls.length > 3) report.bad.push(`发言播放期间连续预取 ${advanceCalls.length} 片（最多只允许提前 1 片）`);
    if (speechSamples >= 18) { checkedSpeech = true; break; }
  }
  if (deathAt && !speechStart && t - deathAt > 2500) break;
  await sleep(55);
}
// 去重报告里的重复 bad（只保留前 8 条）
report.bad = [...new Set(report.bad)].slice(0, 8);
report.checks.dawnStart = dawnStart;
report.checks.deathAt = deathAt;
report.checks.deathDelayMs = (dawnStart && deathAt) ? deathAt - dawnStart : null;
report.checks.speechStart = speechStart;
report.checks.dawnSamples = dawnSamples;
report.checks.speechSamples = speechSamples;
report.checks.advanceCalls = advanceCalls.length;
report.checks.advanceTimes = advanceCalls.map((x) => x - t0);
report.checks.timeline = timeline;
report.checks.checkedSpeech = checkedSpeech;

// 判定
const fail = [];
if (!dawnStart || dawnSamples < 20) fail.push('未稳定观察到长旁白播放阶段');
if (!deathAt) fail.push('旁白/死亡事件播放后未显示出局座位');
else if (report.checks.deathDelayMs != null && report.checks.deathDelayMs < 3500) {
  fail.push(`出局座位在旁白开始后仅 ${report.checks.deathDelayMs}ms 就出现（应等约 4.5s 旁白播完）`);
}
if (!speechStart || !checkedSpeech) fail.push('未稳定观察到下一片发言播放阶段');
if (advanceCalls.length < 2) fail.push('未发生预期预取（至少应有 2 次 /advance）');
if (advanceCalls.length > 3) fail.push(`总预取次数异常：${advanceCalls.length}（一片接一片最多 3 次）`);
if (report.errors.length) fail.push(`页面报错：${report.errors[0]}`);
for (const b of report.bad) fail.push(b);
report.bad = [...new Set(fail)].slice(0, 10);
report.ok = report.bad.length === 0;

if (OUT) {
  await page.screenshot({ path: path.join(OUT, `${TAG}-playback-sync.png`) }).catch(() => {});
  fs.writeFileSync(path.join(OUT, `${TAG}-playback-sync.json`), JSON.stringify(report, null, 2));
}
console.log(JSON.stringify({
  ok: report.ok, web: WEB, checks: report.checks, bad: report.bad, samples: report.samples.length,
}, null, 2));
await browser.close();
process.exit(report.ok ? 0 : 1);
