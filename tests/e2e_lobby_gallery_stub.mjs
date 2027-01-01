// tests/e2e_lobby_gallery_stub.mjs — 经典版（/）与 WebXR 版（/xr/）极简画廊大厅回归
// 覆盖：默认自动选中首位角色并居中；人物箭头/拖拽/滚动同步/点击远端卡片；版型箭头/拖拽/滚动同步；
//       高级设置默认收起、展开后 AI 引擎/思考强度/服务状态可见且切换思考强度会更新摘要；
//       桌面 / 小笔记本 / 矮屏 / 手机竖屏 / 手机横屏下「入座开局」均在视口内可见可点；点击开局可进入牌桌。
// 用法：先起 stub 服务：python server.py --port 8197 --stub --no-face --no-tts --no-asr
//   NODE_PATH=<playwright node_modules> node tests/e2e_lobby_gallery_stub.mjs [--base http://127.0.0.1:8197] [--out docs/screenshots/lobby_gallery_stub]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const BASE = arg('base', 'http://127.0.0.1:8197');
const OUT = arg('out', 'docs/screenshots/lobby_gallery_stub');
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const report = { base: BASE, checks: {}, versions: {}, viewports: [], errors: [] };
const fail = (msg) => { throw new Error(msg); };

async function snapshot(page) {
  return page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const sc = q('.char-card.selected').getBoundingClientRect(), cv = q('#char-viewport').getBoundingClientRect();
    const sb = q('.board-card.selected').getBoundingClientRect(), bv = q('#board-viewport').getBoundingClientRect();
    const btn = q('#btn-start').getBoundingClientRect();
    return {
      char: q('#char-name').textContent,
      charIdx: [...document.querySelectorAll('.char-card')].findIndex((e) => e.classList.contains('selected')),
      charCounter: q('#char-counter').textContent,
      charDelta: Math.round((sc.left + sc.right) / 2 - (cv.left + cv.right) / 2),
      board: q('.board-card.selected .board-name').textContent,
      boardIdx: [...document.querySelectorAll('.board-card')].findIndex((e) => e.classList.contains('selected')),
      boardCounter: q('#board-counter').textContent,
      boardDelta: Math.round((sb.left + sb.right) / 2 - (bv.left + bv.right) / 2),
      btnText: q('#btn-start').textContent,
      btnDisabled: q('#btn-start').disabled,
      btnVisible: btn.top >= 0 && btn.bottom <= innerHeight && btn.left >= 0 && btn.right <= innerWidth && btn.width > 0 && btn.height > 0,
      advOpen: q('#lg-adv').open,
      advSum: q('#lg-adv-sum').textContent,
      charCards: document.querySelectorAll('.char-card').length,
      boardCards: document.querySelectorAll('.board-card').length,
    };
  });
}

async function drag(page, selector, dx) {
  const box = await page.locator(selector).boundingBox();
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx * 0.45, y, { steps: 5 });
  await page.mouse.move(x + dx, y, { steps: 7 });
  await page.mouse.up();
  await sleep(750);
}

