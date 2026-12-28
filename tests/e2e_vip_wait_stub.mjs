// tests/e2e_vip_wait_stub.mjs — 赛后评选「AI 同时后台投票 + 已有 X 个玩家投票 + 提交后等待卡片自动揭晓」UI 回归
// 思路：stub 局秒级打完 → 用真实 API 提交人类票拿到真实的 done 状态 → 浏览器里用 page.route 拦截
//       GET /api/game/{sid}/state 与 POST /api/game/{sid}/vip-vote，模拟「AI 还没投完」的中间态：
//       选人卡进度 5 → 提交后等待卡片显示 6（human_voted=true）→ 轮询 7 → 8 → done 自动切两张结果卡。
// 用法：先起 stub 服务：python server.py --port 8098 --stub --no-face --no-tts --no-asr
//   NODE_PATH=<playwright node_modules> node tests/e2e_vip_wait_stub.mjs --base http://127.0.0.1:8098 --out docs/screenshots/vip_wait_stub/v1 [--web /]
//   NODE_PATH=<playwright node_modules> node tests/e2e_vip_wait_stub.mjs --base http://127.0.0.1:8098 --out docs/screenshots/vip_wait_stub/v2 --web /v2/
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const BASE = arg('base', 'http://127.0.0.1:8098');
const OUT = arg('out', 'docs/screenshots/vip_wait_stub');
const WEB = arg('web', '/');
const HEADLESS = arg('headed', '0') !== '1';
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const report = { base: BASE, web: WEB, ok: false, checks: {}, errors: [] };
const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();

async function api(method, p, body) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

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

// ---------- 1) 用 stub AI 把一局打到结束 ----------
let d = (await api('POST', '/api/game/new', { avatar: 'linzhixia' })).data;
if (!d.sid) throw new Error('new game failed: ' + JSON.stringify(d).slice(0, 300));
const sid = d.sid;
let steps = 0;
while (!(d.state && d.state.finished)) {
  steps += 1;
  if (steps > 4000) throw new Error('drive too many steps');
  const st = d.state || {};
  if (d.need) {
    const act = { ...actionFor(d.need), version: st.version };
    const r = await api('POST', `/api/game/${sid}/action`, act);
    if (r.status === 409) {
      const st2 = (await api('GET', `/api/game/${sid}/state`)).data;
      d = { state: st2.state, need: st2.need };
      await sleep(20);
      continue;
    }
    if (r.status !== 200) throw new Error('action failed: ' + JSON.stringify(r).slice(0, 300));
    d = r.data;
  } else {
    const r = await api('POST', `/api/game/${sid}/advance`, {});
    if (r.status !== 200) throw new Error('advance failed: ' + JSON.stringify(r).slice(0, 300));
    d = r.data;
  }
  if (steps % 50 === 0) await sleep(5);
}
report.sid = sid;
report.drive = { steps, finished: true };

// ---------- 2) 真实 API：拿结束后的 voting 状态，再提交人类票拿到真实的 done 状态 ----------
const s0 = (await api('GET', `/api/game/${sid}/state`)).data;
const realVip = s0.state.vip;
if (!realVip || realVip.status !== 'voting') throw new Error('expected voting after finish: ' + JSON.stringify(realVip).slice(0, 200));
const vipPick = realVip.candidates[0].seat;
const sgPick = realVip.candidates[1].seat;
let doneResp = (await api('POST', `/api/game/${sid}/vip-vote`, { target: vipPick, scapegoat: sgPick })).data;
for (let i = 0; i < 100 && !(doneResp.state && doneResp.state.vip && doneResp.state.vip.status === 'done'); i++) {
  await sleep(50);
  doneResp = (await api('GET', `/api/game/${sid}/state`)).data;
}
const doneState = doneResp.state;
if (!doneState || doneState.vip.status !== 'done') throw new Error('real vip-vote never reached done');
report.real = { vipPick, sgPick, votes: doneState.vip.votes.length, status: doneState.vip.status };

// 注意：done 视图不带 candidates，voting 视图才带（见 engine/game.py _vip_view）→ 用 realVip.candidates 拼中间态
const syntheticVoting = (voted, humanVoted) => ({
  ...doneState,
  vip: {
    status: 'voting',
    candidates: realVip.candidates,
    voted,
    total: realVip.total,
    human_voted: humanVoted,
  },
});

