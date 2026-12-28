// tests/e2e_wolf_stub.mjs — 玩家当狼「先指刀 → AI 队友发表意见 → 分歧时预选指刀最终确认」UI 回归（stub 服务，秒级）
// 用法：先起 stub 服务：python server.py --port 8098 --stub --no-face --no-tts --no-asr
//   NODE_PATH=<playwright node_modules> node tests/e2e_wolf_stub.mjs --base http://127.0.0.1:8098 --out docs/screenshots/wolf_stub/v1 [--web /]
//   NODE_PATH=<playwright node_modules> node tests/e2e_wolf_stub.mjs --base http://127.0.0.1:8098 --out docs/screenshots/wolf_stub/v2 --web /v2/
// 思路：用 /api/game/new 生成一份真实 stub 存档作模板 → 在 data/sessions 写两份「人类是狼人」的测试局：
//       A) 第 1 夜指刀步骤（need.step=nominate）：浏览器点人指刀 → 提交 → AI 队友密聊同意 → 自动按指刀结算并落盘；
//       B) 队友有分歧的最终确认步骤（need.step=final，nominee=人类指刀）：预选人类指刀、带「你指刀」标签 → 直接确认 → 按指刀落刀。
//       测试结束删除本脚本生成的所有临时存档。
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
const OUT = arg('out', 'docs/screenshots/wolf_stub');
const WEB = arg('web', '/');
const HEADLESS = arg('headed', '0') !== '1';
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
async function waitFile(fn, timeoutMs = 15000, interval = 100) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const v = fn(); if (v) return v; } catch { /* ignore */ }
    await sleep(interval);
  }
  return null;
}

// ---------- 1) 建临时模板存档 ----------
let d = (await api('POST', '/api/game/new', { avatar: 'linzhixia' })).data;
if (!d.sid) throw new Error('new game failed: ' + JSON.stringify(d).slice(0, 300));
const templateSid = d.sid;
cleanupSids.push(templateSid);
const templateState = readSession(templateSid);

function freshNightState() {
  return {
    wolf_target: null, wolf_votes: {}, saved: false,
    wolf_nominee: null, wolf_responded: false,
    guard_target: null, guard_action: null, guard_saved: false,
    guard_witch_conflict: false,
    witch_action: null, poison_target: null, deaths: [],
  };
}

function makeForcedWolfSession(mutator) {
  const sid = crypto.randomBytes(8).toString('hex');
  const s = JSON.parse(JSON.stringify(templateState));
  s.sid = sid;
  const hs = s.human_seat;
  if (s.players[hs - 1].role !== 'wolf') {
    const w = s.players.find((p) => p.role === 'wolf' && !p.human);
    const tmp = w.role;
    w.role = s.players[hs - 1].role;
    s.players[hs - 1].role = tmp;
  }
  s.round = 1; s.phase = 'night'; s.stage = 'night_wolf';
  s.need = null; s.finished = false; s.winner = null; s.review = null; s.vip = null;
  s.nights = []; s.days = []; s.hunter_shots = [];
  s.wolf_log = []; s.log = []; s.events_log = []; s.events_seq = 0; s.version = 1;
  s.night_state = freshNightState();
  s.day_state = null; s.pending_last_words = []; s.last_words_next = null; s.hunter_shot = null; s.last_deaths = [];
  const extra = mutator ? (mutator(s) || {}) : {};
  fs.writeFileSync(sessionPath(sid), JSON.stringify(s), 'utf8');
  cleanupSids.push(sid);
  const mates = s.players.filter((p) => p.role === 'wolf' && !p.human).map((p) => p.seat).sort((a, b) => a - b);
  const targetPool = s.players.map((p) => p.seat).filter((x) => x !== hs && !mates.includes(x));
  return { sid, hs, mates, players: s.players, targetPool, ...extra };
}

// 局 A：真实从「先指刀」need 开始（前端加载后会自动 /advance 拿到 nominate need）
const gameA = makeForcedWolfSession();

