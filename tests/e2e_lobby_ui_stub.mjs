// tests/e2e_lobby_ui_stub.mjs — V2 极简大厅 UI 回归（默认只展示人物/版型摘要，Tab 展开选择，高级设置默认收起）
// 覆盖：① 默认两个摘要 Tab 可见、两个选择 pane 与高级设置均收起；② 展开人物 Tab 选人后摘要/英雄区/开局按钮同步并自动收起；
//       ③ 展开版型 Tab 选版型后摘要/开局按钮同步并自动收起；④ 展开高级设置后 AI 引擎/思考强度/数字人引擎/服务状态可见且可点；
//       ⑤ 多视口（桌面/小笔记本/矮屏/小手机/横屏手机）默认与展开态下 #btn-start 均在视口内、可点击（修复部分 Chromium 底栏不可见）。
// 用法：先起 stub 服务：python server.py --port 8197 --stub --no-face --no-tts --no-asr
//   NODE_PATH=<playwright node_modules> node tests/e2e_lobby_ui_stub.mjs [--base http://127.0.0.1:8197] [--out docs/screenshots/lobby_ui_stub]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const BASE = arg('base', 'http://127.0.0.1:8197');
const OUT = arg('out', 'docs/screenshots/lobby_ui_stub');
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const errors = [];
const report = { base: BASE, checks: {}, viewports: [] };
const fail = (msg) => { throw new Error(msg); };
async function newPage(w, h) {
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${BASE}/v2/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#btn-start:not([disabled])', { timeout: 20000 });
  await page.waitForTimeout(350);
  return page;
}
const ctaCheck = (page) => page.evaluate(() => {
  const r = document.querySelector('#btn-start').getBoundingClientRect();
  const panel = document.querySelector('#lobby-panel').getBoundingClientRect();
  return {
    top: Math.round(r.top), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height),
    vw: innerWidth, vh: innerHeight, panelBottom: Math.round(panel.bottom),
    inViewport: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth && r.width > 0 && r.height > 0,
  };
});

// ---------- 1) 桌面端交互 ----------
let page = await newPage(1360, 860);
const init = await page.evaluate(() => ({
  tabs: document.querySelectorAll('.lp-tab').length,
  panesHidden: [...document.querySelectorAll('.lp-pane')].every((el) => el.hidden),
  advOpen: document.querySelector('#lp-advanced').open,
  summary: document.querySelector('#lp-adv-summary').textContent,
  startText: document.querySelector('#btn-start').textContent,
  charSummary: document.querySelector('#lp-char-name').textContent,
  boardSummary: document.querySelector('#lp-board-name').textContent,
}));
report.checks.initialCollapsed = init.tabs === 2 && init.panesHidden && init.advOpen === false && /林知夏/.test(init.charSummary);
if (!report.checks.initialCollapsed) fail('初始大厅未按要求收起：' + JSON.stringify(init));
await page.screenshot({ path: path.join(OUT, 'desktop-collapsed.png') });

await page.click('.lp-tab[data-lp-tab="character"]');
await page.waitForTimeout(220);
const charOpen = await page.evaluate(() => ({
  paneShown: !document.querySelector('#lp-pane-character').hidden,
  chars: document.querySelectorAll('.char-btn').length,
  named: [...document.querySelectorAll('.char-btn .char-nm')].every((el) => el.textContent.trim().length > 0),
  expanded: document.querySelector('.lp-tab[data-lp-tab="character"]').getAttribute('aria-expanded'),
}));
report.checks.characterTab = charOpen.paneShown && charOpen.chars === 12 && charOpen.named && charOpen.expanded === 'true';
if (!report.checks.characterTab) fail('人物 Tab 展开异常：' + JSON.stringify(charOpen));
report.desktopCharCta = await ctaCheck(page);
if (!report.desktopCharCta.inViewport) fail('人物展开态开局按钮不可见');
await page.screenshot({ path: path.join(OUT, 'desktop-character-open.png') });

await page.locator('.char-btn').nth(1).click();
await page.waitForTimeout(220);
const charPicked = await page.evaluate(() => ({
  hero: document.querySelector('#lobby-name').textContent,
  tabName: document.querySelector('#lp-char-name').textContent,
  tabMeta: document.querySelector('#lp-char-meta').textContent,
  paneHidden: document.querySelector('#lp-pane-character').hidden,
  selected: document.querySelectorAll('.char-btn.selected').length,
  start: document.querySelector('#btn-start').textContent,
}));
report.checks.characterSelectSync = charPicked.hero === '周屿' && charPicked.tabName === '周屿' && /调查记者/.test(charPicked.tabMeta) &&
  charPicked.paneHidden && charPicked.selected === 1 && /周屿/.test(charPicked.start);
