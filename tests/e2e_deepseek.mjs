// tests/e2e_deepseek.mjs — DeepSeek 1214（thinking=max）默认引擎冒烟 E2E
// 覆盖：大厅默认选中 DeepSeek 1214 卡（含「思考强度 Max」描述）→ 9 人局开局 → 默认引擎落库为 deepseek
//      → 首个 AI 发言完成（文本 + 流式音频 + RealFaceXG 口型 WS 帧）→ 无页面错误
// 用法：NODE_PATH=<playwright node_modules> node tests/e2e_deepseek.mjs
// 环境变量：WEREWOLF_ORIGIN（默认 http://127.0.0.1:8082）、WEREWOLF_E2E_OUT（默认 /tmp/e2e_ds1214）、WEREWOLF_DS_DEADLINE_S（默认 180）
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ORIGIN = process.env.WEREWOLF_ORIGIN || 'http://127.0.0.1:8082';
const LOBBY = process.env.WEREWOLF_LOBBY || `${ORIGIN}/webharness_jubensha/index.html`;
const PREFIX = `${ORIGIN}/webharness_jubensha/werewolf/`;
const PW_FILE = process.env.JUBEN_PW_FILE || new URL('../../WebXRJubensha/_run/auth_password', import.meta.url).pathname;
const PW = process.env.JUBEN_PW || fs.readFileSync(PW_FILE, 'utf8').trim();
const OUT = process.env.WEREWOLF_E2E_OUT || '/tmp/e2e_ds1214';
const DEADLINE_S = Number(process.env.WEREWOLF_DS_DEADLINE_S) || 180;
const BOARD = process.env.WEREWOLF_BOARD || '9p_yunvlie';
const EXPECT_MODEL = 'deepseek-v4.1-flash:1214-cloud';
fs.mkdirSync(OUT, { recursive: true });

const report = { lobby: {}, wolf: {}, audio: [], ws: [], bad: [], pageErrors: [], consoleErrors: [], steps: [] };

const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await ctx.addInitScript(() => {
  window.__wsStat = [];
  const OWS = window.WebSocket;
  window.WebSocket = class extends OWS {
    constructor(url, protocols) {
      super(url, protocols);
      const rec = { url: String(url), bin: 0, txt: 0, bytes: 0 };
      window.__wsStat.push(rec);
      this.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string') rec.txt++;
        else { rec.bin++; rec.bytes += ev.data.byteLength || 0; }
      });
    }
  };
  window.__probe = { audio: [] };
  const of = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    const res = await of(input, init);
    if (url.includes('/audio')) {
      const rec = { url, status: res.status, bytes: 0, type: res.headers.get('content-type') || '' };
      window.__probe.audio.push(rec);
      try {
        const reader = res.clone().body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          rec.bytes += value.byteLength;
        }
      } catch (e) { rec.err = String(e); }
    }
    return res;
  };
});

const page = await ctx.newPage();
page.on('pageerror', (e) => report.pageErrors.push('lobby: ' + String(e)));
await page.goto(LOBBY, { waitUntil: 'domcontentloaded' });
if (await page.locator('input[type=password]').count()) {
  await page.fill('input[type=password]', PW);
  await page.click('button[type=submit]');
  await page.waitForLoadState('domcontentloaded');
}
await page.waitForSelector('#werewolf-entry', { timeout: 10000 });

const [popup] = await Promise.all([ctx.waitForEvent('page'), page.click('#werewolf-entry')]);
const newGameCalls = [];
popup.on('request', (r) => {
  const u = r.url();
  if (!u.startsWith(PREFIX) && !u.startsWith('data:') && !u.startsWith('blob:') && !u.startsWith('ws')) report.bad.push('OUTSIDE ' + u);
  if (r.method() === 'POST' && /\/api\/game\/new$/.test(u)) newGameCalls.push({ url: u, body: r.postData() || '' });
});
popup.on('response', (r) => { if (r.status() >= 400) report.bad.push(r.status() + ' ' + r.url()); });
popup.on('pageerror', (e) => report.pageErrors.push('wolf: ' + String(e)));
popup.on('console', (m) => { if (m.type() === 'error') report.consoleErrors.push(m.text()); });

