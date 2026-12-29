// tests/e2e_sheriff_stub.mjs — 带警长（上警）版型端到端回归（stub 服务，秒级；v1 / v2 通用）
// 用法：先起 stub 服务：python server.py --port 8098 --stub --no-face --no-tts --no-asr
//   NODE_PATH=<playwright node_modules> node tests/e2e_sheriff_stub.mjs --base http://127.0.0.1:8098 --out docs/screenshots/sheriff_stub/v1 [--web /]
//   NODE_PATH=<playwright node_modules> node tests/e2e_sheriff_stub.mjs --base http://127.0.0.1:8098 --out docs/screenshots/sheriff_stub/v2 [--web /v2/]
// 思路：用 /api/game/new（board=9p_yunvlie_jz）建模板局并 API 自动打到人类「警长竞选·上警」need（人类座位>1 且首夜存活），
//      落盘为随机 sid 的测试局：强制 1 号（AI 狼人，必坚持不退水）上警 + 人类上警 → 浏览器完成整条警长竞选链路：
//      ① 上警卡（上警竞选 / 不上警）→ ② 警上发言（输入含「我是预言家」）→ ③ 退水卡（坚持竞选）
//      → ④ 警下 AI 投票（认人类跳预言家）→ 当选警长（.seat.is-sheriff + 日志「当选警长」+ HUD 👮）
//      → ⑤ 警长决定发言顺序（警右）→ ⑥ 第 1 天警右顺序发言（校验 talk_order：从警右起、警长最后发言）
//      → ⑦ 人类白天发言 → 进入放逐投票卡（证明流程正常继续）。测试结束删除本脚本产生的全部临时存档。
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const BASE = arg('base', 'http://127.0.0.1:8098');
const OUT = arg('out', 'docs/screenshots/sheriff_stub');
const WEB = arg('web', '/');
const IS_V2 = WEB.replace(/\/+$/, '').endsWith('/v2');
const HEADLESS = arg('headed', '0') !== '1';
const BOARD = '9p_yunvlie_jz';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SESSIONS = path.join(ROOT, 'data', 'sessions');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();

const report = { base: BASE, web: WEB, ok: false, checks: {}, errors: [] };
const cleanupSids = [];
const checks = report.checks;

async function api(method, p, body) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
function sessionPath(sid) { return path.join(SESSIONS, `${sid}.json`); }
function readSession(sid) { return JSON.parse(fs.readFileSync(sessionPath(sid), 'utf8')); }

// ---------- 模板局：API 自动代打到人类「上警」need ----------
function autoAction(need) {
  const t = need.type;
  if (t === 'wolf_kill') {
    const sug = need.suggestions || {};
    const vals = Object.values(sug);
    if (vals.length) {
      const cnt = {};
      for (const v of vals) cnt[v] = (cnt[v] || 0) + 1;
      const top = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a] || Number(a) - Number(b))[0];
      return { target: Number(top) };
    }
    const mates = new Set([...(need.mates || []), need.seat]);
    const pool = (need.candidates || []).filter((c) => !mates.has(c));
    const target = need.nominee != null ? need.nominee : (pool[0] ?? need.candidates[0]);
    return { target };
  }
  if (t === 'witch') return { save: false, poison: null };
  if (t === 'seer_check') {
    const checked = new Set(need.checked || []);
    const pool = (need.candidates || []).filter((c) => !checked.has(c));
    return { target: (pool.length ? pool : need.candidates)[0] };
  }
  if (t === 'speak') return { text: '我是好人，先听听大家怎么分析，过。' };
  if (t === 'vote') return { target: need.candidates[0] };
  if (t === 'hunter_shoot') return { target: null, words: '我是猎人，这枪我先不开。' };
  if (t === 'guard') return { target: null };
  if (t === 'sheriff_signup') return { run: true };
  if (t === 'sheriff_withdraw') return { withdraw: false };
  if (t === 'sheriff_vote') return { target: need.allow_abstain ? null : need.candidates[0] };
  if (t === 'sheriff_order') return { dir: 'left' };
  if (t === 'sheriff_transfer') return { target: need.candidates?.[0] ?? null };
  throw new Error('unknown need: ' + t);
}

