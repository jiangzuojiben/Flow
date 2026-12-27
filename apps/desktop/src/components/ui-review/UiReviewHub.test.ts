/// <reference lib="dom.asynciterable" />
// @vitest-environment happy-dom
import { mkdtempSync, rmSync } from "node:fs";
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
