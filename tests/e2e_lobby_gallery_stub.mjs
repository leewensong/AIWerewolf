// tests/e2e_lobby_gallery_stub.mjs — 经典版（/）与 WebXR 版（/xr/）第37轮大厅回归
// 布局：左侧三个导航按钮（选择人物 / 选择版型 / 高级设置）+ 右侧沉浸式主预览；
//       人物 = 悬浮玻璃 Dock 横滑头像条 + 巨幅人物主视觉 + RealFaceXG 对话按钮；
//       版型 = 悬浮横滑小卡 + 整幅夜景版型插画 + 悬浮信息卡；高级设置含 RealFace 引擎选择（全量版 / 轻量版）。
// 覆盖：默认选中/切换/拖拽；版型 9 人局与 12 人狼王守卫警长 token 不裁切/不压信息卡；
//       6 视口 × 2 版本响应式（无溢出、开局 CTA 可点、聊天气泡页脚完整）；
//       大厅 RealFaceXG 闲聊（按角色历史隔离/清空/口型播放态）；RealFace 引擎切换（全量版 mock 按需启动 / 轻量版回退）。
// 用法：先起 stub 服务（轻量数字人 + 无 TTS/ASR）：
//   python server.py --port 8199 --stub --face-mode lite --no-tts --no-asr
//   NODE_PATH=<playwright node_modules> node tests/e2e_lobby_gallery_stub.mjs [--base http://127.0.0.1:8199] [--out docs/screenshots/lobby_studio_stub]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const BASE = arg('base', 'http://127.0.0.1:8199');
const OUT = arg('out', 'docs/screenshots/lobby_studio_stub');
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const report = { base: BASE, checks: {}, versions: {}, viewports: [], interactive: {}, errors: [] };
const fail = (msg) => { throw new Error(msg); };
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2ZQAAAABJRU5ErkJggg==', 'base64');
const CHAR_NAMES = { linzhixia: '林知夏', zhouyu: '周屿' };

// 24kHz PCM16 正弦波（约 1.1s），用于 mock TTS 驱动口型与播放态
function pcmSine(seconds = 1.1, hz = 220, sr = 24000) {
  const n = Math.floor(sr * seconds);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / sr) * 0.22 * 32767), i * 2);
  }
  return buf;
}

async function openLobby(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#char-grid .char-card.selected', { timeout: 20000 });
  await page.waitForFunction(() => {
    const i = document.querySelector('#char-hero-img');
    return !!(i && i.complete && i.naturalWidth > 0);
  }, null, { timeout: 10000 }).catch(() => {});
  await sleep(550);
}

