// tests/e2e_v2_lite_stub.mjs — V2 轻量数字人（浏览器内 WebGL2 渲染）端到端回归，自带假 TTS + stub 服务
// 覆盖：lobby 服务条显示“轻量数字人 · 浏览器渲染”→ 开局 → 到第一段发言：/rf/game-lite.js 动态加载、
//       /assets/lite-faces/<id>.json 按需加载、无 /v2/preview 与 /v2/chat-frames 请求、
//       canvas 为 WebGL2、说话时口型区域像素变化、点左眼闭眼（toast + 眼部像素变化）、
//       拖拽不再转头（pose 保持 0,0 / 无 turnable 类）、双击回正。
// 用法：NODE_PATH=<playwright node_modules> node tests/e2e_v2_lite_stub.mjs [--out docs/screenshots/v2_lite_stub] [--profiles desktop,mobile]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
import { clickLobbyCharacter } from './e2e_lobby_helpers.mjs';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PY = process.env.WEREWOLF_PY || '/Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python';
const WAV = process.env.WEREWOLF_FAKE_WAV || path.resolve(ROOT, '../RealFaceXG/public/sample.wav');
const ARGS = process.argv.slice(2);
const arg = (n, d) => { const i = ARGS.indexOf(`--${n}`); return i >= 0 && ARGS[i + 1] ? ARGS[i + 1] : d; };
const OUT = path.resolve(ROOT, arg('out', 'docs/screenshots/v2_lite_stub'));
const PROFILES = arg('profiles', 'desktop,mobile').split(',').map((s) => s.trim()).filter(Boolean);
fs.mkdirSync(OUT, { recursive: true });
const TTS_SECONDS = 3.4;

const PROFILES_CFG = {
  desktop: { viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false, dragPx: 140 },
  mobile: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, dragPx: 64 },
};

const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

// ---------- 1) 假 TTS：/health + /v1/speak/stream（24kHz PCM16，约 2.2 倍速推流） ----------
const pcm = fs.readFileSync(WAV).subarray(44);
function startTts(port) {
  const stats = { requests: 0, bytes: 0 };
  const srv = http.createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ready: true, available: true })); return; }
    if (req.url === '/v1/speak/stream' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        stats.requests += 1;
        res.writeHead(200, { 'Content-Type': 'audio/L16' });
        const total = Math.min(pcm.length, TTS_SECONDS * 24000 * 2);
        let off = 0;
        const timer = setInterval(() => {
          if (res.destroyed) { clearInterval(timer); return; }
          const n = Math.min(4800, total - off);
          if (n <= 0) { clearInterval(timer); res.end(); return; }
          res.write(pcm.subarray(off, off + n)); off += n; stats.bytes += n;
        }, 45);
        // 用 res 的 close（连接关闭/响应结束）停止推流；req 的 close 在请求体读完就会触发
        res.on('close', () => clearInterval(timer));
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  return new Promise((res) => srv.listen(port, '127.0.0.1', () => res({ srv, stats })));
}

const ttsPort = await freePort();
const port = await freePort();
const BASE = `http://127.0.0.1:${port}`;
const { srv: ttsSrv, stats: ttsStats } = await startTts(ttsPort);
const logFile = path.join(ROOT, 'logs', 'e2e_v2_lite.log');
fs.mkdirSync(path.dirname(logFile), { recursive: true });
const logFd = fs.openSync(logFile, 'w');
const server = spawn(PY, ['server.py', '--port', String(port), '--stub', '--face-mode', 'lite', '--no-asr'], {
  cwd: ROOT,
  env: { ...process.env, WEREWOLF_TTS_URL: `http://127.0.0.1:${ttsPort}`, PYTHONUNBUFFERED: '1' },
  stdio: ['ignore', logFd, logFd],
});
let health = null;
for (let i = 0; i < 60; i++) {
  try { const r = await fetch(`${BASE}/api/health`); if (r.ok) { health = await r.json(); break; } } catch (e) {}
  await sleep(250);
}
if (!health) { console.error('server did not start; see', logFile); process.kill(server.pid); process.exit(1); }
console.log('health.face =', JSON.stringify(health.face));

const summary = { base: BASE, health_face: health.face, profiles: {}, ok: false };

