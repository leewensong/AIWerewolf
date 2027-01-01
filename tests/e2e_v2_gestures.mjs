// tests/e2e_v2_gestures.mjs — v2 人物互动手势 E2E（真实 8082 共享链路）
// 覆盖：桌面 1440×900 与手机 390×844（触屏）下，发言全屏人脸期间：
//   ① 拖拽转头（头部 yaw/pitch 变化并进入口型帧请求）
//   ② 点左眼闭眼（toast + 口型帧 action 携带 eyelids.closed）
//   ③ 点脸微笑（toast + 口型帧 action 携带 smile）
//   ④ 双击回正（pose 归零 + toast「已回正」）
// 用法：NODE_PATH=<playwright node_modules> node tests/e2e_v2_gestures.mjs [--profiles desktop,mobile] [--max-s 200]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
import { openLobbyAdvanced } from './e2e_lobby_helpers.mjs';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const ORIGIN = process.env.WEREWOLF_ORIGIN || 'http://127.0.0.1:8082';
const LOBBY = `${ORIGIN}/webharness_jubensha/index.html`;
const V2URL = `${ORIGIN}/webharness_jubensha/werewolf/v2/`;
const PW_FILE = process.env.JUBEN_PW_FILE || new URL('../../WebXRJubensha/_run/auth_password', import.meta.url).pathname;
const PW = process.env.JUBEN_PW || fs.readFileSync(PW_FILE, 'utf8').trim();
const OUT = process.env.WEREWOLF_E2E_OUT || 'docs/screenshots/v2';
const MAX_S = parseInt(arg('max-s', '200'), 10);
const PROFILES = arg('profiles', 'desktop,mobile').split(',').map((s) => s.trim()).filter(Boolean);
const ENGINE = process.env.WEREWOLF_ENGINE || 'qwen';
fs.mkdirSync(OUT, { recursive: true });

const PROFILE_CFG = {
  desktop: { viewport: { width: 1440, height: 900 }, mobile: false, touch: false, dragPx: 160, prefix: 'v2-gesture-desktop' },
  mobile: { viewport: { width: 390, height: 844 }, mobile: true, touch: true, dragPx: 72, prefix: 'v2-gesture-mobile' },
};

const summary = { url: '', profiles: {}, startedAt: new Date().toISOString() };
let hardFail = false;

const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });

async function loginAndOpen(page) {
  await page.goto(V2URL, { waitUntil: 'domcontentloaded' });
  if (await page.locator('input[type=password]').count()) {
    await page.goto(LOBBY, { waitUntil: 'domcontentloaded' });
    await page.fill('input[type=password]', PW);
    await page.click('button[type=submit]');
    await page.waitForSelector('#werewolf-entry', { timeout: 15000 });
    await page.goto(V2URL, { waitUntil: 'domcontentloaded' });
  }
  await page.waitForSelector('#btn-start:not([disabled])', { timeout: 25000 });
  await sleep(900);
  if (ENGINE && await page.locator(`.llm-card[data-llm="${ENGINE}"]`).count()) {
    await openLobbyAdvanced(page);
    await page.click(`.llm-card[data-llm="${ENGINE}"]`);
    await sleep(120);
  }
}

// 在页面内：读取当前视图状态
const readState = () => {
  const vis = (sel) => { const el = document.querySelector(sel); return !!el && !el.hidden && el.offsetParent !== null; };
  const g = document.querySelector('#screen-game');
  const f = window.__wwV2 && window.__wwV2.face ? window.__wwV2.face() : null;
  return {
    game: !!g && g.classList.contains('active'),
    view: g && g.dataset.view,
    caption: vis('#face-caption'),
    need: vis('#dock .dock-need'),
    myTurn: vis('#face-dock'),
    toast: (() => { const el = document.querySelector('#toast'); return el && !el.hidden ? el.textContent : ''; })(),
    pose: (() => { const vf = document.querySelector('#view-face'); return vf ? vf.dataset.pose || '' : ''; })(),
    face: f,
  };
};

async function pumpNeed(page) {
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
  await sleep(450);
}

// 等一段“正在出帧”的发言（view=face 且 canvasTick 非空）；期间自动处理夜间/投票 need
async function waitSpeech(page, t0, minMs = MAX_S * 1000) {
  while (Date.now() - t0 < minMs) {
    const s = await page.evaluate(readState);
    if (s.game && s.view === 'face' && s.caption && s.face && s.face.canvasTick) return s;
    if (s.need && s.view !== 'face') await pumpNeed(page);
    else if (s.need && s.view === 'face' && s.myTurn) await pumpNeed(page);
    await sleep(140);
  }
  return null;
}

// 页面内：按 FACE_TABLE + 当前姿态算出某个命中区的屏幕坐标（与人像 object-fit 一致）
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
      rect: { l: r.left, t: r.top, w: r.width, h: r.height },
      topEl: top ? `${top.tagName.toLowerCase()}${top.id ? '#' + top.id : ''}${top.className && typeof top.className === 'string' ? '.' + top.className.split(/\s+/).slice(0, 2).join('.') : ''}` : '',
      canvasEl: top === el || !!(top && top.closest && top.closest('#view-face')) && !(top.closest && top.closest('button,a,input,textarea,select,label,.face-caption,.face-transcript,.face-compose,.face-dock,.cast,.drawer,.overlay,.topbar,.face-gesture-hint')),
    };
  }, part);
}

