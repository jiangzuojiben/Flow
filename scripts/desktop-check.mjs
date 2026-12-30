import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkPreviewTabSwitch, checkTabNavigation } from "./desktop-tabs-check.mjs";
import { checkMixedTabInput } from "./desktop-tab-input.mjs";
import { checkContentSearch } from "./content-search-check.mjs";
import { withDesktopHarness } from "./desktop-check-harness.mjs";
import { runChatExperienceSuite } from "./chat-experience-check.mjs";

async function verifyShellGeometry(ctx, { captureScreenshots = true } = {}) {
  const { page, resize, shot, snapshot } = ctx;
  await page.waitForFunction(() => document.fonts.status === "loaded" && [...document.images].every(img => img.complete));
  if (captureScreenshots) await shot("workspace");
  const geometry = await page.locator(".workspace").evaluate(root => {
    const result = {};
    for (const selector of [".left", ".rail", ".tab-bar", ".tab", ".empty-icon", ".composer", ".status-bar"]) {
      const el = root.querySelector(selector);
      const { x, y, width, height } = el.getBoundingClientRect();
      result[selector] = [x, y, width, height, getComputedStyle(el).backgroundColor];
    }
    return result;
  });
  assert.equal(geometry[".left"][2], 344);
  assert.equal(geometry[".rail"][2], 40);
  assert.equal(geometry[".tab-bar"][3], 36);
  assert.equal(geometry[".status-bar"][3], 24);
  assert.equal(geometry[".composer"][2], 736);
  assert.equal(geometry[".tab-bar"][4], "rgb(21, 21, 21)");
  await resize(2560, 1392);
  const composerBox = await page.locator(".composer").boundingBox();
  assert.ok(Math.abs(composerBox.x - 1622 / 1.5) < 1);
  assert.ok(Math.abs(composerBox.y - 1846 / 1.5) < 1);
  assert.ok(Math.abs(composerBox.height - 143 / 1.5) < 1);
  const iconBox = await page.locator(".empty-icon").boundingBox();
  const emptyBox = await page.locator(".chat-empty").boundingBox();
  const tabBarBox = await page.locator(".tab-bar").boundingBox();
  assert.ok(Math.abs(iconBox.x - 2138 / 1.5) < 1, `Expected centered empty-icon x, got ${iconBox.x}`);
  // Empty-state icon sits cleanly inside .chat-empty (below tab bar, above ticket bar / composer).
  assert.ok(emptyBox.y >= tabBarBox.y + tabBarBox.height - 1, `chat-empty overlapped tab-bar: ${emptyBox.y}`);
  assert.ok(emptyBox.y + emptyBox.height <= composerBox.y + 1, `chat-empty overlapped composer`);
  assert.ok(iconBox.y >= emptyBox.y && iconBox.y + iconBox.height <= emptyBox.y + emptyBox.height,
    `empty-icon outside chat-empty bounds: icon.y=${iconBox.y}, empty=${JSON.stringify(emptyBox)}`);
  const emptyMidY = emptyBox.y + emptyBox.height / 2;
  const iconCenterY = iconBox.y + iconBox.height / 2;
  assert.ok(Math.abs(iconCenterY - emptyMidY) < 60,
    `empty-icon drifted off vertical center: iconCenterY=${iconCenterY}, emptyMidY=${emptyMidY}`);
  if (captureScreenshots) await shot("wide");
  await resize(810, 560);
  if (captureScreenshots) await shot("compact");
  await resize(1460, 920);
  assert.equal(snapshot().agentSessions.length, 0);
}

async function runSmokeSuite() {
  await withDesktopHarness({}, async ctx => {
    await ctx.importProjectViaPath();
    await verifyShellGeometry(ctx, { captureScreenshots: false });
  });
}

