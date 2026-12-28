// tests/e2e_volume.mjs — 新旧版音量调节端到端回归
// 覆盖：滑杆 → masterGain 实时增益、刷新/跨版本持久化、静音与音量独立、异常存储值容错、桌面与 390px 手机布局
// 用法（先启动离线测试服务：python server.py --port 8098 --stub --no-face --no-tts）：
//   NODE_PATH=<playwright node_modules> node tests/e2e_volume.mjs --url http://127.0.0.1:8098 [--out /tmp/werewolf-volume-shots]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const BASE = arg('url', 'http://127.0.0.1:8098').replace(/\/$/, '');
const OUT = arg('out', '');
if (OUT) fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b) => Math.abs(a - b) < 1e-6;
const checks = {};

function assert(cond, msg, extra) {
  if (!cond) throw new Error(`${msg}${extra !== undefined ? ': ' + JSON.stringify(extra) : ''}`);
}

const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e)));

const setRange = (sel, value) => page.evaluate(([s, v]) => {
  const el = document.querySelector(s);
  el.value = String(v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}, [sel, value]);

// ---------------- 旧版（/） ----------------
await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#char-grid .char-card', { timeout: 15000 });
await page.evaluate(() => localStorage.removeItem('werewolf.volume'));
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('#char-grid .char-card', { timeout: 15000 });
const v1init = await page.evaluate(() => ({
  sliders: document.querySelectorAll('[data-volume]').length,
  value: document.querySelector('[data-volume]').value,
  output: document.querySelector('[data-volume-value]').textContent,
  stored: localStorage.getItem('werewolf.volume'),
  audioReady: window.__wwAudio.audioReady(),
}));
assert(v1init.sliders === 1 && v1init.value === '100' && v1init.output === '100%', '旧版默认音量为 100%', v1init);
assert(v1init.stored === null && v1init.audioReady === false, '旧版初始不写存储且音频懒创建', v1init);

await page.locator('.char-card[data-id="linzhixia"]').click();
await page.waitForSelector('#btn-start:not([disabled])', { timeout: 5000 });
await setRange('[data-volume]', 35);
const v1set = await page.evaluate(() => ({
  value: document.querySelector('[data-volume]').value,
  output: document.querySelector('[data-volume-value]').textContent,
  stored: localStorage.getItem('werewolf.volume'),
  volume: window.__wwAudio.volume(),
  master: window.__wwAudio.masterGain(),
}));
assert(v1set.value === '35' && v1set.output === '35%' && v1set.stored === '35' && near(v1set.volume, 0.35), '旧版开局前设置音量并持久化', v1set);

await page.click('#btn-start');
await page.waitForSelector('#screen-game.active', { timeout: 10000 });
await page.waitForFunction(() => window.__wwAudio && window.__wwAudio.audioReady(), null, { timeout: 10000 });
const v1game = await page.evaluate(() => ({
  gain: window.__wwAudio.masterGain(),
  visible: document.querySelector('.volume-ctl').getBoundingClientRect().width > 0,
}));
assert(near(v1game.gain, 0.35), '旧版 masterGain 按已存音量初始化', v1game);
assert(v1game.visible, '旧版牌桌顶栏可见音量滑杆', v1game);
await setRange('[data-volume]', 70);
const v1live = await page.evaluate(() => ({ gain: window.__wwAudio.masterGain(), stored: localStorage.getItem('werewolf.volume'), output: document.querySelector('[data-volume-value]').textContent }));
assert(near(v1live.gain, 0.70) && v1live.stored === '70' && v1live.output === '70%', '旧版播放中滑杆实时更新 masterGain', v1live);

await page.click('#btn-sound');
const v1mute = await page.evaluate(() => ({ on: window.__wwAudio.soundOn(), value: document.querySelector('[data-volume]').value, gain: window.__wwAudio.masterGain() }));
assert(v1mute.on === false && v1mute.value === '70' && near(v1mute.gain, 0.7), '旧版静音不改变音量设置', v1mute);
await page.click('#btn-sound');
await page.waitForFunction(() => window.__wwAudio.soundOn() === true, null, { timeout: 2000 });
if (OUT) await page.screenshot({ path: path.join(OUT, 'v1-desktop-game.png') });

// 旧版手机宽度：顶栏保持单行，滑杆在视口内
await page.setViewportSize({ width: 390, height: 844 });
await sleep(150);
const v1mobile = await page.evaluate(() => {
  const rect = (sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height }; };
  const right = rect('.top-right');
  return { bar: rect('.game-topbar'), right, vol: rect('.volume-ctl'), vw: innerWidth, scrollW: document.documentElement.scrollWidth };
});
assert(v1mobile.scrollW <= 390 && v1mobile.right.right <= 390 && v1mobile.right.h <= 44 && v1mobile.vol.w >= 40, '旧版手机顶栏单行且不溢出', v1mobile);
if (OUT) await page.screenshot({ path: path.join(OUT, 'v1-mobile-game.png') });
await page.setViewportSize({ width: 1440, height: 900 });