function makeSnapshot(page) {
  return page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const qa = (s) => [...document.querySelectorAll(s)];
    const vis = (sel) => { const el = typeof sel === 'string' ? q(sel) : sel; if (!el || el.hidden) return false; const cs = getComputedStyle(el); return cs.display !== 'none' && cs.visibility !== 'hidden'; };
    const rect = (sel) => { const el = typeof sel === 'string' ? q(sel) : sel; if (!el) return null; const b = el.getBoundingClientRect(); return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)]; };
    const hit = (sel) => {
      const el = q(sel); if (!el) return false;
      const b = el.getBoundingClientRect(); const cx = b.left + b.width / 2, cy = b.top + b.height / 2;
      if (cx < 0 || cy < 0 || cx > innerWidth || cy > innerHeight) return false;
      const top = document.elementFromPoint(cx, cy);
      return !!(top && (top === el || el.contains(top)));
    };
    const inViewport = (sel) => { const el = q(sel); if (!el) return false; const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0 && b.left >= -1 && b.top >= -1 && b.right <= innerWidth + 1 && b.bottom <= innerHeight + 1; };
    const inDockView = (cardSel, vpSel) => {
      const c = q(cardSel), v = q(vpSel); if (!c || !v) return false;
      const cr = c.getBoundingClientRect(), vr = v.getBoundingClientRect();
      return cr.width > 0 && cr.right > vr.left + 3 && cr.left < vr.right - 3;
    };
    const heroImg = q('#char-hero-img');
    const heroText = q('.char-hero-text');
    const art = q('#board-art'), svg = art?.querySelector('svg');
    const artR = art?.getBoundingClientRect(), infoR = q('.board-info')?.getBoundingClientRect();
    const tokens = svg ? [...svg.querySelectorAll('.role-token')].map((g) => { const b = g.getBoundingClientRect(); return [b.left, b.top, b.right, b.bottom]; }) : [];
    let clipped = 0, infoHit = 0;
    for (const t of tokens) {
      if (artR && (t[0] < artR.left - 1 || t[2] > artR.right + 1 || t[1] < artR.top - 1 || t[3] > artR.bottom + 1)) clipped++;
      if (infoR && t[0] < infoR.right && t[2] > infoR.left && t[1] < infoR.bottom && t[3] > infoR.top) infoHit++;
    }
    const stageR = q('.lobby-stage')?.getBoundingClientRect();
    const dock = q('.lobby-pane.active .pane-top');
    const charVp = q('#char-viewport'), boardVp = q('#board-viewport');
    const heroB = q('.char-portrait-card')?.getBoundingClientRect();
    return {
      activeTab: q('.lobby-nav-btn.active')?.dataset.lobbyTab || '',
      ariaSelected: qa('.lobby-nav-btn').filter((b) => b.getAttribute('aria-selected') === 'true').map((b) => b.dataset.lobbyTab),
      navCount: qa('.lobby-nav-btn').length,
      crumb: q('#lobby-crumb-title')?.textContent || '',
      panes: { char: vis('#pane-char'), board: vis('#pane-board'), adv: vis('#pane-adv') },
      char: q('#char-name')?.textContent || '',
      charMeta: q('#char-meta')?.textContent || '',
      charPersona: q('#char-persona')?.textContent || '',
      personaVis: vis('#char-persona'),
      heroSrc: heroImg?.getAttribute('src') || '',
      heroLoaded: !!(heroImg && heroImg.complete && heroImg.naturalWidth > 0),
      heroSize: heroB ? [Math.round(heroB.width), Math.round(heroB.height)] : [0, 0],
      heroTextOverflow: heroText ? { sw: heroText.scrollWidth, cw: heroText.clientWidth, sh: heroText.scrollHeight, ch: heroText.clientHeight } : null,
      heroRect: rect('.char-portrait-card'),
      charAmbientBg: getComputedStyle(q('#char-ambient')).backgroundImage,
      dockRect: rect(dock), dockVisible: vis(dock),
      dockScrollable: charVp ? charVp.scrollWidth > charVp.clientWidth + 2 : false,
      charIdx: qa('.char-card').findIndex((e) => e.classList.contains('selected')),
      charCounter: q('#char-counter')?.textContent || '',
      charSelectedInView: inDockView('.char-card.selected', '#char-viewport'),
      charScrollLeft: charVp?.scrollLeft || 0,
      charScrollWidth: charVp?.scrollWidth || 0, charClientWidth: charVp?.clientWidth || 0,
      boardScrollLeft: boardVp?.scrollLeft || 0,
      boardScrollable: boardVp ? boardVp.scrollWidth > boardVp.clientWidth + 2 : false,
      charCards: qa('.char-card').length,
      boardCards: qa('.board-card').length,
      chatBtnVisible: vis('#btn-char-chat'),
      chatBtnRect: rect('#btn-char-chat'),
      chatBtnInViewport: inViewport('#btn-char-chat'),
      chatBtnHit: hit('#btn-char-chat'),
      chatBtnText: q('#btn-char-chat')?.textContent || '',
      startText: q('#btn-start')?.textContent || '',
      startDisabled: !!q('#btn-start')?.disabled,
      startVisible: vis('#btn-start') && inViewport('#btn-start'),
      startHit: hit('#btn-start'),
      startRect: rect('#btn-start'),
      board: q('#board-title')?.textContent || '',
      boardSub: q('#board-subtitle')?.textContent || '',
      boardArtSvg: !!svg,
      boardArtLabel: svg?.getAttribute('aria-label') || '',
      artRect: rect('#board-art'), artSize: artR ? [Math.round(artR.width), Math.round(artR.height)] : [0, 0],
      infoRect: rect('.board-info'), infoVisible: vis('.board-info'), infoInViewport: inViewport('.board-info'),
      infoInStage: !!(infoR && stageR && infoR.bottom <= stageR.bottom + 2 && infoR.right <= stageR.right + 2),
      blurbVis: vis('#lobby-blurb'),
      rosterPills: qa('#board-roster .roster-pill').length,
      tokens: tokens.length, tokensClipped: clipped, infoTokenOverlap: infoHit,
      boardIdx: qa('.board-card').findIndex((e) => e.classList.contains('selected')),
      boardCounter: q('#board-counter')?.textContent || '',
      boardSelectedInView: inDockView('.board-card.selected', '#board-viewport'),
      llmCards: qa('.llm-card').length,
      thinkPills: qa('#think-row .think-pill').length,
      faceCards: qa('#face-engine-row .face-card').length,
      faceSelected: q('#face-engine-row .face-card.selected')?.dataset.faceEngine || '',
      faceHint: q('#face-engine-hint')?.textContent || '',
      faceDisabled: qa('#face-engine-row .face-card').some((b) => b.disabled),
      svcCount: qa('#lobby-services .svc').length,
      advSum: q('#lg-adv-sum')?.textContent || '',
      navChar: q('#nav-char-val')?.textContent || '',
      navBoard: q('#nav-board-val')?.textContent || '',
      navAdv: q('#nav-adv-val')?.textContent || '',
      overflow: { sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, iw: innerWidth, ih: innerHeight },
    };
  });
}