let template = null;
let tried = 0;
for (let attempt = 0; attempt < 40 && !template; attempt++) {
  tried += 1;
  const created = await api('POST', '/api/game/new', { avatar: 'linzhixia', board: BOARD });
  if (created.status !== 200 || !created.data.sid) {
    throw new Error('new game failed: ' + JSON.stringify(created.data).slice(0, 300));
  }
  const sid = created.data.sid;
  cleanupSids.push(sid);
  let cur = created.data;
  let guard = 0;
  while (guard++ < 300) {
    if (cur.state && cur.state.finished) break;
    const need = cur.need;
    if (need && need.type === 'sheriff_signup') {
      const hs = cur.state.human.seat;
      const alive = (cur.state.seats.find((x) => x.seat === hs) || {}).alive;
      if (hs > 1 && alive) template = { sid, state: cur.state, need };
      break;
    }
    if (!need) {
      const r = await api('POST', `/api/game/${sid}/advance`, {});
      if (r.status !== 200) throw new Error('advance failed: ' + JSON.stringify(r.data).slice(0, 300));
      cur = r.data;
    } else {
      const r = await api('POST', `/api/game/${sid}/action`, { version: cur.state.version, ...autoAction(need) });
      if (r.status !== 200) throw new Error('action failed: ' + JSON.stringify(r.data).slice(0, 300));
      cur = r.data;
    }
  }
}
if (!template) throw new Error(`尝试 ${tried} 次仍未拿到「人类座位>1 且首夜存活 → 上警 need」的模板局`);

const hs = template.state.human.seat;
const S = readSession(template.sid);
if (S.human_seat !== hs || !S.sheriff_state || !S.need || S.need.type !== 'sheriff_signup') {
  throw new Error('模板存档状态不符合预期: ' + JSON.stringify({
    hs: S.human_seat, need: S.need && S.need.type, sheriff_state: !!S.sheriff_state,
  }));
}

// ---------- 造测试局：1 号强制上警（AI 狼人，必不退水），人类上警 ----------
const sid = crypto.randomBytes(8).toString('hex');
const s = JSON.parse(JSON.stringify(S));
s.sid = sid;
const p1 = s.players.find((p) => p.seat === 1);
if (p1.role !== 'wolf') {
  const w = s.players.find((p) => p.role === 'wolf' && !p.human && p.seat !== 1);
  if (!w) throw new Error('找不到可交换身份的非人类狼人');
  const tmp = p1.role;
  p1.role = w.role;
  w.role = tmp;
}
s.sheriff_state.signup = s.sheriff_state.signup || {};
s.sheriff_state.signup['1'] = true;
fs.writeFileSync(sessionPath(sid), JSON.stringify(s), 'utf8');
cleanupSids.push(sid);

const SPEECH_SHERIFF = '我是预言家，昨晚查验出狼人，请警下的好人把警徽投给我，我会带大家归票。';
const SPEECH_DAY = '我是预言家，今天先出我查到的狼人，大家跟我投票。';

async function getState(s = sid) {
  const r = await api('GET', `/api/game/${s}/state`);
  if (r.status !== 200) throw new Error('state failed: ' + r.status);
  return r.data;
}
async function waitNeed(pred, timeoutMs = 60000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    try {
      last = await getState();
      const n = last.need;
      if (n && pred(n, last.state)) return last;
    } catch { /* ignore */ }
    await sleep(250);
  }
  throw new Error('waitNeed timeout: ' + JSON.stringify({ need: last && last.need, stage: last && last.state && last.state.stage }));
}