// ---------------- V2（/v2/，与旧版同源共享设置） ----------------
await page.goto(`${BASE}/v2/`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#btn-start:not([disabled])', { timeout: 15000 });
const v2init = await page.evaluate(() => ({
  sliders: [...document.querySelectorAll('[data-volume]')].map((e) => e.value),
  outputs: [...document.querySelectorAll('[data-volume-value]')].map((e) => e.textContent),
  volume: window.__wwAudio.volume(),
  stored: localStorage.getItem('werewolf.volume'),
  audioReady: window.__wwAudio.audioReady(),
}));
assert(v2init.sliders.length === 2 && v2init.sliders.every((v) => v === '70') && v2init.outputs.every((v) => v === '70%') && near(v2init.volume, 0.7), 'V2 载入旧版保存的音量', v2init);
assert(v2init.audioReady === false, 'V2 音频懒创建', v2init);

await page.click('#btn-start');
await page.waitForSelector('#screen-game.active', { timeout: 10000 });
await page.waitForFunction(() => window.__wwAudio && window.__wwAudio.audioReady(), null, { timeout: 10000 });
const v2game = await page.evaluate(() => ({ gain: window.__wwAudio.masterGain() }));
assert(near(v2game.gain, 0.7), 'V2 masterGain 按已存音量初始化', v2game);

await setRange('#view-table [data-volume]', 25);
const v2live = await page.evaluate(() => ({
  gain: window.__wwAudio.masterGain(),
  sliders: [...document.querySelectorAll('[data-volume]')].map((e) => e.value),
  outputs: [...document.querySelectorAll('[data-volume-value]')].map((e) => e.textContent),
  stored: localStorage.getItem('werewolf.volume'),
}));
assert(near(v2live.gain, 0.25) && v2live.sliders.every((v) => v === '25') && v2live.outputs.every((v) => v === '25%') && v2live.stored === '25', 'V2 牌桌滑杆实时生效且两套滑杆同步', v2live);

const v2faceVisible = await page.evaluate(() => {
  document.querySelector('#screen-game').dataset.view = 'face';
  const r = document.querySelector('#view-face .vol-ctl').getBoundingClientRect();
  return { w: r.width, h: r.height, right: r.right, vw: innerWidth };
});
assert(v2faceVisible.w > 0 && v2faceVisible.right <= v2faceVisible.vw, 'V2 人脸视图顶栏可见音量滑杆（桌面）', v2faceVisible);
await setRange('#view-face [data-volume]', 80);
const v2faceLive = await page.evaluate(() => ({
  gain: window.__wwAudio.masterGain(),
  sliders: [...document.querySelectorAll('[data-volume]')].map((e) => e.value),
  outputs: [...document.querySelectorAll('[data-volume-value]')].map((e) => e.textContent),
  stored: localStorage.getItem('werewolf.volume'),
}));
assert(near(v2faceLive.gain, 0.8) && v2faceLive.sliders.every((v) => v === '80') && v2faceLive.outputs.every((v) => v === '80%') && v2faceLive.stored === '80', 'V2 人脸滑杆实时生效且两套滑杆同步', v2faceLive);
if (OUT) { await page.screenshot({ path: path.join(OUT, 'v2-desktop-face.png') }); await page.evaluate(() => { document.querySelector('#screen-game').dataset.view = 'table'; }); await page.screenshot({ path: path.join(OUT, 'v2-desktop-table.png') }); }

await page.evaluate(() => { document.querySelector('#screen-game').dataset.view = 'face'; });
await page.click('#btn-sound-f');
const v2mute = await page.evaluate(() => ({ on: window.__wwAudio.soundOn(), val: document.querySelector('#view-face [data-volume]').value, gain: window.__wwAudio.masterGain() }));
assert(v2mute.on === false && v2mute.val === '80' && near(v2mute.gain, 0.8), 'V2 静音不改变音量设置', v2mute);

// V2 手机 390×844：牌桌 / 人脸顶栏在最挤状态（跳过+自爆都显示）下不溢出
await page.setViewportSize({ width: 390, height: 844 });
await sleep(200);
const v2mobile = await page.evaluate(() => {
  const inspect = (barSel, view) => {
    document.querySelector('#screen-game').dataset.view = view;
    const bar = document.querySelector(barSel);
    const actRects = [...bar.querySelectorAll('.top-actions > *')].filter((el) => !el.hidden).map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.id || el.className, left: r.left, right: r.right, w: r.width };
    });
    const vol = bar.querySelector('.vol-ctl').getBoundingClientRect();
    const sk = bar.querySelector('[id^="btn-skip-f"]'); if (sk) sk.hidden = false;
    const ex = bar.querySelector('[id^="btn-explode"]'); if (ex) ex.hidden = false;
    return { actRects, vol: { left: vol.left, right: vol.right, w: vol.width, h: vol.height }, innerW: innerWidth };
  };
  // 先确保跳过 / 自爆均显示
  document.querySelector('#btn-skip-f').hidden = false;
  document.querySelector('#btn-explode-f').hidden = false;
  document.querySelector('#btn-explode').hidden = false;
  const table = inspect('.game-top', 'table');
  const face = inspect('.face-top', 'face');
  return { table, face, scrollW: document.documentElement.scrollWidth };
});
for (const [name, m] of [['table', v2mobile.table], ['face', v2mobile.face]]) {
  assert(m.actRects.length > 0 && m.actRects.every((r) => r.left >= 0 && r.right <= 390.5) && m.vol.w >= 40 && m.vol.right <= 390.5, `V2 手机 ${name} 顶栏音量控件在视口内`, m);
}
assert(v2mobile.scrollW <= 390, 'V2 手机无横向溢出', v2mobile.scrollW);
if (OUT) { await page.evaluate(() => { document.querySelector('#screen-game').dataset.view = 'table'; }); await page.screenshot({ path: path.join(OUT, 'v2-mobile-table.png') }); await page.evaluate(() => { document.querySelector('#screen-game').dataset.view = 'face'; }); await page.screenshot({ path: path.join(OUT, 'v2-mobile-face.png') }); }