async function drag(page, selector, dx) {
  const box = await page.locator(selector).boundingBox();
  if (!box) fail(`找不到拖拽区域 ${selector}`);
  const y = box.y + box.height / 2;
  const x = Math.min(box.x + box.width * 0.66, box.x + box.width - 16);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx * 0.4, y, { steps: 4 });
  await page.mouse.move(x + dx, y, { steps: 8 });
  await page.mouse.up();
  await sleep(550);
}

// ------------------------------------------------------------------ 1) 布局 / 响应式 / 轮播回归
const VIEWPORTS = [
  { name: 'desktop', w: 1360, h: 860, minHero: 420, minArtW: 650, blurb: true },
  { name: 'laptop', w: 1280, h: 640, minHero: 300, minArtW: 600, blurb: true },
  { name: 'short', w: 1024, h: 560, minHero: 250, minArtW: 480, blurb: true },
  { name: 'mobile', w: 390, h: 844, minHero: 280, minArtW: 300, blurb: true },
  { name: 'mobile_small', w: 360, h: 640, minHero: 135, minArtW: 270, blurb: false },
  { name: 'mobile_landscape', w: 740, h: 360, minHero: 135, minArtW: 170, blurb: false },
];
const SHOT_SET = new Set(['desktop', 'mobile', 'mobile_small', 'mobile_landscape']);