async function runCoreSuite() {
  await withDesktopHarness({}, async ctx => {
    const {
      app, page, server, project, previewUrl, output, git, until, shot, resize,
      button, item, press, composer, dialog, tabs, search, snapshot, count,
      mockOrcaProjects, importProjectViaPath,
    } = ctx;

    await shot("welcome");
    if (process.argv.includes("--check-orca")) {
      // This optional live check asks only for the local picker metadata and
      // reports counts, never names, paths, or any private Orca state.
      const live = await page.evaluate(async () => {
        const projects = await window.flowDesktop.listOrcaProjects();
        return {
          count: projects.length,
          available: projects.filter(row => row.available).length,
          valid: projects.every(row => Object.keys(row).sort().join() === "available,name,path"),
        };
      });
      assert.ok(live.valid);
      console.log("Checked live local Orca picker", live);
    }

    console.log("Checking opt-in project selection");
    await mockOrcaProjects();
    const check = name => dialog.getByRole("checkbox", { name, exact: true });
    await button("从 Orca 添加项目").click();
    await check("Flow").waitFor();
    assert.ok(!await check("Flow").isChecked() && await check("离线目录").isDisabled());
    assert.ok(await button("添加所选项目", dialog).isDisabled());
    await check("项目笔记").check();
    await button("取消", dialog).click();
    assert.equal(snapshot().projects.length, 0);
    await importProjectViaPath();
    await verifyShellGeometry(ctx, { captureScreenshots: true });
    await button("添加项目或工作区").click();
    await item("从 Orca 添加项目").click();
    await check("Flow").waitFor();
    assert.ok(await check("Flow").isDisabled());
    await button("全选", dialog).click();
    assert.ok(await check("项目笔记").isChecked() && !await check("Flow").isChecked());
    await shot("project-picker");
    await press("Escape");
    await dialog.waitFor({ state: "hidden" });

    console.log("Checking isolated browser guest, page navigation and find");
    await press("Control+Shift+b");
    const address = page.getByRole("textbox", { name: "网址" });
    await address.fill(previewUrl);
    await press("Enter");
    await page.getByRole("tab", { name: "页面一 · 隔离预览" }).waitFor({ timeout: 12000 });
    await press("Control+l");
    await address.fill(previewUrl + "/two");
    await press("Enter");
    await page.getByRole("tab", { name: "页面二 · 隔离预览" }).waitFor();
    await button("网页后退").click();
    await page.getByRole("tab", { name: "页面一 · 隔离预览" }).waitFor();
    await button("网页前进").click();
    await page.getByRole("tab", { name: "页面二 · 隔离预览" }).waitFor();
    await press("Control+f");
    await page.getByLabel("网页内查找").fill("本地预览");
    await page.locator(".browser-find small").filter({ hasText: "1/1" }).waitFor();
    await shot("browser");
    await press("Escape");
    await tabs.first().click();
    await composer.waitFor();
    await tabs.last().click();
    assert.equal(await address.inputValue(), previewUrl + "/two");

    console.log("Checking page element selection without triggering the underlying page");
    const viewId = await page.locator("webview").evaluate(view => view.getWebContentsId());
    await checkPreviewTabSwitch(app, page, viewId);
    const pickElement = async selector => {
      await button("选择页面元素").click();
      const cover = page.locator(".element-picker");
      await cover.waitFor();
      const point = await app.evaluate(async ({ webContents }, { viewId, selector }) =>
        webContents.fromId(viewId).executeJavaScript(`(() => {
          const b = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
          return {x: (b.left + b.width / 2) / innerWidth, y: (b.top + b.height / 2) / innerHeight};
        })()`), { viewId, selector });
      const area = await cover.boundingBox();
      const position = { x: area.width * point.x, y: area.height * point.y };
      await cover.hover({ position });
      await page.locator(".element-box").waitFor();
      await cover.click({ position });
      await page.locator(".element-info").waitFor();
      return page.locator(".element-info").innerText();
    };
    assert.doesNotMatch(await pickElement("input"), /never-include-this|value=/);
    await press("Escape");
    await page.locator(".element-picker").waitFor({ state: "hidden" });
    const picked = await pickElement("h1");
    assert.match(picked, /#heading.*<h1 id="heading">Flow 本地预览<\/h1>.*font-size:/s);
    assert.doesNotMatch(picked, /not-for-chat|onclick|Unexpected click/);
    await page.getByRole("tab", { name: "页面二 · 隔离预览" }).waitFor();
    await page.getByLabel("元素修改说明").fill("让标题与正文左对齐。");
    await shot("design");
    await button("带入新聊天").click();
    await composer.waitFor();
    assert.equal(await composer.inputValue(), "让标题与正文左对齐。");
    await page.getByTitle("移除附件 页面元素 · h1").waitFor();
    assert.equal(snapshot().agentSessions.length, 0);
    await press("Control+w");
    await address.waitFor();
    await address.fill("file:///not-allowed");
    await press("Enter");
    await page.getByRole("alert").filter({ hasText: "HTTP" }).waitFor();
    await press("Control+w");
    await count(tabs, 1);
    await press("Control+b");
    await page.locator(".sidebar").waitFor({ state: "hidden" });
    await press("Control+b");
    await page.locator(".sidebar").waitFor();
    await button("切换分支 · main").click();
    await item("feature/navigation").click();
    await button("切换分支", dialog).click();
    await button("切换分支 · feature/navigation").waitFor();
    assert.equal(git("branch", "--show-current").toString().trim(), "feature/navigation");
    await button("切换分支 · feature/navigation").click();
    await item("main").click();
    await button("切换分支", dialog).click();
    await button("切换分支 · main").waitFor();
    assert.equal(git("branch", "--show-current").toString().trim(), "main");
    await button("模型和推理强度").click();
    await shot("models");
    await button("Mock").click();
    await press("Escape");
    await page.getByText("开始与 Flow Mock 聊天").waitFor();
    await composer.click();
    await page.keyboard.type("/plan");
    await page.getByRole("option").filter({ hasText: "/plan" }).waitFor();
    await press("Enter");
    await button("权限 · 只读规划").waitFor();
    assert.equal(await composer.inputValue(), "");
    await composer.focus();
    await page.keyboard.type("@ind");
    await page.getByRole("option").filter({ hasText: "src/index.ts" }).waitFor();
    await press("Tab");
    assert.equal(await composer.inputValue(), "@src/index.ts ");
    await press("Shift+Enter");
    await page.keyboard.insertText("检查这段代码");
    await page.getByLabel("选择附件").setInputFiles([join(project, "README.md"), join(output, "workspace.png")]);
    await page.getByTitle("移除附件 workspace.png").waitFor();
    await page.getByTitle("移除附件 README.md").waitFor();
    await composer.focus();
    await press("Enter");
    await page.locator(".from-agent .message-body").waitFor();
    await button("发送").waitFor();
    await count(tabs, 1);
    const session = snapshot().agentSessions[0];
    assert.equal(session.policy, "plan_readonly");
    assert.equal(session.providerId, "mock");
    const userBody = await page.locator(".from-user .message-body").innerText();
    assert.match(userBody, /README\.md/s);
    assert.match(userBody, /检查这段代码/s);
    assert.match(server.sessions.listMessages(session.id)[0]?.content ?? "", /检查这段代码.*# Flow/s);
    await page.locator(".message-images img").click();
    await dialog.locator(".image-preview").waitFor();
    await press("Escape");
    await shot("chat");
    await press("Control+f");
    await page.getByPlaceholder("在聊天中查找").fill("检查这段代码");
    await page.locator(".from-user.found").waitFor();
    await composer.focus();
    await press("Control+f");
    assert.ok(await page.getByPlaceholder("在聊天中查找").evaluate(field =>
      document.activeElement === field && field.selectionEnd - field.selectionStart === field.value.length));
    await press("Escape");
    assert.ok(await composer.evaluate(field => document.activeElement === field));
    await tabs.first().dblclick();
    await dialog.getByRole("textbox").fill("代码检查");
    await button("保存", dialog).click();
    await page.getByRole("tab", { name: "代码检查" }).waitFor();

    console.log("Checking split panes, draft isolation and tab history");
    await press("Control+Shift+d");
    await count(composer, 2);
    await composer.last().fill("仅保留在右侧窗格");
    await composer.first().fill("保留在左侧窗格");
    await shot("split");
    await composer.last().click();
    await press("Control+Shift+Enter");
    await count(page.locator(".pane:visible"), 1);
    await press("Control+BracketLeft");
    assert.equal(await page.locator(".pane:visible .composer textarea").inputValue(), "保留在左侧窗格");
    await press("Control+BracketRight");
    await button("还原窗格 (Ctrl+Shift+Enter)").click();
    await count(page.locator(".pane:visible"), 2);
    await press("Control+w");
    await count(composer, 1);
    assert.equal(await composer.inputValue(), "保留在左侧窗格");
    await press("Control+Shift+t");
    await count(tabs, 2);
    assert.equal(await composer.inputValue(), "仅保留在右侧窗格");
    await press("Control+Tab");
    await until(async () => await composer.inputValue() === "保留在左侧窗格", "Lost first draft");
    await press("Alt+2");
    await press("Control+w");
    await count(tabs, 1);
    assert.equal(snapshot().agentSessions.length, 1);

    console.log("Checking queued follow-ups, edit, reorder, stop and resume");
    // Hold one local turn until Stop to exercise the busy composer without a
    // timing dependency on a real provider or a deliberately long timeout.
    const mock = server.sessions.adapters.get("mock");
    const runTurn = mock.runTurn;
    let held = false;
    mock.runTurn = (_req, _emit, signal) => new Promise((_resolve, reject) => {
      signal.throwIfAborted();
      signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      held = true;
    });
    try {
      await composer.fill("先阅读项目结构");
      await press("Enter");
      await button("停止 (Esc)").waitFor();
      // The busy UI precedes the asynchronous Git checkpoint. Keep the
      // override installed until this particular turn reaches its adapter.
      await until(() => held, "The mock did not receive the turn to hold");
    } finally {
      mock.runTurn = runTurn;
    }
    await composer.fill("接着检查配置");
    await button("加入待发队列").click();
    const queued = page.locator(".queued-row");
    await count(queued, 1);
    await composer.fill("最后整理测试建议");
    await press("Enter");
    await count(queued, 2);
    await button("上移待发消息", queued.last()).click();
    await queued.first().filter({ hasText: "最后整理测试建议" }).waitFor();
    await shot("queue");
    await button("停止 (Esc)").click();
    await button("继续发送").waitFor();
    await button("移除待发消息", queued.last()).click();
    await count(queued, 1);
    await button("编辑待发消息").click();
    await dialog.getByLabel("待发消息内容").fill("只整理测试建议");
    await button("保存", dialog).click();
    await queued.filter({ hasText: "只整理测试建议" }).waitFor();
    await button("继续发送").click();
    await count(queued, 0);
    await page.locator(".from-agent").filter({ hasText: "只整理测试建议" }).waitFor();
    await until(() => snapshot().agentSessions[0].status === "idle", "Follow-up didn't finish");
    await count(page.locator(".from-user").filter({ hasText: "只整理测试建议" }), 1);
    await count(page.locator(".from-user").filter({ hasText: "接着检查配置" }), 0);

    console.log("Checking chat reading position, focus and linked source files");
    await composer.fill("[查看代码](src/index.ts:1) [忽略](../outside.ts)\n" +
      Array.from({ length: 52 }, (_, i) => "段落 " + i).join("\n"));
    await button("发送").click();
    const link = button("查看代码");
    await link.waitFor();
    await page.locator(".live-turn").waitFor({ state: "hidden" });
    await count(button("忽略"), 0);
    assert.ok(await composer.evaluate(field => document.activeElement === field));
    await link.click();
    await page.locator(".cm-activeLine").filter({ hasText: "greeting" }).waitFor();
    await press("Control+w");
    await composer.waitFor();
    const timeline = page.locator(".timeline");
    await timeline.evaluate(node => { node.scrollTop = 159; });
    await button("回到底部").waitFor();
    await press("Control+p");
    await search.fill("index.ts");
    await page.getByRole("option").filter({ hasText: "index.ts" }).first().click();
    await page.locator(".cm-content").waitFor();
    await press("Control+w");
    await button("回到底部").waitFor();
    assert.ok(Math.abs(await timeline.evaluate(node => node.scrollTop) - 159) < 2);
    await button("回到底部").click();
    await button("回到底部").waitFor({ state: "hidden" });
    await composer.fill("保留在左侧窗格");

    console.log("Checking PTY, session round-trip and scrollback");
    await press("Control+Shift+j");
    const pty = page.locator(".xterm-helper-textarea");
    await pty.waitFor({ state: "attached" });
    const terminalId = snapshot().agentSessions[0].activeTerminalId;
    const history = () => server.ptys.getScrollback(terminalId) || "";
    await until(() => history().includes("mock-cli>"), "Mock CLI didn't launch");
    await pty.focus();
    await page.keyboard.type("HELLO_FLOW");
    await press("Enter");
    await until(() => history().includes("Mock CLI Reply"), "Mock CLI input failed");
    await shot("terminal");
    await press("Control+k");
    await search.fill("检查这段代码");
    await dialog.getByRole("option").filter({ hasText: "@src/index.ts" }).last().click();
    await dialog.locator(".message.found").waitFor();
    await button("关闭", dialog).click();
    assert.equal(snapshot().agentSessions[0].activeTerminalId, terminalId);
    await pty.focus();
    await press("Control+Shift+j");
    await composer.waitFor();
    await page.locator(".from-agent").filter({ hasText: "HELLO_FLOW" }).waitFor();
    assert.equal(snapshot().agentSessions[0].id, session.id);
    assert.equal(await composer.inputValue(), "保留在左侧窗格");
    await press("Control+t");
    await pty.waitFor({ state: "attached" });
    await press("Alt+Shift+d");
    await count(pty, 2);
    await count(page.locator(".vertical .pane"), 2);
    await press("Control+w");
    await button("关闭终端", dialog).click();
    await count(pty, 1);
    await press("Control+w");
    await button("关闭终端", dialog).click();
    await composer.waitFor();
    await count(tabs, 1);

    console.log("Checking persistent floating terminal");
    await press("Control+Alt+a");
    const floating = page.getByRole("complementary", { name: "浮动终端" });
    await floating.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await count(tabs, 1);
    const shell = snapshot().terminals.find(t => !t.linkedAgentSessionId && t.status === "running");
    assert.ok(shell);
    await floating.locator(".xterm-helper-textarea").focus();
    await page.keyboard.type("echo FLOW_FLOATING_CHECK");
    await press("Enter");
    await until(() => (server.ptys.getScrollback(shell.id) || "").includes("FLOW_FLOATING_CHECK"), "Floating shell did not run");
    await shot("floating");
    await press("Control+Alt+a");
    await floating.waitFor({ state: "hidden" });
    await button("浮动终端 (Ctrl+Alt+A)").click();
    await button("最大化浮动终端", floating).click();
    await button("还原浮动终端", floating).click();
    await button("移入工作区标签", floating).click();
    await count(tabs, 2);
    await pty.waitFor({ state: "attached" });
    assert.ok(snapshot().terminals.find(t => t.id === shell.id && t.status === "running"));
    await press("Control+w");
    await button("关闭终端", dialog).click();
    await composer.waitFor();
    await count(tabs, 1);
  });
  // Exercise the same chat scenarios in the existing Windows core CI slice.
  await runChatExperienceSuite("failure");
}

async function runEditorGitSuite() {
  await withDesktopHarness({}, async ctx => {
    const {
      page, server, project, reviewPath, git, shot, button, item, press,
      composer, dialog, tabs, search, snapshot, count, importProjectViaPath,
      setExpectedConflict,
    } = ctx;

    await importProjectViaPath();

    console.log("Checking quick-open, file save, full-text search and diff");
    await press("Control+p");
    await search.fill("index.ts");
    await page.getByRole("option").filter({ hasText: "index.ts" }).first().click();
    const editor = page.locator(".cm-content");
    await editor.waitFor();
    await editor.click();
    await press("Control+End");
    await page.keyboard.insertText("export const newValue = 12;");
    await page.locator(".modified").waitFor();
    await press("Control+s");
    await page.locator(".modified").waitFor({ state: "hidden" });
    assert.match(readFileSync(join(project, "src", "index.ts"), "utf8"), /newValue = 12/);
    await press("Control+Shift+f");
    await page.getByPlaceholder("搜索文件内容").fill("newValue");
    await page.locator(".match-row").first().click();
    await count(tabs, 2);
    await checkContentSearch(page, shot);
    await press("Control+Shift+g");
    await page.locator(".added").filter({ hasText: "newValue" }).first().waitFor();
    await page.getByTitle("src/index.ts", { exact: true }).and(page.locator(".change-list button")).click();
    await shot("editor");
    await press("Control+l");
    await editor.click();
    await page.keyboard.insertText("unsaved");
    await press("Alt+1");
    await composer.waitFor();
    await press("Alt+2");
    await editor.waitFor();
    await editor.focus();
    await press("Control+z");
    await page.locator(".modified").waitFor({ state: "hidden" });
    await press("Control+Shift+z");
    await page.locator(".modified").waitFor();
    await press("Control+w");
    await button("取消", dialog).click();
    await page.locator(".modified").waitFor();
    await press("Control+w");
    await button("放弃更改", dialog).click();
    await composer.waitFor();
    assert.doesNotMatch(readFileSync(join(project, "src", "index.ts"), "utf8"), /unsaved/);

    console.log("Checking Markdown, editor shortcuts and review notes");
    await press("Control+Shift+m");
    const fileName = dialog.getByPlaceholder("工作笔记.md");
    await fileName.fill("README");
    setExpectedConflict(true);
    await button("创建文件", dialog).click();
    await dialog.getByText(/同名文件已存在/).waitFor();
    setExpectedConflict(false);
    await fileName.fill("工作笔记");
    await button("创建文件", dialog).click();
    await editor.waitFor();
    await editor.focus();
    await page.keyboard.insertText("# 设计记录\n\n- [x] 支持中文文件名\n- [ ] 补充文档\n\n[打开源码](./src/index.ts#L2)\n");
    await press("Alt+z");
    await page.locator(".cm-lineWrapping").waitFor();
    await press("Control+Shift+v");
    await page.locator(".markdown-preview h1").filter({ hasText: "设计记录" }).waitFor();
    await shot("markdown");
    await press("Control+s");
    await page.locator(".modified").waitFor({ state: "hidden" });
    assert.match(readFileSync(join(project, "工作笔记.md"), "utf8"), /补充文档/);
    await button("打开源码").click();
    await page.locator(".cm-activeLine").filter({ hasText: "newValue" }).waitFor();
    await press("Control+w");
    await page.locator(".editor-header").filter({ hasText: "工作笔记.md" }).waitFor();
    await press("Control+w");
    await composer.waitFor();
    await press("Control+Shift+o");
    await search.fill("笔记");
    await page.getByRole("option").filter({ hasText: "工作笔记.md" }).waitFor();
    await press("Enter");
    await editor.waitFor();
    await editor.focus();
    await press("Control+Home");
    await press("Shift+End");
    await press("Control+Shift+a");
    await dialog.locator(".review-code").filter({ hasText: "设计记录" }).waitFor();
    await dialog.getByPlaceholder("说明需要修改或确认的内容…").fill("使标题更具体");
    await button("添加意见", dialog).click();
    await page.locator(".review-list").filter({ hasText: "使标题更具体" }).waitFor();
    await shot("review");
    await button("带入新聊天").click();
    await composer.waitFor();
    assert.match(await composer.inputValue(), /工作笔记.md:1\n使标题更具体/);
    await page.getByTitle("移除附件 工作笔记.md:1").waitFor();
    assert.equal(snapshot().agentSessions.length, 0);
    await button("移除评审意见", page.locator(".review-list")).click();
    await button("移除意见", dialog).click();
    await page.locator(".review-list").waitFor({ state: "hidden" });
    await press("Control+l");
    await press("Control+w");
    await editor.waitFor();
    await press("Control+w");
    await count(tabs, 1);

    console.log("Checking file changes from tool results");
    const at = snapshot().worktrees.find(w => w.branch === "main");
    await server.executeCommand({
      type: "session.create", worktreeId: at.id, providerId: "mock", policy: "worktree_write", title: "本地文件检查",
    });
    const mockChat = page.getByRole("tab", { name: "本地文件检查" });
    await mockChat.click();
    await page.locator(".context-provider").filter({ hasText: "Mock" }).waitFor();
    await composer.fill("[MOCK_EDIT:src/example.ts] 创建示例");
    await press("Enter");
    await page.locator(".activity-detail summary").filter({ hasText: "写入文件" }).click();
    await button("查看变更 · src/example.ts").click();
    await page.locator('.change-list button[aria-pressed="true"]').filter({ hasText: "src/example.ts" }).waitFor();
    await page.locator(".added").filter({ hasText: "mockUpdatedAt" }).waitFor();
    await shot("tool-change");
    await page.locator(".tool-file").getByText("src/example.ts", { exact: true }).click();
    await editor.filter({ hasText: "mockUpdatedAt" }).waitFor();

    console.log("Checking before/after review comments and return to the original chat");
    await mockChat.click();
    await composer.fill("先检查队列。");
    const edited = [
      "type Job = { id: string; title: string };", "",
      "export function nextJob(jobs: Job[]) {",
      "  if (!jobs.length) return null;", "  return jobs[0];", "}", "",
      "export function canRun(working: boolean, paused: boolean) {", "  return !working && !paused;", "}", "",
    ].join("\n");
    writeFileSync(reviewPath, edited);
    await button("刷新源代码管理").click();
    const reviewFile = page.locator(".change-list button").filter({ hasText: "src/queue.ts" });
    await reviewFile.click();
    await button("对照与评审").click();
    await button("并排对照").click();
    await button("评审修改前第 4 行").click();
    await dialog.locator(".review-code").filter({ hasText: "const index = jobs.length - 1;" }).waitFor();
    const note = dialog.getByPlaceholder("说明需要修改或确认的内容…");
    await note.fill("保留原来的按时间倒序执行吗？");
    await button("添加意见", dialog).click();
    await page.locator(".patch-comment").click();
    await note.fill("确认改为按加入顺序执行。");
    await button("保存意见", dialog).click();
    await button("评审修改后第 8 行").hover();
    await page.mouse.down();
    await button("评审修改后第 9 行").hover();
    await page.mouse.up();
    await dialog.locator(".review-code").filter({ hasText: "return !working && !paused;" }).waitFor();
    await note.fill("增加暂停、恢复和空队列的测试。");
    await button("添加意见", dialog).click();
    await count(page.locator(".patch-comment"), 2);
    await shot("changes");
    await button("统一差异").click();
    await count(page.locator(".patch-comment"), 2);
    writeFileSync(reviewPath, edited.replace("!paused", "paused"));
    await button("刷新文件变更").click();
    await page.locator(".patch-stale").filter({ hasText: "空队列" }).waitFor();
    await button("带入已有聊天").click();
    await item("本地文件检查").click();
    await composer.waitFor();
    assert.match(await composer.inputValue(), /^先检查队列。.*src\/queue.ts:4（修改前）.*改为按加入顺序.*src\/queue.ts:8–9（修改后）/s);
    await page.getByTitle("移除附件 src/queue.ts:4（修改前）").waitFor();
    await page.getByTitle("移除附件 src/queue.ts:8–9（修改后）").waitFor();
    assert.equal(snapshot().agentSessions.length, 1);
    const reviewList = page.locator(".review-list");
    await count(button("已带入", reviewList), 2);
    const reviewDraft = await composer.inputValue();
    await button("带入已有聊天", reviewList).click();
    await item("本地文件检查").click();
    assert.equal(await composer.inputValue(), reviewDraft);
    await count(page.locator(".attachment-list .attachment"), 2);
    await count(button("已带入", reviewList), 2);

    console.log("Checking selective staging and local commit in the temporary repository");
    const head = git("rev-parse", "HEAD").toString().trim();
    await button("暂存与提交").click();
    await button("暂存 src/queue.ts").click();
    await dialog.locator(".index-diff").filter({ hasText: "return jobs[0]" }).waitFor();
    await button("取消暂存 src/queue.ts").click();
    await button("暂存 src/queue.ts").waitFor();
    assert.equal(git("diff", "--cached", "--name-only").toString().trim(), "");
    await button("暂存 src/queue.ts").click();
    await button("取消暂存 src/queue.ts").waitFor();
    await dialog.getByLabel("提交说明").fill("按队列顺序处理本地任务");
    await shot("commit");
    assert.equal(git("rev-parse", "HEAD").toString().trim(), head);
    await button("提交到本地 (1)").click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(git("show", "--format=", "--name-only", "HEAD").toString().trim(), "src/queue.ts");
    assert.equal(git("log", "-1", "--format=%s").toString().trim(), "按队列顺序处理本地任务");
    assert.match(git("diff", "--name-only").toString(), /src\/index.ts/);
  });

  await checkMixedTabInput();
}

async function runCollabWorkspacesSuite() {
  await withDesktopHarness({}, async ctx => {
    const {
      page, server, project, output, git, until, shot, resize, button, item,
      press, composer, dialog, tabs, search, snapshot, count, mockOrcaProjects,
      importProjectViaPath,
    } = ctx;

    // Seed workspace note and one conversation with an image + draft so this
    // suite stays independent of the core and editor-git suites.
    writeFileSync(join(project, "工作笔记.md"), "# 设计记录\n\n- [ ] 补充文档\n");
    await mockOrcaProjects();
    await importProjectViaPath();
    await shot("workspace");
    await button("模型和推理强度").click();
    await button("Mock").click();
    await press("Escape");
    await composer.fill("@src/index.ts\n检查这段代码 HELLO_FLOW");
    await page.getByLabel("选择附件").setInputFiles([join(output, "workspace.png")]);
    await page.getByTitle("移除附件 workspace.png").waitFor();
    await composer.focus();
    await press("Enter");
    await page.locator(".from-agent .message-body").waitFor();
    await button("发送").waitFor();
    await tabs.first().dblclick();
    await dialog.getByRole("textbox").fill("代码检查");
    await button("保存", dialog).click();
    await page.getByRole("tab", { name: "代码检查" }).waitFor();
    await composer.fill("保留在左侧窗格");

    console.log("Checking role Bots and project history");
    await button("新建 Bot 或群聊").click();
    await item("新建 Bot").click();
    await dialog.getByPlaceholder("为 Bot 取名").fill("本地评审助手");
    await dialog.getByLabel("智能体").selectOption("mock");
    await dialog.getByPlaceholder("它是谁，负责做什么").fill("逐条检查代码并给出建议。");
    await dialog.getByPlaceholder("每行一条，可选").fill("使用中文回复。");
    await page.getByTitle("头像 3", { exact: true }).click();
    await shot("bot-settings");
    await button("创建 Bot", dialog).click();
    await page.locator(".bot-main").filter({ hasText: "本地评审助手" }).click();
    await page.getByText("开始与 本地评审助手 聊天").waitFor();
    await composer.fill("检查测试覆盖率");
    await press("Enter");
    await page.locator(".from-agent .message-body").waitFor();
    await button("发送").waitFor();
    const bot = snapshot().roleBots.find(b => b.name === "本地评审助手");
    assert.ok(bot && snapshot().agentSessions.some(s => s.botId === bot.id));
    await page.locator(".bot-chat.selected").waitFor();
    await shot("bot");
    await press("Control+k");
    await search.fill("代码检查");
    await page.getByRole("option").filter({ hasText: "代码检查" }).first().click();
    await until(async () => await composer.inputValue() === "保留在左侧窗格", "Lost last session's draft");
    await press("Control+n");
    await dialog.getByPlaceholder("工作区名称").fill("布局优化");
    await dialog.getByPlaceholder("可选").fill("独立工作树");
    await button("创建工作区", dialog).click();
    const current = page.locator(".wt-top[aria-current=page]");
    await current.filter({ hasText: "布局优化" }).waitFor();
    await count(tabs, 1);
    await composer.fill("工作区草稿");
    await press("Control+Alt+ArrowLeft");
    await current.filter({ hasText: "main" }).waitFor();
    await count(tabs, 2);
    await press("Control+Alt+ArrowRight");
    await current.filter({ hasText: "布局优化" }).waitFor();
    assert.equal(await composer.inputValue(), "工作区草稿");

    console.log("Checking workspace focus and list shortcuts");
    await press("Control+Shift+h");
    await current.waitFor({ state: "hidden" });
    await press("Control+Shift+0");
    const focusedRow = page.locator(".wt-top:focus");
    await focusedRow.filter({ hasText: "布局优化" }).waitFor();
    await press("Control+Shift+Backspace");
    await button("移除工作区", dialog).waitFor();
    await button("取消", dialog).click();
    await press("Control+Shift+0");
    await focusedRow.filter({ hasText: "布局优化" }).waitFor();
    await press("ArrowUp");
    await focusedRow.filter({ hasText: "main" }).waitFor();
    await current.filter({ hasText: "布局优化" }).waitFor();
    await press("Enter");
    await current.filter({ hasText: "main" }).waitFor();
    await page.locator(".wt-top").filter({ hasText: "布局优化" }).click({ button: "right" });
    await item("置顶工作区").click();
    await press("Control+1");
    await current.filter({ hasText: "布局优化" }).waitFor();
    await current.click({ button: "right" });
    await item("取消置顶").click();
    await press("Control+Shift+ArrowUp");
    await current.filter({ hasText: "main" }).waitFor();
    await press("Control+Shift+ArrowDown");
    await current.filter({ hasText: "布局优化" }).waitFor();
    assert.equal(await composer.inputValue(), "工作区草稿");
    await press("Control+Shift+e");
    await page.locator(".file-row").filter({ hasText: "README.md" }).waitFor();
    await shot("worktree");
    await page.reload();
    // Wake the hidden Electron surface after reload before sending keyboard
    // shortcuts, just as in the workspace board and session center suites.
    await resize(1300, 820);
    await current.filter({ hasText: "布局优化" }).waitFor();
    await page.locator(".file-row").filter({ hasText: "README.md" }).waitFor();
    await composer.click();
    assert.equal(await composer.inputValue(), "工作区草稿");
    await press("Control+l");
    await page.locator(".file-row").filter({ hasText: "README.md" }).waitFor({ state: "hidden" });

    console.log("Checking cross-worktree conversation search");
    await press("Control+k");
    await search.fill("检查这段代码");
    await dialog.locator("mark").first().waitFor();
    await shot("search");
    await dialog.getByRole("option").filter({ hasText: "@src/index.ts" }).last().click();
    await page.locator(".from-user.found").waitFor();
    await button("关闭查找").click();
    await current.filter({ hasText: "main" }).waitFor();
    await page.locator(".from-agent").filter({ hasText: "HELLO_FLOW" }).waitFor();
    assert.equal(await composer.inputValue(), "保留在左侧窗格");
    await page.locator(".message-images img").waitFor();

    await page.getByRole("button", { name: /^活动/ }).click();
    await page.locator(".activity-list").waitFor();
    await shot("inbox");
    await button("工作区").click();
    await composer.waitFor();

    for (const [section, name] of [["任务 · 多方案评审", "plans"], ["自动化 · 工作流", "workflows"], ["团队协作", "teams"]]) {
      await button(section).click();
      await page.locator(".tab-bar").filter({ hasText: section }).waitFor();
      await page.locator(".feature-host > :not(.chat-empty)").first().waitFor();
      await shot(name);
      if (name === "workflows") {
        console.log("Checking workflow drafts and versioned saves");
        await button("+ DAG").click();
        const nodes = page.locator(".react-flow__node");
        await count(nodes, 2);
        await button("人工确认").click();
        await count(nodes, 3);
        const nodeName = page.getByLabel("节点标题", { exact: true });
        await nodeName.fill("核对本次修改");
        assert.ok(await button("运行工作流").isDisabled());
        await until(() => nodes.evaluateAll(entries => entries.length === 3 && entries.every(node => {
          const outer = node.closest(".react-flow").getBoundingClientRect();
          const rect = node.getBoundingClientRect();
          return rect.width > 1 && rect.top >= outer.top && rect.left >= outer.left &&
            rect.bottom <= outer.bottom && rect.right <= outer.right;
        })), "DAG overflowed the canvas after opening the node inspector");
        await until(() => nodes.evaluateAll(entries => {
          if (entries.length !== 3) return false;
          const bounds = entries[0].closest(".react-flow").getBoundingClientRect();
          const boxes = entries.map(el => el.getBoundingClientRect());
          const horizontal = Math.min(...boxes.map(b => b.left)) + Math.max(...boxes.map(b => b.right));
          const vertical = Math.min(...boxes.map(b => b.top)) + Math.max(...boxes.map(b => b.bottom));
          return Math.abs(horizontal - bounds.left - bounds.right) < 8 &&
            Math.abs(vertical - bounds.top - bounds.bottom) < 8;
        }), "DAG was not centered in the visible part of the canvas");
        await shot("workflow-editor");
        await button("工作区").click();
        await composer.waitFor();
        await button(section).click();
        await nodes.filter({ hasText: "核对本次修改" }).waitFor();
        await press("Control+s");
        await page.locator(".workflow-dirty").waitFor({ state: "hidden" });
        await until(() => snapshot().workflows[0]?.version === 2, "Workflow wasn't saved");
        assert.equal(snapshot().workflows[0].nodes.at(-1).title, "核对本次修改");
        assert.ok(await button("运行工作流").isEnabled());
        await button("节点编辑").click();
        await page.getByLabel("工作流名称").fill("临时名称");
        await button("放弃修改").click();
        await button("放弃修改", dialog).click();
        assert.notEqual(await page.getByLabel("工作流名称").inputValue(), "临时名称");
        await button("+ .ts").click();
        const source = page.getByLabel("工作流代码");
        await source.waitFor();
        const original = await source.inputValue();
        await source.fill(original + "\n// 本机草稿");
        await button("工作区").click();
        await composer.waitFor();
        await button(section).click();
        assert.match(await source.inputValue(), /本机草稿/);
        await press("Control+s");
        await page.locator(".workflow-dirty").waitFor({ state: "hidden" });
        assert.match(snapshot().workflows.find(wf => wf.kind === "ts_code").tsSource, /本机草稿/);
        assert.equal(snapshot().workflowRuns.length, 0);
      }
    }
    await button("工作区").click();
    await composer.waitFor();

    console.log("Checking moderated group chat");
    await button("新建 Bot 或群聊").click();
    await item("新建群聊").click();
    await dialog.getByPlaceholder("为群聊取名").fill("迭代评审");
    await dialog.getByPlaceholder("希望大家讨论什么？").fill("讨论搜索和标签的操作体验。");
    await button("本地评审助手", dialog).click();
    await button("创建群聊", dialog).click();
    const roomField = page.getByLabel("群聊输入框");
    await roomField.waitFor();
    await button("提及成员").click();
    await item("本地评审助手").click();
    await until(async () => (await roomField.inputValue()).includes("@本地评审助手"), "Mention not inserted");
    assert.ok(await roomField.evaluate(field => document.activeElement === field));
    await page.keyboard.insertText("检查文件查找");
    assert.equal(await roomField.inputValue(), "@本地评审助手 检查文件查找");
    await press("Enter");
    await until(() => snapshot().teamRooms[0]?.status === "converged", "No group result");
    await count(page.locator(".room-author"), 2);
    await shot("group");
    await button("讨论模式").click();
    await item("仅发消息").click();
    await roomField.fill("@本地");
    await page.getByRole("option", { name: "本地评审助手" }).waitFor();
    await press("Tab");
    await page.keyboard.insertText("补充说明");
    await press("Enter");
    await page.getByText("@本地评审助手 补充说明", { exact: true }).waitFor();
    assert.equal(snapshot().teamRooms[0].status, "converged");
    await count(page.locator(".room-author"), 2);
    await press("Control+w");
    await composer.waitFor();
    await press("Control+k");
    await search.fill("补充说明");
    await dialog.locator("mark").first().waitFor();
    await press("Enter");
    await page.locator(".from-user.found").filter({ hasText: "补充说明" }).waitFor();
    await button("关闭查找").click();
    await press("Control+w");
    await composer.waitFor();

    console.log("Checking background replies and inbox");
    const background = snapshot().agentSessions.find(s => s.botId === bot.id);
    await server.executeCommand({ type: "session.send", sessionId: background.id, prompt: "后台检查完成" });
    await page.locator(".bot-main").filter({ hasText: "本地评审助手" }).locator(".message-dot").waitFor();
    await page.getByRole("button", { name: /^活动/ }).click();
    await page.locator(".activity-item-btn").filter({ hasText: "后台检查完成" }).waitFor();
    await shot("activity");
    await page.locator(".activity-item-btn").filter({ hasText: "后台检查完成" }).click();
    await page.locator(".from-agent").filter({ hasText: "后台检查完成" }).waitFor();
    await button("工作区").click();
    await page.locator(".bot-main").filter({ hasText: "本地评审助手" }).waitFor();
    await count(page.locator(".bot-main").filter({ hasText: "本地评审助手" }).locator(".message-dot"), 0);
    await press("Control+/");
    await dialog.waitFor();
    await press("Escape");
    await dialog.waitFor({ state: "hidden" });

    console.log("Checking isolated checkout removal and project data cleanup");
    const isolated = snapshot().worktrees.find(w => !w.isMainCheckout);
    await page.locator(".wt-card").filter({ hasText: "布局优化" }).click({ button: "right" });
    await item("移除工作区").click();
    await button("移除工作区", dialog).click();
    await page.locator(".wt-card").filter({ hasText: "布局优化" }).waitFor({ state: "hidden" });
    assert.ok(!snapshot().worktrees.some(w => w.id === isolated.id));
    assert.equal(existsSync(isolated.path), false);
    assert.ok(git("branch", "--list", isolated.branch).toString().includes(isolated.branch));
    await until(() => page.evaluate(() => !localStorage.getItem("flow.prompt-text.v1")?.includes("工作区草稿")), "Removed workspace retained drafts");
    await page.locator(".project-title").click({ button: "right" });
    await item("从 Flow 移除").click();
    await button("移除项目", dialog).click();
    await page.getByText("打开项目，开始聊天").waitFor();
    assert.equal(snapshot().agentSessions.length, 0);
    assert.equal(snapshot().teamRooms.length, 0);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("flow.workbench.v1")).state.layouts), {});
    assert.match(readFileSync(join(project, "工作笔记.md"), "utf8"), /补充文档/);
    await count(page.getByRole("alert"), 0);
    await button("从 Orca 添加项目").click();
    await button("全选", dialog).click();
    await button("添加所选项目 (2)", dialog).click();
    await page.getByRole("dialog", { name: "从 Orca 添加项目" }).waitFor({ state: "hidden" });
    const flowConfigDialog = page.getByRole("dialog", { name: "导入 .flow 项目配置" });
    if (await flowConfigDialog.waitFor({ state: "visible", timeout: 2000 }).then(() => true, () => false)) {
      await press("Escape");
      await flowConfigDialog.waitFor({ state: "hidden" });
    }
    await dialog.waitFor({ state: "hidden" });
    await count(page.locator(".project-title"), 2);
    assert.deepEqual(snapshot().projects.map(p => p.name).sort(), ["Flow", "项目笔记"]);
    await checkTabNavigation(page, shot, resize);
  });
}

const suites = {
  core: runCoreSuite,
  "editor-git": runEditorGitSuite,
  "collab-workspaces": runCollabWorkspacesSuite,
};
const allSuites = {
  smoke: runSmokeSuite,
  chat: runChatExperienceSuite,
  ...suites,
};

const suiteArg = process.argv.find(arg => arg.startsWith("--suite="))?.slice("--suite=".length) ?? "all";
if (suiteArg !== "all" && !Object.hasOwn(allSuites, suiteArg)) {
  throw new Error(`Unknown --suite value "${suiteArg}". Expected one of: all, ${Object.keys(allSuites).join(", ")}`);
}

const selected = suiteArg === "all" ? Object.keys(suites) : [suiteArg];
for (const name of selected) {
  console.log(`=== Running desktop suite: ${name} ===`);
  await allSuites[name]();
}
console.log(`Flow desktop checks passed (${suiteArg})`);
