// tests/e2e_shared.mjs — 验证 AI 狼人杀通过公用 web 服务（同源相对路径 /webharness_jubensha/werewolf/）全链路可用
// 覆盖：大厅登录 → 首屏入口相对链接 → 新窗口选角 → 入座开局 → 旁白/AI 发言（流式音频 + RealFaceXG 口型 WS）→ 人类操作 → 结算
// 用法：NODE_PATH=<playwright node_modules> node tests/e2e_shared.mjs
// 环境变量：WEREWOLF_ORIGIN（默认 http://127.0.0.1:8082）、WEREWOLF_LOBBY、JUBEN_PW / JUBEN_PW_FILE、WEREWOLF_E2E_OUT（默认 /tmp/e2e_8082）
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
const OUT = process.env.WEREWOLF_E2E_OUT || '/tmp/e2e_8082';
const BOARD = process.env.WEREWOLF_BOARD || '12p_langwang_shouwei';
const EXPECT_SEATS = BOARD.startsWith('12') ? 12 : (BOARD.startsWith('10') ? 10 : 9);
const ENGINE = process.env.WEREWOLF_ENGINE || ''; // 留空=沿用大厅默认引擎
const VIP_WAIT_S = Number(process.env.WEREWOLF_E2E_VIP_WAIT_S) || 180;
fs.mkdirSync(OUT, { recursive: true });

const report = { lobby: {}, wolf: {}, audio: [], ws: [], outside: [], bad: [], pageErrors: [], consoleErrors: [], steps: [] };

const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await ctx.addInitScript(() => {
  window.__wsStat = [];
  const OWS = window.WebSocket;
  window.WebSocket = class extends OWS {
    constructor(url, protocols) {
      super(url, protocols);
      const rec = { url: String(url), bin: 0, txt: 0, bytes: 0, firstMs: null, texts: [] };
      window.__wsStat.push(rec);
      this.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string') { rec.txt++; if (rec.texts.length < 5) rec.texts.push(ev.data.slice(0, 120)); }
        else { rec.bin++; rec.bytes += ev.data.byteLength || 0; if (rec.firstMs === null) rec.firstMs = Math.round(performance.now()); }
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
      } catch (e) {
        rec.err = String(e);
      }
    }
    return res;
  };
});

const page = await ctx.newPage();
page.on('pageerror', (e) => report.pageErrors.push('lobby: ' + String(e)));

// 1) 打开大厅并登录
await page.goto(LOBBY, { waitUntil: 'domcontentloaded' });
if (await page.locator('input[type=password]').count()) {
  await page.fill('input[type=password]', PW);
  await page.click('button[type=submit]');
  await page.waitForLoadState('domcontentloaded');
}
await page.waitForSelector('#werewolf-entry', { timeout: 10000 });
report.lobby = {
  entryHrefAttr: await page.getAttribute('#werewolf-entry', 'href'),
  entryAbs: await page.locator('#werewolf-entry').evaluate((a) => a.href),
  navHrefAttr: await page.getAttribute('a.btn-wolf', 'href'),
  navAbs: await page.locator('a.btn-wolf').evaluate((a) => a.href),
  htmlHas8090: (await page.content()).includes('8090'),
};
await page.screenshot({ path: `${OUT}/00-lobby.png` });
if (report.lobby.entryAbs !== PREFIX) throw new Error('入口绝对地址不符：' + report.lobby.entryAbs);

