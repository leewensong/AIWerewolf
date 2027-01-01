// tests/e2e_v2_face_switch.mjs — V2 大厅「数字人引擎」切换回归（轻量版 ↔ 标准版 RealFaceXG）
// 覆盖：--face-mode lite 服务默认不启 worker；大厅默认选中轻量版；点选标准版 → POST /api/face/standard
//       按需拉起 worker（服务端默认 mode 仍为 lite，standard_ready/alive/port 变真）→ 提示与服务条变 RealFaceXG 就绪
//       → 入座后走 files.js? 不，走 /v2/frames.js + /v2/preview + /v2/chat-frames，可拖拽转头（pose 改变）
//       → 退出回大厅（localStorage 记住标准版）→ 切回轻量版 → 入座走 /rf/game-lite.js WebGL2、无 frames.js/preview/chat-frames。
// 用法：NODE_PATH=<playwright node_modules> node tests/e2e_v2_face_switch.mjs [--out docs/screenshots/v2_face_switch]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
import { openLobbyAdvanced, clickLobbyCharacter } from './e2e_lobby_helpers.mjs';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PY = process.env.WEREWOLF_PY || '/Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python';
const WAV = process.env.WEREWOLF_FAKE_WAV || path.resolve(ROOT, '../RealFaceXG/public/sample.wav');
const ARGS = process.argv.slice(2);
const arg = (n, d) => { const i = ARGS.indexOf(`--${n}`); return i >= 0 && ARGS[i + 1] ? ARGS[i + 1] : d; };
const OUT = path.resolve(ROOT, arg('out', 'docs/screenshots/v2_face_switch'));
fs.mkdirSync(OUT, { recursive: true });
const TTS_SECONDS = 3.4;

const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

// ---------- 假 TTS：/health + /v1/speak/stream（24kHz PCM16） ----------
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
const logFile = path.join(ROOT, 'logs', 'e2e_v2_face_switch.log');
fs.mkdirSync(path.dirname(logFile), { recursive: true });
const logFd = fs.openSync(logFile, 'w');
const server = spawn(PY, ['server.py', '--port', String(port), '--stub', '--face-mode', 'lite', '--no-asr'], {
  cwd: ROOT,
  env: { ...process.env, WEREWOLF_TTS_URL: `http://127.0.0.1:${ttsPort}`, PYTHONUNBUFFERED: '1' },
  stdio: ['ignore', logFd, logFd],
});

let health0 = null;
for (let i = 0; i < 80; i++) {
  try { const r = await fetch(`${BASE}/api/health`); if (r.ok) { health0 = await r.json(); break; } } catch (e) {}
  await sleep(250);
}
if (!health0) {
  console.error('server did not start; see', logFile);
  try { server.kill('SIGKILL'); } catch (e) {}
  ttsSrv.close();
  process.exit(1);
}
console.log('initial health.face =', JSON.stringify(health0.face));

const summary = { base: BASE, health_before: health0.face, checks: {}, steps: [], errors: [], warnings: [], requests: [], ws: [], sids: [], ok: false };
const newSessions = [];
let browser = null;
let childPids = [];

