// tests/e2e_v1_lite_stub.mjs — V1（旧版页面 /）轻量数字人（浏览器内 WebGL2 渲染）端到端回归，自带假 TTS + stub 服务
// 覆盖：lobby 服务条显示“轻量数字人 · 浏览器渲染”→ 选角开局 → 到第一段 AI 发言：/rf/game-lite.js 动态加载、
//       /assets/lite-faces/<id>.json 按需加载、无 /rf/frames.js、无 /preview 与 /chat-frames 请求、
//       canvas 为 WebGL2、说话时口型区域像素变化、点左眼闭眼（toast + 眼部像素变化）、
//       点脸微笑、拖拽不转头（无 grabbing/turnable 类）、双击回正、提示条“点眼睛闭眼 · 点脸微笑 · 双击回正”。
// 用法：NODE_PATH=<playwright node_modules> node tests/e2e_v1_lite_stub.mjs [--out docs/screenshots/v1_lite_stub] [--profiles desktop,mobile]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PY = process.env.WEREWOLF_PY || '/Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python';
const WAV = process.env.WEREWOLF_FAKE_WAV || path.resolve(ROOT, '../RealFaceXG/public/sample.wav');
const ARGS = process.argv.slice(2);
const arg = (n, d) => { const i = ARGS.indexOf(`--${n}`); return i >= 0 && ARGS[i + 1] ? ARGS[i + 1] : d; };
const OUT = path.resolve(ROOT, arg('out', 'docs/screenshots/v1_lite_stub'));
const PROFILES = arg('profiles', 'desktop,mobile').split(',').map((s) => s.trim()).filter(Boolean);
fs.mkdirSync(OUT, { recursive: true });
const TTS_SECONDS = 3.4;

const PROFILES_CFG = {
  desktop: { viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false, dragPx: 120 },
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
const logFile = path.join(ROOT, 'logs', 'e2e_v1_lite.log');
fs.mkdirSync(path.dirname(logFile), { recursive: true });
// 快照测试前已存在的对局存档：只清理本次测试新建的文件，不碰用户既有对局
const SESS_DIR = path.join(ROOT, 'data', 'sessions');
const sessionsBefore = new Set(fs.existsSync(SESS_DIR) ? fs.readdirSync(SESS_DIR) : []);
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
  const cv = document.querySelector('#stage-face');
  const fr = document.querySelector('#stage-frame');
  const t = cv && cv.dataset.time ? Number(cv.dataset.time) : 0;
  return {
    game: !!g && g.classList.contains('active'),
    mySpeak: vis('#speak-input'),
    need: vis('#dock .dock-need') && !vis('#speak-input'),
    end: !!document.querySelector('#overlay-end') && !document.querySelector('#overlay-end').hidden,
    toast: (() => { const el = document.querySelector('#toast'); return el && !el.hidden ? el.textContent : ''; })(),
    canvasVisible: !!cv && getComputedStyle(cv).visibility === 'visible' && cv.getBoundingClientRect().width > 0,
    person: cv ? cv.dataset.person || '' : '',
    // game.js 写入的是 performance.now()（页面内相对时钟），只用来判断“正在追加新分片”，不能与 Date.now() 比较
    time: t,
    tagVisible: vis('#stage-tag'),
    stageName: (document.querySelector('#stage-name') || {}).textContent || '',
    webgl2: !!cv && !!cv.getContext('webgl2'),
    mode: fr ? fr.dataset.faceMode || '' : '',
    frameClass: fr ? String(fr.className || '') : '',
    hint: (() => { const el = document.querySelector('#stage-face-hint'); return el && !el.hidden ? el.textContent : ''; })(),
  };
};

