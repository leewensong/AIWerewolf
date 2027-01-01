// tests/e2e_lobby_gallery_stub.mjs — 经典版（/）与 WebXR 版（/xr/）第36轮大厅回归
// 布局：左侧三个导航按钮（选择人物 / 选择版型 / 高级设置）+ 右侧主预览；
//       人物 = 顶部可横滑头像条 + 中央放大人物；版型 = 顶部可横滑小卡 + 插图与介绍；
//       高级设置 = 常规参数面板（AI 引擎 / 思考强度 / 服务状态）。
// 覆盖：默认选中首位角色；人物箭头/点击远端/拖拽横滑；版型箭头/远端点击/拖拽/插图；Tab 切换与选择保持；
//       高级设置切换思考强度同步导航摘要；桌面/小笔记本/矮屏/手机竖屏/横屏下开局 CTA 可见可点并能进入牌桌。
// 用法：先起 stub 服务：python server.py --port 8197 --stub --no-face --no-tts --no-asr
//   NODE_PATH=<playwright node_modules> node tests/e2e_lobby_gallery_stub.mjs [--base http://127.0.0.1:8197] [--out docs/screenshots/lobby_tabs_stub]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const BASE = arg('base', 'http://127.0.0.1:8197');
const OUT = arg('out', 'docs/screenshots/lobby_tabs_stub');
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const report = { base: BASE, checks: {}, versions: {}, viewports: [], errors: [] };
const fail = (msg) => { throw new Error(msg); };

async function snapshot(page) {
  return page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const vis = (s) => { const el = q(s); if (!el || el.hidden) return false; const cs = getComputedStyle(el); return cs.display !== 'none' && cs.visibility !== 'hidden'; };
    const cardInView = (cardSel, vpSel) => {
      const c = q(cardSel), v = q(vpSel);
      if (!c || !v) return false;
      const cr = c.getBoundingClientRect(), vr = v.getBoundingClientRect();
      return cr.width > 0 && cr.right > vr.left + 4 && cr.left < vr.right - 4;
    };
    const btn = q('#btn-start').getBoundingClientRect();
    const stage = q('.lobby-stage')?.getBoundingClientRect();
    const hero = q('.char-portrait-card')?.getBoundingClientRect();
    const art = q('#board-art')?.getBoundingClientRect();
    const info = q('.board-info')?.getBoundingClientRect();
    const heroImg = q('#char-hero-img');
    return {
      activeTab: q('.lobby-nav-btn.active')?.dataset.lobbyTab || '',
      ariaSelected: [...document.querySelectorAll('.lobby-nav-btn')].filter((b) => b.getAttribute('aria-selected') === 'true').map((b) => b.dataset.lobbyTab),
      crumb: q('#lobby-crumb-title')?.textContent || '',
      panes: { char: vis('#pane-char'), board: vis('#pane-board'), adv: vis('#pane-adv') },
      char: q('#char-name')?.textContent || '',
      charMeta: q('#char-meta')?.textContent || '',
      heroSrc: heroImg?.getAttribute('src') || '',
      heroLoaded: !!(heroImg && heroImg.complete && heroImg.naturalWidth > 0),
      heroSize: hero ? [Math.round(hero.width), Math.round(hero.height)] : [0, 0],
      navChar: q('#nav-char-val')?.textContent || '',
      sideName: q('#side-picked-name')?.textContent || '',
      sideImg: q('#side-picked-img')?.getAttribute('src') || '',
      charIdx: [...document.querySelectorAll('.char-card')].findIndex((e) => e.classList.contains('selected')),
      charCounter: q('#char-counter')?.textContent || '',
      charSelectedInView: cardInView('.char-card.selected', '#char-viewport'),
      charVisibleCount: [...document.querySelectorAll('.char-card')].filter((e) => { const r = e.getBoundingClientRect(), v = q('#char-viewport').getBoundingClientRect(); return r.right > v.left + 4 && r.left < v.right - 4; }).length,
      board: q('#board-title')?.textContent || '',
      boardSub: q('#board-subtitle')?.textContent || '',
      boardArtSvg: !!q('#board-art svg'),
      boardArtLabel: q('#board-art svg')?.getAttribute('aria-label') || '',
      boardRoster: document.querySelectorAll('#board-roster .roster-pill').length,
      boardBlurb: q('#lobby-blurb')?.textContent || '',
      boardBlurbVisible: (() => { const el = q('#lobby-blurb'); return !!el && getComputedStyle(el).display !== 'none' && el.offsetHeight > 0; })(),
      navBoard: q('#nav-board-val')?.textContent || '',
      boardIdx: [...document.querySelectorAll('.board-card')].findIndex((e) => e.classList.contains('selected')),
      boardCounter: q('#board-counter')?.textContent || '',
      boardSelectedInView: cardInView('.board-card.selected', '#board-viewport'),
      btnText: q('#btn-start')?.textContent || '',
      btnDisabled: q('#btn-start')?.disabled,
      btnVisible: btn.top >= 0 && btn.bottom <= innerHeight && btn.left >= 0 && btn.right <= innerWidth && btn.width > 0 && btn.height > 0,
      llmCards: document.querySelectorAll('.llm-card').length,
      thinkPills: document.querySelectorAll('#think-row .think-pill').length,
      svcCount: document.querySelectorAll('#lobby-services .svc').length,
      advSum: q('#lg-adv-sum')?.textContent || '',
      navAdv: q('#nav-adv-val')?.textContent || '',
      artSize: art ? [Math.round(art.width), Math.round(art.height)] : [0, 0],
      infoInStage: !!(info && stage && art && info.bottom <= stage.bottom + 2 && art.top >= stage.top - 2),
      overflow: { sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, iw: innerWidth, ih: innerHeight },
      charCards: document.querySelectorAll('.char-card').length,
      boardCards: document.querySelectorAll('.board-card').length,
      charScrollLeft: q('#char-viewport')?.scrollLeft || 0,
      boardScrollLeft: q('#board-viewport')?.scrollLeft || 0,
    };
  });
}