const readState = () => {
  const vis = (sel) => { const el = document.querySelector(sel); return !!el && !el.hidden && el.offsetParent !== null; };
  const g = document.querySelector('#screen-game');
  const f = window.__wwV2 && window.__wwV2.face ? window.__wwV2.face() : null;
  const cv = document.querySelector('#face-canvas');
  const vf = document.querySelector('#view-face');
  return {
    game: !!g && g.classList.contains('active'),
    view: g && g.dataset.view,
    caption: vis('#face-caption'),
    need: vis('#dock .dock-need'),
    myTurn: vis('#face-dock'),
    end: !!document.querySelector('#overlay-end') && !document.querySelector('#overlay-end').hidden,
    toast: (() => { const el = document.querySelector('#toast'); return el && !el.hidden ? el.textContent : ''; })(),
    canvasVisible: cv ? getComputedStyle(cv).visibility === 'visible' : false,
    canvasPerson: cv ? cv.dataset.person || '' : '',
    canvasTime: cv ? cv.dataset.time || '' : '',
    webgl2: cv ? !!cv.getContext('webgl2') : false,
    pose: vf ? vf.dataset.pose || '' : '',
    vfClass: vf ? String(vf.className || '') : '',
    hint: (() => { const el = document.querySelector('#face-gesture-hint'); return el && !el.hidden ? el.textContent : ''; })(),
    face: f,
  };
};

const composeAndSend = async (page) => {
  if (await page.locator('#face-compose').evaluate((el) => el.hidden)) { await page.click('#btn-kb'); await sleep(140); }
  await page.fill('#speak-input', '我是好人，先听大家发言。');
  await page.click('#btn-compose-send');
  await sleep(200);
};
const pumpNeed = async (page) => {
  const cand = await page.$('#dock [data-cand]:not(.checked)');
  if (cand) await cand.click();
  let conf = await page.$('#need-confirm');
  if (conf && await conf.isDisabled()) {
    for (const act of ['witch-save', 'guard-none', 'hunter-none', 'witch-none', 'abstain']) {
      const b = await page.$(`#dock [data-act="${act}"]:not([disabled])`);
      if (b) { await b.click(); break; }
    }
    conf = await page.$('#need-confirm');
  }
  if (conf && !(await conf.isDisabled())) await conf.click();
  await sleep(320);
};

// 截取 #face-canvas 上某归一化区域 → 32×32 缩略像素（包含 WebGL 合成结果）
async function sample(page, { x, y, rx, ry }, file) {
  const box = await page.locator('#face-canvas').boundingBox();
  const clip = { x: box.x + (x - rx) * box.width, y: box.y + (y - ry) * box.height, width: 2 * rx * box.width, height: 2 * ry * box.height };
  const png = await page.screenshot(file ? { path: file, clip, scale: 'css' } : { clip, scale: 'css' });
  return page.evaluate(async (encoded) => {
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const ctx = new OffscreenCanvas(32, 32).getContext('2d');
    ctx.drawImage(image, 0, 0, 32, 32); image.close();
    return [...ctx.getImageData(0, 0, 32, 32).data];
  }, png.toString('base64'));
}
const diff = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;

// 与 faceacting.js hitPoint 相同：按 FACE_TABLE + object-fit 计算屏幕命中点
async function hitPoint(page, part) {
  return page.evaluate(async (part) => {
    const m = await import(new URL('./faceacting.js', location.href).href);
    const info = window.__wwV2.face();
    const el = document.querySelector('#face-canvas');
    const person = info.person || el.dataset.person;
    const f = m.FACE_TABLE[person] || { left: [.39, .34], right: [.57, .34], face: [.48, .39, .24, .25] };
    const nx = part === 'left' ? f.left[0] : part === 'right' ? f.right[0] : (part === 'mouth' ? 0.5 : f.face[0]);
    const ny = part === 'left' ? f.left[1] : part === 'right' ? f.right[1] : (part === 'mouth' ? f.face[1] + 0.12 : f.face[1]);
    const r = el.getBoundingClientRect();
    const x = r.left + nx * r.width, y = r.top + ny * r.height;
    const top = document.elementFromPoint(x, y);
    const blocked = !!(top && top.closest && top.closest('button,a,input,textarea,select,label,.face-caption,.face-transcript,.face-compose,.face-dock,.cast,.drawer,.overlay,.topbar,.face-gesture-hint'));
    return { x: Math.round(x), y: Math.round(y), person, nx, ny, blocked };
  }, part);
}

const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
let hardFail = false;

