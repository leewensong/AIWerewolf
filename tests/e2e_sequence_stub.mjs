// tests/e2e_sequence_stub.mjs — 流程顺序回归：预取后续切片时不得把未来的阶段/死亡提前渲染到界面
// 覆盖（v2/v1 均适用）：① 白天 AI 发言播放期间，HUD 阶段不得提前跳到投票/夜晚；
//   ② 玩家投票确认后，被放逐者要等投票展示结束（death 事件）才显示为出局，不得一点确认就提前死亡。
// 用法：先起 stub 服务：python server.py --port 8098 --stub --no-face --no-tts --no-asr
//   NODE_PATH=<playwright node_modules> node tests/e2e_sequence_stub.mjs --base http://127.0.0.1:8098 --web /v2/
//   可选 --web / 跑 v1；--out docs/screenshots/sequence_stub 存证截图
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
import { clickLobbyCharacter } from './e2e_lobby_helpers.mjs';

const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const BASE = arg('base', 'http://127.0.0.1:8198');
const WEB = arg('web', '/v2/');
const OUT = arg('out', '');
const IS_V2 = WEB.startsWith('/v2');
const HEADLESS = arg('headed', '0') !== '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (OUT) fs.mkdirSync(OUT, { recursive: true });

const report = { base: BASE, web: WEB, ok: false, checks: {}, samples: [], bad: [], errors: [] };