async function drag(page, selector, dx) {
  const box = await page.locator(selector).boundingBox();
  const x = box.x + box.width * 0.62, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx * 0.45, y, { steps: 5 });
  await page.mouse.move(x + dx, y, { steps: 8 });
  await page.mouse.up();
  await sleep(650);
}

const openLobby = async (page, url) => {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#char-grid .char-card.selected', { timeout: 20000 });
  await sleep(500);
};

for (const [tag, url] of [['v1', `${BASE}/`], ['xr', `${BASE}/xr/`]]) {
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text()); });
  await openLobby(page, url);
  const r = {};
  r.init = await snapshot(page);
  if (r.init.charCards !== 12 || r.init.boardCards !== 10) fail(`${tag} 卡片数量不符`);
  if (r.init.activeTab !== 'char' || r.init.crumb !== '选择人物' || !r.init.panes.char || r.init.panes.board || r.init.panes.adv) fail(`${tag} 初始 Tab/面板异常 ${JSON.stringify(r.init)}`);
  if (r.init.charIdx !== 0 || r.init.char !== '林知夏' || !/linzhixia\.png$/.test(r.init.heroSrc) || !r.init.heroLoaded || r.init.heroSize[0] < 240) fail(`${tag} 默认人物/主预览异常 ${JSON.stringify(r.init)}`);
  if (!r.init.navChar.includes('林知夏') || r.init.sideName !== '林知夏' || !r.init.btnText.includes('林知夏') || r.init.btnDisabled || !r.init.btnVisible) fail(`${tag} 初始摘要/开局按钮异常`);
  if (!r.init.charSelectedInView || r.init.charVisibleCount < 5 || r.init.overflow.sw > 1360 || r.init.overflow.sh > 860) fail(`${tag} 初始人物条/溢出异常 ${JSON.stringify(r.init)}`);
  await page.screenshot({ path: path.join(OUT, `${tag}-desktop-char.png`) });

  await page.click('#char-next'); await sleep(550);
  r.charNext = await snapshot(page);
  if (r.charNext.charIdx !== 1 || r.charNext.char !== '周屿' || !/zhouyu\.png$/.test(r.charNext.heroSrc) || !r.charNext.heroLoaded) fail(`${tag} 人物下一张主预览异常 ${JSON.stringify(r.charNext)}`);
  if (!r.charNext.navChar.includes('周屿') || r.charNext.sideName !== '周屿' || !r.charNext.btnText.includes('周屿') || r.charNext.charCounter !== '02 / 12' || !r.charNext.charSelectedInView) fail(`${tag} 人物下一张摘要异常`);

  await page.click('#char-prev'); await sleep(550);
  r.charPrev = await snapshot(page);
  if (r.charPrev.charIdx !== 0 || r.charPrev.char !== '林知夏' || !r.charPrev.btnText.includes('林知夏')) fail(`${tag} 人物上一张异常`);

  // 点击远端卡片（第 6 张）应切换主预览
  const ids = await page.locator('.char-card').evaluateAll((els) => els.map((e) => e.dataset.id));
  await page.locator(`.char-card[data-id="${ids[5]}"]`).click(); await sleep(600);
  r.charClickFar = await snapshot(page);
  const nameFar = await page.locator(`.char-card[data-id="${ids[5]}"] .char-icon-name`).textContent();
  if (r.charClickFar.charIdx !== 5 || r.charClickFar.char !== nameFar || !r.charClickFar.heroSrc.endsWith(`/portraits/${ids[5]}.png`) || !r.charClickFar.heroLoaded || !r.charClickFar.btnText.includes(nameFar)) fail(`${tag} 点击远端人物未切换主预览 ${JSON.stringify({ id: ids[5], nameFar, snap: r.charClickFar })}`);
  if (!r.charClickFar.charSelectedInView) fail(`${tag} 点击远端人物未滚入视野`);

  // 鼠标拖拽横滑：只浏览，不改变选中人物
  const beforeDrag = r.charClickFar.charScrollLeft;
  await drag(page, '#char-viewport', -260);
  r.charDrag = await snapshot(page);
  if (r.charDrag.charIdx !== 5 || r.charDrag.char !== nameFar || r.charDrag.charScrollLeft <= beforeDrag + 20) fail(`${tag} 人物拖拽异常 ${JSON.stringify({ beforeDrag, after: r.charDrag.charScrollLeft, idx: r.charDrag.charIdx })}`);

  // ---------- 选择版型 ----------
  await page.click('#tab-board'); await sleep(500);
  r.boardInit = await snapshot(page);
  if (r.boardInit.activeTab !== 'board' || r.boardInit.crumb !== '选择版型' || !r.boardInit.panes.board || r.boardInit.panes.char || r.boardInit.panes.adv) fail(`${tag} 版型 Tab 切换异常 ${JSON.stringify(r.boardInit.panes)}`);
  if (r.boardInit.boardIdx !== 0 || r.boardInit.board !== '9 人局 · 预女猎' || r.boardInit.boardCounter !== '01 / 10' || r.boardInit.boardRoster !== 5) fail(`${tag} 默认版型异常 ${JSON.stringify(r.boardInit)}`);
  if (!r.boardInit.boardArtSvg || !/9 人局/.test(r.boardInit.boardArtLabel) || r.boardInit.artSize[0] < 280 || !r.boardInit.infoInStage) fail(`${tag} 版型插图异常 ${JSON.stringify({ art: r.boardInit.artSize, label: r.boardInit.boardArtLabel, infoInStage: r.boardInit.infoInStage })}`);
  if (!r.boardInit.boardBlurb.includes('9 名玩家') || !r.boardInit.boardBlurbVisible || !r.boardInit.navBoard.includes('9 人') || !r.boardInit.btnText.includes('9 人局')) fail(`${tag} 版型介绍/摘要异常`);
  if (!r.boardInit.boardSelectedInView || !r.boardInit.btnVisible) fail(`${tag} 版型初始布局异常`);
  await page.screenshot({ path: path.join(OUT, `${tag}-desktop-board.png`) });

  await page.click('#board-next'); await sleep(550);
  r.boardNext = await snapshot(page);
  if (r.boardNext.boardIdx !== 1 || r.boardNext.board !== '10 人局 · 预女猎' || r.boardNext.boardCounter !== '02 / 10' || r.boardNext.boardRoster !== 5 || !r.boardNext.boardArtLabel.includes('10 人局')) fail(`${tag} 版型下一张异常 ${JSON.stringify(r.boardNext)}`);
  if (!r.boardNext.btnText.includes('10 人局') || !r.boardNext.navBoard.includes('10 人') || !r.boardNext.boardSelectedInView) fail(`${tag} 版型下一张摘要异常`);

  // 远端点击：狼王守卫·警长
  await page.locator('.board-card[data-board="12p_langwang_shouwei_jz"]').click(); await sleep(650);
  r.boardFar = await snapshot(page);
  if (!r.boardFar.board.includes('狼王守卫') || !r.boardFar.board.includes('警长') || r.boardFar.boardIdx !== 9 || r.boardFar.boardCounter !== '10 / 10') fail(`${tag} 点击远端版型未更新 ${JSON.stringify(r.boardFar)}`);
  if (!r.boardFar.boardArtLabel.includes('狼王守卫') || r.boardFar.boardRoster < 7 || !r.boardFar.boardBlurb.includes('12 名玩家')) fail(`${tag} 远端版型插图/介绍异常 ${JSON.stringify({ roster: r.boardFar.boardRoster })}`);
  if (!r.boardFar.navBoard.includes('狼王守卫') || !r.boardFar.navBoard.includes('警长') || !r.boardFar.btnText.includes('12 人局') || !r.boardFar.boardSelectedInView) fail(`${tag} 远端版型摘要异常`);
  await page.screenshot({ path: path.join(OUT, `${tag}-desktop-board-sheriff.png`) });

  // 拖拽横滑只浏览，不换版型
  const bBefore = r.boardFar.boardScrollLeft;
  await drag(page, '#board-viewport', 260);
  r.boardDrag = await snapshot(page);
  if (r.boardDrag.boardIdx !== 9 || r.boardDrag.boardScrollLeft >= bBefore - 20) fail(`${tag} 版型拖拽异常 ${JSON.stringify({ bBefore, after: r.boardDrag.boardScrollLeft, idx: r.boardDrag.boardIdx })}`);

  // 末项再点下一张应回绕到第一项
  await page.click('#board-next'); await sleep(600);
  r.boardWrap = await snapshot(page);
  if (r.boardWrap.boardIdx !== 0 || r.boardWrap.boardCounter !== '01 / 10' || r.boardWrap.board !== '9 人局 · 预女猎') fail(`${tag} 版型回绕异常`);

  // 回到人物 Tab：之前选中的人物应保持
  await page.click('#tab-char'); await sleep(450);
  r.backChar = await snapshot(page);
  if (r.backChar.activeTab !== 'char' || !r.backChar.panes.char || r.backChar.charIdx !== 5 || r.backChar.char !== nameFar) fail(`${tag} 切回人物后选择丢失`);

  // ---------- 高级设置 ----------
  await page.click('#tab-adv'); await sleep(450);
  r.adv = await snapshot(page);
  if (r.adv.activeTab !== 'adv' || r.adv.crumb !== '高级设置' || !r.adv.panes.adv || r.adv.panes.char || r.adv.panes.board) fail(`${tag} 高级设置 Tab 异常`);
  if (r.adv.llmCards !== 2 || r.adv.thinkPills < 3 || r.adv.svcCount < (tag === 'xr' ? 5 : 4) || !r.adv.advSum || !r.adv.btnVisible) fail(`${tag} 高级设置内容异常 ${JSON.stringify({ llm: r.adv.llmCards, think: r.adv.thinkPills, svc: r.adv.svcCount, btnVisible: r.adv.btnVisible })}`);
  if (!r.adv.navAdv || r.adv.navAdv !== r.adv.advSum) fail(`${tag} 高级设置摘要未同步 ${JSON.stringify({ sum: r.adv.advSum, nav: r.adv.navAdv })}`);
  await page.screenshot({ path: path.join(OUT, `${tag}-desktop-adv.png`) });
  const sumBefore = r.adv.advSum;
  await page.locator('#think-row .think-pill').nth(2).click(); await sleep(250);
  r.advAfterThink = await snapshot(page);
  if (r.advAfterThink.advSum === sumBefore || r.advAfterThink.navAdv !== r.advAfterThink.advSum) fail(`${tag} 切换思考强度后摘要未同步 ${JSON.stringify({ sumBefore, after: r.advAfterThink.advSum, nav: r.advAfterThink.navAdv })}`);

  await page.click('#tab-char'); await sleep(350);
  r.beforeStart = await snapshot(page);
  if (r.beforeStart.char !== nameFar || r.beforeStart.board !== '9 人局 · 预女猎' || !r.beforeStart.btnText.includes(nameFar) || !r.beforeStart.btnVisible) fail(`${tag} 开局前状态异常 ${JSON.stringify(r.beforeStart)}`);

  await page.click('#btn-start');
  await page.waitForFunction(() => document.querySelector('#screen-game')?.classList.contains('active'), null, { timeout: 10000 }).catch(() => {});
  r.started = await page.evaluate(() => !!document.querySelector('#screen-game')?.classList.contains('active'));
  if (!r.started) fail(`${tag} 点击入座开局未进入牌桌`);
  if (errs.length) fail(`${tag} pageerror: ${errs.join(' | ')}`);
  r.errors = errs;
  report.versions[tag] = r;
  report.checks[tag] = true;
  await page.close();
}