for (const [tag, url] of [['v1', `${BASE}/`], ['xr', `${BASE}/xr/`]]) {
  for (const vp of VIEWPORTS) {
    const { name, w, h } = vp;
    const page = await browser.newPage({ viewport: { width: w, height: h } });
    const errs = [];
    page.on('pageerror', (e) => errs.push('pageerror: ' + String(e)));
    page.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text()); });
    await openLobby(page, url);
    const rec = { tag, name, w, h };
    const failInfo = (what, s) => fail(`${tag} ${name} ${what} ${JSON.stringify({ s, errs })}`);

    const s0 = await makeSnapshot(page);
    rec.char = s0;
    if (s0.charCards !== 12 || s0.boardCards !== 10 || s0.navCount !== 3) failInfo('卡片/导航数量异常', s0);
    if (s0.activeTab !== 'char' || s0.ariaSelected.join(',') !== 'char' || !s0.panes.char || s0.panes.board || s0.panes.adv) failInfo('初始 Tab 异常', s0);
    if (s0.charIdx !== 0 || s0.char !== '林知夏' || !/linzhixia\.png$/.test(s0.heroSrc) || !s0.heroLoaded) failInfo('默认人物异常', s0);
    if (s0.heroSize[0] < vp.minHero || !s0.dockVisible || !s0.charSelectedInView) failInfo(`人物主视觉过小/顶部 Dock 异常`, s0);
    if (!s0.personaVis || s0.charPersona.length < 12 || !s0.charAmbientBg.includes('url(')) failInfo('人设或氛围背景异常', s0);
    if (!s0.chatBtnVisible || !s0.chatBtnInViewport || !s0.chatBtnHit || !s0.chatBtnText.includes('林知夏')) failInfo('对话按钮不可见/不可点', s0);
    if (!s0.startVisible || !s0.startHit || s0.startDisabled || !s0.startText.includes('林知夏')) failInfo('开局 CTA 不可见/不可点', s0);
    if (s0.overflow.sw > w || s0.overflow.sh > h) failInfo('人物页文档溢出', s0);
    if (s0.heroTextOverflow && (s0.heroTextOverflow.sw > s0.heroTextOverflow.cw + 1 || s0.heroTextOverflow.sh > s0.heroTextOverflow.ch + 1)) failInfo('人物信息卡文字溢出', s0);
    if (SHOT_SET.has(name)) await page.screenshot({ path: path.join(OUT, `${tag}-${name}-char.png`) });

    // 桌面轮播：箭头 / 远端点击 / 拖拽（只浏览不换人）
    if (name === 'desktop') {
      await page.click('#char-next'); await sleep(450);
      const sNext = await makeSnapshot(page);
      if (sNext.charIdx !== 1 || sNext.char !== '周屿' || sNext.charCounter !== '02 / 12' || !sNext.chatBtnText.includes('周屿') || !sNext.startText.includes('周屿') || !sNext.charSelectedInView) failInfo('人物下一张异常', sNext);
      await page.click('#char-prev'); await sleep(450);
      const sPrev = await makeSnapshot(page);
      if (sPrev.charIdx !== 0 || sPrev.char !== '林知夏') failInfo('人物上一张异常', sPrev);
      await page.locator('.char-card').nth(5).click(); await sleep(500);
      const sFar = await makeSnapshot(page);
      if (sFar.charIdx !== 5 || sFar.char !== (await page.locator('.char-card').nth(5).locator('.char-icon-name').textContent()) || !sFar.charSelectedInView || !sFar.chatBtnText.includes(sFar.char)) failInfo('点击远端人物异常', sFar);
      const beforeDrag = sFar.charScrollLeft;
      await drag(page, '#char-viewport', -220);
      const sDrag = await makeSnapshot(page);
      if (sDrag.charIdx !== sFar.charIdx || sDrag.char !== sFar.char) failInfo('人物拖拽不应改变选中人物', sDrag);
      if (sDrag.charScrollLeft <= beforeDrag + 2 && sDrag.charScrollWidth <= sDrag.charClientWidth + 2) failInfo('人物拖拽未横向滚动', { beforeDrag, after: sDrag.charScrollLeft, sw: sDrag.charScrollWidth, cw: sDrag.charClientWidth });
      rec.charCarousel = { next: sNext.char, far: sFar.char, beforeDrag, afterDrag: sDrag.charScrollLeft };
      // 复位到首位角色，后续版型/高级设置/聊天截图保持默认人物
      await page.locator('.char-card').first().click(); await sleep(480);
    }

    // 版型页：9 人局
    await page.click('#tab-board'); await sleep(480);
    const s1 = await makeSnapshot(page);
    rec.board = s1;
    if (s1.activeTab !== 'board' || s1.ariaSelected.join(',') !== 'board' || !s1.panes.board || s1.panes.char || s1.panes.adv) failInfo('版型 Tab 异常', s1);
    if (!s1.board.includes('9 人局') || !s1.boardArtSvg || !s1.boardArtLabel.includes('9 人局') || s1.rosterPills !== 5) failInfo('默认 9 人局内容异常', s1);
    if (s1.artSize[0] < vp.minArtW || !s1.infoVisible || !s1.infoInViewport) failInfo('版型插画/信息卡尺寸异常', s1);
    if (s1.tokens !== 5 || s1.tokensClipped !== 0 || s1.infoTokenOverlap !== 0) failInfo('9 人局角色 token 被裁切或压住信息卡', s1);
    if (s1.blurbVis !== vp.blurb) failInfo(`版型介绍显示策略不符（期望 ${vp.blurb}）`, s1);
    if (s1.boardSelectedInView !== true) failInfo('当前版型未滚入视野', s1);
    if (!s1.startVisible || !s1.startHit || !s1.startText.includes('9 人局')) failInfo('版型页开局 CTA 异常', s1);
    if (s1.overflow.sw > w || s1.overflow.sh > h) failInfo('版型页文档溢出', s1);
    if (!s1.boardScrollable) failInfo('顶部版型 Dock 应可横向滑动', s1);
    if (SHOT_SET.has(name)) await page.screenshot({ path: path.join(OUT, `${tag}-${name}-board.png`) });

    // 版型页：12 人狼王守卫·警长（7 个角色 token 安全区）
    await page.locator('.board-card[data-board="12p_langwang_shouwei_jz"]').click(); await sleep(550);
    const s2 = await makeSnapshot(page);
    rec.boardSheriff = s2;
    if (!s2.board.includes('狼王守卫') || !s2.board.includes('警长') || !/12\s*人局/.test(s2.board) || s2.rosterPills !== 7) failInfo('12 人狼王守卫警长版型内容异常', s2);
    if (s2.tokens !== 7 || s2.tokensClipped !== 0 || s2.infoTokenOverlap !== 0) failInfo('12 人局 token 裁切/压信息卡', s2);
    if (!s2.infoVisible || !s2.infoInViewport || !s2.boardSelectedInView || !s2.startVisible || !s2.startHit) failInfo('12 人局信息/CTA 异常', s2);
    if (s2.overflow.sw > w || s2.overflow.sh > h) failInfo('12 人局文档溢出', s2);
    if (name === 'desktop' || name === 'mobile') await page.screenshot({ path: path.join(OUT, `${tag}-${name}-board-sheriff.png`) });

    if (name === 'desktop') {
      // 版型箭头/回绕/拖拽
      await page.click('#board-next'); await sleep(500); // 10/10 -> 回绕 01/10 (9人局)
      const sWrap = await makeSnapshot(page);
      if (sWrap.boardIdx !== 0 || sWrap.boardCounter !== '01 / 10' || !sWrap.board.includes('9 人局')) failInfo('版型下一张回绕异常', sWrap);
      await page.click('#board-next'); await sleep(450);
      const sB2 = await makeSnapshot(page);
      if (sB2.boardIdx !== 1 || !sB2.board.includes('10 人局')) failInfo('版型下一张异常', sB2);
      const bBefore = sB2.boardScrollLeft;
      await drag(page, '#board-viewport', -220);
      const sBDrag = await makeSnapshot(page);
      if (sBDrag.boardIdx !== 1) failInfo('版型拖拽不应改变选中版型', sBDrag);
      if (sBDrag.boardScrollLeft <= bBefore + 2 && sBDrag.boardScrollWidth <= sBDrag.boardClientWidth + 2) failInfo('版型拖拽未横向滚动', { bBefore, after: sBDrag.boardScrollLeft });
      rec.boardCarousel = { before: bBefore, after: sBDrag.boardScrollLeft };
    }

    // 高级设置
    await page.click('#tab-adv'); await sleep(450);
    const s3 = await makeSnapshot(page);
    rec.adv = s3;
    if (s3.activeTab !== 'adv' || !s3.panes.adv || s3.panes.char || s3.panes.board) failInfo('高级设置 Tab 异常', s3);
    if (s3.faceCards !== 2 || s3.faceDisabled || s3.faceSelected !== 'lite' || !s3.faceHint.includes('轻量版')) failInfo('RealFace 引擎默认/卡片异常', s3);
    if (s3.llmCards < 2 || s3.thinkPills < 3 || s3.svcCount < 4) failInfo('高级设置内容异常', s3);
    if (!s3.advSum.includes('RealFace 轻量版')) failInfo('高级设置摘要未显示 RealFace 轻量版', s3);
    if (!s3.startVisible || !s3.startHit) failInfo('高级设置页开局 CTA 异常', s3);
    if (s3.overflow.sw > w || s3.overflow.sh > h) failInfo('高级设置文档溢出', s3);
    if (name === 'desktop' || name === 'mobile') await page.screenshot({ path: path.join(OUT, `${tag}-${name}-adv.png`) });

    // 回到人物页：打开对话遮罩，检查布局与首屏聊天气泡
    await page.click('#tab-char'); await sleep(420);
    await page.click('#btn-char-chat');
    await page.waitForSelector('#lobby-chat:not([hidden])', { timeout: 5000 });
    await sleep(750);
    const chat = await page.evaluate(() => {
      const q = (s) => document.querySelector(s);
      const r = (s) => { const e = q(s); if (!e) return null; const b = e.getBoundingClientRect(); return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)]; };
      const vis = (s) => { const e = q(s); if (!e || e.hidden) return false; const cs = getComputedStyle(e); const b = e.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 && b.height > 0; };
      return {
        hidden: q('#lobby-chat')?.hidden, rect: r('#lobby-chat'), faceWrap: r('#chat-face-wrap'), faceCanvas: r('#chat-face'),
        log: r('#chat-log'), form: r('#chat-form'), input: r('#chat-input'), send: r('#chat-send'), mic: r('#chat-mic'), close: r('#chat-close'), tip: r('.chat-tip'),
        badge: q('#chat-face-mode')?.textContent || '', status: q('#chat-status')?.textContent || '',
        greetingCount: document.querySelectorAll('#chat-log .chat-msg.assistant').length,
        greeting: q('#chat-log .chat-msg.assistant')?.textContent || '',
        inputVis: vis('#chat-input'), sendVis: vis('#chat-send'), micVis: vis('#chat-mic'), closeVis: vis('#chat-close'),
        tipVis: vis('.chat-tip'), tipInside: (() => { const t = q('.chat-tip'); const sh = q('.chat-shell'); if (!t || !sh) return false; const tb = t.getBoundingClientRect(), sb = sh.getBoundingClientRect(); return tb.bottom <= sb.bottom + 1 && tb.top >= sb.top - 1; })(),
        overflow: { sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, iw: innerWidth, ih: innerHeight },
      };
    });
    rec.chat = chat;
    if (chat.hidden || chat.overflow.sw > w || chat.overflow.sh > h) failInfo('对话遮罩布局异常', chat);
    if (!chat.faceCanvas || chat.faceCanvas[2] < 80 || !chat.inputVis || !chat.sendVis || !chat.micVis || !chat.closeVis) failInfo('对话遮罩控件不可见', chat);
    if (!chat.greetingCount || !chat.greeting.includes('林知夏') || !chat.badge.includes('轻量版')) failInfo('对话首屏问候/徽标异常', chat);
    if (name !== 'mobile_landscape' && (!chat.tipVis || !chat.tipInside)) failInfo('对话页脚提示被裁切', chat);
    if (name === 'desktop' || name === 'mobile') await page.screenshot({ path: path.join(OUT, `${tag}-${name}-chat.png`) });
    await page.keyboard.press('Escape'); await sleep(350);
    const closed = await page.evaluate(() => document.querySelector('#lobby-chat')?.hidden === true);
    if (!closed) failInfo('Esc 未关闭对话遮罩', chat);

    if (errs.length) fail(`${tag} ${name} 运行错误：${errs.join(' | ')}`);
    rec.errors = errs;
    report.viewports.push(rec);
    await page.close();
  }
  report.checks[`${tag}_layout`] = true;
}

