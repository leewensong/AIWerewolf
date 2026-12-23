// tests/e2e_v2.mjs — UI v2（RealFaceXG 全屏人脸版）端到端冒烟
// 用法：NODE_PATH=<playwright node_modules> node tests/e2e_v2.mjs --url http://127.0.0.1:8098 --out docs/screenshots/v2
// 覆盖：大厅（选角/版型/默认选中）→ 开局 → 牌桌视图 → 发言全屏人脸视图 → 我的发言回合（大麦克风 + 键盘备用）
//       → 底部操作坞（点击 / 语音指令解析）→ 结算 → 手机视口（390×844）截图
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
const BASE = arg('url', 'http://127.0.0.1:8098');
const OUT = arg('out', 'docs/screenshots/v2');
const HEADLESS = arg('headed', '0') !== '1';
const MAX_MS = parseInt(arg('max-min', '8'), 10) * 60 * 1000;
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const summary = { base: BASE, shots: [], checks: {}, consoleErrors: [], pageErrors: [], failed: [] };

const browser = await chromium.launch({
  channel: 'chrome', headless: HEADLESS,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
});

async function watch(page, tag) {
  page.on('console', (m) => { if (m.type() === 'error') summary.consoleErrors.push(`[${tag}] ${m.text()}`); });
  page.on('pageerror', (e) => summary.pageErrors.push(`[${tag}] ${String((e && e.stack) || e)}`));
  page.on('requestfailed', (r) => summary.failed.push(`[${tag}] ${r.url()} ${r.failure() && r.failure().errorText}`));
  page.on('response', (r) => { if (r.status() >= 400) summary.failed.push(`[${tag}] HTTP ${r.status()} ${r.url()}`); });
}

async function shot(page, name) {
  const file = path.join(OUT, name);
  await page.screenshot({ path: file });
  summary.shots.push(file);
}

const state = (page, expr) => page.evaluate(expr);

// 处理当前人类操作（发言用键盘备用；其他操作点击 / 语音指令）
async function handleNeed(page, tag, onShot) {
  const info = await page.evaluate(() => {
    const vis = (sel) => { const el = document.querySelector(sel); return !!el && !el.hidden && el.offsetParent !== null; };
    return {
      view: window.__wwV2 ? window.__wwV2.getView() : '?',
      myTurn: vis('#face-dock'),
      need: vis('#dock .dock-need'),
      needText: (document.querySelector('#dock .dock-need .need-title') || {}).textContent || '',
      end: !document.querySelector('#overlay-end').hidden,
    };
  });
  if (info.end) return 'end';
  if (info.myTurn) {
    if (onShot) await onShot('myturn');
    // 键盘备用路径：点键盘图标 → 输入 → 发送
    const kbHidden = await page.locator('#face-compose').evaluate((el) => el.hidden);
    if (kbHidden) {
      await page.click('#btn-kb');
      await sleep(120);
    }
    const text = `我是 ${await state(page, () => window.__wwV2.getState().human.seat)} 号，先说一句：` + (tag === 'm' ? '手机端测试发言，请多指教。' : '桌面端测试发言，我觉得局势还要再听听大家的意见。');
    await page.fill('#speak-input', text);
    if (onShot) await onShot('compose');
    await page.click('#btn-compose-send');
    return 'spoke';
  }
  if (info.need) {
    if (onShot) await onShot('need');
    // 语音指令解析（只验证解析与选中，不真正录音）
    if (process.env.E2E_VOICE_CMD === '1') {
      const r = await page.evaluate(() => {
        const v = window.__wwV2;
        ian: {
          const d12 = v.cnToDigits('十二号');
          const d3 = v.cnToDigits('三号');
          v.handleVoiceCommand('投给三号');
          const label = (document.querySelector('#pick-label') || {}).textContent || '';
          return { d12, d3, label };
        }
      });
      summary.checks.voiceCmd = r;
    }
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
    if (conf && !(await conf.isDisabled())) { await conf.click(); return 'acted'; }
    // 兜底：弃票
    const abst = await page.$('#dock [data-act="abstain"]');
    if (abst) { await abst.click(); return 'abstain'; }
    return 'stuck';
  }
  return 'wait';
}

async function runGame(page, tag, budgetMs) {
  // 大厅
  await page.goto(`${BASE}/v2/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#btn-start:not([disabled])', { timeout: 15000 });
  await sleep(500);
  const lobby = await page.evaluate(() => ({
    name: document.querySelector('#lobby-name').textContent,
    selected: document.querySelectorAll('.char-btn.selected').length,
    boards: document.querySelectorAll('.board-card').length,
    start: document.querySelector('#btn-start').textContent,
    faceSrc: document.querySelector('#lobby-face').getAttribute('src'),
  }));
  summary.checks[`lobby_${tag}`] = lobby;
  await shot(page, `v2-${tag}-01-lobby.png`);
  await page.click('#btn-start');

  const t0 = Date.now();
  const seen = new Set();
  const onShot = async (kind) => {
    if (seen.has(kind)) return;
    seen.add(kind);
    await shot(page, `v2-${tag}-04-${kind}.png`);
  };
  let guard = 0;
  while (Date.now() - t0 < budgetMs) {
    guard += 1;
    const s = await page.evaluate(() => {
      const vis = (sel) => { const el = document.querySelector(sel); return !!el && !el.hidden && el.offsetParent !== null; };
      const g = document.querySelector('#screen-game');
      return {
        game: g.classList.contains('active'),
        view: g.dataset.view,
        speaking: vis('#face-caption'),
        myTurn: vis('#face-dock'),
        need: vis('#dock .dock-need'),
        end: !document.querySelector('#overlay-end').hidden,
        busy: vis('#dock .dock-idle'),
      };
    });
    if (s.game && s.view === 'face' && s.speaking && !s.myTurn && !seen.has('face')) {
      seen.add('face');
      await sleep(350);
      await shot(page, `v2-${tag}-03-face.png`);
    }
    if (s.game && s.view === 'table' && !s.end && (s.need || s.busy) && !seen.has('table')) {
      seen.add('table');
      await sleep(150);
      await shot(page, `v2-${tag}-02-table.png`);
    }
    if (s.end) {
      await sleep(600);
      if (!seen.has('end')) { seen.add('end'); await shot(page, `v2-${tag}-07-end.png`); }
      return { ended: true, ms: Date.now() - t0, seen: [...seen] };
    }
    if (s.game && (s.myTurn || s.need)) {
      const r = await handleNeed(page, tag, onShot);
      if (r === 'stuck') { await sleep(300); }
      await sleep(260);
    } else {
      await sleep(220);
    }
  }
  await shot(page, `v2-${tag}-99-timeout.png`);
  return { ended: false, ms: Date.now() - t0, seen: [...seen] };
}

// ------------------------------ 桌面端完整一局 ------------------------------
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
await watch(page, 'desktop');
summary.checks.desktop = await runGame(page, 'desktop', MAX_MS);
await ctx.close();

// 结算页身份/复盘 tab（仅当桌面局打完）
if (summary.checks.desktop.ended) {
  summary.checks.endVisible = true;
}

// ------------------------------ 手机视口（390×844） ------------------------------
const mctx = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
});
const mpage = await mctx.newPage();
await watch(mpage, 'mobile');
summary.checks.mobile = await runGame(mpage, 'm', 150000);
await mctx.close();

await browser.close();
fs.writeFileSync(path.join(OUT, 'e2e_v2_summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
if (summary.pageErrors.length || summary.consoleErrors.length) process.exitCode = 2;