async function tapAt(page, cfg, x, y) {
  if (cfg.touch) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
}

// 执行一轮完整手势序列；任一步检测到发言结束则返回 {ok:false, reason}，由外层换下一段发言重试
async function runGestures(page, cfg) {
  const steps = [];
  const shot = async (name) => {
    const file = path.join(OUT, `${cfg.prefix}-${name}.png`);
    await page.screenshot({ path: file });
    return path.basename(file);
  };

  // 等一小段渲染稳定，确保首帧已上屏
  await sleep(450);
  let s = await page.evaluate(readState);
  if (!s.face || s.view !== 'face' || !s.face.canvasTick) return { ok: false, reason: 'speech ended before start' };
  // 轻量数字人（face=lite，浏览器 WebGL2）：没有拖拽转头、没有 chat-frames 帧流；
  // 手势只剩 点眼睛闭眼 / 点脸微笑 / 双击回正，拖拽必须保持正面不动。
  const lite = s.face.mode === 'lite' || !!s.face.lite;
  steps.push({ step: 'before', shot: await shot('0-before'), pose: s.pose, person: s.face.person, act: s.face.act && s.face.act.id, lite });

  // ① 拖拽转头：从脸中心向右拖（标准版会转头；轻量版应无效果）
  const c = await hitPoint(page, 'face');
  if (!c.canvasEl) return { ok: false, reason: `hit blocked: ${c.topEl}` };
  const dx = cfg.dragPx;
  await page.mouse.move(c.x, c.y);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) { await page.mouse.move(c.x + (dx * i) / 8, c.y + (i >= 5 ? 4 : 0)); await sleep(22); }
  await sleep(60);
  const midPose = (await page.evaluate(readState)).pose;
  await page.mouse.up();
  await sleep(450);
  s = await page.evaluate(readState);
  if (s.view !== 'face') return { ok: false, reason: 'left face view during drag' };
  steps.push({ step: 'drag', lite, pose: s.pose, midPose, shot: await shot('1-drag'),
    ok: lite ? (s.pose === '0,0' && midPose === '0,0' && s.face.mode === 'lite') : (s.pose !== '0,0' && s.pose === midPose) });

  // ② 点左眼闭眼（命中区随当前姿态平移）
  const eye = await hitPoint(page, 'left');
  if (!eye.canvasEl) return { ok: false, reason: `eye hit blocked: ${eye.topEl}` };
  await tapAt(page, cfg, eye.x, eye.y);
  await sleep(160);
  const eyeToast = (await page.evaluate(readState)).toast;
  await sleep(420);
  s = await page.evaluate(readState);
  if (s.view !== 'face') return { ok: false, reason: 'left face view after eye tap' };
  steps.push({ step: 'wink', point: [eye.x, eye.y], nx: eye.nx, ny: eye.ny, toast: eyeToast, pose: s.pose, shot: await shot('2-wink'), ok: /已闭左眼/.test(eyeToast) });

  // ③ 点脸微笑
  const f2 = await hitPoint(page, 'face');
  if (!f2.canvasEl) return { ok: false, reason: `face hit blocked: ${f2.topEl}` };
  await tapAt(page, cfg, f2.x, f2.y);
  await sleep(160);
  const smileToast = (await page.evaluate(readState)).toast;
  await sleep(420);
  s = await page.evaluate(readState);
  if (s.view !== 'face') return { ok: false, reason: 'left face view after face tap' };
  steps.push({ step: 'smile', point: [f2.x, f2.y], toast: smileToast, pose: s.pose, shot: await shot('3-smile'), ok: /已微笑/.test(smileToast) });

  // ④ 双击回正：同一位置快速点两下（第二下触发 resetPose）
  const f3 = await hitPoint(page, 'face');
  await tapAt(page, cfg, f3.x, f3.y);
  await sleep(140);
  await tapAt(page, cfg, f3.x, f3.y);
  await sleep(180);
  const resetToast = (await page.evaluate(readState)).toast;
  await sleep(420);
  s = await page.evaluate(readState);
  steps.push({ step: 'reset', point: [f3.x, f3.y], toast: resetToast, pose: s.pose, shot: await shot('4-reset'), ok: s.pose === '0,0' && /已回正/.test(resetToast) });

  return { ok: true, lite, steps };
}

