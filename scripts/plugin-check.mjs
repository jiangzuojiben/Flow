import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { DodecahedronGeometry } from "three";
import { withDesktopHarness } from "./desktop-check-harness.mjs";

// All external calls, including downloads, terminate in this fixture.
function modelFixture() {
  const geometry = new DodecahedronGeometry();
  const positions = geometry.attributes.position;
  const binary = Buffer.from(positions.array.buffer);
  const json = JSON.stringify({
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.28, 0.86, 0.49, 1], metallicFactor: 0.2 } }],
    buffers: [{ byteLength: binary.length }], bufferViews: [{ buffer: 0, byteLength: binary.length }],
    accessors: [{ bufferView: 0, componentType: 5126, count: positions.count, type: "VEC3", min: [-1, -1, -1], max: [1, 1, 1] }],
  });
  const chunk = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4));
  const header = (...values) => Buffer.from(new Uint32Array(values).buffer);
  return Buffer.concat([header(0x46546c67, 2, 28 + chunk.length + binary.length, chunk.length, 0x4e4f534a), chunk,
    header(binary.length, 0x004e4942), binary]);
}
const fixture = modelFixture();
const reference = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lKHbaQAAAABJRU5ErkJggg==", "base64");
let uploads = 0, progressRequests = 0;
const charges = [];
const key = "test-credential-offline";
const tool = (name, required = [], properties = {}) => ({ name, inputSchema: {
  type: "object", additionalProperties: false, required,
  properties: { ...Object.fromEntries(required.map(k => [k, { type: "string" }])), ...properties },
} });
const pluginFetch = async (url, init) => {
  if (url === "https://api.meshy.cn/openapi/oauth/register") {
    assert.equal(init.method, "POST");
    return Response.json({ client_id: "test-offline" }, { status: 201 });
  }
  if (url === "https://assets.meshy.cn/upload") {
    assert.equal(init.method, "PUT");
    assert(!new Headers(init.headers).has("Authorization"));
    assert.deepEqual(Buffer.from(init.body), reference);
    uploads++;
    return new Response(null, { status: 200 });
  }
  if (url === "https://assets.meshy.cn/fixture") return new Response(fixture);
  if (url === "https://assets.meshy.cn/reference.png?sig=temporary-only") {
    assert.equal(init.method, "GET");
    assert(!new Headers(init.headers).has("Authorization"));
    return new Response(reference);
  }
  assert.equal(url, "https://mcp.meshy.cn/mcp");
  assert.equal(init.headers.authorization, "Bearer " + key);
  const { id, method, params } = JSON.parse(init.body);
  const reply = result => Response.json({ jsonrpc: "2.0", id, result });
  if (method === "initialize") return reply({ protocolVersion: "2025-11-25" });
  if (method === "notifications/initialized") return new Response(null, { status: 202 });
  if (method === "tools/list") return reply({ tools: [
    tool("get_balance"), tool("get_account"), tool("list_tasks"), tool("get_task", ["task_id"], { wait_seconds: { type: "integer" } }),
    tool("create_upload", ["purpose", "format", "size_bytes"], { size_bytes: { type: "integer" } }),
    tool("image_to_3d", ["request_id"], { image_upload_id: { type: "string" }, image_url: { type: "string" } }),
    tool("text_to_3d_preview", ["prompt", "request_id"], { ai_model: { type: "string", enum: ["meshy-t3-preview"] },
      target_polycount: { type: "integer", minimum: 100 } }),
    tool("download_model", ["task_id", "format"], { format: { type: "string", enum: ["glb", "fbx"] } }),
  ] });
  assert.equal(method, "tools/call");
  if (params.name === "get_balance") return reply({ structuredContent: { balance: 125, prices: { text_to_3d_preview: 12 } } });
  if (params.name === "create_upload") {
    assert.deepEqual(params.arguments, { purpose: "image", format: "png", size_bytes: reference.length });
    return reply({ structuredContent: { upload_id: "upload-101", upload_url: "https://assets.meshy.cn/upload",
      upload_headers: { "Content-Type": "image/png" } } });
  }
  if (params.name === "list_tasks") return reply({ structuredContent: { tasks: [{ id: "task-102", status: "IN_PROGRESS", progress: 42 }] } });
  if (params.name === "get_task" && params.arguments.task_id === "image-103")
    return reply({ structuredContent: { task_id: "image-103", type: "TEXT_TO_IMAGE", status: "SUCCEEDED",
      image_urls: ["https://assets.meshy.cn/reference.png?sig=temporary-only"] } });
  if (params.name === "get_task" && params.arguments.task_id === "task-102") {
    const first = ++progressRequests === 1;
    if (!first) assert.equal(params.arguments.wait_seconds, 20);
    return reply({ structuredContent: { task: { id: "task-102", status: first ? "IN_PROGRESS" : "SUCCEEDED", progress: first ? 55 : 100 } } });
  }
  if (params.name === "text_to_3d_preview") {
    charges.push(params.arguments);
    return reply({ structuredContent: { task_id: "task-101" } });
  }
  if (params.name === "get_task") return reply({ structuredContent: { task_id: "task-101", status: "SUCCEEDED", progress: 100 } });
  if (params.name === "download_model") return reply({ structuredContent: { download_url: "https://assets.meshy.cn/fixture" } });
  assert.fail("Unexpected remote call");
};