await popup.waitForLoadState('domcontentloaded');
await popup.waitForSelector('#char-grid .char-card', { timeout: 20000 });
await popup.waitForSelector('.llm-card', { state: 'attached', timeout: 15000 });
await sleep(600);

report.wolf.llmCards = await popup.locator('.llm-card').evaluateAll((els) => els.map((e) => ({
  id: e.dataset.llm, selected: e.classList.contains('selected'),
  name: (e.querySelector('.llm-name')?.textContent || '').trim(),
  sub: (e.querySelector('.llm-sub')?.textContent || '').trim(),
  model: (e.querySelector('.llm-model')?.textContent || '').trim(),
})));
const ds = report.wolf.llmCards.find((c) => c.id === 'deepseek') || {};
report.wolf.checks = {
  defaultSelectedDeepseek: ds.selected === true,
  othersNotSelected: report.wolf.llmCards.filter((c) => c.id !== 'deepseek').every((c) => !c.selected),
  nameOk: /DeepSeek 1214/.test(ds.name || '') && /默认/.test(ds.name || ''),
  descMaxOk: /思考强度 Max/.test(ds.sub || ''),
  modelOk: (ds.model || '') === EXPECT_MODEL,
};
if (await popup.locator('#tab-adv').count()) await popup.click('#tab-adv');
else await popup.click('#lg-adv summary').catch(() => {});
await sleep(260);
await popup.screenshot({ path: `${OUT}/01-ds-lobby.png` });
if (await popup.locator('#tab-char').count()) await popup.click('#tab-char');
else await popup.click('#lg-adv summary').catch(() => {});
await sleep(200);

// 选版型（默认 9 人局）→ 选角 → 开局
if (BOARD) {
  if (await popup.locator('#tab-board').count()) await popup.click('#tab-board');
  await sleep(180);
  await popup.locator(`.board-card[data-board="${BOARD}"]`).click();
  await sleep(180);
  if (await popup.locator('#tab-char').count()) await popup.click('#tab-char');
  await sleep(200);
}
await popup.locator('.char-card[data-id="linzhixia"]').click();
await sleep(200);
const tStart = Date.now();
await popup.click('#btn-start');
// DeepSeek thinking=max 时，若人类不在首个行动位，开局请求需等 AI 夜聊/查验/发言数轮，可能 20–90 s
await popup.waitForSelector('#screen-game.active', { timeout: 240000 });
report.wolf.startElapsedS = Math.round((Date.now() - tStart) / 1000);
await popup.waitForSelector('#seats .seat', { timeout: 20000 });
report.wolf.seats = await popup.locator('#seats .seat').count();
report.wolf.newGamePostBody = newGameCalls.length ? newGameCalls[0].body : '';
let newGameBody = {};
try { newGameBody = JSON.parse(report.wolf.newGamePostBody || '{}'); } catch {}
report.wolf.newGameEngine = newGameBody.engine || null;

