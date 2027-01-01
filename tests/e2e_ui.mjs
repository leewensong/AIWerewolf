// tests/e2e_ui.mjs — 浏览器端到端冒烟（Playwright + 系统 Chrome）
// 用法：
//   NODE_PATH=<playwright node_modules> node tests/e2e_ui.mjs --url http://127.0.0.1:8098 --out docs/screenshots [--games 1]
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
const BASE = arg('url', 'http://127.0.0.1:8098');
const OUT = arg('out', 'docs/screenshots');
const GAMES = parseInt(arg('games', '1'), 10);
const SKIP_AFTER_MS = parseInt(arg('skip-start-after', '0'), 10) * 1000;
const HEADLESS = arg('headed', '0') !== '1';

fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const summary = {
  base: BASE,
  games: [],
  consoleErrors: [],
  pageErrors: [],
  screenshots: [],
};

const browser = await chromium.launch({ channel: 'chrome', headless: HEADLESS });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await context.newPage();

page.on('console', (msg) => {
  if (msg.type() === 'error') summary.consoleErrors.push(msg.text());
});
page.on('pageerror', (err) => {
  summary.pageErrors.push(String(err && err.stack || err));
});

async function shot(name) {
  const file = path.join(OUT, name);
  await page.screenshot({ path: file });
  summary.screenshots.push(file);
  return file;
}

async function visible(sel) {
  try {
    return await page.locator(sel).first().isVisible();
  } catch (e) {
    return false;
  }
}

async function enabled(sel) {
  try {
    return await page.locator(sel).first().isEnabled();
  } catch (e) {
    return false;
  }
}

async function clickIf(sel) {
  try {
    const loc = page.locator(sel).first();
    if (await loc.isVisible() && await loc.isEnabled()) {
      await loc.click({ timeout: 1500 });
      return true;
    }
  } catch (e) {}
  return false;
}

// 在一局中自动完成人类操作（发言 / 投票 / 狼刀 / 查验 / 女巫 / 猎人）
async function driveGame(gameIndex, { maxSteps = 2400, shotMid = true, shotEnd = true } = {}) {
  const stat = { steps: 0, speaks: 0, votes: 0, wolfKills: 0, seerChecks: 0, witchActs: 0, hunterActs: 0, skips: 0, midShot: false, finished: false, title: '', reason: '', logLines: 0, roles: [] };
  const speakTexts = [
    '我是好人，先听听大家怎么说，目前没有明确怀疑对象。',
    '我觉得前面几位的发言都有道理，但我更想听听后置位怎么解释。',
    '我的身份可以自证，请不要把票投给我，我建议先关注发言矛盾的人。',
    '综合这一轮的信息，我倾向于先出一位发言最模糊的玩家。',
  ];
  let midShotDone = !shotMid;
  const t0 = Date.now();
  for (let i = 0; i < maxSteps; i++) {
    stat.steps = i;
    if (await visible('#overlay-end')) { stat.finished = true; break; }
    if (await visible('#btn-view-table')) { /* overlay hidden already */ }

    // 1) 跳过正在播放的语音/旁白，加速 E2E（可配置 --skip-start-after 秒后再开始跳过，让前几段真实播完）
    if (Date.now() - t0 >= SKIP_AFTER_MS && await visible('[data-skip]')) {
      if (await clickIf('[data-skip]')) { stat.skips++; await sleep(30); continue; }
    }

    if (!midShotDone) {
      const lines = await page.locator('#log .log-line').count();
      if (lines >= 5) {
        await shot(`0${gameIndex}-playing.png`);
        midShotDone = true;
        stat.midShot = true;
      }
    }

    // 2) 发言
    if (await visible('#speak-input')) {
      if (!(await enabled('#need-confirm'))) {
        await page.locator('#speak-input').fill(speakTexts[stat.speaks % speakTexts.length] + `（第${stat.speaks + 1}次发言）`);
        stat.speaks++;
      }
      if (await clickIf('#need-confirm')) { await sleep(60); continue; }
    }

    // 3) 女巫
    if (await visible('[data-act="witch-none"]')) {
      const saveOk = await enabled('[data-act="witch-save"]');
      if (saveOk && stat.witchActs % 2 === 0) {
        await clickIf('[data-act="witch-save"]');
      } else if (await enabled('[data-act="witch-poison"]') && stat.witchActs % 3 === 1) {
        await clickIf('[data-act="witch-poison"]');
        const cand = await page.locator('.cand-btn:not(.checked)').first();
        if (await cand.count()) await cand.click().catch(() => {});
        if (!(await enabled('#need-confirm'))) {
          await clickIf('[data-act="witch-save"]'); // 无目标则退回不用药
        }
      } else {
        await clickIf('[data-act="witch-none"]');
      }
      if (await clickIf('#need-confirm')) { stat.witchActs++; await sleep(60); continue; }
    }

    // 4) 猎人
    if (await visible('[data-act="hunter-none"]')) {
      if (stat.hunterActs % 2 === 0) {
        const cand = await page.locator('.cand-btn').first();
        if (await cand.count()) await cand.click().catch(() => {});
        if (!(await enabled('#need-confirm'))) await clickIf('[data-act="hunter-none"]');
      } else {
        await clickIf('[data-act="hunter-none"]');
      }
      if (await clickIf('#need-confirm')) { stat.hunterActs++; await sleep(60); continue; }
    }

    // 5) 选择型 need（投票 / 狼刀 / 查验 / 猎人）
    if (await visible('#need-confirm')) {
      if (!(await enabled('#need-confirm'))) {
        if (await visible('[data-act="abstain"]')) {
          // 偶尔弃票，多数投票
          if (stat.votes % 5 === 4) { await clickIf('[data-act="abstain"]'); stat.votes++; await sleep(60); continue; }
        }
        const cands = page.locator('.cand-btn:not(.checked)');
        const n = await cands.count();
        if (n > 0) {
          const idx = stat.steps % n;
          await cands.nth(idx).click({ timeout: 1500 }).catch(() => {});
        }
      }
      if (await clickIf('#need-confirm')) {
        const title = await page.locator('.need-title').first().textContent().catch(() => '');
        if (title && /查验/.test(title)) stat.seerChecks++;
        else if (title && /狼/.test(title)) stat.wolfKills++;
        else stat.votes++;
        await sleep(60);
        continue;
      }
    }

    // 6) 推进中 → 稍等
    await sleep(90);
  }

  if (!stat.finished) stat.finished = await visible('#overlay-end');
  if (stat.finished) {
    stat.title = (await page.locator('#end-title').textContent().catch(() => '')) || '';
    stat.reason = (await page.locator('#end-reason').textContent().catch(() => '')) || '';
    stat.roles = await page.locator('#end-roles .er-role').allTextContents().catch(() => []);
    if (shotEnd) await shot(`0${gameIndex}-gameover.png`);
  }
  stat.logLines = await page.locator('#log .log-line').count();
  return stat;
}