// ------------------------------------------------------------------ 2) 闲聊交互 / 角色隔离 / 口型播放态 / 清空
for (const [tag, url] of [['v1', `${BASE}/`], ['xr', `${BASE}/xr/`]]) {
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  const errs = [];
  page.on('pageerror', (e) => errs.push('pageerror: ' + String(e)));
  const chatReqs = [];
  let audioCalls = 0;
  await page.route('**/api/lobby/chat/audio', async (route) => {
    audioCalls++;
    await sleep(60);
    await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: pcmSine(1.1) });
  });
  await page.route('**/api/lobby/chat', async (route) => {
    const body = route.request().postDataJSON();
    chatReqs.push(body);
    const nm = CHAR_NAMES[body.char] || body.char;
    const reply = `收到，我是${nm}。这是第 ${chatReqs.filter((x) => x.char === body.char).length} 条回应。`;
    await sleep(70);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ char: body.char, reply, engine: 'mock', model: 'mock', elapsed_ms: 12 }) });
  });
  await openLobby(page, url);
  const r = {};
  await page.click('#btn-char-chat');
  await page.waitForSelector('#lobby-chat:not([hidden])', { timeout: 5000 });
  await sleep(800);
  r.linGreeting = await page.locator('#chat-log .chat-msg.assistant').first().textContent();
  if (!r.linGreeting.includes('林知夏')) fail(`${tag} 林知夏问候语异常`);
  // 第一次发送
  await page.fill('#chat-input', '今晚想聊点什么？');
  await page.click('#chat-send');
  await page.waitForFunction(() => document.querySelectorAll('#chat-log .chat-msg.user').length === 1 && document.querySelectorAll('#chat-log .chat-msg.assistant').length === 2, null, { timeout: 5000 });
  await page.waitForFunction(() => document.querySelector('#chat-face-dot')?.classList.contains('speaking'), null, { timeout: 4000 }).catch(() => {});
  r.sawSpeaking = await page.evaluate(() => document.querySelector('#chat-face-dot')?.classList.contains('speaking') === true);
  r.statusDuringSpeech = await page.locator('#chat-status').textContent();
  if (!r.sawSpeaking) fail(`${tag} 未观察到口型播放态（chat-face-dot speaking）`);
  if (!r.statusDuringSpeech.includes('正在说话')) fail(`${tag} 播放中状态异常：${r.statusDuringSpeech}`);
  await page.waitForFunction(() => {
    const dot = document.querySelector('#chat-face-dot');
    const st = document.querySelector('#chat-status')?.textContent || '';
    return dot && !dot.classList.contains('speaking') && st.includes('RealFaceXG 对话');
  }, null, { timeout: 7000 });
  r.firstReply = await page.locator('#chat-log .chat-msg.assistant').nth(1).textContent();
  if (!r.firstReply.includes('林知夏') || !r.firstReply.includes('第 1 条回应')) fail(`${tag} 第一次回复异常：${r.firstReply}`);
  if (chatReqs.length !== 1 || chatReqs[0].char !== 'linzhixia' || chatReqs[0].message !== '今晚想聊点什么？' || !Array.isArray(chatReqs[0].history) || chatReqs[0].history.length !== 0) fail(`${tag} 首次请求体异常 ${JSON.stringify(chatReqs)}`);
  if (audioCalls < 1) fail(`${tag} 未请求角色语音`);
  // 第二次发送：历史带上一轮 user+assistant（不含本地问候语）
  await page.fill('#chat-input', '再聊一句');
  await page.click('#chat-send');
  await page.waitForFunction(() => document.querySelectorAll('#chat-log .chat-msg.user').length === 2 && document.querySelectorAll('#chat-log .chat-msg.assistant').length === 3, null, { timeout: 5000 });
  await page.waitForFunction(() => !document.querySelector('#chat-face-dot')?.classList.contains('speaking'), null, { timeout: 7000 });
  const h2 = chatReqs[1]?.history || [];
  if (chatReqs.length !== 2 || h2.length !== 2 || h2[0].role !== 'user' || h2[0].content !== '今晚想聊点什么？' || h2[1].role !== 'assistant' || !h2[1].content.includes('第 1 条回应')) fail(`${tag} 第二轮历史异常 ${JSON.stringify(chatReqs[1])}`);
  if (h2.some((m) => m.content.includes('你好，我是林知夏')) || h2.some((m) => m.content.includes('今天想聊点什么'))) fail(`${tag} 本地问候语不应混入请求历史 ${JSON.stringify(h2)}`);
  // 关闭 -> 切到周屿 -> 打开应只有周屿问候，不串林知夏上下文
  await page.click('#chat-close'); await sleep(350);
  if (!(await page.evaluate(() => document.querySelector('#lobby-chat')?.hidden === true))) fail(`${tag} 关闭按钮无效`);
  await page.locator('.char-card').nth(1).click(); await sleep(500);
  await page.click('#btn-char-chat'); await page.waitForSelector('#lobby-chat:not([hidden])', { timeout: 5000 }); await sleep(650);
  const zhouLog = await page.locator('#chat-log .chat-msg').allTextContents();
  if (zhouLog.length !== 1 || !zhouLog[0].includes('周屿') || zhouLog.join('').includes('林知夏')) fail(`${tag} 切换角色后上下文残留 ${JSON.stringify(zhouLog)}`);
  await page.fill('#chat-input', '你好周屿');
  await page.click('#chat-send');
  await page.waitForFunction(() => document.querySelectorAll('#chat-log .chat-msg.user').length === 1 && document.querySelectorAll('#chat-log .chat-msg.assistant').length === 2, null, { timeout: 5000 });
  await page.waitForFunction(() => !document.querySelector('#chat-face-dot')?.classList.contains('speaking'), null, { timeout: 7000 });
  const zReq = chatReqs[2];
  if (!zReq || zReq.char !== 'zhouyu' || !Array.isArray(zReq.history) || zReq.history.length !== 0) fail(`${tag} 周屿首轮请求不应包含林知夏历史 ${JSON.stringify(zReq)}`);
  // 关闭 -> 切回林知夏 -> 原会话保留（4 条）；清空 -> 只剩问候
  await page.keyboard.press('Escape'); await sleep(350);
  await page.locator('.char-card').nth(0).click(); await sleep(450);
  await page.click('#btn-char-chat'); await page.waitForSelector('#lobby-chat:not([hidden])', { timeout: 5000 }); await sleep(600);
  const backCount = await page.locator('#chat-log .chat-msg').count();
  const backText = await page.locator('#chat-log').textContent();
  if (backCount !== 4 || !backText.includes('今晚想聊点什么？') || backText.includes('你好周屿')) fail(`${tag} 切回林知夏会话未独立保留 ${backCount}`);
  await page.click('#chat-clear'); await sleep(450);
  const cleared = await page.locator('#chat-log .chat-msg').allTextContents();
  if (cleared.length !== 1 || !cleared[0].includes('林知夏')) fail(`${tag} 清空后应只剩问候 ${JSON.stringify(cleared)}`);
  // 清空后发送第一句，请求历史应为空
  await page.fill('#chat-input', '重新开始');
  await page.click('#chat-send');
  await page.waitForFunction(() => document.querySelectorAll('#chat-log .chat-msg.user').length === 1, null, { timeout: 5000 });
  await page.waitForFunction(() => !document.querySelector('#chat-face-dot')?.classList.contains('speaking'), null, { timeout: 7000 });
  if ((chatReqs[3]?.history || []).length !== 0) fail(`${tag} 清空后历史未重置 ${JSON.stringify(chatReqs[3])}`);
  await page.keyboard.press('Escape'); await sleep(250);
  if (errs.length) fail(`${tag} 闲聊交互 pageerror：${errs.join(' | ')}`);
  report.interactive[`${tag}_chat`] = { ...r, chatReqs: chatReqs.map((x) => ({ char: x.char, message: x.message, historyLen: (x.history || []).length })), audioCalls, zhouLog, backCount, cleared, errors: errs };
  report.checks[`${tag}_chat`] = true;
  await page.close();
}

