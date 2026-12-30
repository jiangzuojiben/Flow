/// <reference lib="dom.asynciterable" />
// @vitest-environment happy-dom
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFlowServer, type FlowServerHandle } from "../../../../server/src/server";
import { useFlowStore, useTicketScope } from "../../store/useFlowStore";
import { TeamWorkHub } from "../teamwork/TeamWorkHub";
import { TicketReview, useTicketReview } from "../teamwork/TicketReview";

const image = {
  mime: "image/png", name: "before.png",
  base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=",
} as const;
const draft = { type: "uiReview.create", title: "按钮轮廓", before: image, after: { ...image, name: "after.png" } } as const;
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const snapshot = () => useFlowStore.getState().snapshot;
let root: string;
let server: FlowServerHandle;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "flow-ui-interactions-"));
  server = await createFlowServer({ dataDir: join(root, "data"), port: 0 });
});

afterEach(async () => {
  cleanup();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useTicketReview.setState({}, true);
  useTicketScope.setState({ scope: "project" });
  await server?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
});

async function project(title = "导航焦点") {
  const { mainWorktree: wt } = await server.executeCommand({
    type: "project.import", repoPath: mkdtempSync(join(root, "project-")),
  });
  const projectId = wt.projectId;
  const { ticket } = await server.executeCommand({ type: "ticket.create", projectId, title, priority: "P1",
    useCase: "键盘导航", acceptance: ["焦点可见"], uiVerify: { mode: "split_preview", baselineNote: "检查焦点轮廓" } });
  return { wt, ticket, projectId, ticketId: ticket.id };
}

// Use the real command handlers and snapshot stream, without a running Electron shell.
function mount(wtId: string, reviewTicketId?: string) {
  function Surface() {
    const { activeNav, selectedWorktreeId, snapshot } = useFlowStore();
    const worktree = snapshot.worktrees.find(w => w.id === selectedWorktreeId)!;
    return activeNav === "workspace" ? createElement(TicketReview, { wt: worktree }) :
      createElement(TeamWorkHub, { worktree, roleBots: [], teamRooms: [], teamPipelines: [] });
  }
  if (reviewTicketId) useTicketReview.setState({ target: { wtId, ticketId: reviewTicketId } });
  const dispatchCommand = vi.fn(server.executeCommand);
  useFlowStore.setState({
    snapshot: server.store.getSnapshot(), connected: true, selectedWorktreeId: wtId, refreshDiff: vi.fn(),
    activeNav: reviewTicketId ? "workspace" : "teamwork", dispatchCommand,
  });
  server.store.subscribe((_, snapshot) => useFlowStore.setState({ snapshot }));
  render(createElement(Surface));
  return dispatchCommand;
}

it("switches comparison modes, adjusts the split, flips, and clears combined filters", async () => {
  const { wt, projectId, ticketId } = await project();
  await server.executeCommand({ ...draft, projectId, ticketId });
  const { item } = await server.executeCommand({ ...draft, projectId, title: "输入框" });
  await server.executeCommand({ type: "uiReview.decide", projectId, itemId: item.id, decision: "approved" });
  mount(wt.id);
  click("UI 评审 (2)");
  change("优先级", "P1");
  expect(screen.getByRole("heading", { name: draft.title })).toBeTruthy();
  change("评审状态", "approved");
  expect(screen.getByText("没有匹配的评审项")).toBeTruthy();
  click("清除筛选");
  change("搜索标题或 ID", "输入");
  expect(screen.getByRole("heading", { name: "输入框" })).toBeTruthy();
  await waitFor(() => expect(screen.queryByText("正在读取截图…")).toBeNull());
  expect(button("Side by side").getAttribute("aria-pressed")).toBe("true");
  click("Slider");
  const slider = screen.getByRole("slider");
  fireEvent.keyDown(slider, { key: "ArrowRight" });
  expect(slider.getAttribute("aria-valuenow")).toBe("51");
  click("Flip");
  click("正在显示 Before，切换图片");
  expect(button("正在显示 After，切换图片")).toBeTruthy();
  click("Side by side");
  expect(screen.getByRole("group", { name: "Side by side" })).toBeTruthy();
});