// ------------------------------ 主流程 ------------------------------
await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#char-grid .char-card', { timeout: 15000 });
await sleep(600);

const cardCount = await page.locator('#char-grid .char-card').count();
const selected0 = await page.locator('.char-card.selected').count();
const startDisabled0 = await page.locator('#btn-start').isDisabled();
await shot('00-lobby.png');
if (cardCount !== 12) throw new Error(`期望 12 张角色卡，实际 ${cardCount}`);
if (selected0 !== 1) throw new Error(`画廊大厅默认应选中 1 位角色，实际 ${selected0}`);
if (startDisabled0) throw new Error('默认选中角色后开始按钮应可用');

// 选择角色
await page.locator('.char-card[data-id="linzhixia"]').click();
await sleep(300);
if (await page.locator('#btn-start').isDisabled()) throw new Error('选择角色后开始按钮应可用');
await shot('01-lobby-selected.png');

for (let g = 1; g <= GAMES; g++) {
  if (g > 1) {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#char-grid .char-card', { timeout: 15000 });
    await sleep(400);
    const ids = await page.locator('#char-grid .char-card').evaluateAll((els) => els.map((e) => e.dataset.id));
    await page.locator(`.char-card[data-id="${ids[(g - 1) % ids.length]}"]`).click();
    await sleep(200);
  }
  await page.locator('#btn-start').click();
  await page.waitForSelector('#screen-game.active', { timeout: 10000 });
  await page.waitForSelector('#seats .seat', { timeout: 15000 });
  const seatCount = await page.locator('#seats .seat').count();
  if (seatCount !== 9) throw new Error(`期望 9 个座位，实际 ${seatCount}`);
  if (g === 1) {
    await sleep(200);
    await shot('02-game-start.png');
  }
  const stat = await driveGame(g, { shotMid: g === 1, shotEnd: true });
  summary.games.push(stat);
  console.log(`[game ${g}]`, JSON.stringify(stat));
}

// 结果校验
const ok = summary.games.every((g) => g.finished) && summary.pageErrors.length === 0;
const report = {
  ok,
  url: BASE,
  cardCount,
  games: summary.games,
  pageErrors: summary.pageErrors,
  consoleErrors: summary.consoleErrors,
  screenshots: summary.screenshots,
};
fs.writeFileSync(path.join(OUT, 'e2e_result.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ok, games: summary.games.length, pageErrors: summary.pageErrors.length, consoleErrors: summary.consoleErrors.length }));

await browser.close();
process.exit(ok ? 0 : 1);