// 局 B：直接构造「队友有分歧 → 最终确认」need（nominee=人类指刀，队友建议另一个目标）
let gameBInfo = null;
const gameB = makeForcedWolfSession((s) => {
  const hs = s.human_seat;
  const mates = s.players.filter((p) => p.role === 'wolf' && !p.human).map((p) => p.seat).sort((a, b) => a - b);
  const pool = s.players.map((p) => p.seat).filter((x) => x !== hs && !mates.includes(x));
  const target = pool[0];
  const alt = pool[1];
  s.need = {
    type: 'wolf_kill', step: 'final', seat: hs,
    candidates: s.players.map((p) => p.seat),
    suggestions: Object.fromEntries(mates.map((m) => [m, alt])),
    mates, nominee: target, self_kill_allowed: true,
    prompt: '队友已发表意见：确认今晚最终袭击目标（默认按你的指刀）',
  };
  s.night_state.wolf_nominee = target;
  s.night_state.wolf_responded = true;
  s.night_state.wolf_votes = Object.fromEntries(mates.map((m) => [m, alt]));
  s.wolf_log = [
    `第1夜 ${hs}号 ${s.players[hs - 1].name}（你）指刀：今晚袭击 ${target}号 ${s.players[target - 1].name}。`,
    ...mates.map((m) => `第1夜 ${m}号 ${s.players[m - 1].name}：我建议刀 ${alt} 号，先处理另一个目标。（建议刀${alt}号）`),
  ];
  gameBInfo = { hs, mates, target, alt, targetName: s.players[target - 1].name };
});