// ---------------- 刷新持久化 & 非法值容错 ----------------
await page.goto(`${BASE}/v2/`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#btn-start', { timeout: 10000 });
const persisted = await page.evaluate(() => ({ value: document.querySelector('#view-table [data-volume]').value, volume: window.__wwAudio.volume(), stored: localStorage.getItem('werewolf.volume') }));
assert(persisted.value === '80' && near(persisted.volume, 0.8) && persisted.stored === '80', 'V2 刷新后保留音量', persisted);
for (const [raw, expect] of [['999', '100'], ['-20', '0'], ['abc', '100']]) {
  await page.evaluate((v) => localStorage.setItem('werewolf.volume', v), raw);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#btn-start', { timeout: 10000 });
  const got = await page.evaluate(() => ({ value: document.querySelector('#view-table [data-volume]').value, volume: window.__wwAudio.volume() }));
  assert(got.value === expect && near(got.volume, Number(expect) / 100), `异常存储值 ${raw} 回退为 ${expect}%`, got);
}
assert(pageErrors.length === 0, '页面无未捕获脚本错误', pageErrors);

Object.assign(checks, { v1init, v1set, v1game, v1live, v1mute, v1mobile, v2init, v2game, v2live, v2faceVisible, v2faceLive, v2mute, persisted });
console.log(JSON.stringify({ ok: true, checks }, null, 2));
await browser.close();