// 2) 点击入口 → 新标签页
const [popup] = await Promise.all([ctx.waitForEvent('page'), page.click('#werewolf-entry')]);
const popupReqs = [];
const wsLog = [];
popup.on('request', (r) => {
  const u = r.url();
  popupReqs.push(u);
  if (!u.startsWith(PREFIX) && !u.startsWith('data:') && !u.startsWith('blob:') && !u.startsWith('ws')) report.outside.push(u);
});
popup.on('response', (r) => {
  if (r.status() >= 400) report.bad.push(r.status() + ' ' + r.url());
});
popup.on('requestfailed', (r) => {
  const err = (r.failure() && r.failure().errorText) || '';
  // 跳过/切人时前端 AbortController 主动中断音频流是预期行为
  if (err === 'net::ERR_ABORTED' && r.url().includes('/api/game/')) { report.abortedAudio = (report.abortedAudio || 0) + 1; return; }
  report.bad.push('FAILED ' + r.url() + ' ' + err);
});
popup.on('pageerror', (e) => report.pageErrors.push('wolf: ' + String(e)));
popup.on('console', (m) => {
  if (m.type() === 'error') report.consoleErrors.push(m.text());
});
popup.on('websocket', (ws) => {
  const rec = { url: ws.url(), sent: 0, received: 0, closed: false };
  wsLog.push(rec);
  ws.on('framesent', () => rec.sent++);
  ws.on('framereceived', () => rec.received++);
  ws.on('close', () => (rec.closed = true));
});