for (const name of PROFILES) {
  const cfg = PROFILE_CFG[name];
  if (!cfg) { summary.profiles[name] = { ok: false, error: 'unknown profile' }; continue; }
  const rec = { ok: false, attempts: [], errors: [], warnings: [], ws: { frames: 0, closedWithWarning: 0, yawFrames: 0, eyelidClosedFrames: 0, smileFrames: 0 } };
  const ctx = await browser.newContext({
    viewport: cfg.viewport, isMobile: cfg.mobile, hasTouch: cfg.touch, deviceScaleFactor: cfg.mobile ? 2 : 1,
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => rec.errors.push(String(e)));
  page.on('console', (m) => {
    const t = m.text();
    if (m.type() === 'warning' || m.type() === 'error') {
      if (t.startsWith('[face]')) rec.warnings.push(t.slice(0, 160));
      if (m.type() === 'error' && !/404/.test(t)) rec.errors.push(t.slice(0, 160));
    }
  });
  page.on('websocket', (ws) => {
    if (!ws.url().includes('chat-frames')) return;
    let buf = [];
    ws.on('framesent', (f) => {
      const p = f.payload;
      let text = '';
      if (typeof p === 'string') text = p;
      else if (p && p.length !== undefined) { try { text = Buffer.from(p).toString('utf8'); } catch (e) {} }
      if (!text || text[0] !== '{') return;
      let j; try { j = JSON.parse(text); } catch (e) { return; }
      if (j.time === undefined) return;
      rec.ws.frames++;
      if (Math.abs(j.yaw || 0) > 0) rec.ws.yawFrames++;
      if (Array.isArray(j.action) && j.action.length) {
        const s = JSON.stringify(j.action);
        if (/"eyelids"[^}]*"closed"/.test(s)) rec.ws.eyelidClosedFrames++;
        if (/"name"\s*:\s*"smile"/.test(s)) rec.ws.smileFrames++;
      }
    });
    ws.on('framereceived', () => {});
  });
  try {
    await loginAndOpen(page);
    await page.click('#btn-start');
    rec.started = true;
    const t0 = Date.now();
    let done = null;
    for (let attempt = 1; attempt <= 5 && !done; attempt++) {
      const s = await waitSpeech(page, t0, Math.max(1000, MAX_S * 1000 - (Date.now() - t0)));
      if (!s) { rec.attempts.push({ attempt, ok: false, reason: 'no speaking face within time budget' }); break; }
      const before = { ...rec.ws };
      let r;
      try { r = await runGestures(page, cfg); } catch (e) { r = { ok: false, reason: String(e).slice(0, 200) }; }
      const delta = {
        frames: rec.ws.frames - before.frames, yawFrames: rec.ws.yawFrames - before.yawFrames,
        eyelidClosedFrames: rec.ws.eyelidClosedFrames - before.eyelidClosedFrames, smileFrames: rec.ws.smileFrames - before.smileFrames,
      };
      const stepsOk = r.ok && r.steps.filter((x) => x.ok !== undefined).every((x) => x.ok);
      // 标准版：帧流里要同时出现转头、闭眼、微笑的动作帧；
      // 轻量版：不连 chat-frames（delta.frames 为 0），以 DOM 手势步骤（含“拖拽不转头”）全部生效为准。
      const liveOk = r.lite
        ? (delta.frames === 0 && delta.yawFrames === 0)
        : (delta.yawFrames > 0 && delta.eyelidClosedFrames > 0 && delta.smileFrames > 0);
      rec.attempts.push({ attempt, ok: !!(stepsOk && liveOk), stepsOk, liveOk, delta, ...r });
      if (stepsOk && liveOk) done = rec.attempts.at(-1);
      else if (!r.ok) await sleep(600);
    }
    rec.ok = !!done;
    rec.passed = done || null;
    rec.wsFramesTotal = rec.ws.frames;
  } catch (e) {
    rec.errors.push('fatal: ' + String(e).slice(0, 300));
  }
  summary.profiles[name] = rec;
  if (!rec.ok) hardFail = true;
  await ctx.close();
}

summary.finishedAt = new Date().toISOString();
summary.ok = !hardFail;
const file = path.join(OUT, 'e2e_v2_gestures_summary.json');
fs.writeFileSync(file, JSON.stringify(summary, null, 2));
await browser.close();
for (const [name, rec] of Object.entries(summary.profiles)) {
  const p = rec.passed;
  console.log(`[${name}] ${rec.ok ? 'PASS' : 'FAIL'} attempts=${rec.attempts.length} wsFrames=${rec.wsFramesTotal ?? 0} yawFrames=${rec.ws.yawFrames} eyelidsClosed=${rec.ws.eyelidClosedFrames} smile=${rec.ws.smileFrames} faceWarnings=${rec.warnings.length} errors=${rec.errors.length}`);
  if (p) for (const st of p.steps || []) console.log(`   - ${st.step}${st.lite ? ' [lite]' : ''}: ${st.ok === false ? 'FAIL' : 'ok'} pose=${st.pose || '-'} toast=${st.toast || '-'}${st.shot ? ' shot=' + st.shot : ''}`);
  else console.log('   attempts:', JSON.stringify((rec.attempts || []).map((a) => ({ attempt: a.attempt, ok: a.ok, reason: a.reason, stepsOk: a.stepsOk, liveOk: a.liveOk }))), rec.errors.slice(0, 3));
}
console.log('summary:', file);
process.exit(summary.ok ? 0 : 1);