// 首个 AI 发言：等到文本 + 音频 + 口型帧，且至少有一条 log-line 发言
async function visible(sel) { try { return await popup.locator(sel).first().isVisible(); } catch { return false; } }
async function enabled(sel) { try { return await popup.locator(sel).first().isEnabled(); } catch { return false; } }
async function clickIf(sel) {
  try {
    const loc = popup.locator(sel).first();
    if ((await loc.isVisible()) && (await loc.isEnabled())) { await loc.click({ timeout: 1500 }); return true; }
  } catch {}
  return false;
}
const t0 = Date.now();
const deadline = t0 + DEADLINE_S * 1000;
let firstSpeechMs = null, shot = false, confirms = 0, speaks = 0;
while (Date.now() < deadline) {
  const probe = await popup.evaluate(() => ({
    audio: window.__probe.audio, ws: window.__wsStat,
    logLines: [...document.querySelectorAll('#log .log-line')].map((e) => e.textContent).slice(0, 6),
    stageText: document.querySelector('#stage-text')?.textContent || '',
    stageName: document.querySelector('#stage-name')?.textContent || '',
  }));
  const bytes = probe.audio.reduce((a, b) => a + (b.bytes || 0), 0);
  const wsBin = probe.ws.reduce((a, b) => a + (b.bin || 0), 0);
  const hasSpeech = probe.logLines.some((t) => /发言|说|怀疑|狼|好人/.test(t)) || (probe.stageText || '').length > 12;
  if (hasSpeech && bytes > 60000 && wsBin > 10) {
    if (firstSpeechMs === null) firstSpeechMs = Date.now() - t0;
    if (!shot) {
      report.wolf.firstSpeech = { elapsedS: Math.round(firstSpeechMs / 1000), stageName: probe.stageName, stageText: probe.stageText.slice(0, 200), logLines: probe.logLines, audioBytes: bytes, wsBin };
      await popup.screenshot({ path: `${OUT}/02-ds-playing.png` });
      shot = true;
    }
    report.wolf.logLinesAtDone = await popup.locator('#log .log-line').count().catch(() => 0);
    break;
  }
  // 处理人类回合（避免卡住等待）
  if (await visible('#speak-input')) {
    if (!(await enabled('#need-confirm'))) { await popup.fill('#speak-input', '我是好人，先听听大家怎么分析。').catch(() => {}); speaks++; }
    if (await clickIf('#need-confirm')) { confirms++; await sleep(100); continue; }
  }
  if (await visible('[data-act="witch-none"]')) { await clickIf('[data-act="witch-none"]'); if (await clickIf('#need-confirm')) { confirms++; await sleep(100); continue; } }
  if (await visible('[data-act="hunter-none"]')) { await clickIf('[data-act="hunter-none"]'); if (await clickIf('#need-confirm')) { confirms++; await sleep(100); continue; } }
  if (await visible('#need-confirm')) {
    if (!(await enabled('#need-confirm'))) {
      if (await visible('[data-act="abstain"]')) await clickIf('[data-act="abstain"]');
      const cand = popup.locator('.cand-btn:not(.checked)');
      if (await cand.count() > 0) await cand.first().click({ timeout: 800 }).catch(() => {});
    }
    if (await clickIf('#need-confirm')) { confirms++; await sleep(100); continue; }
  }
  await sleep(150);
}
const probe = await popup.evaluate(() => ({ audio: window.__probe.audio, ws: window.__wsStat }));
report.audio = probe.audio;
report.ws = probe.ws;
report.wolf.stats = { elapsedS: Math.round((Date.now() - t0) / 1000), confirms, speaks, firstSpeechMs };
report.wolf.audioBytes = probe.audio.reduce((a, b) => a + (b.bytes || 0), 0);
report.wolf.wsFrames = probe.ws.reduce((a, b) => a + (b.bin || 0), 0);
report.ok = report.bad.length === 0 && report.pageErrors.length === 0 && report.consoleErrors.length === 0
  && Object.values(report.wolf.checks).every(Boolean)
  && report.wolf.seats === 9
  && report.wolf.newGameEngine === 'deepseek'  // 未手动切换，默认选中的 DeepSeek 1214 即开局引擎
  && firstSpeechMs !== null
  && report.audio.some((a) => a.status === 200 && a.bytes > 20000)
  && report.wolf.wsFrames > 10
  && report.wolf.firstSpeech && (report.wolf.firstSpeech.stageText || '').length > 6;

fs.writeFileSync(`${OUT}/result.json`, JSON.stringify(report, null, 1));
console.log(JSON.stringify({ ok: report.ok, checks: report.wolf.checks, seats: report.wolf.seats, firstSpeech: report.wolf.firstSpeech, stats: report.wolf.stats, audioBytes: report.wolf.audioBytes, wsFrames: report.wolf.wsFrames, bad: report.bad, pageErrors: report.pageErrors, consoleErrors: report.consoleErrors }, null, 1));
await browser.close();
process.exit(report.ok ? 0 : 1);