await popup.waitForLoadState('domcontentloaded');
await popup.waitForSelector('#char-grid .char-card', { timeout: 20000 });
await sleep(1000);
report.wolf.url = popup.url();
report.wolf.title = await popup.title();
report.wolf.cards = await popup.locator('#char-grid .char-card').count();
report.wolf.thumbsOk = await popup.evaluate(
  () => [...document.querySelectorAll('#char-grid img')].filter((i) => i.complete && i.naturalWidth > 0).length
);
report.wolf.services = (await popup.locator('#lobby-services').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
report.wolf.boards = await popup.locator('.board-card').evaluateAll((els) => els.map((e) => ({ id: e.dataset.board, name: e.querySelector('.board-name')?.textContent, selected: e.classList.contains('selected') })));
report.wolf.llmCards = await popup.locator('.llm-card').evaluateAll((els) => els.map((e) => ({
  id: e.dataset.llm, selected: e.classList.contains('selected'),
  name: (e.querySelector('.llm-name')?.textContent || '').trim(),
  sub: (e.querySelector('.llm-sub')?.textContent || '').trim(),
  model: (e.querySelector('.llm-model')?.textContent || '').trim(),
})));
report.wolf.engineDefault = (report.wolf.llmCards.find((c) => c.selected) || {}).id || '';
if (ENGINE) {
  if (await popup.locator('#tab-adv').count()) { await popup.click('#tab-adv'); await sleep(200); }
  await popup.locator(`.llm-card[data-llm="${ENGINE}"]`).click();
  await sleep(150);
  report.wolf.engineSelectedAfterClick = (await popup.locator('.llm-card.selected').getAttribute('data-llm').catch(() => ''));
  if (await popup.locator('#tab-char').count()) { await popup.click('#tab-char'); await sleep(200); }
}
await popup.screenshot({ path: `${OUT}/01-wolf-lobby.png` });
if (report.wolf.url !== PREFIX) throw new Error('狼人杀页面地址不符：' + report.wolf.url);
if (report.wolf.cards !== 12) throw new Error('期望 12 张角色卡，实际 ' + report.wolf.cards);
if (report.wolf.boards.length !== 5) throw new Error('期望 5 个版型卡片，实际 ' + report.wolf.boards.length);

// 3) 选版型 → 选角 → 入座开局
if (BOARD) {
  if (await popup.locator('#tab-board').count()) { await popup.click('#tab-board'); await sleep(200); }
  await popup.locator(`.board-card[data-board="${BOARD}"]`).click();
  await sleep(200);
}
report.wolf.boardPicked = BOARD;
report.wolf.lobbyEyebrow = await popup.locator('#lobby-eyebrow').innerText().catch(() => '');
report.wolf.lobbyChips = await popup.locator('#lobby-chips .chip').count().catch(() => 0);
if (await popup.locator('#tab-char').count()) { await popup.click('#tab-char'); await sleep(200); }
await popup.locator('.char-card[data-id="linzhixia"]').click();
await sleep(300);
report.wolf.startBtnText = await popup.locator('#btn-start').innerText().catch(() => '');
await popup.screenshot({ path: `${OUT}/02-wolf-selected.png` });
await popup.click('#btn-start');
await popup.waitForSelector('#screen-game.active', { timeout: 10000 });
await popup.waitForSelector('#seats .seat', { timeout: 20000 });
report.wolf.seats = await popup.locator('#seats .seat').count();
report.wolf.topBoard = await popup.locator('.top-board').innerText().catch(() => '');

// 4) 驱动对局：前 28 秒不跳过（让真实旁白/发言音频与口型走完），之后允许点击「跳过」等加速
async function visible(sel) {
  try { return await popup.locator(sel).first().isVisible(); } catch { return false; }
}
async function enabled(sel) {
  try { return await popup.locator(sel).first().isEnabled(); } catch { return false; }
}
async function clickIf(sel) {
  try {
    const loc = popup.locator(sel).first();
    if ((await loc.isVisible()) && (await loc.isEnabled())) { await loc.click({ timeout: 1500 }); return true; }
  } catch {}
  return false;
}
let midShot = false;
const t0 = Date.now();
const deadline = t0 + (Number(process.env.WEREWOLF_E2E_DEADLINE_S) || 240) * 1000;
const speakTexts = [
  '我是好人，先听听大家怎么说，目前没有明确怀疑对象。',
  '我觉得前面几位的发言都有道理，但我更想听听后置位怎么解释。',
  '我的身份可以自证，请不要把票投给我。',
];
let speaks = 0, votes = 0, skips = 0, confirms = 0, seer = 0, wolf = 0, guards = 0;
for (let i = 0; Date.now() < deadline; i++) {
  if (await visible('#overlay-end')) { report.wolf.finished = true; break; }
  if (!midShot) {
    const probe = await popup.evaluate(() => ({ audio: window.__probe.audio, time: document.querySelector('#stage-face')?.dataset.time || '', ws: window.__wsStat }));
    const bytes = probe.audio.reduce((a, b) => a + (b.bytes || 0), 0);
    const recv = probe.ws.reduce((a, b) => a + (b.bin || 0), 0);
    if (bytes > 200000 && recv > 20) {
      report.wolf.midProbe = { audioCount: probe.audio.length, bytes, wsReceived: recv, faceTime: probe.time,
        stageName: await popup.locator('#stage-name').innerText().catch(() => ''),
        stageText: (await popup.locator('#stage-text').innerText().catch(() => '')).slice(0, 120),
        logLines: await popup.locator('#log .log-line').count() };
      await popup.screenshot({ path: `${OUT}/03-wolf-playing.png` });
      midShot = true;
    }
  }
  if (Date.now() - t0 >= 28000 && (await visible('[data-skip]'))) {
    if (await clickIf('[data-skip]')) { skips++; await sleep(40); continue; }
  }
  if (!midShot && Date.now() - t0 >= 28000) {
    await popup.screenshot({ path: `${OUT}/03-wolf-playing.png` }).catch(() => {});
    midShot = true;
  }
  if (await visible('#speak-input')) {
    if (!(await enabled('#need-confirm'))) {
      await popup.fill('#speak-input', speakTexts[speaks % speakTexts.length] + `（第${speaks + 1}次发言）`).catch(() => {});
      speaks++;
    }
    if (await clickIf('#need-confirm')) { await sleep(80); continue; }
  }
  if (await visible('[data-act="witch-none"]')) {
    await clickIf('[data-act="witch-none"]');
    if (await clickIf('#need-confirm')) { confirms++; await sleep(80); continue; }
  }
  if (await visible('[data-act="hunter-none"]')) {
    await clickIf('[data-act="hunter-none"]');
    if (await clickIf('#need-confirm')) { confirms++; await sleep(80); continue; }
  }
  if (await visible('[data-act="guard-none"]')) {
    guards++;
    if (await clickIf('[data-act="guard-none"]')) { await sleep(60); }
    if (await clickIf('#need-confirm')) { confirms++; await sleep(80); continue; }
  }
  if (await visible('#need-confirm')) {
    if (!(await enabled('#need-confirm'))) {
      if (await visible('[data-act="abstain"]')) await clickIf('[data-act="abstain"]');
      const cand = popup.locator('.cand-btn:not(.checked)');
      const n = await cand.count();
      if (n > 0) await cand.nth(i % n).click({ timeout: 800 }).catch(() => {});
    }
    if (await clickIf('#need-confirm')) {
      confirms++;
      const title = await popup.locator('.need-title').first().innerText().catch(() => '');
      if (/查验/.test(title)) seer++; else if (/狼/.test(title)) wolf++; else if (/投票/.test(title)) votes++;
      await sleep(80);
      continue;
    }
  }
  await sleep(100);
}
await popup.screenshot({ path: `${OUT}/04-wolf-end.png` }).catch(() => {});
// 结算页：切换到「本局复盘」标签并截图
report.wolf.endTabs = await popup.locator('.end-tab').count().catch(() => 0);
report.wolf.reviewBtnVisible = await visible('#btn-review');
if (report.wolf.finished) {
  await clickIf('.end-tab[data-tab="review"]');
  await sleep(400);
  report.wolf.reviewText = (await popup.locator('#end-review').innerText().catch(() => '')).slice(0, 1500);
  report.wolf.reviewBlocks = await popup.locator('#end-review .rv-block').count().catch(() => 0);
  report.wolf.reviewSecrets = await popup.locator('#end-review .rv-secret').count().catch(() => 0);
  await popup.screenshot({ path: `${OUT}/05-wolf-review.png` }).catch(() => {});
  // 赛后全员评选：本局 VIP（玩得最好）+ 本局背锅侠（玩得最差）两票一起投 → 等结果卡片（AI 并发投票需数秒~十几秒）
  const vip = { visible: false, submitted: false, done: false };
  try {
    await popup.waitForSelector('#end-vip:not([hidden]) .vip-card', { timeout: 8000 });
    vip.visible = true;
    if (await popup.locator('#end-vip .vip-card.done').count()) {
      vip.alreadyDone = true;
    } else {
      const vipCands = popup.locator('#end-vip .vip-cands[data-kind="vip"] .vip-cand');
      const sgCands = popup.locator('#end-vip .vip-cands[data-kind="scapegoat"] .vip-cand');
      await popup.waitForSelector('#end-vip .vip-cands[data-kind="vip"] .vip-cand', { timeout: 60000 });
      vip.candCount = await vipCands.count();
      vip.sgCandCount = await sgCands.count();
      vip.submitDisabledBefore = await popup.locator('#vip-submit').isDisabled();
      await vipCands.first().click();
      await sleep(120);
      vip.submitDisabledAfterVipOnly = await popup.locator('#vip-submit').isDisabled();
      vip.picked = (await popup.locator('#end-vip .vip-cands[data-kind="vip"] .vip-cand.picked').innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      await sgCands.last().click();
      await sleep(120);
      vip.sgPicked = (await popup.locator('#end-vip .vip-cands[data-kind="scapegoat"] .vip-cand.picked').innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      vip.submitEnabledAfter = await popup.locator('#vip-submit').isEnabled();
      await popup.screenshot({ path: `${OUT}/06-wolf-vip-vote.png` }).catch(() => {});
      await popup.click('#vip-submit');
      vip.submitted = true;
      await popup.waitForSelector('#end-vip .vip-card.done', { timeout: VIP_WAIT_S * 1000 });
    }
    vip.done = true;
  } catch (e) { vip.error = String(e).slice(0, 300); }
  if (vip.done) {
    const vipCard = popup.locator('#end-vip .vip-card:not(.scapegoat)');
    const sgCard = popup.locator('#end-vip .vip-card.scapegoat');
    vip.text = (await vipCard.locator('.vip-winner-line').innerText().catch(() => '')).trim();
    vip.barCount = await vipCard.locator('.vip-bar').count().catch(() => 0);
    vip.winBarCount = await vipCard.locator('.vip-bar.is-win').count().catch(() => 0);
    vip.voterCount = await vipCard.locator('.vip-voter').count().catch(() => 0);
    vip.voterMe = await vipCard.locator('.vip-voter.is-me').count().catch(() => 0);
    vip.votersText = (await vipCard.locator('.vip-voters').innerText().catch(() => '')).slice(0, 1000);
    vip.scapegoatCard = await sgCard.count();
    vip.scapegoatText = (await sgCard.locator('.vip-winner-line').innerText().catch(() => '')).trim();
    vip.sgBarCount = await sgCard.locator('.vip-bar').count().catch(() => 0);
    vip.sgWinBarCount = await sgCard.locator('.vip-bar.is-win').count().catch(() => 0);
    vip.sgVoterCount = await sgCard.locator('.vip-voter').count().catch(() => 0);
    vip.sgVoterMe = await sgCard.locator('.vip-voter.is-me').count().catch(() => 0);
    vip.sgVotersText = (await sgCard.locator('.vip-voters').innerText().catch(() => '')).slice(0, 1000);
    await popup.screenshot({ path: `${OUT}/07-wolf-vip-result.png` }).catch(() => {});
  }
  report.wolf.vip = vip;
}

const probe = await popup.evaluate(() => ({ audio: window.__probe.audio, ws: window.__wsStat, entries: performance.getEntriesByType('resource').map((e) => e.name).filter((n) => /audio|api\/|assets\//.test(n)).slice(0, 40) }));
report.audio = probe.audio;
report.ws = probe.ws;
report.playwrightWs = wsLog;
report.wolf.faceTimeSamples = probe.ws.map((w) => ({ bin: w.bin, txt: w.txt, bytes: w.bytes, texts: w.texts }));
report.wolf.stats = { speaks, votes, skips, confirms, seer, wolf, guards, elapsedS: Math.round((Date.now() - t0) / 1000) };
report.wolf.logLines = await popup.locator('#log .log-line').count().catch(() => 0);
report.wolf.stageTextLast = (await popup.locator('#stage-text').innerText().catch(() => '')).slice(0, 160);
report.wolf.faceTime = await popup.evaluate(() => document.querySelector('#stage-face')?.dataset.time || '');
report.wolf.totalRequests = popupReqs.length;
report.wolf.audioUrls = probe.audio.map((a) => a.url);
report.ok = report.bad.length === 0 && report.pageErrors.length === 0 && report.consoleErrors.length === 0
  && report.audio.some((a) => a.status === 200 && a.bytes > 100000)
  && report.audio.every((a) => a.url.startsWith('api/game/'))
  && probe.ws.some((w) => w.url.includes('/webharness_jubensha/werewolf/chat-frames') && w.bin > 5)
  && report.wolf.thumbsOk === 12 && report.wolf.cards === 12 && report.wolf.seats === EXPECT_SEATS
  && report.lobby.entryAbs === PREFIX
  && report.outside.length === 0
  && report.wolf.finished === true
  && report.wolf.reviewBlocks > 0
  && /第 1 夜/.test(report.wolf.reviewText || '')
  && !!(report.wolf.vip && report.wolf.vip.visible && report.wolf.vip.done)
  && report.wolf.vip.voterCount === EXPECT_SEATS
  && report.wolf.vip.winBarCount > 0
  && /VIP/.test(report.wolf.vip.text || '')
  && report.wolf.vip.scapegoatCard === 1
  && report.wolf.vip.sgVoterCount === EXPECT_SEATS
  && report.wolf.vip.sgWinBarCount > 0
  && /背锅侠/.test(report.wolf.vip.scapegoatText || '')
  && (!ENGINE || report.wolf.engineSelectedAfterClick === ENGINE);

fs.writeFileSync(`${OUT}/result.json`, JSON.stringify(report, null, 1));
console.log(JSON.stringify(report, null, 1));
await browser.close();