for (const name of PROFILES) {
  const cfg = PROFILES_CFG[name];
  const rec = { ok: false, checks: {}, errors: [], warnings: [], requests: [], ws: [], steps: [] };
  const ctx = await browser.newContext({ viewport: cfg.viewport, isMobile: cfg.isMobile, hasTouch: cfg.hasTouch, deviceScaleFactor: cfg.isMobile ? 2 : 1 });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => rec.errors.push('pageerror: ' + String(e.message || e).slice(0, 200)));
  page.on('console', (m) => {
    const t = m.text();
    if (m.type() === 'error') rec.errors.push('console: ' + t.slice(0, 200));
    else if (m.type() === 'warning' && t.startsWith('[face')) rec.warnings.push(t.slice(0, 200));
  });
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith('/rf/') || u.pathname.startsWith('/assets/lite-faces/') || u.pathname.endsWith('/preview') || u.pathname.includes('chat-frames') || u.pathname === '/v2/frames.js') rec.requests.push(u.pathname);
  });
  page.on('websocket', (ws) => rec.ws.push(ws.url()));
  const shot = (n) => page.screenshot({ path: path.join(OUT, `${name}-${n}.png`) });
  try {
    await page.goto(`${BASE}/v2/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#btn-start:not([disabled])', { timeout: 25000 });
    await sleep(300);
    const services = await page.locator('#lobby-services').innerText();
    rec.checks.lobbyServices = services.replace(/\s+/g, ' ').trim();
    rec.checks.lobbyLite = /轻量数字人/.test(services) && /浏览器渲染/.test(services);
    rec.checks.faceCards = await page.locator('.face-card').evaluateAll((els) => els.map((el) => el.innerText.replace(/\s+/g, ' ').trim()));
    rec.checks.lobbyDefaultLite = (await page.locator('.face-card[data-face-engine="lite"].selected').count()) === 1 &&
      (await page.locator('.face-card[data-face-engine="standard"].selected').count()) === 0 &&
      /浏览器渲染/.test(await page.locator('#face-engine-hint').innerText()) &&
      (await page.evaluate(() => { try { return localStorage.getItem('werewolf.v2.faceEngine') || ''; } catch (e) { return ''; } })) === '';
    if (await page.locator('.char-btn[data-id="linzhixia"]').count()) { await clickLobbyCharacter(page, 'linzhixia'); await sleep(150); }
    await page.click('#btn-start');

    // ---------- 2) 推进到第一段“正在出帧”的发言 ----------
    const t0 = Date.now();
    let target = null;
    while (Date.now() - t0 < 150000) {
      const s = await page.evaluate(readState);
      if (s.end) break;
      if (s.view === 'face' && s.caption && s.face && s.face.person && s.face.canvasTick && s.canvasVisible) { target = s; break; }
      if (s.myTurn) { await composeAndSend(page); continue; }
      if (s.need && !(s.myTurn)) { await pumpNeed(page); continue; }
      await sleep(110);
    }
    rec.checks.timeToSpeechMs = Date.now() - t0;
    if (!target) throw new Error('no speaking face reached within budget: ' + JSON.stringify(await page.evaluate(readState)).slice(0, 400));
    const person = target.face.person;
    rec.checks.person = person;
    rec.checks.faceAtSpeech = { mode: target.face.mode, lite: target.face.lite, ready: target.face.ready, act: target.face.act && target.face.act.id, pose: target.pose, vfClass: target.vfClass, hint: target.hint };
    rec.checks.webgl2 = target.webgl2;
    rec.checks.liteClass = target.vfClass.includes('lite-face') && !target.vfClass.includes('turnable');
    rec.checks.hintNoDrag = !/拖动/.test(target.hint);
    await shot('0-speech');
    // 素材尺寸（用于按人像坐标取口型 / 眼部区域）
    const asset = await (await fetch(`${BASE}/assets/lite-faces/${person}.json`)).json();
    const region = ([x, y, w, h], size = 512, grow = 1.05) => ({ x: (x + w / 2) / size, y: (y + h / 2) / size, rx: (w / 2) * grow / size, ry: (h / 2) * grow / size });
    const mouth = region(asset.regions.mouth.rect), leftEye = region(asset.regions.left.rect);

    // ---------- 3) 说话中：口型区域像素应持续变化 ----------
    const seq = [];
    for (let i = 0; i < 7; i++) { seq.push(await sample(page, mouth)); await sleep(95); }
    const peak = Math.max(...seq.map((f) => diff(f, seq[0])));
    rec.checks.mouthPeak = +peak.toFixed(2);
    rec.checks.mouthMoved = seq.filter((f) => diff(f, seq[0]) > 2.0).length;
    const st = await page.evaluate(readState);
    rec.checks.stillSpeaking = st.view === 'face' && !!st.face.canvasTick;

    // ---------- 4) 点左眼：toast + 眼部像素变化 ----------
    const eye = await hitPoint(page, 'left');
    rec.steps.push({ step: 'hit-left', ...eye });
    const preEye = await sample(page, leftEye);
    if (cfg.hasTouch) await page.touchscreen.tap(eye.x, eye.y); else await page.mouse.click(eye.x, eye.y);
    await sleep(140);
    const toastEye = (await page.evaluate(readState)).toast;
    await sleep(360);
    const winkEye = await sample(page, leftEye, path.join(OUT, `${name}-1-wink-region.png`));
    rec.steps.push({ step: 'wink', toast: toastEye, ok: /已闭左眼/.test(toastEye), eyeDiff: +diff(preEye, winkEye).toFixed(2) });
    await shot('1-wink');
    if (cfg.hasTouch) await page.touchscreen.tap(eye.x, eye.y); else await page.mouse.click(eye.x, eye.y);
    await sleep(320);

    // ---------- 5) 拖拽不再转头：pose 必须保持 0,0，且不会进入 grabbing ----------
    const c = await hitPoint(page, 'face');
    await page.mouse.move(c.x, c.y);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) { await page.mouse.move(c.x + (cfg.dragPx * i) / 8, c.y + (i >= 5 ? 4 : 0)); await sleep(20); }
    await sleep(60);
    const mid = await page.evaluate(readState);
    await page.mouse.up();
    await sleep(260);
    const after = await page.evaluate(readState);
    rec.steps.push({ step: 'drag', midPose: mid.pose, midClass: mid.vfClass, pose: after.pose, ok: after.pose === '0,0' && !/grabbing|turnable/.test(after.vfClass) });
    await shot('2-after-drag');

    // ---------- 6) 点脸微笑 + 双击回正 ----------
    const f = await hitPoint(page, 'face');
    if (cfg.hasTouch) await page.touchscreen.tap(f.x, f.y); else await page.mouse.click(f.x, f.y);
    await sleep(150);
    const toastSmile = (await page.evaluate(readState)).toast;
    await sleep(320);
    await shot('3-smile');
    rec.steps.push({ step: 'smile', toast: toastSmile, ok: /已微笑/.test(toastSmile) });
    if (cfg.hasTouch) { await page.touchscreen.tap(f.x, f.y); await sleep(130); await page.touchscreen.tap(f.x, f.y); }
    else { await page.mouse.click(f.x, f.y); await sleep(130); await page.mouse.click(f.x, f.y); }
    await sleep(200);
    const toastReset = (await page.evaluate(readState)).toast;
    await sleep(260);
    rec.steps.push({ step: 'reset', toast: toastReset, pose: (await page.evaluate(readState)).pose, ok: /已回正/.test(toastReset) });

    // ---------- 7) 只有轻量包与按需角色素材被请求，没有 /v2/preview、/chat-frames WS ----------
    rec.checks.requests = [...new Set(rec.requests)];
    rec.checks.gameLiteLoaded = rec.requests.filter((p) => p === '/rf/game-lite.js').length;
    rec.checks.liteFaceRequests = rec.requests.filter((p) => p.startsWith('/assets/lite-faces/'));
    rec.checks.noServerFrames = !rec.requests.some((p) => p.endsWith('/preview') || p.includes('chat-frames')) && !rec.ws.some((u) => u.includes('chat-frames'));
    rec.checks.noFramesJs = !rec.requests.includes('/v2/frames.js');
    rec.checks.liteWorkerNotStarted = health.face.mode === 'lite' && health.face.alive === false && health.face.ready === true;

    const stepsOk = rec.steps.every((x) => x.ok !== false);
    rec.checks.stepsOk = stepsOk;
    rec.ok = rec.checks.lobbyLite && rec.checks.lobbyDefaultLite && rec.checks.webgl2 && rec.checks.liteClass && rec.checks.hintNoDrag &&
      rec.checks.mouthPeak > 2.5 && rec.checks.mouthMoved >= 2 && rec.checks.gameLiteLoaded === 1 &&
      rec.checks.liteFaceRequests.length >= 1 && rec.checks.noServerFrames && rec.checks.noFramesJs && stepsOk &&
      rec.warnings.length === 0 && rec.errors.length === 0;
    rec.person = person;
    rec.mouthRegion = mouth; rec.leftEyeRegion = leftEye;
  } catch (e) {
    rec.error = String(e && e.message ? e.message : e).slice(0, 400);
    await shot('failure').catch(() => {});
  }
  summary.profiles[name] = rec;
  if (!rec.ok) hardFail = true;
  await ctx.close();
}

summary.ok = !hardFail;
summary.tts = ttsStats;
fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
await browser.close();
server.kill('SIGTERM');
ttsSrv.close();
for (const [name, rec] of Object.entries(summary.profiles)) {
  console.log(`[${name}] ${rec.ok ? 'PASS' : 'FAIL'}`, JSON.stringify(rec.checks));
  for (const st of rec.steps) console.log('   -', JSON.stringify(st));
  if (rec.errors.length) console.log('   errors:', rec.errors.slice(0, 5));
  if (rec.warnings.length) console.log('   warnings:', rec.warnings.slice(0, 5));
  if (rec.error) console.log('   error:', rec.error);
}
process.exit(summary.ok ? 0 : 1);