await withDesktopHarness({ failureName: "plugins-failure", pluginFetch, offlineAgents: "plugins" }, async ctx => {
  const { page, button, press, app, project, server, dir, resize, snapshot, until } = ctx;
  const shot = async name => {
    // A hidden Electron surface may not composite the last DOM change until
    // capturePage wakes it. Discard that frame before writing the evidence.
    await app.evaluate(async ({ BrowserWindow }) => {
      const view = BrowserWindow.getAllWindows()[0].webContents;
      view.invalidate();
      await view.capturePage(undefined, { stayHidden: true, stayAwake: true });
      view.invalidate();
    });
    await page.waitForTimeout(300);
    await ctx.shot(name);
  };
  const cli = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath,
      [resolve("apps/cli/dist/flow.mjs"), "plugin", ...args, "--port", String(server.port), "--json"],
      { windowsHide: true, cwd: project, timeout: 15000, env: { ...process.env, FLOW_WORKTREE_ID: "other-runtime" } });
    assert(!stdout.includes(key));
    return JSON.parse(stdout).result;
  };
  await ctx.importProjectViaPath();
  await press("Control+,");
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await button("插件", settings).click();
  const mesh = page.locator('[data-plugin="meshy"]');
  await mesh.waitFor();
  assert.equal((await cli("list")).plugins[0].enabled, false);
  await mesh.getByRole("switch", { name: "启用 Meshy 3D" }).click();
  await page.getByLabel("Meshy 服务站点").selectOption("cn");
  await mesh.getByText("https://mcp.meshy.cn/mcp").waitFor();
  await button("使用 API Key").waitFor();
  await shot("plugins-connect");
  await page.evaluate(() => { window.open = url => { window.fixtureLogin = String(url); return null; }; });
  await button("登录 Meshy").click();
  await button("取消登录").waitFor();
  await page.waitForFunction(() => window.fixtureLogin?.startsWith("https://meshy.cn/oauth/authorize?"));
  await button("取消登录").click();
  await button("使用 API Key").click();
  await page.getByLabel("插件 API Key").fill(key);
  await button("验证并连接").click();
  await mesh.getByText("密钥已连接").waitFor();
  await button("测试连接").click();
  await mesh.getByText("连接正常").waitFor();
  assert(!JSON.stringify(snapshot()).includes(key));
  assert.equal((await cli("call", "meshy", "get_balance")).data.balance, 125);
  await shot("plugins-connected");
  await resize(820, 680);
  await shot("plugins-compact");
  assert(await mesh.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await resize(1460, 920);
  await button("打开工具台").click();
  const choose = name => mesh.locator(".plugin-tool-heading > button:first-child").filter({ hasText: name }).click();
  await choose("get_balance");
  await button("运行工具").click();
  await mesh.getByText("当前余额 125 积分").waitFor();
  await choose("list_tasks");
  await button("运行工具").click();
  await button("查看任务").click();
  await mesh.getByText(/处理中 · 55%/).waitFor();
  await button("跟踪至完成").click();
  await shot("plugins-progress");
  await mesh.getByText(/已完成 · 100%/).waitFor({ timeout: 12500 });
  assert.equal(progressRequests, 2);
  await mesh.getByLabel("任务 ID", { exact: true }).fill("image-103");
  await button("运行工具").click();
  const preview = scope => scope.getByRole("img", { name: "参考图 · image-103" });
  await preview(mesh).waitFor();
  await until(async () => preview(mesh).evaluate(el => el.naturalWidth > 0), "Expected a decoded task image");
  assert(!(await mesh.innerText()).includes("temporary-only"));
  assert.equal(await button("导出模型").count(), 0);
  await button("用此图建模").click();
  assert.match(await mesh.getByLabel("图片地址").inputValue(), /^flow-meshy:/);
  await button("核对并继续").click();
  const convert = page.getByRole("dialog", { name: "确认使用 Meshy 积分" });
  await preview(convert).waitFor();
  await until(async () => preview(convert).evaluate(el => el.naturalWidth > 0), "Expected a decoded reference in the approval");
  assert(!(await convert.innerText()).includes("temporary-only"));
  ctx.setExpectedConflict(true);
  await button("拒绝", convert).click();
  await mesh.getByRole("alert").waitFor();
  ctx.setExpectedConflict(false);
  await choose("create_upload");
  const png = join(project, "模型参考图.png");
  writeFileSync(png, reference);
  await mesh.locator('input[type="file"]').setInputFiles(png);
  assert.equal(await mesh.getByLabel("工作区相对路径").inputValue(), "模型参考图.png");
  await button("核对并继续").click();
  const share = page.getByRole("dialog", { name: "确认上传文件" });
  await share.getByText(/模型参考图.png/).waitFor();
  assert.equal(uploads, 0);
  await button("仅允许这一次", share).click();
  await button("图片建模").click();
  assert.equal(await mesh.getByLabel("上传的图片 ID").inputValue(), "upload-101");
  assert.equal(uploads, 1);
  await choose("text_to_3d_preview");
  await mesh.getByLabel("描述", { exact: true }).fill("游戏道具，木质宝箱");
  await shot("plugins-tool");
  await button("核对并继续").click();
  const charge = page.getByRole("dialog", { name: "确认使用 Meshy 积分" });
  await charge.getByText(/12 积分/).waitFor();
  assert.equal(charges.length, 0);
  await shot("plugins-approval");
  ctx.setExpectedConflict(true);
  await button("拒绝", charge).click();
  await mesh.getByRole("alert").waitFor();
  ctx.setExpectedConflict(false);
  assert.equal(charges.length, 0);
  await button("核对并继续").click();
  await button("仅允许这一次", charge).click();
  await button("查询进度").click();
  assert.equal(charges.length, 1);
  assert.match(charges[0].request_id, /^[a-f0-9-]{36}$/);
  await button("导出模型").click();
  await button("核对并继续").click();
  await button("仅允许这一次", page.getByRole("dialog", { name: "确认下载模型" })).click();
  await button("预览模型").waitFor();
  assert.deepEqual(readFileSync(join(project, "assets/meshy/task-101.glb")), fixture);
  await button("预览模型").click();
  await page.getByLabel("模型统计信息").getByText("三角面 36").waitFor({ timeout: 15000 });
  await shot("plugins-model");
  await press("Control+,");
  await button("插件", settings).click();
  await button("调用记录").click();
  for (const tool of ["image_to_3d", "text_to_3d_preview"])
    await mesh.locator(".plugin-log").filter({ hasText: tool }).getByText("已拒绝", { exact: true }).waitFor();
  assert(!(await mesh.locator(".plugin-logs").innerText()).includes("木质宝箱"));
  await shot("plugins-log");
  await mesh.locator(".plugin-log").filter({ hasText: "text_to_3d_preview" }).getByRole("button", { name: "查询进度" }).click();
  await button("导出模型").waitFor();

  const folder = join(dir, "示例插件");
  mkdirSync(folder);
  writeFileSync(join(folder, "flow-plugin.json"), JSON.stringify({
    manifestVersion: 1, execution: "declarative", id: "brief", name: "道具简报", description: "检查本地提示模板。", version: "1.0.0",
    contributes: { prompts: [{ name: "prop", description: "生成描述", template: "以 {{topic}} 为主题" }] },
  }));
  await app.evaluate(({ ipcMain }, path) => {
    ipcMain.removeHandler("flow:pick-directory");
    ipcMain.handle("flow:pick-directory", () => path);
  }, folder);
  await button("从目录安装").click();
  await button("确认安装").click();
  await page.locator('[data-plugin="brief"]').waitFor();
  assert.equal((await cli("call", "brief", "prop", "--args", '{"topic":"城堡"}')).data.text, "以 城堡 为主题");
  await button("卸载").click();
  await button("卸载插件").click();
  await until(async () => !(await page.locator('[data-plugin="brief"]').count()), "Plugin still installed");
  assert.equal((await cli("list")).plugins.length, 1);
  const created = await cli("create", join(dir, "prop-brief"));
  assert.equal((await cli("validate", created.path)).fingerprint, created.fingerprint);
  await cli("install", created.path, "--approve", created.fingerprint);
  const changed = { ...created.manifest, version: "1.1.0" };
  writeFileSync(created.path, JSON.stringify(changed));
  const update = await cli("update", "prop-brief");
  assert(update.changed);
  assert.equal((await cli("update", "prop-brief", "--approve", update.fingerprint)).version, "1.1.0");
  await cli("uninstall", "prop-brief", "--yes");
  await app.evaluate(({ ipcMain }, path) => {
    ipcMain.removeHandler("flow:pick-directory");
    ipcMain.handle("flow:pick-directory", () => path);
  }, resolve("examples/plugins"));
  await button("插件源").click();
  await button("选择文件夹").click();
  await button("添加来源").click();
  await button("检查并安装").waitFor();
  await shot("plugins-catalog");
  await button("检查并安装").click();
  await button("确认安装").click();
  await page.locator('[data-plugin="asset-review"]').waitFor();
  const source = (await cli("catalog", "list")).sources[0];
  assert.equal((await cli("inspect", source.entries[0].path)).manifest.id, "asset-review");
  await cli("catalog", "rm", source.id, "--yes");
  await cli("uninstall", "asset-review", "--yes");
  await button("展开 Meshy 3D").click();
  const cmd = server.executeCommand;
  for (const id of ["antigravity", "claude"]) {
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: {
      enabled: true, command: ctx.offlineAgent, permission: "ask", surface: "chat",
    } } });
    const { session } = await cmd({ type: "session.create", providerId: id, worktreeId: snapshot().worktrees[0].id,
      surface: "chat", policy: "ask", title: "Meshy " + id });
    const state = () => server.store.getAgentSession(session.id);
    await cmd({ type: "session.send", sessionId: session.id, prompt: "检查余额和生成确认" });
    if (id === "antigravity") {
      await charge.getByText(/antigravity/i).waitFor({ timeout: 15000 });
      await shot("plugins-agent-confirmation");
      await button("拒绝", charge).click();
    } else {
      const download = page.getByRole("dialog", { name: "确认下载模型" });
      await download.getByText(/claude/i).waitFor({ timeout: 15000 });
      await download.getByText(/agent-delivery.glb/).waitFor();
      await button("仅允许这一次", download).click();
    }
    await until(() => state().status !== "running", "Plugin turn did not finish", 15000);
    assert.equal(state().status, "idle", state().lastError);
    assert.match(server.sessions.listMessages(session.id).at(-1).content, /MCP 余额 125/);
    const logs = (await cli("logs", "meshy")).logs.filter(log => log.sessionId === session.id);
    assert.equal(logs[0].status, id === "antigravity" ? "denied" : "ok");
    assert.equal(logs.at(-1).tool, "get_balance");
    if (id === "claude") {
      const path = "assets/meshy/agent-delivery.glb";
      assert.deepEqual(readFileSync(join(project, path)), fixture);
      const message = server.sessions.listMessages(session.id).at(-1);
      assert(message.toolEvents.some(t => t.files?.some(f => f.path === path && f.action === "add")));
    }
  }
  await cli("settings", "meshy", "--blocked-tools", '["list_tasks"]');
  assert(!(await cli("tools", "meshy")).tools.some(t => t.name === "list_tasks"));
  await cli("settings", "meshy", "--blocked-tools", "[]");
  await cli("system", "--enabled=false");
  await mesh.getByText("已暂停", { exact: true }).waitFor();
  await cli("system", "--enabled=true");
  const beforeDraft = snapshot().agentSessions.length;
  await button("在对话中试用").click();
  const draft = page.getByRole("textbox", { name: "聊天输入框" });
  await until(async () => /只查询，不生成或下载模型/.test(await draft.evaluate(el => el.value ?? el.innerText)),
    "Expected a free, unsent query draft");
  assert.equal(snapshot().agentSessions.length, beforeDraft);
  await shot("plugins-draft");
  await press("Control+,");
  await button("插件", settings).click();
  await cli("disable", "meshy");
  await mesh.getByText("未启用", { exact: true }).waitFor();
  await press("Escape");
  await settings.waitFor({ state: "hidden" });
  await page.getByRole("tab", { name: "Meshy claude" }).click();
  await page.locator(".activity-detail summary").filter({ hasText: "agent-delivery.glb" }).click();
  await page.locator(".tool-file").getByText("assets/meshy/agent-delivery.glb", { exact: true }).click();
  await page.getByLabel("模型统计信息").getByText("三角面 36").waitFor({ timeout: 15000 });
  await shot("plugins-delivery");
  assert.equal(charges.length, 1);
  assert.equal(progressRequests, 2);
  console.log("Flow plugins, catalogs, agents, offline Meshy, GLB preview and CLI checks passed.");
});