it("creates a linked pair from the drawer, jumps back to its ticket and deletes it", async () => {
  const { wt, ticket, ticketId } = await project();
  mount(wt.id);
  fireEvent.click(screen.getByText(ticket.title));
  const drawer = () => within(screen.getByLabelText("单子详情 " + ticketId));
  expect(drawer().getByRole("button", { name: "UI 评审 (0)" }).hasAttribute("disabled")).toBe(true);
  click("新建 UI 评审");
  const form = within(screen.getByRole("dialog", { name: "新建 UI 评审项" }));
  expect(form.getByDisplayValue(ticket.title)).toBeTruthy();
  expect(form.getByDisplayValue("检查焦点轮廓")).toBeTruthy();
  expect((form.getByRole("combobox") as HTMLSelectElement).value).toBe(ticketId);
  for (const side of ["Before", "After"]) {
    const file = new File([Uint8Array.from(Buffer.from(image.base64, "base64"))], side + ".png", { type: image.mime });
    fireEvent.change(form.getByLabelText(side + " 文件"), { target: { files: [file] } });
  }
  await waitFor(() => expect(button("创建评审项").hasAttribute("disabled")).toBe(false));
  click("创建评审项");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(snapshot().uiReviewItems).toMatchObject([{ title: ticket.title, ticketId, decision: "pending",
    before: { name: "Before.png" }, after: { name: "After.png" } }]);
  click("查看单子 " + ticketId);
  fireEvent.click(drawer().getByRole("button", { name: "UI 评审 (1)" }));
  click("删除评审项");
  click("确认删除");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(snapshot().uiReviewItems).toHaveLength(0);
  expect(snapshot().teamTickets).toEqual([ticket]);
  click("查看单子 " + ticketId);
  expect(drawer().getByRole("button", { name: "UI 评审 (0)" })).toBeTruthy();
});

it("opens only the acceptance bar's linked reviews and synchronizes explicit decisions with a status guard", async () => {
  const { wt, projectId, ticketId } = await project();
  await server.executeCommand({ type: "ticket.update", projectId, ticketId, status: "in_review" });
  await server.executeCommand({ ...draft, projectId, ticketId });
  await server.executeCommand({ ...draft, projectId, title: "独立项" });
  const dispatch = mount(wt.id, ticketId);
  click("UI 评审 (1)");
  expect(screen.queryByText("独立项")).toBeNull();
  await waitFor(() => expect(button("需修改").hasAttribute("disabled")).toBe(false));
  change("决策意见", "加粗");
  click("需修改");
  await waitFor(() => expect(button("Undo").hasAttribute("disabled")).toBe(false));
  expect(snapshot().teamTickets[0].status).toBe("in_review");
  click("Undo");
  await waitFor(() => expect(snapshot().uiReviewItems.find(i => i.ticketId)?.decision).toBe("pending"));
  expect((screen.getByLabelText("决策意见") as HTMLInputElement).value).toBe("");
  for (const [decision, action, expectedStatus, status] of [
    ["需修改", "同步打回 · 修改", "in_review", "in_progress"],
    ["通过", "同步通过 · 结单", "in_progress", "done"],
    ["拒绝", "同步打回 · 修改", "done", "in_progress"],
  ]) {
    await waitFor(() => expect(button(decision).hasAttribute("disabled")).toBe(false));
    click(decision);
    await waitFor(() => expect(button(decision).getAttribute("aria-pressed")).toBe("true"));
    click(/Decisions/);
    click(action);
    expect(dispatch).toHaveBeenCalledWith({ type: "ticket.update", projectId, ticketId, expectedStatus, status });
    await waitFor(() => expect(snapshot().teamTickets[0].status).toBe(status));
    click("关闭");
  }
  click("清除单子筛选");
  expect(screen.getByText("独立项")).toBeTruthy();
});

it("keeps same-numbered tickets in different projects separate in the all-project view", async () => {
  const first = await project("甲单");
  const second = await project("乙单");
  expect(first.ticketId).toBe(second.ticketId);
  for (const { projectId, ticketId, ticket } of [first, second]) {
    await server.executeCommand({ ...draft, title: ticket.title + "对比", projectId, ticketId });
  }
  useTicketScope.setState({ scope: "all" });
  mount(first.wt.id);
  fireEvent.click(screen.getByText(second.ticket.title));
  fireEvent.click(within(screen.getByLabelText("关联 UI 评审")).getByRole("button", { name: "UI 评审 (1)" }));
  expect(screen.getByRole("heading", { name: "乙单对比" })).toBeTruthy();
  click("查看单子 " + second.ticketId);
  expect(screen.getByDisplayValue(second.ticket.title)).toBeTruthy();
});

it("syncs a local ticket independently and opens its details from Decisions", async () => {
  const { wt, projectId, ticket } = await project();
  const { tempTicket } = await server.executeCommand({
    type: "ticket.temp.create", projectId, title: "本地主题", summary: "颜色偏暗",
  });
  const { item } = await server.executeCommand({ ...draft, projectId, ticketId: tempTicket.id });
  await server.executeCommand({ type: "uiReview.decide", projectId, itemId: item.id, decision: "changes_requested" });
  mount(wt.id);
  click("UI 评审 (1)");
  click(/Decisions/);
  click("同步打回 · 修改");
  await waitFor(() => expect(snapshot().localTempTickets[0].status).toBe("local_fixing"));
  expect(snapshot().teamTickets).toEqual([ticket]);
  const panel = within(screen.getByRole("dialog"));
  fireEvent.click(panel.getByRole("button", { name: "查看单子 " + tempTicket.id }));
  expect(screen.getByDisplayValue(tempTicket.summary)).toBeTruthy();
});