// ------------------------------------------------------------------ 3) RealFace 引擎切换（全量版 mock 按需启动 / 轻量版回退）+ 入座开局
for (const [tag, url] of [['v1', `${BASE}/`], ['xr', `${BASE}/xr/`]]) {
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  const errs = [], cerrs = [];
  page.on('pageerror', (e) => errs.push('pageerror: ' + String(e)));
  page.on('console', (m) => { if (m.type() === 'error') cerrs.push(m.text()); });
  let stdReady = false, standardCalls = 0;
  await page.route('**/api/health*', async (route) => {
    const resp = await route.fetch();
    const j = await resp.json();
    if (j.face) {
      j.face.standard_ready = stdReady;
      j.face.alive = stdReady;
      j.face.load_s = stdReady ? 2.4 : null;
      j.face.port = stdReady ? 45678 : null;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(j) });
  });
  await page.route('**/api/face/standard', async (route) => {
    standardCalls++;
    stdReady = true;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ face: { enabled: true, ready: true, alive: true, mode: 'lite', port: 45678, load_s: 2.4, standard_ready: true, standard_available: true, error: null } }) });
  });
  await page.route('**/preview*', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }));
  await page.route('**/chat-frames*', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }));
  await page.route('**/api/lobby/chat/audio', (route) => route.fulfill({ status: 200, contentType: 'application/octet-stream', body: pcmSine(0.5) }));
  await page.route('**/api/lobby/chat', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ char: 'linzhixia', reply: '我是林知夏。', engine: 'mock', model: 'mock', elapsed_ms: 8 }) }));
  await openLobby(page, url);
  const e = {};
  await page.click('#tab-adv'); await sleep(400);
  e.initialHint = await page.locator('#face-engine-hint').textContent();
  e.initialSelected = await page.locator('#face-engine-row .face-card.selected').getAttribute('data-face-engine');
  if (e.initialSelected !== 'lite' || !e.initialHint.includes('轻量版')) fail(`${tag} 默认引擎应为轻量版`);
  await page.click('#face-engine-row .face-card[data-face-engine="standard"]');
  await page.waitForFunction(() => {
    const sel = document.querySelector('#face-engine-row .face-card.selected')?.dataset.faceEngine;
    const hint = document.querySelector('#face-engine-hint')?.textContent || '';
    return sel === 'standard' && hint.includes('已就绪');
  }, null, { timeout: 8000 });
  e.standardCalls = standardCalls;
  e.afterStd = await page.evaluate(() => ({
    hint: document.querySelector('#face-engine-hint').textContent,
    selected: document.querySelector('#face-engine-row .face-card.selected')?.dataset.faceEngine || '',
    stdState: document.querySelector('#fc-state-standard')?.textContent || '',
    liteState: document.querySelector('#fc-state-lite')?.textContent || '',
    advSum: document.querySelector('#lg-adv-sum')?.textContent || '',
    stored: localStorage.getItem('werewolf.faceEngine'),
    liteDisabled: document.querySelector('.face-card[data-face-engine="lite"]')?.disabled,
    stdDisabled: document.querySelector('.face-card[data-face-engine="standard"]')?.disabled,
  }));
  if (standardCalls !== 1) fail(`${tag} POST /api/face/standard 应调用 1 次，实际 ${standardCalls}`);
  if (e.afterStd.selected !== 'standard' || e.afterStd.stored !== 'standard' || e.afterStd.stdState !== '已就绪' || !e.afterStd.advSum.includes('RealFace 全量版')) fail(`${tag} 全量版 UI 状态异常 ${JSON.stringify(e.afterStd)}`);
  if (!e.afterStd.hint.includes('全量版') || (tag === 'xr' && !e.afterStd.hint.includes('3D 牌桌固定轻量立体人像'))) fail(`${tag} 全量版提示文案异常：${e.afterStd.hint}`);
  // 全量版大厅对话
  await page.click('#tab-char'); await sleep(350);
  await page.click('#btn-char-chat'); await page.waitForSelector('#lobby-chat:not([hidden])', { timeout: 5000 });
  await sleep(1500);
  e.stdChat = await page.evaluate(() => ({ badge: document.querySelector('#chat-face-mode')?.textContent || '', canvas: !!document.querySelector('#chat-face'), faceWrap: !!document.querySelector('#chat-face-wrap') }));
  if (!e.stdChat.badge.includes('全量版') || !e.stdChat.canvas) fail(`${tag} 全量版对话徽标/画布异常 ${JSON.stringify(e.stdChat)}`);
  await page.keyboard.press('Escape'); await sleep(300);
  // 切回轻量版
  await page.click('#tab-adv'); await sleep(350);
  await page.click('#face-engine-row .face-card[data-face-engine="lite"]'); await sleep(550);
  e.backLite = await page.evaluate(() => ({ hint: document.querySelector('#face-engine-hint').textContent, selected: document.querySelector('#face-engine-row .face-card.selected')?.dataset.faceEngine || '', stored: localStorage.getItem('werewolf.faceEngine'), sum: document.querySelector('#lg-adv-sum')?.textContent || '' }));
  if (e.backLite.selected !== 'lite' || e.backLite.stored !== 'lite' || !e.backLite.hint.includes('轻量版') || !e.backLite.sum.includes('RealFace 轻量版')) fail(`${tag} 切回轻量版异常 ${JSON.stringify(e.backLite)}`);
  await page.click('#tab-char'); await sleep(350);
  await page.click('#btn-char-chat'); await page.waitForSelector('#lobby-chat:not([hidden])', { timeout: 5000 }); await sleep(900);
  e.liteChatBadge = await page.locator('#chat-face-mode').textContent();
  if (!e.liteChatBadge.includes('轻量版')) fail(`${tag} 切回轻量版后对话徽标异常：${e.liteChatBadge}`);
  await page.keyboard.press('Escape'); await sleep(280);
  // 入座开局：验证 face.release / 引擎切换后仍能进入牌桌
  await page.click('#btn-start');
  await page.waitForFunction(() => document.querySelector('#screen-game')?.classList.contains('active'), null, { timeout: 12000 });
  await sleep(900);
  e.gameStarted = await page.evaluate(() => ({ active: !!document.querySelector('#screen-game')?.classList.contains('active'), chatHidden: document.querySelector('#lobby-chat')?.hidden === true, hasCanvas: !!document.querySelector('#stage-face') }));
  if (!e.gameStarted.active || !e.gameStarted.chatHidden) fail(`${tag} 入座开局异常 ${JSON.stringify(e.gameStarted)}`);
  if (errs.length) fail(`${tag} 引擎/开局 pageerror：${errs.join(' | ')}`);
  e.consoleErrors = cerrs;
  e.errors = errs;
  report.interactive[`${tag}_engine`] = e;
  report.checks[`${tag}_engine`] = true;
  await page.close();
}

fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ok: true, checks: report.checks, viewports: report.viewports.length, interactive: Object.keys(report.interactive), errors: report.errors }, null, 2));
await browser.close();
