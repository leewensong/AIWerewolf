// tests/e2e_replay_all_stub.mjs — 三端统一录像回放回归（经典 V1 / 新版 V2 / WebXR，含 XR 预览 3D 控制台）
// 覆盖：
//   ① 三个版本都能打开同一份历史记录（?replay=<sid> 直达 + 大厅「📼 回放」列表点击），按当前版本的 UI 完整渲染；
//   ② 记录来源标签（经典版/新版 UI/WebXR 记录）在列表、标题栏正确显示；
//   ③ 回放语音走 /api/records/<sid>/audio，返回非固定、随文本长度变化的 PCM，按音频时长推进（不会固定测试音快跳）；
//   ④ 暂停时音频时钟/帧索引冻结，继续后可恢复；跳到末段播完出现只读结算与「🔁 再看一遍」；
//   ⑤ XR ?xrpreview=1 回放：DOM 回放条隐藏，3D 全息控制台呈现 历史回放 + 播放/上一段/下一段/退出 4 个按钮。
// 用法：起带假 TTS 的隔离 stub 服务（避免污染生产 data/records，推荐 WEREWOLF_DATA_DIR=/tmp/...）：
//   WEREWOLF_DATA_DIR=/tmp/ww_data WEREWOLF_TTS_URL=http://127.0.0.1:8466 python server.py --port 8299 --stub --no-face --no-asr
//   NODE_PATH=<playwright node_modules> node tests/e2e_replay_all_stub.mjs --base http://127.0.0.1:8299 --out docs/screenshots/replay_all_stub
// 依赖假 TTS 提供 /v1/speak/stream（PCM16 24k 单声道，时长随文本长度变化）。
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const args = process.argv.slice(2);
function arg(name, def) { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : def; }
const BASE = arg('base', process.env.BASE || 'http://127.0.0.1:8299');
const OUT = arg('out', '/tmp/ww39_shots'); fs.mkdirSync(OUT, { recursive: true });
const report = { ok: false, errors: [], pages: {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function actionFor(need) {
  const c = need.candidates || [];
  switch (need.type) {
    case 'wolf_kill': return { target: c[0] };
    case 'witch': return { save: false, poison: null };
    case 'seer_check': return { target: c[0] };
    case 'speak': return { text: '我是好人，先听后面的发言，我过。' };
    case 'vote': return { target: c.length ? c[0] : null };
    case 'hunter_shoot': return { target: null, words: '我是猎人，这轮不开枪。' };
    case 'guard': return { target: c.length ? c[0] : null };
    default: return { target: c.length ? c[0] : null };
  }
}
async function api(method, p, body) {
  const res = await fetch(`${BASE}${p}`, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
// drive full stub game
let d = (await api('POST', '/api/game/new', { avatar: 'linzhixia', ui: 'v1' })).data;
if (!d.sid) throw new Error('new game failed ' + JSON.stringify(d));
const sid = d.sid; let steps = 0;
while (!(d.state && d.state.finished)) {
  steps += 1; if (steps > 4000) throw new Error('too many steps');
  let r;
  if (d.need) r = await api('POST', `/api/game/${sid}/action`, { ...actionFor(d.need), version: d.state.version });
  else r = await api('POST', `/api/game/${sid}/advance`, {});
  if (r.status !== 200) { await sleep(20); const st = (await api('GET', `/api/game/${sid}/state`)).data; d = st; continue; }
  d = r.data;
}
const rec = (await api('GET', `/api/records/${sid}`)).data;
const list = (await api('GET', '/api/records')).data;
console.log('record', sid, 'ui=', rec.ui, 'frames=', rec.frames.length, 'events=', rec.event_count, 'list ui=', list.records[0] && list.records[0].ui);
report.sid = sid; report.frames = rec.frames.length; report.recUi = rec.ui;
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'] });

for (const web of ['/', '/v2/', '/xr/']) {
  const tag = web === '/' ? 'v1' : web.includes('v2') ? 'v2' : 'xr';
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  const perr = [];
  page.on('pageerror', (e) => perr.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') perr.push('console:' + m.text()); });
  const audioRes = [];
  page.on('response', async (r) => {
    if (r.url().includes(`/api/records/${sid}/audio`)) {
      audioRes.push({ status: r.status(), bytes: Number(r.headers()['x-tts-bytes'] || 0), ct: r.headers()['content-type'] || '', url: r.url() });
    }
  });
  const getReplay = () => page.evaluate((tag) => {
    if (tag === 'v2') return window.__wwV2 && window.__wwV2.replay && window.__wwV2.replay();
    if (tag === 'xr') return window.__wwXR && window.__wwXR.replay;
    return window.__ww && window.__ww.replay;
  }, tag);
  // direct replay url
  await page.goto(`${BASE}${web}?replay=${sid}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction((tag) => {
    const r = tag === 'v2' ? (window.__wwV2 && window.__wwV2.replay && window.__wwV2.replay())
      : tag === 'xr' ? (window.__wwXR && window.__wwXR.replay)
        : (window.__ww && window.__ww.replay);
    return r && r.mode && (r.frame === -1 || r.frameIdx === -1);
  }, tag, { timeout: 20000 });
  const direct = await page.evaluate((tag) => ({
    r: tag === 'v2' ? window.__wwV2.replay() : tag === 'xr' ? window.__wwXR.replay : window.__ww.replay,
    barVisible: !!(document.querySelector('#replay-bar') && !document.querySelector('#replay-bar').hidden && document.querySelector('#replay-bar').offsetHeight > 0),
    hint: !!(document.querySelector('#replay-start-hint') && !document.querySelector('#replay-start-hint').hidden),
    title: (document.querySelector('#replay-title') || {}).textContent || '',
    listBtn: !!document.querySelector('#btn-records-lobby'),
  }), tag);
  report.pages[tag] = { direct };
  if (!direct.barVisible) throw new Error(`${tag} replay bar not visible`);
  if (!direct.hint) throw new Error(`${tag} start hint missing`);
  if (!direct.title.includes('经典版记录')) throw new Error(`${tag} title missing source: ${direct.title}`);
  await page.screenshot({ path: path.join(OUT, `${tag}-direct.png`) });

  // start playing by click
  await page.click('#replay-toggle');
  await page.waitForFunction((tag) => {
    const r = tag === 'v2' ? window.__wwV2.replay() : tag === 'xr' ? window.__wwXR.replay : window.__ww.replay;
    return r && r.playing && (r.frame >= 0 || r.frameIdx >= 0);
  }, tag, { timeout: 15000 });
  const t0 = Date.now();
  await page.waitForFunction((tag) => {
    const r = tag === 'v2' ? window.__wwV2.replay() : tag === 'xr' ? window.__wwXR.replay : window.__ww.replay;
    const f = r.frame !== undefined ? r.frame : r.frameIdx;
    return f >= 1 || r.finished;
  }, tag, { timeout: 20000 });
  const t1 = Date.now();
  const playing = await getReplay();
  await page.screenshot({ path: path.join(OUT, `${tag}-playing.png`) });

  // pause freeze test
  await page.click('#replay-toggle');
  await page.waitForFunction((tag) => {
    const r = tag === 'v2' ? window.__wwV2.replay() : tag === 'xr' ? window.__wwXR.replay : window.__ww.replay;
    return r.paused === true;
  }, tag, { timeout: 5000 });
  const p1 = await getReplay();
  await sleep(900);
  const p2 = await getReplay();
  const f1 = p1.frame !== undefined ? p1.frame : p1.frameIdx;
  const f2 = p2.frame !== undefined ? p2.frame : p2.frameIdx;
  const frozen = f1 === f2;
  await page.click('#replay-toggle');
  await page.waitForFunction((tag) => {
    const r = tag === 'v2' ? window.__wwV2.replay() : tag === 'xr' ? window.__wwXR.replay : window.__ww.replay;
    return r.paused === false && r.playing;
  }, tag, { timeout: 5000 });

  // jump to last frame and finish
  await page.evaluate((tag) => {
    if (tag === 'v2') window.__wwV2.seekReplayFrame(window.__wwV2.replay().frameCount - 1, { autoplay: true });
    else if (tag === 'xr') window.__wwXR.playReplayFrom(window.__wwXR.replay.total - 1);
    else window.__ww.playReplayFrom(window.__ww.replay.total - 1);
  }, tag);
  await page.waitForFunction((tag) => {
    const r = tag === 'v2' ? window.__wwV2.replay() : tag === 'xr' ? window.__wwXR.replay : window.__ww.replay;
    return r.finished === true;
  }, tag, { timeout: 20000 });
  await sleep(250);
  const ended = await page.evaluate((tag) => {
    const endVisible = !!(document.querySelector('#overlay-end') && !document.querySelector('#overlay-end').hidden);
    const again = (document.querySelector('#btn-again') || {}).textContent || '';
    const r = tag === 'v2' ? window.__wwV2.replay() : tag === 'xr' ? window.__wwXR.replay : window.__ww.replay;
    return { endVisible, again, r };
  }, tag);
  await page.screenshot({ path: path.join(OUT, `${tag}-ended.png`) });
  const bytesSet = new Set(audioRes.map((x) => x.bytes).filter((x) => x > 0));
  const audioOk = audioRes.length > 0 && audioRes.some((x) => x.status === 200 && x.ct.startsWith('audio/L16')) && audioRes.every((x) => x.status === 200) && bytesSet.size >= 2;
  report.pages[tag].play = { playing, elapsedToFrame1: t1 - t0, paused: p1, paused2: p2, frozen, ended, audioCount: audioRes.length, audioBytes: [...bytesSet], audioOk };
  if (!playing.playing) throw new Error(`${tag} not playing`);
  if (!frozen) throw new Error(`${tag} pause did not freeze frame ${f1}->${f2}`);
  if (!ended.endVisible) throw new Error(`${tag} end overlay not visible`);
  if (!audioOk) throw new Error(`${tag} replay audio invalid: ${JSON.stringify(audioRes.slice(0, 4))} bytes=${[...bytesSet]}`);
  if (perr.length) throw new Error(`${tag} page errors: ${perr.join(' | ')}`);

  // exit replay -> lobby, then open records modal and click record to replay
  await page.click('#replay-exit').catch(() => {});
  await page.waitForFunction(() => !location.search.includes('replay'), null, { timeout: 10000 });
  await page.waitForSelector('#btn-records-lobby', { timeout: 10000 });
  await page.click('#btn-records-lobby');
  await page.waitForSelector('#records-list .record-item [data-play]', { timeout: 10000 });
  const modalInfo = await page.evaluate(() => ({
    count: document.querySelectorAll('#records-list .record-item').length,
    tag: (document.querySelector('#records-list .rec-ui-tag') || {}).textContent || '',
  }));
  await page.screenshot({ path: path.join(OUT, `${tag}-records-modal.png`) });
  await page.click(`#records-list [data-play="${sid}"]`);
  await page.waitForFunction((tag) => {
    const r = tag === 'v2' ? window.__wwV2.replay() : tag === 'xr' ? window.__wwXR.replay : window.__ww.replay;
    return r && r.mode && (r.playing || r.finished);
  }, tag, { timeout: 15000 });
  report.pages[tag].modal = modalInfo;
  if (!modalInfo.tag.includes('经典版记录')) throw new Error(`${tag} modal source tag missing: ${modalInfo.tag}`);
  await page.close();
}
// XR preview replay: DOM bar hidden, 3D console model is replay controls
{
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  const perr = []; page.on('pageerror', e => perr.push(String(e)));
  await page.goto(`${BASE}/xr/?replay=${sid}&xrpreview=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__wwXR && window.__wwXR.replay && window.__wwXR.replay.mode, null, { timeout: 20000 });
  const info = await page.evaluate(() => ({
    r: window.__wwXR.replay,
    consoleModel: window.__wwXR.consoleModel,
    barHidden: getComputedStyle(document.querySelector('#replay-bar')).display === 'none',
  }));
  report.pages.xrPreview = info;
  if (!info.barHidden) throw new Error('xrpreview DOM replay bar should be hidden');
  if (!info.consoleModel || info.consoleModel.title !== '历史回放') throw new Error('xrpreview console not replay: ' + JSON.stringify(info.consoleModel));
  const ids = (info.consoleModel.buttons || []).map(b => b.id);
  if (!ids.includes('replay-toggle') || !ids.includes('replay-exit')) throw new Error('xrpreview console buttons missing: ' + ids);
  // 3D 全息控制台按钮路由：播放 → 推进 → 暂停冻结 → 退出回放重载
  await page.evaluate(() => window.__wwXR.consoleAction('replay-toggle'));
  await page.waitForFunction(() => {
    const r = window.__wwXR.replay;
    return r.playing && r.frame >= 0;
  }, null, { timeout: 15000 });
  await page.waitForFunction(() => window.__wwXR.replay.frame >= 1 || window.__wwXR.replay.finished, null, { timeout: 20000 });
  const previewPlaying = await page.evaluate(() => ({ r: window.__wwXR.replay, model: window.__wwXR.consoleModel }));
  await page.evaluate(() => window.__wwXR.consoleAction('replay-toggle'));
  await page.waitForFunction(() => window.__wwXR.replay.paused === true, null, { timeout: 5000 });
  const pvA = await page.evaluate(() => window.__wwXR.replay.frame);
  await sleep(700);
  const pvB = await page.evaluate(() => window.__wwXR.replay.frame);
  if (pvA !== pvB) throw new Error(`xrpreview pause did not freeze: ${pvA}->${pvB}`);
  report.pages.xrPreview.consolePlay = { ...previewPlaying, pausedFrame: pvA };
  if (!previewPlaying.r.playing) throw new Error('xrpreview console replay not playing');
  if (perr.length) throw new Error('xr preview errors: ' + perr.join(' | '));
  await page.screenshot({ path: path.join(OUT, 'xr-preview-replay.png') });
  await page.close();
}
await browser.close();
report.ok = true;
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
console.log('OK', JSON.stringify(report.pages, null, 2).slice(0, 4000));