it("renders multi-image gallery with filmstrip, grid overview, and lightbox navigation", async () => {
  const { wt, projectId, ticketId } = await project("多图画廊");
  await server.executeCommand({
    type: "uiReview.create",
    projectId,
    ticketId,
    kind: "gallery",
    title: "渲染状态集",
    description: "覆盖三态渲染",
    frames: [
      { image: { ...image, name: "01-idle.png" }, label: "默认态", sourcePath: "shots/01-idle.png" },
      { image: { ...image, name: "02-hover.png" }, label: "悬停态", sourcePath: "shots/02-hover.png" },
      { image: { ...image, name: "03-active.png" }, label: "激活态", sourcePath: "shots/03-active.png" },
    ],
  });
  mount(wt.id);
  click("UI 评审 (1)");
  await waitFor(() => expect(screen.queryByText("正在读取截图…")).toBeNull());

  // Filmstrip mode by default
  expect(button("胶片条视图").getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("region", { name: "当前帧 默认态" })).toBeTruthy();
  const filmstrip = within(screen.getByRole("list", { name: "横向缩略图胶片条" }));
  fireEvent.click(filmstrip.getByRole("listitem", { name: "选择第 2 帧 悬停态" }));
  expect(screen.getByRole("region", { name: "当前帧 悬停态" })).toBeTruthy();

  // Switch to grid overview
  click("网格总览");
  expect(button("网格总览").getAttribute("aria-pressed")).toBe("true");
  const grid = within(screen.getByRole("list", { name: "网格总览" }));
  expect(grid.getAllByRole("listitem")).toHaveLength(3);

  // Open lightbox from grid card and navigate with controls & keyboard
  fireEvent.click(grid.getByRole("button", { name: "在大图灯箱打开第 1 帧 默认态" }));
  const lightbox = within(screen.getByRole("dialog", { name: /大图灯箱/ }));
  expect(lightbox.getByText("1 / 3")).toBeTruthy();
  fireEvent.click(lightbox.getByRole("button", { name: "下一帧" }));
  expect(lightbox.getByText("2 / 3")).toBeTruthy();
  fireEvent.keyDown(window, { key: "ArrowRight" });
  expect(lightbox.getByText("3 / 3")).toBeTruthy();
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  expect(lightbox.getByText("2 / 3")).toBeTruthy();
  fireEvent.click(lightbox.getByRole("button", { name: "关闭" }));
  expect(screen.queryByRole("dialog", { name: /大图灯箱/ })).toBeNull();
});