const browser = await chromium.launch({ channel: 'chrome', headless: HEADLESS, args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
page.on('pageerror', (e) => report.errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') report.errors.push(m.text()); });
await page.goto(`${BASE}${WEB}`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#btn-start:not([disabled])', { timeout: 20000 }).catch(() => {});
if (await page.locator('.char-btn[data-id="linzhixia"]').count()) {
  await clickLobbyCharacter(page, 'linzhixia');
  await sleep(150);
} else if (await page.locator('.char-card[data-id="linzhixia"]').count()) {
  await page.click('.char-card[data-id="linzhixia"]');
  await sleep(150);
}
await page.waitForSelector('#btn-start:not([disabled])', { timeout: 15000 });
await page.click('#btn-start');
await page.waitForSelector('#screen-game.active', { timeout: 15000 });

const readDom = () => page.evaluate(() => {
  const vis = (sel) => { const el = document.querySelector(sel); return !!el && !el.hidden && el.offsetParent !== null; };
  const g = document.querySelector('#screen-game');
  const dead = [...document.querySelectorAll('#seats .seat.is-dead')].map((el) => Number(el.dataset.seat)).sort((a, b) => a - b);
  const logEl = document.querySelector('#log');
  const logLines = logEl ? [...logEl.querySelectorAll('.log-line')].map((e) => e.textContent) : [];
  const conf = document.querySelector('#need-confirm');
  const v2 = !!(g && g.dataset && 'view' in g.dataset);
  const speakInput = document.querySelector('#speak-input');
  const myTurnVis = v2
    ? vis('#face-dock')
    : !!speakInput && !speakInput.hidden && speakInput.offsetParent !== null;
  const dockNeedVis = !!document.querySelector('#dock .dock-need') && vis('#dock .dock-need');
  const tagEl = document.querySelector('#stage-tag');
  const v1Tag = !!(tagEl && !tagEl.hidden && tagEl.offsetParent !== null && (tagEl.textContent || '').trim());
  return {
    view: v2 ? (g.dataset.view || '') : (v1Tag ? 'face' : 'table'),
    v2,
    phase: (document.querySelector('#phase-label') || {}).textContent || '',
    hudRound: (document.querySelector('#tc-round') || {}).textContent || (document.querySelector('#side-round') || {}).textContent || '',
    faceSub: v2 ? ((document.querySelector('#face-sub') || {}).textContent || '') : (v1Tag ? tagEl.textContent : ''),
    faceName: (document.querySelector('#face-name') || document.querySelector('#stage-name') || {}).textContent || '',
    faceCaption: v2 ? (vis('#face-caption') || vis('#stage-bubble') || vis('#bubble')) : v1Tag,
    faceText: (document.querySelector('#face-text') || document.querySelector('#stage-text') || document.querySelector('#bubble-text') || {}).textContent || '',
    dead,
    logTail: logLines.length ? logLines[logLines.length - 1].slice(0, 120) : '',
    dockNeedVis,
    myTurn: myTurnVis,
    needTitle: ((document.querySelector('#dock .need-title') || {}).textContent || '').trim(),
    confirmText: ((conf && conf.textContent) || '').trim(),
    confirmDisabled: conf ? !!conf.disabled : true,
    end: (() => { const e = document.querySelector('#overlay-end'); return !!e && !e.hidden; })(),
  };
});

const pumpNeed = async () => {
  const cand = await page.$('#dock [data-cand]:not(.checked)');
  if (cand) await cand.click();
  let conf = await page.$('#need-confirm');
  if (conf && await conf.isDisabled()) {
    for (const act of ['witch-save', 'guard-none', 'hunter-none', 'witch-none', 'abstain']) {
      const b = await page.$(`#dock [data-act="${act}"]:not([disabled])`);
      if (b) { await b.click(); await sleep(60); break; }
    }
    conf = await page.$('#need-confirm');
  }
  if (!conf || await conf.isDisabled()) { await sleep(120); return null; }
  const info = await page.evaluate(() => {
    const c = document.querySelector('#need-confirm');
    const t = document.querySelector('#dock .need-title');
    return { confirmText: ((c && c.textContent) || '').trim(), title: ((t && t.textContent) || '').trim() };
  });
  const t = Date.now();
  await conf.click();
  return { t, ...info };
};

const composeAndSend = async () => {
  if (IS_V2) {
    if (await page.locator('#face-compose').evaluate((el) => el.hidden)) { await page.click('#btn-kb'); await sleep(160); }
    await page.fill('#speak-input', '我是好人，先听大家发言。');
    await page.click('#btn-compose-send');
  } else {
    if (await page.locator('#face-compose').count() && await page.locator('#face-compose').evaluate((el) => el.hidden)) {
      if (await page.locator('#btn-kb').count()) { await page.click('#btn-kb'); await sleep(160); }
    }
    const inp = await page.$('#speak-input');
    if (inp) await page.fill('#speak-input', '我是好人，先听大家发言。');
    const send = (await page.$('#btn-compose-send')) || (await page.$('#need-confirm')) || (await page.$('#btn-send-speak'));
    if (send) await send.click();
  }
  await sleep(160);
};

let voteClicks = 0;
let voteAssertion = null;
let postVoteSeenAt = 0;
let postVoteNoDeath = false;
let phaseBad = null;
let deadGrowthBad = null;
let speechRun = null;
const voteResults = [];
let postVoteMeta = null;
const t0 = Date.now();
let nextNeedAt = 0;
let lastNeedSig = '';
let postVoteWatchUntil = 0;
let postVoteDeadBefore = null;

while (Date.now() - t0 < 110000) {
  const s = await readDom();
  const t = Date.now() - t0;
  if (report.samples.length < 2500) report.samples.push({ t, view: s.view, phase: s.phase, dead: s.dead, faceName: s.faceName, need: s.dockNeedVis || s.myTurn });

  // ① 发言正在播放时：阶段文字不得提前跳到未来的投票/遗言/游戏结束或更晚的轮次
  //    （允许保守滞后：切片内先演旁白再演发言，HUD 还停在上一切片的“夜晚结算/白天发言”不算泄密）
  const speaking = (s.view === 'face' || !s.v2) && s.faceCaption && /正在发言|PK 发言|警上发言|警长PK发言/.test(s.faceSub);
  if (speaking) {
    const key = s.faceName + '|' + s.faceText.slice(0, 20);
    if (!speechRun || speechRun.key !== key) speechRun = { key, phases: [], dead0: s.dead.join(','), t0: t };
    if (s.phase) speechRun.phases.push(s.phase);
    const dayMatch = s.logTail.match(/第(\d+)天/);
    const mPhase = s.phase.match(/第(\d+)[天夜]/);
    const ahead = /投票|遗言|猎人开枪|游戏结束/.test(s.phase)
      || (dayMatch && mPhase && Number(mPhase[1]) > Number(dayMatch[1]))
      || (dayMatch && /第\d+夜/.test(s.phase) && !/夜晚结算/.test(s.phase));
    if (ahead && !phaseBad) phaseBad = { t, face: s.faceName, sub: s.faceSub, phase: s.phase, logTail: s.logTail };
    if (speechRun.dead0 !== s.dead.join(',') && !deadGrowthBad) deadGrowthBad = { t, face: s.faceName, before: speechRun.dead0, now: s.dead.join(','), phase: s.phase };
  } else {
    speechRun = null;
  }

  // ② 投票确认后计时：新出局座位不得在投票展示结束前出现
  if (voteAssertion && !voteAssertion.seen && s.dead.some((x) => !voteAssertion.before.includes(x))) {
    voteAssertion.seen = true;
    voteAssertion.delayMs = Date.now() - voteAssertion.clickAt;
    postVoteSeenAt = Date.now();
  }
  if (postVoteWatchUntil && Date.now() > postVoteWatchUntil && postVoteDeadBefore) {
    const added = s.dead.filter((x) => !postVoteDeadBefore.includes(x));
    voteResults.push({ ...(postVoteMeta || {}), deadBefore: postVoteDeadBefore, deadAfter: s.dead, added });
    postVoteWatchUntil = 0;
  }
  // 首次投票时序观察结束后即可收尾（不必把整局跑完）
  if (voteAssertion && voteAssertion.seen && postVoteSeenAt && Date.now() - postVoteSeenAt > 700) break;
  if (voteAssertion && !voteAssertion.seen && Date.now() - voteAssertion.clickAt > 2600) {
    voteAssertion.noDeath = true;
    postVoteNoDeath = true;
    voteResults.push({ ...(postVoteMeta || {}), deadBefore: voteAssertion.before, deadAfter: s.dead, added: [], note: 'no-death-within-2.6s' });
    break;
  }

  if (s.end) { report.checks.reachedEnd = true; break; }

  // 驱动人类回合
  const now = Date.now();
  if ((s.myTurn || s.dockNeedVis) && now >= nextNeedAt) {
    if (s.myTurn) {
      await composeAndSend();
      nextNeedAt = Date.now() + 400;
    } else {
      const beforeDead = s.dead.slice();
      const r = await pumpNeed();
      if (r) {
        const isVote = /投票/.test(r.confirmText);
        const isSheriff = /警长/.test(r.title);
        if (isVote && !isSheriff) {
          voteClicks += 1;
          if (!voteAssertion) {
            voteAssertion = { clickAt: r.t, before: beforeDead, seen: false, delayMs: null };
            postVoteDeadBefore = beforeDead;
            postVoteMeta = { idx: voteClicks, clickAt: r.t - t0, title: r.title };
          }
          nextNeedAt = Date.now() + 600;
          await sleep(80);
          continue;
        }
      }
      nextNeedAt = Date.now() + 260;
    }
  }
  await sleep(55);
}

// 收尾：若最后一个 voteAssertion 还没 seen，记录等待结果（可能平票未出局）
if (voteAssertion && !voteAssertion.seen) {
  const s = await readDom();
  voteAssertion.seen = s.dead.some((x) => !voteAssertion.before.includes(x));
  if (voteAssertion.seen) voteAssertion.delayMs = Date.now() - voteAssertion.clickAt;
}

report.checks.voteClicks = voteClicks;
report.checks.voteAssertion = voteAssertion;
report.checks.voteResults = voteResults;
report.checks.phaseLeak = phaseBad;
report.checks.deadGrowthDuringSpeech = deadGrowthBad;
report.checks.errors = report.errors.slice(0, 5);

// 判定：发言期间阶段不跳到投票/夜晚/下一天；发言期间不新增出局；投票确认后 >=700ms 才出现新出局（若有）
const fail = [];
if (phaseBad) fail.push(`发言播放期间阶段提前变为「${phaseBad.phase}」（${phaseBad.face}）`);
if (deadGrowthBad) fail.push(`发言播放期间提前新增出局：${deadGrowthBad.before} → ${deadGrowthBad.now}`);
if (voteAssertion && voteAssertion.seen && voteAssertion.delayMs < 700) {
  fail.push(`投票确认后 ${voteAssertion.delayMs}ms 就提前显示被放逐者出局（应等投票展示结束）`);
}
if (voteClicks === 0 && !report.checks.reachedEnd) fail.push('未走到玩家投票回合，测试未覆盖投票时序');
if (report.errors.length) fail.push(`页面报错：${report.errors[0]}`);
report.bad = fail;
report.ok = fail.length === 0;
report.durationMs = Date.now() - t0;

if (OUT) {
  await page.screenshot({ path: path.join(OUT, IS_V2 ? 'v2-sequence.png' : 'v1-sequence.png') }).catch(() => {});
  fs.writeFileSync(path.join(OUT, IS_V2 ? 'v2-sequence.json' : 'v1-sequence.json'), JSON.stringify(report, null, 2));
}
console.log(JSON.stringify({
  ok: report.ok, web: WEB, durationMs: report.durationMs, checks: report.checks,
  bad: report.bad, samples: report.samples.length,
}, null, 2));
await browser.close();
process.exit(report.ok ? 0 : 1);
