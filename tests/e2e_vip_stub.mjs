// tests/e2e_vip_stub.mjs — 赛后评选（本局 VIP + 本局背锅侠）UI 快速回归（stub 服务，秒级）
// 用法：先起 stub 服务：python server.py --port 8098 --stub --no-face --no-tts --no-asr
//   NODE_PATH=<playwright node_modules> node tests/e2e_vip_stub.mjs --base http://127.0.0.1:8098 --out docs/screenshots/vip_stub/v1 [--web /]
//   NODE_PATH=<playwright node_modules> node tests/e2e_vip_stub.mjs --base http://127.0.0.1:8098 --out docs/screenshots/vip_stub/v2 --web /v2/
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const BASE = arg('base', 'http://127.0.0.1:8098');
const OUT = arg('out', 'docs/screenshots/vip_stub');
const WEB = arg('web', '/');
const HEADLESS = arg('headed', '0') !== '1';
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const report = { base: BASE, web: WEB, ok: false, checks: {}, errors: [] };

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

// ---------- 1) 通过 API 用 stub AI 把一局打到结束 ----------
let d = (await api('POST', '/api/game/new', { avatar: 'linzhixia' })).data;
if (!d.sid) throw new Error('new game failed: ' + JSON.stringify(d).slice(0, 300));
const sid = d.sid;
let steps = 0;
let conflicts = 0;
while (!(d.state && d.state.finished)) {
  steps += 1;
  if (steps > 4000) throw new Error('drive too many steps');
  const st = d.state || {};
  if (d.need) {
    const act = { ...actionFor(d.need), version: st.version };
    const r = await api('POST', `/api/game/${sid}/action`, act);
    if (r.status === 409) {
      conflicts += 1;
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
report.drive = { steps, conflicts, finished: true, winner: d.state && d.state.winner && d.state.winner.text };

// 未投票前：state 里 vip.status=voting，不含票型；带 voted/total/human_voted 进度（AI 结束即后台同步投票）
const before = (await api('GET', `/api/game/${sid}/state`)).data.state.vip;
report.voting = {
  status: before && before.status,
  candidates: before && before.candidates && before.candidates.length,
  voted: before && before.voted,
  total: before && before.total,
  humanVoted: before && before.human_voted,
  hasVotes: !!(before && before.votes),
};

// ---------- 2) 浏览器打开结算页，验证投票交互与结果卡片 ----------
const browser = await chromium.launch({ channel: 'chrome', headless: HEADLESS });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await context.newPage();
page.on('console', (m) => { if (m.type() === 'error') report.errors.push('console: ' + m.text()); });
page.on('pageerror', (e) => report.errors.push('pageerror: ' + e.message));

await page.goto(`${BASE}${WEB}#g=${sid}`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#overlay-end:not([hidden])', { timeout: 30000 });
await page.waitForSelector('#end-vip:not([hidden]) .vip-card', { timeout: 15000 });

const vipCands = page.locator('#end-vip .vip-cands[data-kind="vip"] .vip-cand');
const sgCands = page.locator('#end-vip .vip-cands[data-kind="scapegoat"] .vip-cand');
await vipCands.first().waitFor({ timeout: 15000 });
const checks = report.checks;
checks.candCountVip = await vipCands.count();
checks.candCountSg = await sgCands.count();
// 选人卡底部进度：显示「已有 X 个玩家投票 / 共 N 人」
checks.progressRow = await page.locator('#end-vip .vip-progress-row').count();
checks.progressText = (await page.locator('#end-vip #vip-progress').innerText()).replace(/\s+/g, ' ').trim();
checks.disabledBefore = await page.locator('#vip-submit').isDisabled();
await vipCands.nth(0).click();
await sleep(200);
checks.disabledAfterVipOnly = await page.locator('#vip-submit').isDisabled();
// 故意把背锅侠也点成同一个人 → 应提示且禁止提交
await sgCands.nth(0).click();
await sleep(200);
checks.sameWarn = await page.locator('#end-vip .vip-warn').count();
checks.disabledSamePerson = await page.locator('#vip-submit').isDisabled();
checks.sameHint = (await page.locator('#vip-hint').innerText()).replace(/\s+/g, ' ').trim();
await page.screenshot({ path: `${OUT}/vip-vote-same.png` });
// 换成另一个背锅侠候选 → 可提交
await sgCands.nth(1).click();
await sleep(200);
checks.disabledAfterBoth = await page.locator('#vip-submit').isDisabled();
checks.pickedVip = (await page.locator('#end-vip .vip-cands[data-kind="vip"] .vip-cand.picked').innerText()).replace(/\s+/g, ' ').trim();
checks.pickedSg = (await page.locator('#end-vip .vip-cands[data-kind="scapegoat"] .vip-cand.picked').innerText()).replace(/\s+/g, ' ').trim();
checks.hintAfterBoth = (await page.locator('#vip-hint').innerText()).replace(/\s+/g, ' ').trim();
await page.screenshot({ path: `${OUT}/vip-vote.png` });

await page.locator('#vip-submit').click();
await page.waitForSelector('#end-vip .vip-card.done.scapegoat', { timeout: 60000 });
await sleep(200);

const vipCard = page.locator('#end-vip .vip-card:not(.scapegoat)');
const sgCard = page.locator('#end-vip .vip-card.scapegoat');
report.result = {
  vipTitle: (await vipCard.locator('.vip-title').innerText()).trim(),
  vipText: (await vipCard.locator('.vip-winner-line').innerText()).trim(),
  vipBars: await vipCard.locator('.vip-bar').count(),
  vipWinBars: await vipCard.locator('.vip-bar.is-win').count(),
  vipVoters: await vipCard.locator('.vip-voter').count(),
  vipMe: await vipCard.locator('.vip-voter.is-me').count(),
  vipVotersText: (await vipCard.locator('.vip-voters').innerText()).slice(0, 900),
  sgTitle: (await sgCard.locator('.vip-title').innerText()).trim(),
  sgText: (await sgCard.locator('.vip-winner-line').innerText()).trim(),
  sgBars: await sgCard.locator('.vip-bar').count(),
  sgWinBars: await sgCard.locator('.vip-bar.is-win').count(),
  sgVoters: await sgCard.locator('.vip-voter').count(),
  sgMe: await sgCard.locator('.vip-voter.is-me').count(),
  sgVotersText: (await sgCard.locator('.vip-voters').innerText()).slice(0, 900),
};
await page.screenshot({ path: `${OUT}/vip-result.png` });

// 完成后刷新恢复：结果仍在
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('#end-vip .vip-card.done.scapegoat', { timeout: 20000 });
checks.reloadKeepsBoth = await page.locator('#end-vip .vip-card.done').count();
await page.screenshot({ path: `${OUT}/vip-result-reload.png` });

// ---------- 3) state 一致性 ----------
const fin = (await api('GET', `/api/game/${sid}/state`)).data.state.vip;
report.state = {
  status: fin.status, votes: fin.votes.length,
  winners: fin.winners, scapegoatWinners: fin.scapegoat_winners,
  scapegoatText: fin.scapegoat_text, text: fin.text,
  allDistinct: fin.votes.every((v) => v.target !== v.seat && v.scapegoat !== v.seat && v.target !== v.scapegoat),
  allReasons: fin.votes.every((v) => !!v.scapegoat_reason),
  tallySum: fin.tally.reduce((a, t) => a + t.votes, 0),
  sgTallySum: fin.scapegoat_tally.reduce((a, t) => a + t.votes, 0),
  human: (fin.votes.find((v) => v.human) || {}),
};

const R = report.result;
const ok = report.voting.status === 'voting' && report.voting.candidates === 8
  && report.voting.total === 9 && report.voting.humanVoted === false && report.voting.hasVotes === false
  && typeof report.voting.voted === 'number' && report.voting.voted >= 0 && report.voting.voted <= 8
  && checks.progressRow === 1 && /已有 \d+ 个玩家投票/.test(checks.progressText) && /共 9 人/.test(checks.progressText)
  && checks.candCountVip === 8 && checks.candCountSg === 8
  && checks.disabledBefore === true
  && checks.disabledAfterVipOnly === true
  && checks.sameWarn === 1 && checks.disabledSamePerson === true
  && checks.disabledAfterBoth === false
  && report.state.status === 'done' && report.state.votes === 9
  && report.state.allDistinct && report.state.allReasons
  && report.state.tallySum === 9 && report.state.sgTallySum === 9
  && report.state.winners.length >= 1 && report.state.scapegoatWinners.length >= 1
  && report.state.text.startsWith('本局 VIP') && report.state.scapegoatText.startsWith('本局背锅侠')
  && report.state.human.scapegoat != null && report.state.human.target !== report.state.human.scapegoat
  && /VIP/.test(R.vipTitle) && /背锅侠/.test(R.sgTitle)
  && R.vipText.startsWith('本局 VIP') && R.sgText.startsWith('本局背锅侠')
  && R.vipVoters === 9 && R.vipMe === 1 && R.vipWinBars >= 1
  && R.sgVoters === 9 && R.sgMe === 1 && R.sgWinBars >= 1
  && checks.reloadKeepsBoth === 2
  && report.errors.length === 0;
report.ok = ok;
fs.writeFileSync(`${OUT}/result.json`, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
await browser.close();
process.exit(ok ? 0 : 1);