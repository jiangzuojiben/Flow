import assert from "node:assert/strict";
import { checkMixedTabInput } from "./desktop-tab-input.mjs";

if (import.meta.main) await checkMixedTabInput();

const switcher = page => page.getByRole("listbox", { name: "最近访问的标签页" });

// Use Electron's guest input path, including the keyup owned by the webview.
export async function checkPreviewTabSwitch(app, page, viewId) {
  const send = (keyCode, type = "keyDown") => app.evaluate(({ webContents }, { viewId, input }) => {
    webContents.fromId(viewId).sendInputEvent(input);
  }, { viewId, input: { type, keyCode, modifiers: keyCode === "Control" && type === "keyUp" ? [] : ["control"] } });
  const list = switcher(page);
  const address = page.getByRole("textbox", { name: "网址" });
  await send("Control");
  await send("Tab");
  await send("Tab", "keyUp");
  await list.waitFor();
  await send("Escape");
  await send("Escape", "keyUp");
  await list.waitFor({ state: "hidden" });
  await send("Control", "keyUp");
  await address.waitFor();
  await send("Control");
  await send("Tab");
  await send("Tab", "keyUp");
  await list.waitFor();
  await send("Control", "keyUp");
  await page.getByRole("textbox", { name: "聊天输入框" }).waitFor();
  await page.getByRole("tab", { name: "页面二 · 隔离预览" }).click();
  await address.waitFor();
}

export async function checkTabNavigation(page, shot, resize) {
  console.log("Checking pinned tabs, workspace colors and held Ctrl+Tab");
  const notes = page.locator(".project").filter({ hasText: "项目笔记" }).locator(".wt-top");
  const main = page.locator(".wt-top").filter({ hasText: "main" });
  const tab = name => page.getByRole("tab", { name, exact: true });
  const current = name => page.getByRole("tab", { name, exact: true, selected: true }).waitFor();
  const action = name => page.getByRole("menuitem", { name, exact: true });
  const color = name => page.getByRole("menuitemradio", { name });
  const list = switcher(page);
  const chosen = name => list.getByRole("option", { name, selected: true }).waitFor();
  const keys = page.keyboard;
  await notes.click();
  const tabs = page.getByRole("tab");
  await tabs.first().waitFor();
  assert.equal(await tabs.count(), 1);
  await keys.press("Control+Tab");
  assert.equal(await list.count(), 0);
  for (const title of ["需求", "开发", "评审", "发布"]) {
    if (title !== "需求") {
      await page.getByRole("button", { name: "新标签页", exact: true }).click();
      await action("新建聊天").click();
    }
    await page.getByRole("tab", { selected: true }).dblclick();
    const dialog = page.getByRole("dialog", { name: "重命名标签页" });
    await dialog.getByRole("textbox").fill(title);
    await keys.press("Control+Tab");
    assert.equal(await list.count(), 0);
    await dialog.getByRole("button", { name: "保存" }).click();
    await current(title);
  }
  await tab("开发").click({ button: "right" });
  await action("置顶标签页").click();
  assert.equal(await tabs.first().getAttribute("aria-label"), "开发");
  await page.getByRole("button", { name: "窗格操作" }).click();
  await shot("tab-colors");
  await color("绿色").click();
  for (const title of ["评审", "开发", "发布", "需求"]) await tab(title).click();
  const visitOrder = ["需求", "发布", "开发", "评审"];
  const labels = () => list.getByRole("option").evaluateAll(rows => rows.map(row => row.getAttribute("aria-label")));
  await keys.down("Control");
  await keys.press("Tab");
  await chosen("发布");
  assert.deepEqual(await labels(), visitOrder);
  await keys.press("Tab");
  await chosen("开发");
  await current("需求");
  await shot("recent-tabs");
  await keys.press("Escape");
  await list.waitFor({ state: "hidden" });
  await keys.up("Control");
  await current("需求");
  await keys.down("Control");
  await keys.press("Shift+Tab");
  await chosen("评审");
  assert.deepEqual(await labels(), visitOrder);
  await keys.press("Tab");
  await chosen("需求");
  await keys.press("Tab");
  await keys.press("Tab");
  await chosen("开发");
  await keys.up("Control");
  await current("开发");
  await list.waitFor({ state: "hidden" });
  await keys.press("Control+Tab");
  await current("需求");
  await main.click();
  assert.equal(await tab("开发").count(), 0);
  assert.equal(await page.locator(".tab[data-pinned], .tab[data-color]").count(), 0);
  // The address field must not steal focus from an inactive tab's context menu.
  await keys.press("Control+Shift+b");
  await current("浏览器");
  await tabs.first().click();
  await tab("浏览器").click({ button: "right" });
  await page.getByRole("textbox", { name: "网址" }).waitFor();
  await color("蓝色").click();
  assert.equal(await tab("浏览器").getAttribute("data-color"), "blue");
  await keys.press("Control+Shift+b");
  await keys.down("Control");
  await keys.press("Tab");
  await chosen("浏览器 · 标签 2");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await list.waitFor({ state: "hidden" });
  await keys.up("Control");
  assert.equal(await tabs.last().getAttribute("aria-selected"), "true");
  await keys.press("Control+w");
  await keys.press("Control+w");
  assert.equal(await tabs.count(), 1);
  await notes.click();
  await current("需求");
  await page.reload();
  await current("需求");
  assert.equal(await tabs.first().getAttribute("aria-label"), "开发");
  assert.equal(await tabs.first().getAttribute("data-color"), "green");
  assert.equal(await tabs.first().getAttribute("data-pinned"), "true");
  // Repaint the hidden test window after reload and check the compact layout.
  await resize(810, 560);
  await keys.down("Control");
  await keys.press("Tab");
  await chosen("开发");
  assert.deepEqual(await labels(), ["需求", "开发", "发布", "评审"]);
  assert.ok(await list.evaluate(node => node.scrollWidth <= node.clientWidth));
  await keys.up("Control");
  await current("开发");
  await keys.press("Control+Shift+d");
  const right = page.locator(".pane").nth(1);
  const strip = right.getByRole("tablist");
  await strip.waitFor();
  assert.ok(await strip.evaluate(el => el.clientWidth >= 60), "Right pane needs a visible tab beside the window controls");
  await keys.press("Control+w");
  await right.waitFor({ state: "detached" });
  await current("开发");
  await resize(1460, 920);
  await keys.press("Control+w");
  const confirmClose = page.getByRole("dialog", { name: "关闭已置顶标签页？" });
  await confirmClose.waitFor();
  await confirmClose.getByRole("button", { name: "关闭标签页" }).click();
  await confirmClose.waitFor({ state: "hidden" });
  await current("需求");
  await keys.press("Control+Shift+t");
  await current("开发");
  await tab("开发").click({ button: "right" });
  assert.equal(await color("绿色").getAttribute("aria-checked"), "true");
  await color("清除标签颜色").click();
  await tab("开发").click({ button: "right" });
  await action("取消置顶标签页").click();
  assert.equal(await page.locator(".tab[data-pinned], .tab[data-color]").count(), 0);
}
