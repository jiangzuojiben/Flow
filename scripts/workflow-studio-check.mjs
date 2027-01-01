import assert from "node:assert/strict";
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { withDesktopHarness } from "./desktop-check-harness.mjs";

// Real Electron + the local Flow host, in an isolated user profile with no model credentials.
await withDesktopHarness({ failureName: "studio-failure", offlineAgents: true }, async ({
  page, button, press, importProjectViaPath, snapshot, shot, count, until, resize, project, server,
}) => {
  const capture = async name => {
    await count(page.locator(".fg-flow .react-flow__edge"), 7);
    await pause(300);
    await shot("studio-" + name);
  };
  await importProjectViaPath();
  await button("自动化 · 工作流").click();
  await button("打开变更验收示例").click();
  const studio = page.locator(".fg-studio");
  const tile = id => studio.locator('[data-graph-node="' + id + '"]');
  const choose = id => tile(id).locator(".fg-tile-face").click();
  const latest = () => snapshot().workflowRuns[0];
  const at = (r, id) => r.nodes.find(n => n.nodeId === id);
  const state = status => until(() => latest()?.status === status, "Expected " + status);
  const right = studio.locator(".fg-view.side-1");
  const left = studio.locator(".fg-view.side-0");
  const text = (locator, content) => until(async () => (await locator.textContent())?.includes(content), "Missing " + content);
  const fit = async () => {
    // A newly added tile may already be visible before React Flow centers
    // the new bounds. Don't start dragging against the previous viewport.
    await until(() => studio.locator(".fg-tile").evaluateAll(nodes => {
      if (!nodes.length) return false;
      const outer = nodes[0].closest(".react-flow").getBoundingClientRect();
      const rects = nodes.map(node => node.getBoundingClientRect());
      const left = Math.min(...rects.map(r => r.left)), right = Math.max(...rects.map(r => r.right));
      return Math.abs(left + right - outer.left - outer.right) < 4 && rects.every(rect =>
        rect.width > 1 && rect.top >= outer.top && rect.left >= outer.left && rect.bottom <= outer.bottom && rect.right <= outer.right);
    }), "Graph did not fit and center");
  };
  await count(studio.locator(".fg-tile"), 8);
  await count(studio.locator(".react-flow__edge"), 7);
  await fit();
  assert.ok(existsSync(snapshot().workflows[0].filePath));
  assert.equal(snapshot().workflowRuns.length, 0);
  await capture("01-editor");
  await button("运行整图").click();
  await button("确认运行").waitFor();
  assert.equal(snapshot().workflowRuns.length, 0);
  await button("确认运行").click();
  await state("waiting_gate");
  const first = latest();
  assert.equal(at(first, "check").verdict, "pass");
  await choose("check");
  await text(right, "已覆盖 3 / 3 项");
  await page.getByLabel("输出端口").selectOption("missing");
  await text(right, "空列表");
  await page.getByLabel("输出端口").selectOption("report");
  await text(right, "已覆盖 3 / 3 项");
  await capture("02-output");
  await button("查看证据与决定").click();
  await button("接受", studio).click();
  await state("completed");
  await choose("check");
  await button("Agent 提案").click();
  await button("收紧规则，检查时区分大小写").click();
  await button("采用修改").waitFor();
  assert.equal(snapshot().workflows[0].version, 1);
  await capture("03-proposal");
  await button("采用修改").click();
  await until(() => snapshot().workflows[0].version === 2, "Proposal did not create a new revision");
  assert.equal(snapshot().workflowRuns.length, 1);
  await button("运行更新").click();
  await button("确认运行").waitFor();
  await capture("04-plan");
  await button("确认运行").click();
  await state("waiting_gate");
  const second = latest();
  assert.equal(at(second, "check").verdict, "fail");
  assert.equal(at(second, "stats").sourceAttemptId, at(first, "stats").attemptId);
  await button("查看证据与决定").click();
  await button("要求修改", studio).click();
  await state("completed");
  await choose("check");
  await text(right, "已覆盖 2 / 3 项");
  await count(studio.locator(".fg-attempts button[data-attempt-id]"), 2);
  const entry = (r, id) => studio.locator('[data-attempt-id="' + at(r, id).attemptId + '"]');
  await entry(first, "check").click();
  await text(right, "已覆盖 3 / 3 项");
  await press("1");
  await entry(second, "check").click();
  await text(left, "已覆盖 3 / 3 项");
  await text(right, "已覆盖 2 / 3 项");
  assert.equal(snapshot().workflowRuns.length, 2);
  await capture("05-compare");
  await press("Control+b");
  await page.locator(".sidebar").waitFor({ state: "hidden" });
  await fit();
  await capture("05-wide");
  await press("Control+b");
  await page.locator(".sidebar").waitFor();
  await fit();
  await button("从此结果继续").click();
  await button("创建分支").waitFor();
  await capture("06-fork");
  await button("创建分支").click();
  await button("运行分支").waitFor();
  assert.equal(snapshot().workflowRuns.length, 2);
  await button("运行分支").click();
  await button("确认运行").click();
  await state("waiting_gate");
  assert.equal(at(latest(), "check").sourceAttemptId, at(second, "check").attemptId);
  assert.notEqual(at(latest(), "review").gateId, at(second, "review").gateId);
  await button("查看证据与决定").click();
  await button("要求修改", studio).click();
  await state("completed");

  await resize(1110, 750);
  await choose("check");
  await fit();
  await capture("07-compact");
  await press("Shift+Space");
  await page.getByLabel("查找节点").fill("合并文本");
  await press("Enter");
  await count(studio.locator(".fg-tile"), 9);
  await button("撤销").click();
  await count(studio.locator(".fg-tile"), 8);
  assert.equal(snapshot().workflowRuns.length, 3);

  // Restore exactly the old parameters via the same human-reviewed patch path.
  await choose("check");
  await entry(first, "check").click();
  await button("审阅并恢复参数").click();
  assert.equal(snapshot().workflows[0].version, 2);
  await button("采用修改").click();
  await until(() => snapshot().workflows[0].version === 3, "Restore did not create a revision");
  assert.equal(snapshot().workflows[0].graph.nodes.find(n => n.id === "check").params.ignoreCase, true);
  assert.equal(snapshot().workflowRuns.length, 3);

  // Build a second graph from scratch. Exercise actual pointer-based wiring,
  // keyboard editing, persistence and a scoped run without a model or a gate.
  await resize(1460, 920);
  await button("工作流列表").click();
  await button("新建节点图").click();
  await count(studio.locator(".fg-tile"), 0);
  await button("查找 / 添加").click();
  await page.locator('[data-add-type="flow.text"]').click();
  await page.getByLabel("文本内容").fill("Alpha\nBeta\nGamma");
  await button("查找 / 添加").click();
  await page.locator('[data-add-type="flow.lines"]').click();
  await count(studio.locator(".fg-tile"), 2);
  await fit();
  const handle = (id, key) => tile(id).locator('[data-handleid="' + key + '"]');
  const center = async locator => {
    const b = await locator.boundingBox();
    assert.ok(b);
    return [b.x + b.width / 2, b.y + b.height / 2];
  };
  await page.mouse.move(...await center(handle("text1", "o:text")));
  await page.mouse.down();
  await page.mouse.move(...await center(handle("lines1", "i:text")), { steps: 12 });
  await page.mouse.up();
  await count(studio.locator(".react-flow__edge"), 1);
  await choose("lines1");
  await button("输入与参数").click();
  await page.getByLabel("节点名称").fill("解析条目");
  await press("Control+s");
  await until(() => snapshot().workflows.some(w => w.version === 2 && w.graph?.nodes.length === 2 &&
    w.graph.edges.length === 1 && w.graph.presentation.lines1.label === "解析条目"), "Visual draft was not persisted");
  await button("运行到这里").click();
  await button("确认运行").click();
  await until(() => latest().nodes.length === 2 && latest().status === "completed", "Scoped run didn't complete");
  await text(right, "Gamma");
  await shot("studio-08-blank-to-run");

  // A proposal from another client rewires the graph. Review added and removed
  // links on the canvas, then explicitly reorder a multi-input port and run it.
  const blankId = latest().workflowId;
  const wire = (from, to) => ({ kind: "data", from: { node: from, port: "text" }, to: { node: to, port: "text" } });
  const summary = "合并前言与三条正文";
  await server.executeCommand({ type: "workflow.graph.propose", workflowId: blankId, expectedVersion: 2, summary,
    patches: [
      { op: "add", node: { id: "intro", type: { id: "flow.text", major: 1 }, params: { text: "Intro" } } },
      { op: "add", node: { id: "join", type: { id: "flow.join", major: 1 }, params: { separator: "\n" } } },
      { op: "disconnect", edge: wire("text1", "lines1") },
      ...[wire("text1", "join"), wire("intro", "join"), wire("join", "lines1")].map(edge => ({ op: "connect", edge })),
    ],
  });
  await button("Agent 提案 · 1").click();
  await button(summary).click();
  await count(studio.locator(".react-flow__edge"), 4);
  await count(studio.getByText("＋连接", { exact: true }), 3);
  await count(studio.getByText("−断开", { exact: true }), 1);
  await button("采用修改").click();
  await count(studio.locator(".react-flow__edge"), 3);
  await fit();
  await choose("join");
  await button("输入与参数").click();
  await button("上移输入").click();
  await press("Control+s");
  await until(() => snapshot().workflows.some(w => w.id === blankId && w.version === 4), "Reordered inputs were not saved");
  await button("运行到这里").click();
  await button("确认运行").click();
  await until(() => latest().workflowVersion === 4 && latest().status === "completed", "Join did not finish");
  const merged = await server.executeCommand({ type: "workflow.artifact.read", workflowId: blankId,
    artifactId: at(latest(), "join").artifacts[0].id });
  assert.equal(merged.value, "Intro\nAlpha\nBeta\nGamma");

  // General image support is independent of any visual acceptance algorithm.
  const frames = ["before", "after"];
  for (const id of frames) copyFileSync("apps/server/assets/ui-review/search-" + id + ".png", join(project, id + ".png"));
  const { workflow: images } = await server.executeCommand({
    type: "workflow.save", projectId: snapshot().workflows[0].projectId, kind: "graph_v2", name: "截图归档",
    graph: {
      schemaVersion: 2,
      nodes: frames.map(id => ({ id, type: { id: "flow.workspace-image", major: 1 }, params: { path: id + ".png" } })),
      edges: [], presentation: { before: { x: 0, y: 0, label: "基准截图" }, after: { x: 250, y: 0, label: "候选截图" } },
    },
  });
  await button("工作流列表").click();
  await page.getByText("截图归档", { exact: true }).click();
  await button("运行整图").click();
  await button("确认运行").click();
  await until(() => latest().workflowId === images.id && latest().status === "completed", "Image import didn't complete");
  await choose("before");
  await press("1");
  await choose("after");
  await count(studio.locator(".fg-thumbnail"), 2);
  await button("图片对比").click();
  await button("Slider").click();
  const slider = studio.getByRole("slider");
  await slider.waitFor();
  await slider.press("Shift+ArrowRight");
  assert.equal(await slider.getAttribute("aria-valuenow"), "60");
  await slider.press("ArrowLeft");
  await button("原始尺寸 (100%)").click();
  await until(() => page.locator(".fg-compare img").evaluateAll(imgs => imgs.length === 2 && imgs.every(i => i.naturalWidth > 0)),
    "Image comparison failed to load archived bytes");
  await pause(300);
  await shot("studio-09-images");
  await press("3");
  await until(async () => await button("Flip").getAttribute("aria-pressed") === "true", "Flip shortcut did not switch modes");
  await button("返回双屏").click();

  // The gate still belongs to the original execution if a draft was saved
  // while another version was awaiting a decision.
  await button("工作流列表").click();
  await button("验收示例").click();
  await button("运行整图").click();
  await button("确认运行").click();
  await state("waiting_gate");
  const pending = latest();
  await choose("changes");
  await button("输入与参数").click();
  await page.getByLabel("文本内容").fill("新版内容");
  await press("Control+s");
  await until(() => snapshot().workflows.some(w => w.id === pending.workflowId && w.version === 2), "New revision was not saved");
  await button("查看证据与决定").click();
  await button("回到当前图").waitFor();
  await text(studio.locator(".fg-review"), "已覆盖 3 / 3 项");
  await button("接受", studio).click();
  await state("completed");
  assert.equal(latest().id, pending.id);
  assert.equal(latest().workflowVersion, 1);
  await button("回到当前图").click();
  await choose("changes");
  await button("输入与参数").click();
  assert.equal(await page.getByLabel("文本内容").inputValue(), "新版内容");
  console.log("Flow graph: authoring, proposals, review, compare, fork, scope, multi-input ordering and frozen approval passed");
});