const pumpNeed = async (page) => {
  const speak = await page.$('#speak-input');
  if (speak && await speak.isVisible()) {
    await speak.fill('我是好人，先听大家发言。');
    await sleep(60);
    await page.click('#need-confirm');
    await sleep(260);
    return;
  }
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

// 截取 #stage-face 上某归一化区域 → 32×32 缩略像素（包含 WebGL 合成结果）
async function sample(page, { x, y, rx, ry }, file) {
  const box = await page.locator('#stage-face').boundingBox();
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

// 与 faceacting.js 相同：按 FACE_TABLE + 画布矩形计算屏幕命中点（v1 画布为 448×448 正方，object-fit: cover）
async function hitPoint(page, part) {
  return page.evaluate(async (part) => {
    const m = await import(new URL('/static/v2/faceacting.js', location.origin).href);
    const el = document.querySelector('#stage-face');
    const person = el.dataset.person;
    const f = m.FACE_TABLE[person] || { left: [.39, .34], right: [.57, .34], face: [.48, .39, .24, .25] };
    const nx = part === 'left' ? f.left[0] : part === 'right' ? f.right[0] : (part === 'mouth' ? 0.5 : f.face[0]);
    const ny = part === 'left' ? f.left[1] : part === 'right' ? f.right[1] : (part === 'mouth' ? f.face[1] + 0.12 : f.face[1]);
    const r = el.getBoundingClientRect();
    const x = r.left + nx * r.width, y = r.top + ny * r.height;
    const top = document.elementFromPoint(x, y);
    const blocked = !!(top && top.closest && top.closest('button,a,input,textarea,select,label,.face-caption,.face-transcript,.face-compose,.face-dock,.cast,.drawer,.overlay,.topbar,.face-gesture-hint'));
    return { x: Math.round(x), y: Math.round(y), person, nx, ny, blocked, top: top ? (top.id || top.tagName) : '' };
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
    if (u.pathname.startsWith('/rf/') || u.pathname.startsWith('/assets/lite-faces/') || u.pathname.endsWith('/preview') || u.pathname.includes('chat-frames')) rec.requests.push(u.pathname);
  });
  page.on('websocket', (ws) => rec.ws.push(ws.url()));
  const shot = (n) => page.screenshot({ path: path.join(OUT, `${name}-${n}.png`) });
  try {
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.char-card[data-id="linzhixia"].selected', { timeout: 25000 });
    await sleep(300);
    await page.click('#lg-adv summary');
    await sleep(180);
    const services = await page.locator('#lobby-services').innerText();
    rec.checks.lobbyServices = services.replace(/\s+/g, ' ').trim();
    rec.checks.lobbyLite = /轻量数字人/.test(services) && /浏览器渲染/.test(services);
    await page.screenshot({ path: path.join(OUT, `${name}-lobby-advanced.png`) });
    await page.click('#lg-adv summary');
    await sleep(180);
    await page.click('.char-card[data-id="linzhixia"]');
    await sleep(150);
    rec.checks.startEnabled = !(await page.locator('#btn-start').isDisabled());
    await shot('lobby');
    await page.click('#btn-start');

    // ---------- 2) 推进到第一段 AI 发言（口型已在追加） ----------
    const t0 = Date.now();
    let target = null;
    let lastTime = 0, lastAppendAt = 0;
    while (Date.now() - t0 < 150000) {
      const s = await page.evaluate(readState);
      if (s.end) break;
      if (s.time && s.time !== lastTime) { lastTime = s.time; lastAppendAt = Date.now(); }
      if (s.mySpeak || s.need) { await pumpNeed(page); continue; }
      // 口型分片正在追加（最近 450ms 内 dataset.time 有更新）且画布已展示
      if (s.game && s.person && s.tagVisible && s.mode === 'lite' && s.canvasVisible && lastAppendAt && Date.now() - lastAppendAt < 450) { target = s; break; }
      await sleep(80);
    }
    rec.checks.timeToSpeechMs = Date.now() - t0;
    if (!target) throw new Error('no speaking face reached within budget: ' + JSON.stringify(await page.evaluate(readState)).slice(0, 500));
    const person = target.person;
    rec.checks.person = person;
    rec.checks.faceAtSpeech = { mode: target.mode, webgl2: target.webgl2, tagVisible: target.tagVisible, hint: target.hint, frameClass: target.frameClass };
    rec.checks.webgl2 = target.webgl2;
    rec.checks.liteClass = target.frameClass.includes('lite-face') && !target.frameClass.includes('turnable');
    rec.checks.hintNoDrag = target.hint.includes('点眼睛闭眼') && target.hint.includes('点脸微笑') && target.hint.includes('双击回正') && !/拖动/.test(target.hint);
    await shot('0-speech');
    const asset = await (await fetch(`${BASE}/assets/lite-faces/${person}.json`)).json();
    const region = ([x, y, w, h], size = 512, grow = 1.05) => ({ x: (x + w / 2) / size, y: (y + h / 2) / size, rx: (w / 2) * grow / size, ry: (h / 2) * grow / size });
    const mouth = region(asset.regions.mouth.rect), leftEye = region(asset.regions.left.rect);

    // ---------- 3) 说话中：口型区域像素应持续变化 ----------
    const seq = [];
    for (let i = 0; i < 7; i++) { seq.push(await sample(page, mouth)); await sleep(95); }
    const peak = Math.max(...seq.map((f) => diff(f, seq[0])));
    rec.checks.mouthPeak = +peak.toFixed(2);
    rec.checks.mouthMoved = seq.filter((f) => diff(f, seq[0]) > 2.0).length;

    // ---------- 4) 点左眼：toast + 眼部像素变化 ----------
    const eye = await hitPoint(page, 'left');
    rec.steps.push({ step: 'hit-left', ...eye });
    const eyeAsset = eye.person === person ? asset : await (await fetch(`${BASE}/assets/lite-faces/${eye.person}.json`)).json();
    const eyeRegion = region(eyeAsset.regions.left.rect);
    const preEye = await sample(page, eyeRegion);
    if (cfg.hasTouch) await page.touchscreen.tap(eye.x, eye.y); else await page.mouse.click(eye.x, eye.y);
    await sleep(140);
    const toastEye = (await page.evaluate(readState)).toast;
    await sleep(360);
    const winkEye = await sample(page, eyeRegion, path.join(OUT, `${name}-1-wink-region.png`));
    rec.steps.push({ step: 'wink', person: eye.person, toast: toastEye, ok: /已闭左眼/.test(toastEye), eyeDiff: +diff(preEye, winkEye).toFixed(2) });
    await shot('1-wink');
    // 再点一次睁开（若期间换了下一位发言人，按当前命中区重新取点）
    const eye2 = await hitPoint(page, 'left');
    if (cfg.hasTouch) await page.touchscreen.tap(eye2.x, eye2.y); else await page.mouse.click(eye2.x, eye2.y);
    await sleep(320);

    // ---------- 5) 拖拽不转头：不会进入 grabbing / turnable ----------
    const c = await hitPoint(page, 'face');
    await page.mouse.move(c.x, c.y);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) { await page.mouse.move(c.x + (cfg.dragPx * i) / 8, c.y + (i >= 5 ? 4 : 0)); await sleep(20); }
    await sleep(60);
    const mid = await page.evaluate(readState);
    await page.mouse.up();
    await sleep(260);
    const after = await page.evaluate(readState);
    rec.steps.push({ step: 'drag', midClass: mid.frameClass, frameClass: after.frameClass, ok: !/grabbing|turnable/.test(mid.frameClass + ' ' + after.frameClass) });
    await shot('2-after-drag');

    // ---------- 6) 点脸微笑 + 双击回正（每次点击前按当前发言人重新取命中点，避免发言切换导致坐标过期） ----------
    const tapAt = async (x, y) => {
      if (cfg.hasTouch) await page.touchscreen.tap(x, y); else await page.mouse.click(x, y);
    };
    let toastSmile = '', smilePerson = '';
    for (let k = 0; k < 3; k++) {
      const f = await hitPoint(page, 'face');
      smilePerson = f.person;
      await tapAt(f.x, f.y);
      await sleep(130);
      toastSmile = (await page.evaluate(readState)).toast;
      if (/已微笑/.test(toastSmile)) break;
      await sleep(220);
    }
    await sleep(220);
    await shot('3-smile');
    rec.steps.push({ step: 'smile', person: smilePerson, toast: toastSmile, ok: /已微笑/.test(toastSmile) });
    let toastReset = '';
    for (let k = 0; k < 4; k++) {
      const f = await hitPoint(page, 'face');
      await tapAt(f.x, f.y); await sleep(120); await tapAt(f.x, f.y);
      await sleep(90);
      toastReset = (await page.evaluate(readState)).toast;
      if (/已回正/.test(toastReset)) break;
      await sleep(240);
    }
    await sleep(160);
    rec.steps.push({ step: 'reset', toast: toastReset, ok: /已回正/.test(toastReset) });
    await shot('4-reset');

    // ---------- 7) 只有轻量包与按需角色素材被请求，没有 frames.js / preview / chat-frames WS ----------
    rec.checks.requests = [...new Set(rec.requests)];
    rec.checks.gameLiteLoaded = rec.requests.filter((p) => p === '/rf/game-lite.js').length;
    rec.checks.liteFaceRequests = rec.requests.filter((p) => p.startsWith('/assets/lite-faces/'));
    rec.checks.noStandardFrames = !rec.requests.some((p) => p.endsWith('/rf/frames.js'));
    rec.checks.noServerFrames = !rec.requests.some((p) => p.endsWith('/preview') || p.includes('chat-frames')) && !rec.ws.some((u) => u.includes('chat-frames'));
    rec.checks.liteWorkerNotStarted = health.face.mode === 'lite' && health.face.alive === false && health.face.ready === true;

    const stepsOk = rec.steps.every((x) => x.ok !== false);
    rec.checks.stepsOk = stepsOk;
    rec.ok = rec.checks.lobbyLite && rec.checks.startEnabled && rec.checks.webgl2 && rec.checks.liteClass && rec.checks.hintNoDrag &&
      rec.checks.mouthPeak > 2.5 && rec.checks.mouthMoved >= 2 && rec.checks.gameLiteLoaded === 1 &&
      rec.checks.liteFaceRequests.length >= 1 && rec.checks.noStandardFrames && rec.checks.noServerFrames && stepsOk &&
      rec.warnings.length === 0 && rec.errors.length === 0;
    rec.person = person;
    rec.mouthRegion = mouth; rec.leftEyeRegion = leftEye;
  } catch (e) {
    rec.error = String(e && e.message ? e.message : e).slice(0, 500);
    await shot('failure').catch(() => {});
  }
  summary.profiles[name] = rec;
  if (!rec.ok) hardFail = true;
  await ctx.close();
}

summary.ok = !hardFail;
summary.tts = ttsStats;
// 清理本次测试创建的对局存档（只删测试前不存在的 data/sessions/*.json）
try {
  const created = fs.existsSync(SESS_DIR)
    ? fs.readdirSync(SESS_DIR).filter((f) => f.endsWith('.json') && !sessionsBefore.has(f))
    : [];
  summary.cleaned_sessions = created;
  for (const f of created) fs.unlinkSync(path.join(SESS_DIR, f));
} catch (e) { summary.cleanup_error = String(e); }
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