if (!report.checks.characterSelectSync) fail('选人后摘要/自动收起异常：' + JSON.stringify(charPicked));

await page.click('.lp-tab[data-lp-tab="board"]');
await page.waitForTimeout(220);
const boardOpen = await page.evaluate(() => ({
  paneShown: !document.querySelector('#lp-pane-board').hidden,
  charHidden: document.querySelector('#lp-pane-character').hidden,
  boards: document.querySelectorAll('.board-card').length,
}));
report.checks.boardTab = boardOpen.paneShown && boardOpen.charHidden && boardOpen.boards === 10;
if (!report.checks.boardTab) fail('版型 Tab 展开异常：' + JSON.stringify(boardOpen));
await page.screenshot({ path: path.join(OUT, 'desktop-board-open.png') });

await page.locator('.board-card[data-board="9p_yunvlie_jz"]').click();
await page.waitForTimeout(220);
const boardPicked = await page.evaluate(() => ({
  boardSummary: document.querySelector('#lp-board-name').textContent,
  boardMeta: document.querySelector('#lp-board-meta').textContent,
  paneHidden: document.querySelector('#lp-pane-board').hidden,
  chips: document.querySelectorAll('#lobby-chips .chip').length,
}));
report.checks.boardSelectSync = /警长/.test(boardPicked.boardSummary) && /上警/.test(boardPicked.boardMeta) && boardPicked.paneHidden && boardPicked.chips >= 4;
if (!report.checks.boardSelectSync) fail('选版型后摘要/自动收起异常：' + JSON.stringify(boardPicked));

await page.click('#lp-advanced summary');
await page.waitForTimeout(220);
const advOpen = await page.evaluate(() => ({
  open: document.querySelector('#lp-advanced').open,
  llms: document.querySelectorAll('.llm-card').length,
  faceCards: document.querySelectorAll('.face-card').length,
  thinks: document.querySelectorAll('.think-pill').length,
  services: document.querySelectorAll('#lobby-services .svc').length,
}));
report.checks.advancedPanel = advOpen.open && advOpen.llms === 2 && advOpen.faceCards === 2 && advOpen.thinks === 4 && advOpen.services >= 4;
if (!report.checks.advancedPanel) fail('高级设置展开异常：' + JSON.stringify(advOpen));
report.desktopAdvCta = await ctaCheck(page);
if (!report.desktopAdvCta.inViewport) fail('高级设置展开态开局按钮不可见');
await page.screenshot({ path: path.join(OUT, 'desktop-advanced-open.png') });
await page.close();

// ---------- 2) 多视口：默认收起 + 展开人物 Tab 时开局按钮均在视口内 ----------
for (const [name, w, h, tab] of [['laptop', 1280, 640, 'character'], ['short', 1024, 520, 'character'], ['mobile', 390, 844, 'character'], ['mobile_small', 360, 640, 'board'], ['mobile_landscape', 740, 360, 'character']]) {
  page = await newPage(w, h);
  const collapsed = await ctaCheck(page);
  if (name === 'mobile') await page.screenshot({ path: path.join(OUT, 'mobile-collapsed.png') });
  if (!collapsed.inViewport) fail(`${name} 默认态开局按钮不可见：` + JSON.stringify(collapsed));
  await page.click(`.lp-tab[data-lp-tab="${tab}"]`);
  await page.waitForTimeout(220);
  const expanded = await ctaCheck(page);
  if (name === 'mobile') await page.screenshot({ path: path.join(OUT, 'mobile-board-open.png') });
  if (name === 'mobile_landscape') await page.screenshot({ path: path.join(OUT, 'mobile-landscape-open.png') });
  if (!expanded.inViewport) fail(`${name} 展开态开局按钮不可见：` + JSON.stringify(expanded));
  report.viewports.push({ name, w, h, collapsed, expanded });
  await page.close();
}

report.errors = errors;
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ok: true, checks: report.checks, errors }, null, 2));
await browser.close();
if (errors.length) process.exit(1);
