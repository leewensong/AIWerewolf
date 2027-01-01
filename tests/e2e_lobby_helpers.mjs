// tests/e2e_lobby_helpers.mjs — V2 极简大厅交互辅助：默认折叠的选择区需先点开对应 Tab / 高级设置
// 对不含 .lp-tab 的旧版大厅（V1）安全无操作，便于同一脚本兼容 v1/v2。
export async function openLobbyTab(page, name) {
  await page.evaluate((t) => {
    const pane = document.querySelector(`.lp-pane[data-lp-pane="${t}"]`);
    const tab = document.querySelector(`.lp-tab[data-lp-tab="${t}"]`);
    if (pane && pane.hidden && tab) tab.click();
  }, name);
  await page.waitForTimeout(120);
}

export async function openLobbyAdvanced(page) {
  await page.evaluate(() => {
    const d = document.querySelector('#lp-advanced');
    if (d && !d.open) d.querySelector('summary')?.click();
  });
  await page.waitForTimeout(120);
}

export async function clickLobbyCharacter(page, id) {
  await openLobbyTab(page, 'character');
  await page.click(`.char-btn[data-id="${id}"]`);
}

export async function clickLobbyBoard(page, id) {
  await openLobbyTab(page, 'board');
  await page.click(`.board-card[data-board="${id}"]`);
}