for (const [tag, url] of [['v1', `${BASE}/`], ['xr', `${BASE}/xr/`]]) {
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#char-grid .char-card.selected', { timeout: 20000 });
  await sleep(550);
  const r = {};
  r.init = await snapshot(page);
  if (r.init.charCards !== 12 || r.init.boardCards !== 10) fail(`${tag} 卡片数量不符`);
  if (r.init.charIdx !== 0 || r.init.char !== '林知夏' || r.init.boardIdx !== 0) fail(`${tag} 默认选中异常 ${JSON.stringify(r.init)}`);
  if (!r.init.btnText.includes('林知夏') || r.init.btnDisabled || !r.init.btnVisible) fail(`${tag} 初始开局按钮异常`);
  if (r.init.advOpen || r.init.charDelta !== 0 || r.init.boardDelta !== 0) fail(`${tag} 初始收起/居中异常 ${JSON.stringify(r.init)}`);
  await page.screenshot({ path: path.join(OUT, `${tag}-desktop.png`) });

  await page.click('#char-next'); await sleep(500);
  r.charNext = await snapshot(page);
  if (r.charNext.charIdx !== 1 || r.charNext.char !== '周屿' || !r.charNext.btnText.includes('周屿') || Math.abs(r.charNext.charDelta) > 4) fail(`${tag} 人物下一张异常`);

  await page.click('#char-prev'); await sleep(500);
  r.charPrev = await snapshot(page);
  if (r.charPrev.charIdx !== 0 || Math.abs(r.charPrev.charDelta) > 4) fail(`${tag} 人物上一张异常`);

  await drag(page, '#char-viewport', -320);
  r.charDrag = await snapshot(page);
  if (r.charDrag.charIdx < 1 || Math.abs(r.charDrag.charDelta) > 4) fail(`${tag} 人物拖拽未切到下一张并居中 ${JSON.stringify(r.charDrag)}`);

  // 点击远端卡片（第 6 张）应自动居中
  const ids = await page.locator('.char-card').evaluateAll((els) => els.map((e) => e.dataset.id));
  await page.locator(`.char-card[data-id="${ids[5]}"]`).click(); await sleep(600);
  r.charClickFar = await snapshot(page);
  if (r.charClickFar.charIdx !== 5 || Math.abs(r.charClickFar.charDelta) > 4) fail(`${tag} 点击远端人物未居中`);

  // 模拟滑动后滚动同步：直接横向滚动到第 4 张附近，应选中最近卡片并回中
  await page.evaluate(() => { document.querySelector('#char-viewport').scrollBy({ left: -520, behavior: 'instant' }); });
  await sleep(700);
  r.charSwipe = await snapshot(page);
  if (!(r.charSwipe.charIdx < r.charClickFar.charIdx) || Math.abs(r.charSwipe.charDelta) > 4) fail(`${tag} 滑动同步异常 ${JSON.stringify(r.charSwipe)}`);

  // 版型：下一张 + 拖拽
  await page.click('#board-next'); await sleep(500);
  r.boardNext = await snapshot(page);
  if (r.boardNext.boardIdx !== 1 || r.boardNext.boardCounter !== '02 / 10' || !r.boardNext.btnText.includes('10 人局') || Math.abs(r.boardNext.boardDelta) > 4) fail(`${tag} 版型下一张异常`);
  await drag(page, '#board-viewport', -230);
  r.boardDrag = await snapshot(page);
  if (r.boardDrag.boardIdx !== 2 || r.boardDrag.boardCounter !== '03 / 10' || Math.abs(r.boardDrag.boardDelta) > 4) fail(`${tag} 版型拖拽异常`);

  // 高级设置
  await page.click('#lg-adv summary'); await sleep(250);
  const adv = await page.evaluate(() => ({
    open: document.querySelector('#lg-adv').open,
    llms: document.querySelectorAll('.llm-card').length,
    thinks: document.querySelectorAll('#think-row .think-pill').length,
    svcs: document.querySelectorAll('#lobby-services .svc').length,
    btnVisible: (() => { const b = document.querySelector('#btn-start').getBoundingClientRect(); return b.top >= 0 && b.bottom <= innerHeight && b.width > 0; })(),
  }));
  if (!adv.open || adv.llms !== 2 || adv.thinks < 1 || adv.svcs < (tag === 'xr' ? 5 : 4) || !adv.btnVisible) fail(`${tag} 高级设置展开异常 ${JSON.stringify(adv)}`);
  const sumBefore = await page.locator('#lg-adv-sum').textContent();
  await page.locator('#think-row .think-pill').nth(2).click(); await sleep(180);
  const sumAfter = await page.locator('#lg-adv-sum').textContent();
  if (sumBefore === sumAfter) fail(`${tag} 切换思考强度后摘要未更新`);
  r.advanced = { ...adv, sumBefore, sumAfter };
  await page.screenshot({ path: path.join(OUT, `${tag}-desktop-advanced.png`) });
  await page.click('#lg-adv summary'); await sleep(180);

  await page.click('#btn-start');
  await page.waitForFunction(() => document.querySelector('#screen-game')?.classList.contains('active'), null, { timeout: 10000 }).catch(() => {});
  r.started = await page.evaluate(() => !!document.querySelector('#screen-game')?.classList.contains('active'));
  if (!r.started) fail(`${tag} 点击入座开局未进入牌桌`);
  r.errors = errs;
  if (errs.length) fail(`${tag} pageerror: ${errs.join(' | ')}`);
  report.versions[tag] = r;
  report.checks[tag] = true;
  await page.close();
}

for (const [tag, url] of [['v1', `${BASE}/`], ['xr', `${BASE}/xr/`]]) {
  for (const [name, w, h] of [['laptop', 1280, 640], ['short', 1024, 520], ['mobile', 390, 844], ['mobile_small', 360, 640], ['mobile_landscape', 740, 360]]) {
    const page = await browser.newPage({ viewport: { width: w, height: h } });
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e)));
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#char-grid .char-card.selected', { timeout: 20000 });
    await sleep(500);
    const s0 = await snapshot(page);
    const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: innerWidth, sh: document.documentElement.scrollHeight, ih: innerHeight }));
    if (!s0.btnVisible || s0.btnDisabled || s0.charDelta !== 0 || overflow.sw > w || overflow.sh > h) fail(`${tag} ${name} 默认态异常 ${JSON.stringify({ s0, overflow })}`);
    await page.click('#char-next'); await sleep(500);
    const s1 = await snapshot(page);
    if (s1.charIdx !== 1 || Math.abs(s1.charDelta) > 4 || !s1.btnVisible) fail(`${tag} ${name} 切换后异常 ${JSON.stringify(s1)}`);
    await page.click('#board-next'); await sleep(500);
    const s2 = await snapshot(page);
    if (s2.boardIdx !== 1 || Math.abs(s2.boardDelta) > 4 || !s2.btnVisible) fail(`${tag} ${name} 版型切换后异常 ${JSON.stringify(s2)}`);
    if (name === 'mobile') await page.screenshot({ path: path.join(OUT, `${tag}-mobile.png`) });
    if (name === 'mobile_landscape') await page.screenshot({ path: path.join(OUT, `${tag}-mobile-landscape.png`) });
    report.viewports.push({ tag, name, w, h, s0, s1, s2, errors: errs });
    if (errs.length) fail(`${tag} ${name} pageerror: ${errs.join(' | ')}`);
    await page.close();
  }
}

fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ok: true, checks: report.checks, versions: Object.keys(report.versions), viewports: report.viewports.length, errors: report.errors }, null, 2));
await browser.close();