const browser = await chromium.launch({ channel: 'chrome', headless: HEADLESS });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') report.errors.push('console: ' + m.text()); });
  page.on('pageerror', (e) => report.errors.push('pageerror: ' + e.message));

  await page.goto(`${BASE}${WEB}#g=${sid}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => (document.querySelector('#dock .need-title')?.innerText || '').includes('上警竞选'),
    null, { timeout: 20000 },
  );

  // ① 上警卡
  checks.signup = {
    title: norm(await page.locator('#dock .need-title').first().innerText()),
    desc: norm(await page.locator('#dock .need-desc').first().innerText()),
    hint: norm(await page.locator('#dock .dock-hint').first().innerText()),
    yesBtn: norm(await page.locator('[data-act="sheriff-yes"]').first().innerText()),
    noBtn: norm(await page.locator('[data-act="sheriff-no"]').first().innerText()),
    sheriffSeatsBefore: await page.locator('.seat.is-sheriff').count(),
  };
  await page.screenshot({ path: `${OUT}/01-sheriff-signup.png` });
  await page.locator('[data-act="sheriff-yes"]').first().click();

  // ② 警上发言
  const sp = await waitNeed((n) => n.type === 'speak' && n.kind === 'sheriff' && n.seat === hs, 60000);
  if (IS_V2) {
    await page.waitForFunction(
      () => document.querySelector('#view-face')?.classList.contains('my-turn')
        && (document.querySelector('#fd-hint')?.textContent || '').includes('警长竞选'),
      null, { timeout: 30000 },
    );
  } else {
    await page.waitForFunction(
      () => {
        const d = document.querySelector('#dock .need-desc');
        const t = document.querySelector('#dock .need-title');
        return t && t.innerText.includes('警上发言') && d && d.innerText.includes('警长竞选');
      },
      null, { timeout: 30000 },
    );
  }
  checks.speech = {
    needPrompt: sp.need.prompt,
    title: IS_V2 ? '' : norm(await page.locator('#dock .need-title').first().innerText()),
    desc: IS_V2 ? '' : norm(await page.locator('#dock .need-desc').first().innerText()),
    fdHint: IS_V2 ? norm(await page.locator('#fd-hint').innerText()) : '',
    priorSheriffLogLines: (await page.locator('#log .log-line').allInnerTexts())
      .map(norm).filter((t) => t.includes('警上发言')),
  };
  // 上警玩家 UI 区分：候选座位 .seat.is-candidate + 「上警」徽标；v2 左侧头像列 .cast-item.is-candidate
  const candSet = [...(sp.state.sheriff.candidates || [])].sort((a, b) => a - b);
  let badgeVisible = false;
  let badgeText = '';
  if (IS_V2) {
    // v2 警上发言切到人脸视图，桌面座位被遮住：看左侧头像列 .cast-item 的「上」角标伪元素
    const ps = await page.locator('.cast-item.is-candidate').first().evaluate((el) => {
      const cs = getComputedStyle(el, '::after');
      return { content: cs.content || '', display: cs.display };
    }).catch(() => null);
    badgeText = ps ? ps.content.replace(/["']/g, '').trim() : '';
    badgeVisible = !!(ps && badgeText.includes('上') && ps.display !== 'none');
  } else {
    badgeVisible = await page.locator('.seat.is-candidate .seat-candidate').first().isVisible().catch(() => false);
    badgeText = norm(await page.locator('.seat.is-candidate .seat-candidate').first().innerText().catch(() => ''));
  }
  checks.candidateMark = {
    stage: sp.state.stage,
    sheriffStatus: sp.state.sheriff.status,
    stateCands: candSet,
    seatDom: (await page.locator('.seat.is-candidate').evaluateAll((els) => els.map((e) => Number(e.dataset.seat)))).sort((a, b) => a - b),
    castDom: IS_V2
      ? (await page.locator('.cast-item.is-candidate').evaluateAll((els) => els.map((e) => Number(e.dataset.seat)))).sort((a, b) => a - b)
      : null,
    badgeVisible,
    badgeText,
  };
  if (IS_V2) {
    if (!(await page.locator('#face-compose').isVisible())) { await page.click('#btn-kb'); await sleep(200); }
  }
  await page.fill('#speak-input', SPEECH_SHERIFF);
  await sleep(200);
  checks.speech.sendEnabled = IS_V2
    ? await page.locator('#btn-compose-send').isEnabled()
    : await page.locator('#need-confirm').isEnabled();
  await page.screenshot({ path: `${OUT}/02-sheriff-speech.png` });
  if (IS_V2) await page.click('#btn-compose-send');
  else await page.click('#need-confirm');

  // ③ 退水卡
  await waitNeed((n) => n.type === 'sheriff_withdraw' && n.seat === hs, 60000);
  await page.waitForSelector('[data-act="sheriff-stay"]', { state: 'visible', timeout: 30000 });
  checks.withdraw = {
    title: norm(await page.locator('#dock .need-title').first().innerText()),
    desc: norm(await page.locator('#dock .need-desc').first().innerText()),
    hint: norm(await page.locator('#dock .dock-hint').first().innerText()),
    withdrawBtn: norm(await page.locator('[data-act="sheriff-withdraw"]').first().innerText()),
    stayBtn: norm(await page.locator('[data-act="sheriff-stay"]').first().innerText()),
  };
  // 退水玩家 UI 区分：已退水座位 .seat.is-withdrawn + 「退水」徽标（灰显），与 state.sheriff.withdrawn 一致
  const wdSt = (await getState()).state;
  checks.withdrawMark = {
    stage: wdSt.stage,
    withdrawn: [...(wdSt.sheriff.withdrawn || [])].sort((a, b) => a - b),
    remaining: [...(wdSt.sheriff.remaining || [])].sort((a, b) => a - b),
    withdrawnDom: (await page.locator('.seat.is-withdrawn').evaluateAll((els) => els.map((e) => Number(e.dataset.seat)))).sort((a, b) => a - b),
    withdrawnBadgeVisible: (await page.locator('.seat.is-withdrawn .seat-withdrawn').count()) > 0
      ? await page.locator('.seat.is-withdrawn .seat-withdrawn').first().isVisible().catch(() => false) : null,
    candDom: (await page.locator('.seat.is-candidate').evaluateAll((els) => els.map((e) => Number(e.dataset.seat)))).sort((a, b) => a - b),
  };
  await page.screenshot({ path: `${OUT}/03-sheriff-withdraw.png` });
  await page.locator('[data-act="sheriff-stay"]').first().click();

  // ④ 警下 AI 投票 → 当选警长 → ⑤ 警长决定发言顺序
  const od = await waitNeed((n) => n.type === 'sheriff_order' && n.seat === hs, 60000);
  await page.waitForSelector('[data-act="sheriff-right"]', { state: 'visible', timeout: 30000 });
  await sleep(250);
  const stOrder = (await getState()).state;
  checks.elected = {
    orderTitle: norm(await page.locator('#dock .need-title').first().innerText()),
    orderDesc: norm(await page.locator('#dock .need-desc').first().innerText()),
    orderHint: norm(await page.locator('#dock .dock-hint').first().innerText()),
    leftBtn: norm(await page.locator('[data-act="sheriff-left"]').first().innerText()),
    rightBtn: norm(await page.locator('[data-act="sheriff-right"]').first().innerText()),
    stateSheriffSeat: stOrder.sheriff.seat,
    stateSheriffStatus: stOrder.sheriff.status,
    sheriffSeatDoms: await page.locator('.seat.is-sheriff').evaluateAll((els) => els.map((e) => Number(e.dataset.seat))),
    logHasElected: (await page.locator('#log .log-line').allInnerTexts()).some((t) => t.includes('当选警长')),
    hudText: norm(await page.locator(IS_V2 ? '#side-round' : '.top-board').first().innerText()),
    candDomAfterElected: await page.locator('.seat.is-candidate').count(),
    withdrawnDomAfterElected: await page.locator('.seat.is-withdrawn').count(),
  };
  await page.screenshot({ path: `${OUT}/04-sheriff-order.png` });
  await page.locator('[data-act="sheriff-right"]').first().click();

  // ⑥ 第 1 天白天发言（警右顺序 → 人类警长最后发言）
  const dayNeed = await waitNeed((n) => n.type === 'speak' && n.kind === 'speech' && n.seat === hs, 180000);
  const stDay = dayNeed.state;
  const total = stDay.seats.length;
  const alive = stDay.seats.filter((x) => x.alive).map((x) => x.seat);
  const expected = [];
  for (let k = 1; k < total; k++) {
    const seat = (((hs - 1 - k) % total) + total) % total + 1;
    if (alive.includes(seat)) expected.push(seat);
  }
  expected.push(hs);
  if (IS_V2) {
    await page.waitForFunction(
      () => document.querySelector('#view-face')?.classList.contains('my-turn'),
      null, { timeout: 30000 },
    );
  } else {
    await page.waitForFunction(
      () => (document.querySelector('#dock .need-title')?.innerText || '').includes('发言')
        && document.querySelector('#speak-input'),
      null, { timeout: 30000 },
    );
  }
  await sleep(200);
  checks.daySpeech = {
    needPrompt: dayNeed.need.prompt,
    talkOrder: stDay.talk_order,
    expectedOrder: expected,
    sheriffSeat: stDay.sheriff.seat,
    aliveSeats: alive,
    hudText: norm(await page.locator(IS_V2 ? '#side-round' : '.top-board').first().innerText()),
    title: IS_V2 ? '' : norm(await page.locator('#dock .need-title').first().innerText()),
    sheriffOrderLog: (await page.locator('#log .log-line').allInnerTexts()).map(norm).filter((t) => t.includes('发言顺序') || t.includes('警右')),
  };
  if (IS_V2) {
    if (!(await page.locator('#face-compose').isVisible())) { await page.click('#btn-kb'); await sleep(200); }
  }
  await page.fill('#speak-input', SPEECH_DAY);
  await sleep(200);
  await page.screenshot({ path: `${OUT}/05-sheriff-day-speech.png` });
  if (IS_V2) await page.click('#btn-compose-send');
  else await page.click('#need-confirm');

  // ⑦ 人类白天发言后 → 放逐投票卡（流程正常继续）
  const voteNeed = await waitNeed((n) => n.type === 'vote' && n.seat === hs, 60000);
  await sleep(300);
  checks.afterSpeak = {
    nextNeed: voteNeed.need.type,
    voteCandidates: voteNeed.need.candidates,
    title: norm(await page.locator('#dock .need-title').first().innerText()),
  };
  await page.screenshot({ path: `${OUT}/06-day-vote.png` });

  // ---------- 断言 ----------
  const fail = [];
  const c = checks;
  if (!c.signup.title.includes('上警竞选警长')) fail.push('signup title');
  if (!c.signup.desc.includes('1.5 票')) fail.push('signup desc 1.5票');
  if (!c.signup.desc.includes('移交警徽')) fail.push('signup desc 警徽');
  if (!c.signup.hint.includes('上警')) fail.push('signup hint');
  if (c.signup.yesBtn !== '上警竞选') fail.push('signup yes btn');
  if (!c.signup.noBtn.includes('不上警')) fail.push('signup no btn');
  if (c.signup.sheriffSeatsBefore !== 0) fail.push('signup: 尚未竞选却已有警长标记');

  // 上警/退水 UI 区分
  if (!c.candidateMark || !c.candidateMark.stateCands.length) fail.push('candidateMark: state 无上警候选');
  if (c.candidateMark) {
    if (JSON.stringify(c.candidateMark.seatDom) !== JSON.stringify(c.candidateMark.stateCands)) fail.push('candidateMark: 座位 .is-candidate 与 state 候选不一致');
    if (!c.candidateMark.seatDom.includes(hs)) fail.push('candidateMark: 人类上警座位未标记');
    if (!c.candidateMark.badgeVisible) fail.push('candidateMark: 上警徽标不可见');
    if (!c.candidateMark.badgeText.includes(IS_V2 ? '上' : '上警')) fail.push('candidateMark: 徽标文案不对');
    if (IS_V2) {
      const wantCast = c.candidateMark.stateCands.filter((x) => !(c.withdrawMark?.withdrawn || []).includes(x));
      const castOk = JSON.stringify(c.candidateMark.castDom) === JSON.stringify(c.candidateMark.stateCands)
        || JSON.stringify(c.candidateMark.castDom) === JSON.stringify(wantCast);
      if (!castOk) fail.push('candidateMark: v2 cast 列 .is-candidate 不一致');
    }
  }
  if (c.withdrawMark) {
    if (JSON.stringify(c.withdrawMark.withdrawnDom) !== JSON.stringify(c.withdrawMark.withdrawn)) fail.push('withdrawMark: 座位 .is-withdrawn 与 state 退水不一致');
    if (c.withdrawMark.withdrawn.length && c.withdrawMark.withdrawnBadgeVisible !== true) fail.push('withdrawMark: 「退水」徽标不可见');
    if (JSON.stringify(c.withdrawMark.candDom) !== JSON.stringify(c.withdrawMark.remaining)) fail.push('withdrawMark: 未退水候选应保留上警标记且与 remaining 一致');
    if (c.withdrawMark.withdrawn.includes(hs)) fail.push('withdrawMark: 人类坚持竞选不应退水');
  }
  if (c.elected.candDomAfterElected !== 0) fail.push('elected: 当选后应清除上警标记');
  if (c.elected.withdrawnDomAfterElected !== 0) fail.push('elected: 当选后应清除退水标记');

  if (!(c.speech.needPrompt || '').includes('警上发言')) fail.push('speech need prompt');
  if (!IS_V2) {
    if (!c.speech.title.includes('警上发言')) fail.push('speech title');
    if (!c.speech.desc.includes('警长竞选')) fail.push('speech desc');
  } else if (!c.speech.fdHint.includes('警长竞选')) fail.push('speech v2 fd-hint');
  if (!(c.speech.priorSheriffLogLines.length >= 1)) fail.push('speech: 缺少 AI 警上发言日志');
  if (!c.speech.priorSheriffLogLines.some((t) => t.includes('警上发言'))) fail.push('speech: 日志标签不是警上发言');
  if (!c.speech.sendEnabled) fail.push('speech send disabled');

  if (!c.withdraw.title.includes('退水')) fail.push('withdraw title');
  if (!c.withdraw.stayBtn.includes('坚持竞选')) fail.push('withdraw stay btn');
  if (!c.withdraw.withdrawBtn.includes('退水')) fail.push('withdraw withdraw btn');

  if (c.elected.stateSheriffSeat !== hs) fail.push('elected sheriff seat');
  if (c.elected.stateSheriffStatus !== 'elected') fail.push('elected sheriff status');
  if (JSON.stringify(c.elected.sheriffSeatDoms) !== JSON.stringify([hs])) fail.push('elected .seat.is-sheriff');
  if (!c.elected.logHasElected) fail.push('elected log 当选警长');
  if (!c.elected.hudText.includes('👮') || !c.elected.hudText.includes(`${hs}号警长`)) fail.push('elected hud 👮');
  if (!c.elected.orderTitle.includes('警左还是警右')) fail.push('order title');
  if (!c.elected.orderHint.includes(`${hs}号 警长`)) fail.push('order hint');

  if (c.daySpeech.sheriffSeat !== hs) fail.push('day speech sheriff seat');
  if (JSON.stringify(c.daySpeech.talkOrder) !== JSON.stringify(c.daySpeech.expectedOrder)) fail.push('talk_order 警右顺序');
  if (c.daySpeech.talkOrder[c.daySpeech.talkOrder.length - 1] !== hs) fail.push('talk_order 警长最后');
  if (c.daySpeech.expectedOrder[0] === hs) fail.push('talk_order 首位不应该是警长(警右)');
  if (!c.daySpeech.hudText.includes('👮') || !c.daySpeech.hudText.includes(`${hs}号警长`)) fail.push('day speech hud 👮');
  if (!IS_V2 && !c.daySpeech.title.includes('发言')) fail.push('day speech title');
  if (!c.daySpeech.sheriffOrderLog.some((t) => t.includes('警右'))) fail.push('day speech: 缺少警右发言顺序日志');

  if (c.afterSpeak.nextNeed !== 'vote') fail.push('after speak next need');
  if (report.errors.length) fail.push('page errors');

  report.fail = fail;
  report.ok = fail.length === 0;
  if (!report.ok) throw new Error('checks failed: ' + JSON.stringify({ fail, checks, errors: report.errors }).slice(0, 1800));
  console.log(JSON.stringify({ ok: true, sid, hs, checks, errors: report.errors }, null, 2));
} catch (e) {
  report.error = String(e && e.stack || e);
  fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(report, null, 2));
  console.error('E2E SHERIFF FAILED:', e);
  process.exitCode = 1;
} finally {
  await browser.close().catch(() => {});
  for (const id of cleanupSids) {
    try { fs.unlinkSync(sessionPath(id)); } catch { /* ignore */ }
  }
}
if (report.ok) fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(report, null, 2));