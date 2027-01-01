// tests/e2e_v2_shared.mjs — v2 页面在公用 web 服务（同源子路径反代）下的真实链路检查
// 覆盖：登录 → /webharness_jubensha/werewolf/v2/ 页面 → 真实服务状态（LLM/ASR/Face）→ 开局 → 首次发言全屏人脸
//       + RealFaceXG 口型帧 WebSocket（/v2/chat-frames）→ 关闭
// 用法：NODE_PATH=<playwright node_modules> node tests/e2e_v2_shared.mjs [--max-s 300]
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
const PREFIX = `${ORIGIN}/webharness_jubensha/werewolf/`;
const V2URL = `${PREFIX}v2/`;
const PW_FILE = process.env.JUBEN_PW_FILE || new URL('../../WebXRJubensha/_run/auth_password', import.meta.url).pathname;
const PW = process.env.JUBEN_PW || fs.readFileSync(PW_FILE, 'utf8').trim();
const OUT = process.env.WEREWOLF_E2E_OUT || 'docs/screenshots/v2';
const MAX_S = parseInt(arg('max-s', '300'), 10);
const ENGINE = process.env.WEREWOLF_ENGINE || 'qwen';
fs.mkdirSync(OUT, { recursive: true });

const report = { url: '', lobby: {}, ws: [], outside: [], bad: [], consoleErrors: [], pageErrors: [], shots: [] };
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
page.on('pageerror', (e) => report.pageErrors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') report.consoleErrors.push(m.text()); });
page.on('request', (r) => {
  const u = r.url();
  if (!u.startsWith(PREFIX) && !u.startsWith('data:') && !u.startsWith('blob:') && !u.startsWith('ws')) report.outside.push(u);
});
page.on('response', (r) => { if (r.status() >= 400) report.bad.push(`${r.status()} ${r.url()}`); });
page.on('requestfailed', (r) => {
  const err = (r.failure() && r.failure().errorText) || '';
  if (err === 'net::ERR_ABORTED' && r.url().includes('/api/game/')) return;
  report.bad.push(`FAILED ${r.url()} ${err}`);
});
page.on('websocket', (ws) => {
  const rec = { url: ws.url(), sent: 0, received: 0 };
  report.ws.push(rec);
  ws.on('framesent', () => rec.sent++);
  ws.on('framereceived', () => rec.received++);
});

// 1) 登录
await page.goto(LOBBY, { waitUntil: 'domcontentloaded' });
if (await page.locator('input[type=password]').count()) {
  await page.fill('input[type=password]', PW);
  await page.click('button[type=submit]');
  await page.waitForLoadState('domcontentloaded');
}
await page.waitForSelector('#werewolf-entry', { timeout: 15000 });
const v2Href = await page.getAttribute('#werewolf-entry', 'href');
report.lobby.v1Entry = v2Href;

// 2) 进入 v2（经公用服务同源反代）
await page.goto(V2URL, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#btn-start:not([disabled])', { timeout: 20000 });
await sleep(1500);
report.url = page.url();
report.lobby = await page.evaluate(() => ({
  name: document.querySelector('#lobby-name').textContent,
  start: document.querySelector('#btn-start').textContent,
  services: (document.querySelector('#lobby-services').innerText || '').replace(/\s+/g, ' '),
  thumbsOk: [...document.querySelectorAll('#char-rail img')].filter((i) => i.complete && i.naturalWidth > 0).length,
  faceOk: (() => { const f = document.querySelector('#lobby-face'); return !!(f && f.complete && f.naturalWidth > 0); })(),
}));
await page.screenshot({ path: path.join(OUT, 'v2-shared-01-lobby.png') });
report.shots.push('v2-shared-01-lobby.png');
if (ENGINE && await page.locator(`.llm-card[data-llm="${ENGINE}"]`).count()) {
  await openLobbyAdvanced(page);
  await page.click(`.llm-card[data-llm="${ENGINE}"]`);
  await sleep(120);
}
await page.click('#btn-start');

// 3) 等首次发言进入全屏人脸（可能在夜晚旁白后的第一段 AI 发言）
const t0 = Date.now();
let faceShot = false;
let meta = {};
while ((Date.now() - t0) / 1000 < MAX_S) {
  const s = await page.evaluate(() => {
    const vis = (sel) => { const el = document.querySelector(sel); return !!el && !el.hidden && el.offsetParent !== null; };
    const g = document.querySelector('#screen-game');
    const ph = document.querySelector('#face-photo');
    const cv = document.querySelector('#face-canvas');
    return {
      game: g && g.classList.contains('active'), view: g && g.dataset.view, caption: vis('#face-caption'),
      myTurn: vis('#face-dock'), need: vis('#dock .dock-need'), busy: !!document.querySelector('#dock .dock-idle'),
      name: (document.querySelector('#face-name') || {}).textContent || '',
      photoOk: !!(ph && !ph.hidden && ph.complete && ph.naturalWidth > 0),
      canvasData: (() => { try { const c = cv.getContext('2d'); const d = c.getImageData(0, 0, 448, 448).data; let n = 0; for (let i = 3; i < d.length; i += 4 * 97) if (d[i] > 0) n++; return n; } catch (e) { return -1; } })(),
    };
  });
  meta = s;
  if (s.game && s.view === 'face' && s.caption && !faceShot) {
    await sleep(1600); // 让口型帧来几帧
    await page.screenshot({ path: path.join(OUT, 'v2-shared-02-face.png') });
    report.shots.push('v2-shared-02-face.png');
    faceShot = true;
    report.face = await page.evaluate(() => {
      const ph = document.querySelector('#face-photo');
      return { name: document.querySelector('#face-name').textContent, sub: document.querySelector('#face-sub').textContent,
        photoOk: !!(ph && ph.complete && ph.naturalWidth > 0), src: ph.getAttribute('src'),
        caption: (document.querySelector('#face-text').textContent || '').slice(0, 60),
        canvasDatasetPerson: document.querySelector('#face-canvas').dataset.person || '' };
    });
    break;
  }
  // 夜晚 / 投票等非发言操作：自动点第一个候选并确认，让对局走到第一段白天发言
  if (s.need && !s.myTurn) {
    const cand = await page.$('#dock [data-cand]:not(.checked)');
    if (cand) await cand.click();
    let conf = await page.$('#need-confirm');
    if (conf && await conf.isDisabled()) {
      for (const act of ['witch-save', 'guard-none', 'hunter-none', 'witch-none', 'abstain']) {
        const b = await page.$(`#dock [data-act="${act}"]:not([disabled])`);
        if (b) { await b.click(); await sleep(80); break; }
      }
    }
    conf = await page.$('#need-confirm');
    if (conf && !(await conf.isDisabled())) await conf.click();
    report.handledNeeds = (report.handledNeeds || 0) + 1;
    await sleep(500);
    continue;
  }
  if (s.myTurn) {
    // 轮到我发言：交给人工语音交互流程（桩后端测试已覆盖键盘备用路径），这里记录并结束
    report.stoppedAtHumanNeed = { myTurn: true };
    break;
  }
  await sleep(300);
}
report.elapsedS = Math.round((Date.now() - t0) / 1000);
report.lastMeta = meta;
report.ws = report.ws;
// 口型帧 WebSocket 通道：/v2/chat-frames（frames.js 用相对路径 chat-frames，在 /v2/ 页面下即此地址）
report.wsTest = await page.evaluate(() => new Promise((resolve) => {
  const out = { url: '', events: [] };
  try {
    const u = new URL('chat-frames', location.href);
    out.url = u.href;
    const ws = new WebSocket(u);
    ws.binaryType = 'arraybuffer';
    const t = setTimeout(() => { out.events.push('timeout'); try { ws.close(); } catch (e) {} resolve(out); }, 2500);
    ws.onopen = () => out.events.push('open');
    ws.onmessage = (ev) => {
      out.events.push('msg:' + (typeof ev.data === 'string' ? ev.data.slice(0, 40) : `bin${ev.data.byteLength}`));
      if (out.events.length > 4) { clearTimeout(t); try { ws.close(); } catch (e) {} resolve(out); }
    };
    ws.onerror = () => out.events.push('error');
    ws.onclose = (ev) => { out.events.push('close:' + ev.code); clearTimeout(t); resolve(out); };
  } catch (e) { out.events.push('throw:' + e); resolve(out); }
}));
await browser.close();
fs.writeFileSync(path.join(OUT, 'e2e_v2_shared_summary.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));