// ---------- 3) 浏览器：拦截 state / vip-vote，走一遍「选人卡 5 → 提交后等待卡 6 → 轮询 7 → 8 → done」 ----------
const browser = await chromium.launch({ channel: 'chrome', headless: HEADLESS });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await context.newPage();
page.on('console', (m) => { if (m.type() === 'error') report.errors.push('console: ' + m.text()); });
page.on('pageerror', (e) => report.errors.push('pageerror: ' + e.message));

let phase = 'select';       // select → wait → done
let selectPolls = 0;
let waitPolls = 0;
const waitSeq = [
  { voted: 7, humanVoted: true },
  { voted: 8, humanVoted: true },
  { done: true },
];

await page.route(`**/api/game/${sid}/state`, async (route) => {
  if (route.request().method() !== 'GET') return route.continue();
  if (phase === 'select') {
    selectPolls += 1;
    // 选人卡阶段：AI 后台已投 5 人、人类未投 → 只更新进度文字，不重绘卡片（保留玩家已选）
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sid, state: syntheticVoting(5, false) }) });
  }
  if (phase === 'wait') {
    const step = waitSeq[Math.min(waitPolls, waitSeq.length - 1)];
    waitPolls += 1;
    if (step.done) {
      phase = 'done';
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sid, state: doneState }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sid, state: syntheticVoting(step.voted, step.humanVoted) }) });
  }
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sid, state: doneState }) });
});

await page.route(`**/api/game/${sid}/vip-vote`, async (route) => {
  if (route.request().method() !== 'POST') return route.continue();
  const body = route.request().postDataJSON();
  report.checks.posted = body;
  phase = 'wait';
  // 模拟非阻塞后端：人类票先记录（voting / human_voted=true / voted=6），AI 还在后台投
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sid, state: syntheticVoting(6, true) }) });
});