const readState = () => {
  const vis = (sel) => { const el = document.querySelector(sel); return !!el && !el.hidden && el.offsetParent !== null; };
  const g = document.querySelector('#screen-game');
  const f = window.__wwV2 && window.__wwV2.face ? window.__wwV2.face() : null;
  const cv = document.querySelector('#face-canvas');
  const vf = document.querySelector('#view-face');
  const mode = f ? f.mode : null;
  const len = (sel) => document.querySelectorAll(sel).length;
  return {
    game: !!g && g.classList.contains('active'),
    lobby: !!document.querySelector('#screen-lobby.active'),
    view: g && g.dataset.view,
    caption: vis('#face-caption'),
    need: vis('#dock .dock-need'),
    myTurn: vis('#face-dock'),
    end: !!document.querySelector('#overlay-end') && !document.querySelector('#overlay-end').hidden,
    toast: (() => { const el = document.querySelector('#toast'); return el && !el.hidden ? el.textContent : ''; })(),
    canvasVisible: cv ? getComputedStyle(cv).visibility === 'visible' : false,
    canvasTick: cv ? cv.dataset.time || '' : '',
    pose: vf ? vf.dataset.pose || '' : '',
    vfClass: vf ? String(vf.className || '') : '',
    hint: (() => { const el = document.querySelector('#face-gesture-hint'); return el && !el.hidden ? el.textContent : ''; })(),
    webgl2: (mode === 'lite' && cv) ? !!cv.getContext('webgl2') : false,
    ctx2d: (mode === 'standard' && cv) ? !!cv.getContext('2d') : false,
    face: f,
    engineUI: {
      counts: len('.face-card'),
      liteSelected: !!document.querySelector('.face-card[data-face-engine="lite"].selected'),
      standardSelected: !!document.querySelector('.face-card[data-face-engine="standard"].selected'),
      hint: document.querySelector('#face-engine-hint')?.textContent || '',
      services: (document.querySelector('#lobby-services')?.innerText || '').replace(/\s+/g, ' ').trim(),
      stored: (() => { try { return localStorage.getItem('werewolf.v2.faceEngine') || ''; } catch (e) { return ''; } })(),
      labels: Array.from(document.querySelectorAll('.face-card')).map((el) => el.innerText.replace(/\s+/g, ' ').trim()),
    },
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

async function hitPoint(page, part) {
  return await page.evaluate(async (part) => {
    const m = await import(new URL('./faceacting.js', location.href).href);
    const info = window.__wwV2.face();
    const el = document.querySelector('#face-canvas');
    const person = info.person || el.dataset.person;
    const f = m.FACE_TABLE[person] || { left: [.39, .34], right: [.57, .34], face: [.48, .39, .24, .25] };
    const yaw = info.pose.yaw || 0, pitch = info.pose.pitch || 0;
    const sx = (yaw / 45) * 0.065, sy = -(pitch / 15) * 0.03;
    const nx = (part === 'left' ? f.left[0] : part === 'right' ? f.right[0] : f.face[0]) + sx;
    const ny = (part === 'left' ? f.left[1] : part === 'right' ? f.right[1] : f.face[1]) + sy;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    const nw = el.width || 448, nh = el.height || 448;
    const parts = String(st.objectPosition || '50% 50%').trim().split(/\s+/);
    const px = Math.min(1, Math.max(0, (parseFloat(parts[0]) || 0) / 100));
    const py = Math.min(1, Math.max(0, (parseFloat(parts[1] ?? parts[0]) || 0) / 100));
    let dw = r.width, dh = r.height;
    if (st.objectFit === 'cover' || st.objectFit === 'contain') {
      const s = st.objectFit === 'cover' ? Math.max(r.width / nw, r.height / nh) : Math.min(r.width / nw, r.height / nh);
      dw = nw * s; dh = nh * s;
    }
    const ox = r.left + (r.width - dw) * px;
    const oy = r.top + (r.height - dh) * py;
    const x = ox + nx * dw, y = oy + ny * dh;
    const top = document.elementFromPoint(x, y);
    return {
      x: Math.round(x), y: Math.round(y), nx, ny, person, pose: info.pose,
      topEl: top ? `${top.tagName.toLowerCase()}${top.id ? '#' + top.id : ''}` : '',
      canvasEl: top === el || !!(top && top.closest && top.closest('#view-face')) && !(top.closest && top.closest('button,a,input,textarea,select,label,.face-caption,.face-transcript,.face-compose,.face-dock,.cast,.drawer,.overlay,.topbar,.face-gesture-hint')),
    };
  }, part);
}

async function waitSpeech(page, timeoutMs = 150000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const s = await page.evaluate(readState);
    if (s.end) return null;
    if (s.view === 'face' && s.caption && s.face && s.face.person && s.face.canvasTick && s.canvasVisible) return s;
    if (s.myTurn) { await composeAndSend(page); continue; }
    if (s.need && !(s.myTurn)) { await pumpNeed(page); continue; }
    await sleep(110);
  }
  return null;
}

const shot = (page, n) => page.screenshot({ path: path.join(OUT, `${n}.png`) });
let page = null;

try {
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => summary.errors.push('pageerror: ' + String(e.message || e).slice(0, 300)));
  page.on('console', (m) => {
    const t = m.text();
    if (m.type() === 'error') summary.errors.push('console: ' + t.slice(0, 300));
    else if (m.type() === 'warning' && t.startsWith('[face')) summary.warnings.push(t.slice(0, 300));
  });
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith('/rf/') || u.pathname.startsWith('/assets/lite-faces/') || u.pathname.endsWith('/preview') || u.pathname.includes('chat-frames') || u.pathname.endsWith('/frames.js')) summary.requests.push(u.pathname);
  });
  page.on('websocket', (ws) => summary.ws.push(ws.url()));

  // ---------- 1) 大厅默认：轻量版选中 ----------
  await page.goto(`${BASE}/v2/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#btn-start:not([disabled])', { timeout: 25000 });
  await page.waitForFunction(() => document.querySelectorAll('.face-card').length === 2, null, { timeout: 5000 });
  await sleep(400);
  const lobbyLite = await page.evaluate(readState);
  summary.checks.lobbyDefault = { ...lobbyLite.engineUI, healthFace: health0.face };
  summary.checks.lobbyLiteOk = lobbyLite.engineUI.counts === 2 && lobbyLite.engineUI.liteSelected && !lobbyLite.engineUI.standardSelected &&
    lobbyLite.engineUI.stored === '' && /浏览器渲染/.test(lobbyLite.engineUI.hint) &&
    /轻量数字人/.test(lobbyLite.engineUI.services) && /浏览器渲染/.test(lobbyLite.engineUI.services);
  await shot(page, '1-lobby-lite');
  summary.steps.push({ step: 'lobby-lite', ok: summary.checks.lobbyLiteOk, ui: lobbyLite.engineUI });

  // ---------- 2) 选标准版：按需拉起 worker，等待就绪 ----------
  await openLobbyAdvanced(page);
  await page.click('.face-card[data-face-engine="standard"]');
  await sleep(180);
  const afterClick = await page.evaluate(readState);
  summary.checks.afterClickStandard = afterClick.engineUI;
  summary.checks.clickStandardOk = afterClick.engineUI.standardSelected && !afterClick.engineUI.liteSelected &&
    afterClick.engineUI.stored === 'standard' && !/启动失败/.test(afterClick.engineUI.hint);
  await shot(page, '2-lobby-standard-loading');

  const tStd = Date.now();
  let hStd = null;
  while (Date.now() - tStd < 120000) {
    try { hStd = await (await fetch(`${BASE}/api/health?fresh=1`)).json(); } catch (e) { hStd = null; }
    if (hStd && hStd.face && hStd.face.standard_ready) break;
    if (hStd && hStd.face && hStd.face.error && !hStd.face.alive) break;
    await sleep(500);
  }
  summary.checks.standardLoadMs = Date.now() - tStd;
  summary.checks.healthAfterStandard = hStd && hStd.face;
  summary.checks.onDemandWorkerOk = !!(hStd && hStd.face && hStd.face.mode === 'lite' && hStd.face.alive === true &&
    hStd.face.standard_ready === true && Number.isInteger(hStd.face.port) && hStd.face.port > 0);
  if (!summary.checks.onDemandWorkerOk) throw new Error('standard worker not ready: ' + JSON.stringify(hStd && hStd.face));

  await page.waitForFunction(() => /已就绪/.test(document.querySelector('#face-engine-hint')?.textContent || ''), null, { timeout: 15000 }).catch(() => {});
  await sleep(300);
  const lobbyStd = await page.evaluate(readState);
  summary.checks.lobbyStandardUiOk = lobbyStd.engineUI.standardSelected && !lobbyStd.engineUI.liteSelected &&
    /已就绪/.test(lobbyStd.engineUI.hint) && /RealFaceXG/.test(lobbyStd.engineUI.services) && /就绪/.test(lobbyStd.engineUI.services);
  summary.checks.lobbyStandardUI = lobbyStd.engineUI;
  await shot(page, '3-lobby-standard-ready');
  summary.steps.push({ step: 'standard-worker-ready', ok: summary.checks.lobbyStandardUiOk, loadMs: summary.checks.standardLoadMs, ui: lobbyStd.engineUI });

  // ---------- 3) 标准版入座：frames.js + preview/chat-frames，拖拽可转头 ----------
  if (await page.locator('.char-btn[data-id="linzhixia"]').count()) { await clickLobbyCharacter(page, 'linzhixia'); await sleep(150); }
  await page.click('#btn-start');
  await page.waitForFunction(() => /#g=/.test(location.hash), null, { timeout: 15000 }).catch(() => {});
  const sidStd = (await page.evaluate(() => location.hash)).replace(/^#g=/, '');
  if (/^[a-z0-9]+$/.test(sidStd)) newSessions.push(sidStd);
  const firstStd = await waitSpeech(page, 150000);
  if (!firstStd) throw new Error('standard speech not reached: ' + JSON.stringify(await page.evaluate(readState)).slice(0, 500));
  summary.checks.standardSpeech = {
    person: firstStd.face.person, mode: firstStd.face.mode, lite: firstStd.face.lite, ready: firstStd.face.ready,
    vfClass: firstStd.vfClass, hint: firstStd.hint, ctx2d: firstStd.ctx2d,
    faceAtSpeech: firstStd.face, engineUI: firstStd.engineUI,
  };
  await shot(page, '4-standard-speech');

  // 口型区域像素变化（标准版服务端口型帧）
  const mouth = { x: 0.5, y: 0.62, rx: 0.18, ry: 0.13 };
  const seq = [];
  for (let i = 0; i < 6; i++) { seq.push(await sample(page, mouth)); await sleep(95); }
  const peak = Math.max(...seq.map((f) => diff(f, seq[0])));
  summary.checks.standardMouthPeak = +peak.toFixed(2);
  summary.checks.standardMouthMoved = seq.filter((f) => diff(f, seq[0]) > 1.5).length;

  // 拖拽转头：pose 应从 0,0 改变（与轻量版拖拽不动形成对照）
  const c = await hitPoint(page, 'face');
  summary.checks.standardDragHit = { x: c.x, y: c.y, topEl: c.topEl, canvasEl: c.canvasEl, beforePose: (await page.evaluate(readState)).pose };
  if (!c.canvasEl) throw new Error('standard drag hit blocked: ' + c.topEl);
  await page.mouse.move(c.x, c.y);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) { await page.mouse.move(c.x + (120 * i) / 8, c.y + (i >= 5 ? 4 : 0)); await sleep(22); }
  await sleep(70);
  const mid = await page.evaluate(readState);
  await page.mouse.up();
  await sleep(380);
  const afterDrag = await page.evaluate(readState);
  summary.checks.standardDrag = { midPose: mid.pose, pose: afterDrag.pose, vfClass: afterDrag.vfClass };
  await shot(page, '5-standard-drag');
  summary.checks.standardGestureOk = /turnable/.test(afterDrag.vfClass) && !/lite-face/.test(afterDrag.vfClass) &&
    afterDrag.pose !== '0,0' && afterDrag.pose === mid.pose;

  summary.checks.standardRequests = [...new Set(summary.requests)];
  summary.checks.standardFramesJsLoaded = summary.requests.filter((p) => p === '/v2/frames.js').length;
  summary.checks.standardNoLiteBundle = !summary.requests.includes('/rf/game-lite.js');
  summary.checks.standardPreviewLoaded = summary.requests.some((p) => p === '/v2/preview');
  summary.checks.standardChatFramesWs = summary.ws.some((u) => u.includes('/v2/chat-frames'));
  summary.checks.standardOk = firstStd.face.mode === 'standard' && firstStd.face.lite === false && firstStd.ctx2d === true &&
    /turnable/.test(firstStd.vfClass) && !/lite-face/.test(firstStd.vfClass) && /拖动转头/.test(firstStd.hint) &&
    summary.checks.standardFramesJsLoaded === 1 && summary.checks.standardNoLiteBundle &&
    summary.checks.standardPreviewLoaded && summary.checks.standardChatFramesWs &&
    summary.checks.standardMouthPeak > 1.5 && summary.checks.standardGestureOk;
  summary.steps.push({ step: 'standard-game', ok: summary.checks.standardOk, checks: {
    mode: firstStd.face.mode, class: firstStd.vfClass, hint: firstStd.hint, mouthPeak: summary.checks.standardMouthPeak,
    drag: summary.checks.standardDrag, requests: summary.checks.standardRequests, ws: [...new Set(summary.ws)],
  } });

  // ---------- 4) 退出回大厅（重载后记住标准版）→ 切回轻量版 → 轻量版入座 ----------
  const leave = (await page.locator('#btn-leave-f').isVisible().catch(() => false)) ? '#btn-leave-f' : '#btn-leave';
  await page.click(leave);
  await page.waitForSelector('#screen-lobby.active', { timeout: 15000 });
  await page.waitForSelector('#btn-start:not([disabled])', { timeout: 25000 });
  await page.waitForFunction(() => document.querySelectorAll('.face-card').length === 2, null, { timeout: 5000 });
  await sleep(500);
  const backLobby = await page.evaluate(readState);
  summary.checks.persistStandardAfterReload = backLobby.engineUI.standardSelected && backLobby.engineUI.stored === 'standard' &&
    /已就绪/.test(backLobby.engineUI.hint) && /RealFaceXG/.test(backLobby.engineUI.services);
  summary.checks.requestsAfterReloadBeforeLite = [...new Set(summary.requests)];
  await shot(page, '6-lobby-persist-standard');

  const reqMark = summary.requests.length;
  const wsMark = summary.ws.length;
  await openLobbyAdvanced(page);
  await page.click('.face-card[data-face-engine="lite"]');
  await sleep(250);
  const litePicked = await page.evaluate(readState);
  summary.checks.switchLiteUiOk = litePicked.engineUI.liteSelected && !litePicked.engineUI.standardSelected &&
    litePicked.engineUI.stored === 'lite' && /浏览器渲染/.test(litePicked.engineUI.hint) &&
    /轻量数字人/.test(litePicked.engineUI.services) && /浏览器渲染/.test(litePicked.engineUI.services);
  await shot(page, '7-lobby-lite-again');

  if (await page.locator('.char-btn[data-id="linzhixia"]').count()) { await clickLobbyCharacter(page, 'linzhixia'); await sleep(150); }
  await page.click('#btn-start');
  await page.waitForFunction(() => /#g=/.test(location.hash), null, { timeout: 15000 }).catch(() => {});
  const sidLite = (await page.evaluate(() => location.hash)).replace(/^#g=/, '');
  if (/^[a-z0-9]+$/.test(sidLite)) newSessions.push(sidLite);
  const firstLite = await waitSpeech(page, 150000);
  if (!firstLite) throw new Error('lite speech not reached: ' + JSON.stringify(await page.evaluate(readState)).slice(0, 500));
  const reqAfterLite = summary.requests.slice(reqMark);
  const wsAfterLite = summary.ws.slice(wsMark);
  summary.checks.liteAfterSwitch = {
    person: firstLite.face.person, mode: firstLite.face.mode, lite: firstLite.face.lite, ready: firstLite.face.ready,
    vfClass: firstLite.vfClass, hint: firstLite.hint, webgl2: firstLite.webgl2, ctx2d: firstLite.ctx2d,
    requests: [...new Set(reqAfterLite)], ws: [...new Set(wsAfterLite)],
  };
  await shot(page, '8-lite-speech');
  summary.checks.liteAfterSwitchOk = firstLite.face.mode === 'lite' && firstLite.face.lite === true && firstLite.webgl2 === true &&
    firstLite.ctx2d === false && /lite-face/.test(firstLite.vfClass) && !/turnable/.test(firstLite.vfClass) &&
    !/拖动/.test(firstLite.hint) && reqAfterLite.includes('/rf/game-lite.js') &&
    reqAfterLite.some((p) => p.startsWith('/assets/lite-faces/')) &&
    !reqAfterLite.includes('/v2/frames.js') && !reqAfterLite.some((p) => p.endsWith('/preview')) &&
    !reqAfterLite.some((p) => p.includes('chat-frames')) && !wsAfterLite.some((u) => u.includes('chat-frames'));
  summary.steps.push({ step: 'switch-back-lite', ok: summary.checks.persistStandardAfterReload && summary.checks.switchLiteUiOk && summary.checks.liteAfterSwitchOk,
    persist: backLobby.engineUI, liteUi: litePicked.engineUI, liteGame: summary.checks.liteAfterSwitch });

  summary.sids = newSessions;
  summary.ok = !!(summary.checks.lobbyLiteOk && summary.checks.clickStandardOk && summary.checks.onDemandWorkerOk &&
    summary.checks.lobbyStandardUiOk && summary.checks.standardOk && summary.checks.persistStandardAfterReload &&
    summary.checks.switchLiteUiOk && summary.checks.liteAfterSwitchOk && summary.errors.length === 0 && summary.warnings.length === 0);
} catch (e) {
  summary.error = String(e && e.message ? e.message : e).slice(0, 600);
  try { if (page) await shot(page, 'failure'); } catch (e2) {}
} finally {
  // 记录本测试 server 的子进程（face_worker），退出时确保回收，避免留下占 GPU 的孤儿
  try {
    childPids = execFileSync('pgrep', ['-P', String(server.pid)], { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean).map(Number);
  } catch (e) { childPids = []; }
  try { if (browser) await browser.close(); } catch (e) {}
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    server.once('exit', finish);
    try { server.kill('SIGTERM'); } catch (e) { finish(); }
    setTimeout(() => { try { server.kill('SIGKILL'); } catch (e) {} finish(); }, 5000);
  });
  await sleep(800);
  for (const pid of childPids) {
    try { process.kill(pid, 'SIGTERM'); } catch (e) {}
  }
  await sleep(400);
  for (const pid of childPids) {
    try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); } catch (e) {}
  }
  try { ttsSrv.close(); } catch (e) {}
  // 只清理本测试新建的两局存档
  for (const sid of new Set(newSessions)) {
    try { fs.rmSync(path.join(ROOT, 'data', 'sessions', `${sid}.json`), { force: true }); } catch (e) {}
  }
  summary.tts = ttsStats;
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ ok: summary.ok, checks: summary.checks, steps: summary.steps, errors: summary.errors, warnings: summary.warnings, error: summary.error || null }, null, 2));
  process.exit(summary.ok ? 0 : 1);
}
