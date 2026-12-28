// tests/e2e_asr_fix_stub.mjs — ASR 狼人杀术语校准 UI 回归（v1 / v2 通用）
// 思路：stub 局用 API 驱动到「轮到我发言」的 need → 浏览器带 #g=<sid> 恢复 →
//       用 getUserMedia 假话筒（振荡器音频）+ page.route 拦截 POST api/asr（返回已校准文本 + fixes）→
//       真实点 🎤 录制/停止 → 校验 v1 输入框回填 + toast「已校准：…」；v2 逐字稿 + 「已按狼人杀术语校准：…」提示行 + 发送按钮可用。
// 用法：先起 stub 服务：python server.py --port 8098 --stub --no-face --no-tts --no-asr
//   NODE_PATH=<playwright node_modules> node tests/e2e_asr_fix_stub.mjs --base http://127.0.0.1:8098 --out docs/screenshots/asr_fix_stub/v1 [--web /]
//   NODE_PATH=<playwright node_modules> node tests/e2e_asr_fix_stub.mjs --base http://127.0.0.1:8098 --out docs/screenshots/asr_fix_stub/v2 --web /v2/
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const BASE = arg('base', 'http://127.0.0.1:8098');
const OUT = arg('out', 'docs/screenshots/asr_fix_stub');
const WEB = arg('web', '/');
const HEADLESS = arg('headed', '0') !== '1';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SESSIONS = path.join(ROOT, 'data', 'sessions');
const createdSids = [];
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const report = { base: BASE, web: WEB, ok: false, checks: {}, errors: [], asrCalls: [] };
const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();

// 模拟后端 /api/asr 校准后的返回（真实返回体：ok() 平铺字段）
const RAW_TEXT = '五号是饮水，六号是冤家，我过。';
const FIXED_TEXT = '五号是银水，六号是预言家，我过。';
const ASR_RESP = {
  ok: true,
  text: FIXED_TEXT,
  raw: RAW_TEXT,
  changed: true,
  source: 'llm',
  engine: 'qwen',
  fixes: [{ from: '饮水', to: '银水' }, { from: '冤家', to: '预言家' }],
  elapsed_ms: 128,
  duration: 1.9,
};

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
    case 'wolf_kill': return { target: (need.step === 'final' && need.nominee) ? need.nominee : c[0] };
    case 'witch': return { save: false, poison: null };
    case 'seer_check': return { target: c[0] };
    case 'speak': return { text: '我是好人，先听后面的发言，我过。' };
    case 'vote': return { target: c.length ? c[0] : null };
    case 'hunter_shoot': return { target: null, words: '我是猎人，这轮不开枪。' };
    case 'guard': return { target: c.length ? c[0] : null };
    default: return { target: c.length ? c[0] : null };
  }
}

// ---------- 1) 用 stub AI 开新局并推进到「轮到我发言」（若人类首夜被刀等则重开） ----------
let sid = '';
let hitNeed = null;
for (let attempt = 1; attempt <= 10 && !sid; attempt++) {
  let d = (await api('POST', '/api/game/new', { avatar: 'linzhixia' })).data;
  if (!d.sid) throw new Error('new game failed: ' + JSON.stringify(d).slice(0, 300));
  const s = d.sid;
  createdSids.push(s);
  let steps = 0;
  let hit = false;
  while (steps < 3000) {
    steps += 1;
    const st = d.state || {};
    if (st.finished) break;
    if (d.need && d.need.type === 'speak') {
      // 轮到我发言（speech 或 last_words 均可测：只要出现 speak need）
      hit = true;
      hitNeed = d.need;
      break;
    }
    if (d.need) {
      const act = { ...actionFor(d.need), version: st.version };
      const r = await api('POST', `/api/game/${s}/action`, act);
      if (r.status === 409) {
        const st2 = (await api('GET', `/api/game/${s}/state`)).data;
        d = { state: st2.state, need: st2.need };
        await sleep(15);
        continue;
      }
      if (r.status !== 200) throw new Error('action failed: ' + JSON.stringify(r).slice(0, 300));
      d = r.data;
    } else {
      const r = await api('POST', `/api/game/${s}/advance`, {});
      if (r.status !== 200) throw new Error('advance failed: ' + JSON.stringify(r).slice(0, 300));
      d = r.data;
    }
    if (steps % 50 === 0) await sleep(5);
  }
  if (hit) {
    sid = s;
    report.attempt = attempt;
    report.steps = steps;
    report.need = { type: hitNeed.type, kind: hitNeed.kind || '', seat: hitNeed.seat || null };
    break;
  }
}
if (!sid) throw new Error('could not reach a speak need in 10 attempts');
report.sid = sid;