const RESPONSIVE = [
  ['laptop', 1280, 640], ['short', 1024, 520], ['mobile', 390, 844],
  ['mobile_small', 360, 640], ['mobile_landscape', 740, 360],
];
for (const [tag, url] of [['v1', `${BASE}/`], ['xr', `${BASE}/xr/`]]) {
  for (const [name, w, h] of RESPONSIVE) {
    const page = await browser.newPage({ viewport: { width: w, height: h } });
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e)));
    await openLobby(page, url);
    const s0 = await snapshot(page);
    const failInfo = (what, s) => fail(`${tag} ${name} ${what} ${JSON.stringify({ s, errs })}`);
    if (s0.overflow.sw > w || s0.overflow.sh > h) failInfo('文档溢出', s0);
    if (!s0.btnVisible || s0.btnDisabled || s0.activeTab !== 'char' || !s0.panes.char) failInfo('默认态异常', s0);
    if (!s0.heroLoaded || s0.heroSize[0] < 70 || !s0.charSelectedInView || !s0.charCards) failInfo('默认人物预览异常', s0);

    await page.click('#char-next'); await sleep(500);
    const s1 = await snapshot(page);
    if (s1.charIdx !== 1 || s1.char !== '周屿' || !s1.heroLoaded || !s1.btnText.includes('周屿') || !s1.btnVisible || !s1.charSelectedInView) failInfo('切换人物异常', s1);
    if (name === 'mobile') await page.screenshot({ path: path.join(OUT, `${tag}-mobile-char.png`) });
    if (name === 'mobile_landscape') await page.screenshot({ path: path.join(OUT, `${tag}-mobile-landscape-char.png`) });

    await page.click('#tab-board'); await sleep(500);
    const s2 = await snapshot(page);
    if (s2.activeTab !== 'board' || !s2.panes.board || !s2.boardArtSvg || !s2.board || !s2.btnVisible || !s2.boardSelectedInView) failInfo('版型页异常', s2);
    if (s2.overflow.sw > w || s2.overflow.sh > h) failInfo('版型页文档溢出', s2);
    if (!s2.infoInStage || s2.artSize[0] < 150) failInfo('版型插图/信息未在一屏', s2);
    if (name === 'mobile') {
      if (!s2.boardBlurbVisible) failInfo('手机竖屏应显示版型介绍', s2);
      await page.screenshot({ path: path.join(OUT, `${tag}-mobile-board.png`) });
    }
    if (name === 'mobile_small') {
      if (s2.boardBlurbVisible) failInfo('矮屏手机应隐藏长介绍以保证一屏', s2);
      await page.screenshot({ path: path.join(OUT, `${tag}-mobile-small-board.png`) });
    }
    if (name === 'mobile_landscape') await page.screenshot({ path: path.join(OUT, `${tag}-mobile-landscape-board.png`) });

    await page.click('#board-next'); await sleep(450);
    const s2b = await snapshot(page);
    if (s2b.boardIdx !== 1 || s2b.board !== '10 人局 · 预女猎' || !s2b.btnVisible || !s2b.boardSelectedInView) failInfo('切换版型异常', s2b);

    await page.click('#tab-adv'); await sleep(450);
    const s3 = await snapshot(page);
    if (s3.activeTab !== 'adv' || !s3.panes.adv || !s3.btnVisible || s3.llmCards !== 2 || s3.thinkPills < 3 || s3.svcCount < (tag === 'xr' ? 5 : 4)) failInfo('高级设置异常', s3);
    if (s3.overflow.sw > w || s3.overflow.sh > h) failInfo('高级设置文档溢出', s3);
    const sum0 = s3.advSum;
    await page.locator('#think-row .think-pill').nth(2).click(); await sleep(220);
    const s4 = await snapshot(page);
    if (s4.advSum === sum0 || s4.navAdv !== s4.advSum) failInfo('思考强度摘要未更新', s4);

    report.viewports.push({ tag, name, w, h, s0, s1, s2, s2b, s3, s4, errors: errs });
    if (errs.length) fail(`${tag} ${name} pageerror: ${errs.join(' | ')}`);
    await page.close();
  }
}

fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ok: true, checks: report.checks, versions: Object.keys(report.versions), viewports: report.viewports.length, errors: report.errors }, null, 2));
await browser.close();