it("creates and edits a multi-image gallery via drag/drop, workspace candidates, and frame labels", async () => {
  const { wt, projectId, ticketId } = await project("工作区画廊采集");
  mkdirSync(join(wt.path, "shots"), { recursive: true });
  const pngBytes = Uint8Array.from(Buffer.from(image.base64, "base64"));
  writeFileSync(join(wt.path, "shots", "01-desktop.png"), pngBytes);
  writeFileSync(join(wt.path, "shots", "02-mobile.png"), pngBytes);

  mount(wt.id);
  click("UI 评审 (0)");
  click("新建评审项");
  const form = within(screen.getByRole("dialog", { name: "新建 UI 评审项" }));
  fireEvent.click(form.getByRole("button", { name: "多图画廊" }));
  fireEvent.change(form.getByLabelText("评审标题"), { target: { value: "多端渲染核对" } });
  fireEvent.change(form.getByRole("combobox"), { target: { value: ticketId } });

  // Drop multiple images onto gallery dropzone, then paste an additional image
  const dropFileA = new File([pngBytes], "first-shot.png", { type: image.mime });
  const dropFileB = new File([pngBytes], "second-shot.png", { type: image.mime });
  const dropzone = form.getByRole("group", { name: "拖入或粘贴多张画廊截图" });
  fireEvent.drop(dropzone, {
    dataTransfer: { files: [dropFileA, dropFileB] },
  });
  await waitFor(() => expect(form.getByLabelText("第 2 帧标签")).toBeTruthy());

  const pastedFile = new File([pngBytes], "pasted-shot.png", { type: image.mime });
  fireEvent.paste(dropzone, {
    clipboardData: { files: [pastedFile] },
  });
  await waitFor(() => expect(form.getByLabelText("第 3 帧标签")).toBeTruthy());

  // Open workspace screenshot candidates picker, check a file, and import
  fireEvent.click(form.getByRole("button", { name: "从工作区截图候选勾选" }));
  await waitFor(() => expect(form.getByLabelText("选择工作区截图 shots/01-desktop.png")).toBeTruthy());
  fireEvent.click(form.getByLabelText("选择工作区截图 shots/01-desktop.png"));
  fireEvent.click(form.getByRole("button", { name: "导入所选 (1)" }));
  await waitFor(() => expect(form.getByLabelText("第 4 帧标签")).toBeTruthy());

  // Edit frame labels and reorder the 4th frame up
  fireEvent.change(form.getByLabelText("第 1 帧标签"), { target: { value: "首屏渲染" } });
  fireEvent.change(form.getByLabelText("第 4 帧标签"), { target: { value: "桌面端候选" } });
  fireEvent.click(form.getByRole("button", { name: "上移第 4 帧" }));

  fireEvent.click(form.getByRole("button", { name: "创建评审项" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  expect(snapshot().uiReviewItems).toMatchObject([{
    kind: "gallery",
    title: "多端渲染核对",
    ticketId,
    decision: "pending",
    frames: [
      { label: "首屏渲染" },
      { label: "second-shot" },
      { label: "桌面端候选", sourcePath: "shots/01-desktop.png" },
      { label: "pasted-shot" },
    ],
  }]);

  // Approve item, then edit ONLY a frame label -> existing decision must be preserved
  await waitFor(() => expect(button("通过").hasAttribute("disabled")).toBe(false));
  click("通过");
  await waitFor(() => expect(snapshot().uiReviewItems[0].decision).toBe("approved"));

  click("编辑评审项");
  const editForm = within(screen.getByRole("dialog", { name: "编辑 UI 评审项" }));
  fireEvent.change(editForm.getByLabelText("第 1 帧标签"), { target: { value: "首屏定稿" } });
  fireEvent.click(editForm.getByRole("button", { name: "保存修改" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  expect(snapshot().uiReviewItems[0]).toMatchObject({
    decision: "approved",
    frames: [
      { label: "首屏定稿" },
      { label: "second-shot" },
      { label: "桌面端候选" },
      { label: "pasted-shot" },
    ],
  });
});

it("filters unchanged static images in UiReviewFormDialog for Git repos and keeps manual browse-all unchecked", async () => {
  const repoPath = mkdtempSync(join(root, "git-form-repo-"));
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: repoPath,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Flow Test",
      GIT_AUTHOR_EMAIL: "test@flow.local",
      GIT_COMMITTER_NAME: "Flow Test",
      GIT_COMMITTER_EMAIL: "test@flow.local",
    },
  });
  const pngBytes = Uint8Array.from(Buffer.from(image.base64, "base64"));
  git("init", "-b", "main");
  mkdirSync(join(repoPath, "assets"), { recursive: true });
  writeFileSync(join(repoPath, "assets", "static-icon.png"), pngBytes);
  git("add", ".");
  git("commit", "-m", "add static icon");

  const { mainWorktree: wt } = await server.executeCommand({ type: "project.import", repoPath });
  mount(wt.id);
  click("UI 评审 (0)");
  click("新建评审项");
  const form = within(screen.getByRole("dialog", { name: "新建 UI 评审项" }));
  fireEvent.click(form.getByRole("button", { name: "多图画廊" }));
  fireEvent.click(form.getByRole("button", { name: "从工作区截图候选勾选" }));

  // Clean Git repo -> default scan hides static icon and offers browse-all secondary entry
  await waitFor(() => {
    expect(form.getByRole("button", { name: "浏览仓库全部图片" })).toBeTruthy();
  });
  expect(form.queryByLabelText("选择工作区截图 assets/static-icon.png")).toBeNull();

  // Clicking browse-all displays historical asset unchecked by default
  fireEvent.click(form.getByRole("button", { name: "浏览仓库全部图片" }));
  const staticCheck = await form.findByLabelText("选择工作区截图 assets/static-icon.png") as HTMLInputElement;
  expect(staticCheck.checked).toBe(false);
  expect(form.getByRole("button", { name: "导入所选 (0)" }).hasAttribute("disabled")).toBe(true);

  // Adding a new real screenshot and switching back to ticket-only mode pre-selects ONLY the new screenshot
  mkdirSync(join(repoPath, "shots"), { recursive: true });
  writeFileSync(join(repoPath, "shots", "new-ui.png"), pngBytes);
  fireEvent.click(form.getByRole("button", { name: "仅看本单产物" }));
  const newCheck = await form.findByLabelText("选择工作区截图 shots/new-ui.png") as HTMLInputElement;
  expect(newCheck.checked).toBe(true);
  expect(form.queryByLabelText("选择工作区截图 assets/static-icon.png")).toBeNull();
  expect(form.getByRole("button", { name: "导入所选 (1)" }).hasAttribute("disabled")).toBe(false);
});