const browser = await chromium.launch({ channel: 'chrome', headless: HEADLESS });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });

  // ======================= 局 A：先指刀 → 队友密聊 → 自动结算 =======================
  const pageA = await context.newPage();
  pageA.on('console', (m) => { if (m.type() === 'error') report.errors.push('A console: ' + m.text()); });
  pageA.on('pageerror', (e) => report.errors.push('A pageerror: ' + e.message));
  const eventsA = [];
  pageA.on('response', async (res) => {
    const u = res.url();
    if (!u.includes(`/api/game/${gameA.sid}/`)) return;
    try {
      const j = await res.json();
      if (Array.isArray(j.events)) eventsA.push(...j.events);
    } catch { /* ignore */ }
  });

  await pageA.goto(`${BASE}${WEB}#g=${gameA.sid}`, { waitUntil: 'domcontentloaded' });
  await pageA.waitForFunction(
    () => (document.querySelector('#dock .need-title')?.innerText || '').includes('先指刀'),
    null, { timeout: 20000 },
  );
  const titleA = norm(await pageA.locator('#dock .need-title').innerText());
  const descA = norm(await pageA.locator('#dock .need-desc').innerText());
  const hintA = norm(await pageA.locator('#dock .dock-hint').innerText());
  const btnA = norm(await pageA.locator('#need-confirm').innerText());
  const disabledBefore = await pageA.locator('#need-confirm').isDisabled();
  const candsA = await pageA.locator('.cand-btn').evaluateAll((els) => els.map((e) => ({
    seat: Number(e.dataset.cand), text: (e.innerText || '').replace(/\s+/g, ' ').trim(),
  })));
  checks.nominate = {
    title: titleA, desc: descA, hint: hintA, btn: btnA, disabledBefore,
    candCount: candsA.length,
    mateTags: candsA.filter((c) => gameA.mates.includes(c.seat)).map((c) => c.text),
    selfTag: (candsA.find((c) => c.seat === gameA.hs) || {}).text || '',
  };
  await pageA.screenshot({ path: `${OUT}/01-wolf-nominate.png` });

  const targetA = gameA.targetPool[0];
  await pageA.locator(`.cand-btn[data-cand="${targetA}"]`).click();
  await sleep(200);
  checks.nominate.pickLabel = norm(await pageA.locator('#pick-label').innerText());
  checks.nominate.disabledAfterPick = await pageA.locator('#need-confirm').isDisabled();
  checks.nominate.pickedSeat = await pageA.locator('.cand-btn.picked').getAttribute('data-cand');
  await pageA.screenshot({ path: `${OUT}/02-wolf-nominate-picked.png` });

  await pageA.locator('#need-confirm').click();
  // 等后端产生 2 条 wolf_chat 密聊事件，并等前端把它们写入日志（狼队密聊 ...）
  const chatEvents = await (async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 20000) {
      const evs = eventsA.filter((e) => e.type === 'speech' && e.kind === 'wolf_chat');
      if (evs.length >= gameA.mates.length) return evs;
      await sleep(100);
    }
    return eventsA.filter((e) => e.type === 'speech' && e.kind === 'wolf_chat');
  })();
  checks.afterNominate = {
    chatSeats: chatEvents.map((e) => e.seat),
    chatTexts: chatEvents.map((e) => e.text),
    chatCount: chatEvents.length,
    target: targetA,
  };
  await pageA.waitForFunction(
    (n) => [...document.querySelectorAll('#log .log-line')].filter((e) => (e.innerText || '').includes('狼队密聊')).length >= n,
    gameA.mates.length, { timeout: 20000 },
  ).catch(() => {});
  checks.afterNominate.logWolfChat = await pageA.locator('#log .log-line').evaluateAll(
    (els) => els.map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter((t) => t.includes('狼队密聊')),
  );
  await pageA.screenshot({ path: `${OUT}/03-wolf-chat.png` });

  // 队友一致同意 → 自动按指刀结算并进入天亮（读服务器落盘的存档确认真实结果）
  const nightA = await waitFile(() => {
    const s = readSession(gameA.sid);
    return s.nights && s.nights.length >= 1 ? s.nights[0] : null;
  }, 20000);
  checks.afterNominate.night = nightA && {
    wolf_target: nightA.wolf_target, wolf_nominee: nightA.wolf_nominee,
    wolf_votes: (nightA.wolf_votes || []).map((v) => ({ from: Number(v.from), to: Number(v.to) })),
  };
  const logA = (await api('GET', `/api/game/${gameA.sid}/state`)).data.state?.log || [];
  checks.afterNominate.logHasDawn = logA.some((l) => l.includes('天亮了'));
  await pageA.screenshot({ path: `${OUT}/04-wolf-after-nominate.png` });
  await pageA.close();

  // ======================= 局 B：分歧最终确认卡（预选指刀目标） =======================
  const pageB = await context.newPage();
  pageB.on('console', (m) => { if (m.type() === 'error') report.errors.push('B console: ' + m.text()); });
  pageB.on('pageerror', (e) => report.errors.push('B pageerror: ' + e.message));
  await pageB.goto(`${BASE}${WEB}#g=${gameB.sid}`, { waitUntil: 'domcontentloaded' });
  await pageB.waitForFunction(
    () => (document.querySelector('#dock .need-title')?.innerText || '').includes('队友已发表意见'),
    null, { timeout: 20000 },
  );
  await sleep(250);
  const titleB = norm(await pageB.locator('#dock .need-title').innerText());
  const descB = norm(await pageB.locator('#dock .need-desc').innerText());
  const hintB = norm(await pageB.locator('#dock .dock-hint').innerText());
  const btnB = norm(await pageB.locator('#need-confirm').innerText());
  const pickLabelB = norm(await pageB.locator('#pick-label').innerText());
  const disabledB = await pageB.locator('#need-confirm').isDisabled();
  const candsB = await pageB.locator('.cand-btn').evaluateAll((els) => els.map((e) => ({
    seat: Number(e.dataset.cand), text: (e.innerText || '').replace(/\s+/g, ' ').trim(),
    picked: e.classList.contains('picked'),
  })));
  checks.final = {
    title: titleB, desc: descB, hint: hintB, btn: btnB, pickLabel: pickLabelB,
    disabled: disabledB,
    pickedSeat: (candsB.find((c) => c.picked) || {}).seat,
    nomineeCand: candsB.find((c) => c.seat === gameBInfo.target),
    altCand: candsB.find((c) => c.seat === gameBInfo.alt),
    nominee: gameBInfo.target, alt: gameBInfo.alt,
    mateSuggestions: (await api('GET', `/api/game/${gameB.sid}/state`)).data.need?.suggestions,
  };
  await pageB.screenshot({ path: `${OUT}/05-wolf-final.png` });

  // 直接确认（验证预选的人类指刀目标被提交并落刀）
  await pageB.locator('#need-confirm').click();
  const nightB = await waitFile(() => {
    const s = readSession(gameB.sid);
    return s.nights && s.nights.length >= 1 ? s.nights[0] : null;
  }, 20000);
  checks.final.night = nightB && {
    wolf_target: nightB.wolf_target, wolf_nominee: nightB.wolf_nominee,
    wolf_votes: (nightB.wolf_votes || []).map((v) => ({ from: Number(v.from), to: Number(v.to) })),
  };
  const logB = (await api('GET', `/api/game/${gameB.sid}/state`)).data.state?.log || [];
  checks.final.logHasDawn = logB.some((l) => l.includes('天亮了'));
  await pageB.screenshot({ path: `${OUT}/06-wolf-final-after.png` });
  await pageB.close();
  await context.close();

  // ---------- 断言 ----------
  const fail = [];
  if (!(checks.nominate.title.includes('先指刀'))) fail.push('nominate title');
  if (!(checks.nominate.desc.includes('队友随后发表意见'))) fail.push('nominate desc');
  if (checks.nominate.btn !== '指刀 · 提交给队友') fail.push('nominate btn');
  if (!checks.nominate.hint.includes('先指刀')) fail.push('nominate hint');
  if (!checks.nominate.disabledBefore) fail.push('nominate confirm should be disabled before pick');
  if (checks.nominate.candCount !== 9) fail.push('nominate candidate count');
  if (!checks.nominate.mateTags.every((t) => t.includes('队友'))) fail.push('nominate mate tags');
  if (!checks.nominate.selfTag.includes('你自己')) fail.push('nominate self tag');
  if (!checks.nominate.pickLabel.startsWith(`${targetA}号`)) fail.push('nominate pick label');
  if (checks.nominate.disabledAfterPick) fail.push('nominate confirm should enable after pick');
  if (Number(checks.nominate.pickedSeat) !== targetA) fail.push('nominate picked seat');
  if (checks.afterNominate.chatCount !== gameA.mates.length) fail.push('wolf_chat count');
  if (JSON.stringify(checks.afterNominate.chatSeats) !== JSON.stringify(gameA.mates)) fail.push('wolf_chat seats');
  if (!checks.afterNominate.chatTexts.every((t) => t.includes('同意') && t.includes(String(targetA)))) fail.push('wolf_chat texts');
  if (!(checks.afterNominate.logWolfChat.length >= gameA.mates.length)) fail.push('UI wolf chat log');
  if (!(checks.afterNominate.night && checks.afterNominate.night.wolf_target === targetA && checks.afterNominate.night.wolf_nominee === targetA)) fail.push('night A target');
  if (!(checks.afterNominate.night && JSON.stringify(checks.afterNominate.night.wolf_votes) === JSON.stringify(gameA.mates.map((m) => ({ from: m, to: targetA }))))) fail.push('night A votes');
  if (!checks.afterNominate.logHasDawn) fail.push('dawn A');

  if (!(checks.final.title.includes('队友已发表意见'))) fail.push('final title');
  if (!(checks.final.desc.includes(`你指刀：${gameBInfo.target}号`) && checks.final.desc.includes('队友建议：'))) fail.push('final desc');
  if (checks.final.btn !== '确认袭击') fail.push('final btn');
  if (checks.final.disabled) fail.push('final confirm should be enabled by preselected nominee');
  if (checks.final.pickedSeat !== gameBInfo.target) fail.push('final preselected nominee');
  if (!(checks.final.nomineeCand && checks.final.nomineeCand.text.includes('你指刀') && checks.final.nomineeCand.picked)) fail.push('final nominee tag/picked');
  if (!(checks.final.pickLabel.startsWith(`${gameBInfo.target}号`))) fail.push('final pick label');
  if (!(checks.final.nomineeCand && checks.final.nomineeCand.text.includes(gameBInfo.targetName))) fail.push('final nominee name');
  if (!(checks.final.altCand && checks.final.altCand.text.includes('建议'))) fail.push('final alt suggestion tag');
  if (!(checks.final.night && checks.final.night.wolf_target === gameBInfo.target && checks.final.night.wolf_nominee === gameBInfo.target)) fail.push('final night target');
  if (!(checks.final.night && checks.final.night.wolf_votes.every((v) => v.to === gameBInfo.alt))) fail.push('final night votes');
  if (!checks.final.logHasDawn) fail.push('dawn B');
  if (report.errors.length) fail.push('page errors');

  report.fail = fail;
  report.ok = fail.length === 0;
  if (!report.ok) throw new Error('checks failed: ' + JSON.stringify({ fail, checks, errors: report.errors }).slice(0, 1800));
  console.log(JSON.stringify({ ok: true, sidA: gameA.sid, sidB: gameB.sid, checks, errors: report.errors }, null, 2));
} catch (e) {
  report.error = String(e && e.stack || e);
  fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(report, null, 2));
  console.error('E2E WOLF FAILED:', e);
  process.exitCode = 1;
} finally {
  await browser.close().catch(() => {});
  // 清理本脚本产生的临时测试局（模板 + 两局；保留用户真实存档）
  for (const sid of cleanupSids) {
    try { fs.unlinkSync(sessionPath(sid)); } catch { /* ignore */ }
  }
}
if (report.ok) fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(report, null, 2));