const checks = report.checks;
await page.goto(`${BASE}${WEB}#g=${sid}`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#overlay-end:not([hidden])', { timeout: 30000 });
await page.waitForSelector('#end-vip .vip-card', { timeout: 15000 });
await page.waitForSelector('#end-vip .vip-progress-row', { timeout: 15000 });
checks.selectProgress = norm(await page.locator('#end-vip #vip-progress').innerText());
await page.screenshot({ path: `${OUT}/vip-select-progress.png` });

const vipCands = page.locator('#end-vip .vip-cands[data-kind="vip"] .vip-cand');
const sgCands = page.locator('#end-vip .vip-cands[data-kind="scapegoat"] .vip-cand');
await vipCands.nth(0).click();
// 等一次 progress 轮询（约 0.9s 后，每 1.1s 一次）：卡片不能被整卡重绘，已选 VIP 必须保留
await sleep(1500);
checks.selectPolls = selectPolls;
checks.selectionKeptAfterPoll = await page.locator('#end-vip .vip-cands[data-kind="vip"] .vip-cand.picked').count();
checks.selectProgressAfterPoll = norm(await page.locator('#end-vip #vip-progress').innerText());
await sgCands.nth(1).click();
await sleep(150);
checks.disabledAfterBoth = await page.locator('#vip-submit').isDisabled();
// 监听 #end-vip 的进度文字变化（提交后 select 阶段残留的轮询定时器可能在 400ms 前就触发，6 可能只闪一下）
await page.evaluate(() => {
  window.__vipProgressLog = [];
  const record = () => {
    const el = document.querySelector('#end-vip #vip-progress');
    if (!el) return;
    const text = el.innerText.replace(/\s+/g, ' ').trim();
    const waiting = !!document.querySelector('#end-vip #vip-waiting');
    const log = window.__vipProgressLog;
    const last = log[log.length - 1];
    if (!last || last.text !== text || last.waiting !== waiting) log.push({ text, waiting });
  };
  const mo = new MutationObserver(record);
  mo.observe(document.querySelector('#end-vip'), { childList: true, subtree: true, characterData: true });
});
await page.locator('#vip-submit').click();

// 提交后立刻进入等待卡片（human_voted=true）：显示「你已投出两票，正在等待其他玩家投票……」
await page.waitForSelector('#end-vip .vip-card.vip-waiting#vip-waiting', { timeout: 5000 });
checks.waitingCard = await page.locator('#end-vip #vip-waiting').count();
checks.waitingLoadingText = norm(await page.locator('#end-vip #vip-waiting .vip-loading').innerText());
checks.waitingProgressSnapshot = norm(await page.locator('#end-vip #vip-progress').innerText());
await page.screenshot({ path: `${OUT}/vip-waiting.png` });

// 轮询 1：voted=7（等待卡片不重绘成选人卡，进度自动刷新）
await page.waitForFunction(() => {
  const el = document.querySelector('#end-vip #vip-progress');
  return el && /已有\s*7\s*个玩家投票/.test(el.innerText);
}, null, { timeout: 8000 });
checks.progress7 = norm(await page.locator('#end-vip #vip-progress').innerText());
checks.waitingStillThereAt7 = await page.locator('#end-vip #vip-waiting').count();
await page.screenshot({ path: `${OUT}/vip-waiting-7.png` });

// 轮询 2：voted=8
await page.waitForFunction(() => {
  const el = document.querySelector('#end-vip #vip-progress');
  return el && /已有\s*8\s*个玩家投票/.test(el.innerText);
}, null, { timeout: 8000 });
checks.progress8 = norm(await page.locator('#end-vip #vip-progress').innerText());
checks.waitingStillThereAt8 = await page.locator('#end-vip #vip-waiting').count();
await page.screenshot({ path: `${OUT}/vip-waiting-8.png` });

// 轮询 3：done → 自动切到两张结果卡片
await page.waitForSelector('#end-vip .vip-card.done.scapegoat', { timeout: 8000 });
await sleep(150);
checks.resultCards = await page.locator('#end-vip .vip-card.done').count();
checks.waitingGoneAfterDone = await page.locator('#end-vip #vip-waiting').count();
checks.progressGoneAfterDone = await page.locator('#end-vip #vip-progress').count();
const vipCard = page.locator('#end-vip .vip-card:not(.scapegoat)');
const sgCard = page.locator('#end-vip .vip-card.scapegoat');
report.result = {
  vipTitle: norm(await vipCard.locator('.vip-title').innerText()),
  vipText: norm(await vipCard.locator('.vip-winner-line').innerText()),
  vipVoters: await vipCard.locator('.vip-voter').count(),
  sgTitle: norm(await sgCard.locator('.vip-title').innerText()),
  sgText: norm(await sgCard.locator('.vip-winner-line').innerText()),
  sgVoters: await sgCard.locator('.vip-voter').count(),
  expectVipText: doneState.vip.text,
  expectSgText: doneState.vip.scapegoat_text,
};
await page.screenshot({ path: `${OUT}/vip-result.png` });
report.polls = { selectPolls, waitPolls };
report.progressLog = await page.evaluate(() => window.__vipProgressLog || []);
checks.logWaiting6 = report.progressLog.some((x) => x.waiting && x.text === '已有 6 个玩家投票 / 共 9 人');
checks.logWaiting7 = report.progressLog.some((x) => x.waiting && x.text === '已有 7 个玩家投票 / 共 9 人');
checks.logWaiting8 = report.progressLog.some((x) => x.waiting && x.text === '已有 8 个玩家投票 / 共 9 人');

const R = report.result;
const ok = checks.selectProgress === '已有 5 个玩家投票 / 共 9 人'
  && checks.selectPolls >= 2
  && checks.selectionKeptAfterPoll === 1
  && checks.selectProgressAfterPoll === '已有 5 个玩家投票 / 共 9 人'
  && checks.posted && checks.posted.target === vipPick && checks.posted.scapegoat === sgPick
  && checks.disabledAfterBoth === false
  && checks.waitingCard === 1
  && /等待其他玩家投票/.test(checks.waitingLoadingText)
  && checks.logWaiting6 && checks.logWaiting7 && checks.logWaiting8
  && checks.progress7 === '已有 7 个玩家投票 / 共 9 人' && checks.waitingStillThereAt7 === 1
  && checks.progress8 === '已有 8 个玩家投票 / 共 9 人' && checks.waitingStillThereAt8 === 1
  && checks.resultCards === 2 && checks.waitingGoneAfterDone === 0 && checks.progressGoneAfterDone === 0
  && /VIP/.test(R.vipTitle) && /背锅侠/.test(R.sgTitle)
  && R.vipText === R.expectVipText && R.sgText === R.expectSgText
  && R.vipVoters === 9 && R.sgVoters === 9
  && report.errors.length === 0;
report.ok = ok;
fs.writeFileSync(`${OUT}/result.json`, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
await browser.close();
process.exit(ok ? 0 : 1);