// ---------- 2) 浏览器：假话筒 + 拦截 /api/asr ----------
const browser = await chromium.launch({
  channel: 'chrome', headless: HEADLESS,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
await context.addInitScript(() => {
  // 假话筒：振荡器音频（rms≈0.18 > VAD 阈值 0.03），MediaRecorder 录到的就是它
  if (!navigator.mediaDevices) return;
  navigator.mediaDevices.getUserMedia = async () => {
    const AC = window.AudioContext || window.webkitAudioContext;
    const ac = new AC();
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.frequency.value = 220;
    gain.gain.value = 0.25;
    const dest = ac.createMediaStreamDestination();
    osc.connect(gain);
    gain.connect(dest);
    osc.start();
    window.__fakeMic = { ac, osc, dest };
    return dest.stream;
  };
});
const page = await context.newPage();
page.on('console', (m) => { if (m.type() === 'error') report.errors.push('console: ' + m.text()); });
page.on('pageerror', (e) => report.errors.push('pageerror: ' + e.message));
await page.route('**/api/asr*', async (route) => {
  const req = route.request();
  const buf = req.postDataBuffer();
  report.asrCalls.push({ url: req.url(), method: req.method(), bytes: buf ? buf.length : 0, ct: req.headers()['content-type'] || '' });
  await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ASR_RESP) });
});

await page.goto(`${BASE}${WEB}#g=${sid}`, { waitUntil: 'domcontentloaded' });

const isV2 = WEB.startsWith('/v2');

if (!isV2) {
  // ---------------- v1：输入框回填 + toast「已校准：…」 ----------------
  await page.waitForSelector('#btn-mic', { state: 'visible', timeout: 15000 });
  await sleep(150);
  await page.click('#btn-mic');
  await page.waitForFunction(() => /停止/.test((document.querySelector('#btn-mic') || {}).textContent || ''), null, { timeout: 5000 });
  await sleep(900);
  await page.click('#btn-mic');
  await page.waitForFunction((t) => {
    const el = document.querySelector('#speak-input');
    return !!el && (el.value || '').includes(t);
  }, FIXED_TEXT.slice(0, 6), { timeout: 10000 });
  const r = await page.evaluate(() => ({
    inputVal: (document.querySelector('#speak-input') || {}).value || '',
    toast: (document.querySelector('#toast') || {}).textContent || '',
    toastHidden: (document.querySelector('#toast') || {}).hidden,
    sendDisabled: (document.querySelector('#need-confirm') || {}).disabled,
    btnText: (document.querySelector('#btn-mic') || {}).textContent || '',
  }));
  report.checks.v1 = r;
  await page.screenshot({ path: path.join(OUT, '01-v1-asr-calibrated.png') });
  report.ok = r.inputVal === FIXED_TEXT && r.toast.includes('已校准：饮水→银水、冤家→预言家') && r.toastHidden === false && r.sendDisabled === false;
} else {
  // ---------------- v2：逐字稿 + 「已按狼人杀术语校准：…」 + 提示语 ----------------
  await page.waitForSelector('#btn-mic-big', { state: 'visible', timeout: 15000 });
  await sleep(200);
  await page.click('#btn-mic-big');
  await page.waitForFunction(() => {
    const v = window.__wwV2 && window.__wwV2.voice();
    return !!v && v.hasRec && v.spoke === true;
  }, null, { timeout: 6000 });
  await sleep(700);
  await page.click('#btn-mic-big');
  await page.waitForFunction((t) => {
    const el = document.querySelector('#transcript-text');
    return !!el && (el.textContent || '').includes(t);
  }, FIXED_TEXT.slice(0, 6), { timeout: 10000 });
  const r = await page.evaluate(() => {
    const fx = document.querySelector('#transcript-fix');
    return {
      transcript: (document.querySelector('#transcript-text') || {}).textContent || '',
      fixNote: (fx || {}).textContent || '',
      fixHidden: fx ? fx.hidden : null,
      fixVisible: !!fx && !fx.hidden && fx.offsetParent !== null,
      hint: (document.querySelector('#fd-hint') || {}).textContent || '',
      sendDisabled: (document.querySelector('#btn-send-speak') || {}).disabled,
      transcriptHidden: (document.querySelector('#face-transcript') || {}).hidden,
      voice: window.__wwV2.voice(),
    };
  });
  report.checks.v2 = r;
  await page.screenshot({ path: path.join(OUT, '01-v2-asr-calibrated.png') });
  report.ok = r.transcript === FIXED_TEXT
    && r.fixNote === '已按狼人杀术语校准：饮水→银水、冤家→预言家'
    && r.fixVisible === true && r.transcriptHidden === false
    && r.hint.includes('已按狼人杀术语校准，确认后发送')
    && r.sendDisabled === false;
}

report.asrCallOk = report.asrCalls.length === 1
  && /\/api\/asr\?sid=[a-z0-9]+$/.test(report.asrCalls[0].url)
  && report.asrCalls[0].bytes >= 6400;
report.ok = report.ok && report.asrCallOk;
await browser.close();
for (const s of createdSids) { try { fs.unlinkSync(path.join(SESSIONS, `${s}.json`)); } catch (e) {} }
report.cleanedSids = createdSids;
fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);