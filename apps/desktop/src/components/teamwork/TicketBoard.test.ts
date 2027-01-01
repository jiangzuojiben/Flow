/// <reference lib="dom.asynciterable" />
// @vitest-environment happy-dom
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EpicAutoRunRecord, EpicDeliveryState, TeamMemberRecord, WorktreeRecord } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "../../../../server/src/server";
import { useFlowStore, useTicketScope } from "../../store/useFlowStore";
import { Chat } from "../../workbench/Chat";
import { useBuffers } from "../../workbench/desk";
import { COLUMN_PREFS_KEY, DEFAULT_COLUMN_PREFS, isCompletedEpicPendingDelivery, TicketBoard } from "./TicketBoard";
import { DEFAULT_REJECT_REASON, TicketReview, useTicketReview } from "./TicketReview";
import { ticketBrief } from "./ticketShared";

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=";

let root: string;
let server: FlowServerHandle;
let projectCounter = 0;

beforeEach(async () => {
  localStorage.clear();
  root = mkdtempSync(join(tmpdir(), "flow-ticket-board-ui-"));
  server = await createFlowServer({ dataDir: join(root, "data"), port: 0 });
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useTicketReview.setState({}, true);
  useTicketScope.setState({ scope: "project" });
  await server?.close();
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 });
  } catch { /* Windows temp handle cleanup best-effort */ }
});

async function createProject() {
  const repoPath = mkdtempSync(join(root, `proj-${++projectCounter}-`));
  const { project, mainWorktree } = await server.executeCommand({
    type: "project.import",
    repoPath,
  });
  return { project, wt: mainWorktree, projectId: project.id };
}

function mountBoard(
  wtId: string,
  options?: {
    members?: TeamMemberRecord[];
    selfOverride?: TeamMemberRecord;
    paired?: boolean;
    connected?: boolean;
  },
) {
  const applySnapshot = (baseSnap: ReturnType<FlowServerHandle["store"]["getSnapshot"]>) => {
    const teamHub = options
      ? {
          ...baseSnap.teamHub,
          paired: options.paired ?? baseSnap.teamHub.paired,
          connected: options.connected ?? baseSnap.teamHub.connected,
          self: options.selfOverride ?? baseSnap.teamHub.self,
          members: options.members ?? baseSnap.teamHub.members,
        }
      : baseSnap.teamHub;
    return { ...baseSnap, teamHub };
  };

  function BoardSurface() {
    const snap = useFlowStore(s => s.snapshot);
    const wt = snap.worktrees.find(w => w.id === wtId)!;
    const epics = snap.ticketEpics.filter(e => e.projectId === wt.projectId);
    const tickets = snap.teamTickets.filter(t => t.projectId === wt.projectId);
    const temps = snap.localTempTickets.filter(t => t.projectId === wt.projectId);
    return createElement(TicketBoard, { wt, scope: "project", epics, tickets, temps });
  }

  const dispatchCommand = vi.fn(server.executeCommand);
  useFlowStore.setState({
    snapshot: applySnapshot(server.store.getSnapshot()),
    connected: true,
    selectedWorktreeId: wtId,
    activeNav: "teamwork",
    refreshDiff: vi.fn(),
    dispatchCommand,
  });
  const unsub = server.store.subscribe((_, nextSnap) => {
    useFlowStore.setState({ snapshot: applySnapshot(nextSnap) });
  });
  const rendered = render(createElement(BoardSurface));
  return { ...rendered, dispatchCommand, unsub };
}

function mountReview(wtId: string, ticketId: string) {
  function ReviewSurface() {
    const snap = useFlowStore(s => s.snapshot);
    const wt = snap.worktrees.find(w => w.id === wtId)!;
    return createElement(TicketReview, { wt });
  }

  useTicketReview.setState({ target: { wtId, ticketId } });
  const dispatchCommand = vi.fn(server.executeCommand);
  useFlowStore.setState({
    snapshot: server.store.getSnapshot(),
    connected: true,
    selectedWorktreeId: wtId,
    activeNav: "workspace",
    refreshDiff: vi.fn(),
    dispatchCommand,
  });
  const unsub = server.store.subscribe((_, nextSnap) => {
    useFlowStore.setState({ snapshot: nextSnap });
  });
  const rendered = render(createElement(ReviewSurface));
  return { ...rendered, dispatchCommand, unsub };
}

describe("TicketBoard, TicketDrawer & TicketReview E-14 regression suite", () => {
  it("supports end-to-end ticket kinds and temp-to-formal kind inheritance with default reporter/reviewer", async () => {
    const { wt, projectId } = await createProject();
    const selfName = server.tickets.currentMemberName;
    const { unsub } = mountBoard(wt.id);
    try {
      // 1. Create a formal ticket via QuickTicketDialog with explicit kind "task"
      fireEvent.click(screen.getByRole("button", { name: /^新建单子$/ }));
      const quickDialog = within(screen.getByRole("dialog", { name: "新建正式单" }));
      fireEvent.change(quickDialog.getByLabelText("单子标题"), { target: { value: "补齐发布检查清单" } });
      fireEvent.change(quickDialog.getByLabelText("类别"), { target: { value: "task" } });
      fireEvent.click(quickDialog.getByRole("button", { name: "创建正式单" }));

      await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建正式单" })).toBeNull());
      const createdFormal = server.store.getSnapshot().teamTickets.find(t => t.title === "补齐发布检查清单")!;
      expect(createdFormal.kind).toBe("task");
      expect(createdFormal.reporter).toBe(selfName);
      expect(createdFormal.reviewer).toBe(selfName);

      // 2. Create a local Demo ticket with kind "polish" and publish formal ticket inheriting "polish"
      fireEvent.click(screen.getByRole("button", { name: /^Demo 单$/ }));
      const tempDialog = within(screen.getByRole("dialog", { name: "新建 Demo 单" }));
      fireEvent.change(tempDialog.getByLabelText("标题"), { target: { value: "优化列表行距" } });
      fireEvent.change(tempDialog.getByLabelText("Demo 验证目标与说明"), { target: { value: "表格在高分屏略拥挤" } });
      fireEvent.change(tempDialog.getByLabelText("类别"), { target: { value: "polish" } });
      fireEvent.click(tempDialog.getByRole("button", { name: "创建 Demo 单" }));

      await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建 Demo 单" })).toBeNull());
      const temp = server.store.getSnapshot().localTempTickets.find(t => t.title === "优化列表行距")!;
      expect(temp.kind).toBe("polish");

      // Publish formal ticket from Demo card
      fireEvent.click(screen.getByRole("button", { name: "发布正式单" }));
      const handoffDialog = within(screen.getByRole("dialog", { name: `发布正式单 · ${temp.id}` }));
      expect((handoffDialog.getByLabelText("类别") as HTMLSelectElement).value).toBe("polish");
      fireEvent.change(handoffDialog.getByLabelText("负责人"), { target: { value: "DevBob" } });
      fireEvent.change(handoffDialog.getByLabelText("验收项"), { target: { value: "行距对齐设计稿" } });
      fireEvent.click(handoffDialog.getByRole("button", { name: "确认发布正式单" }));

      await waitFor(() => expect(screen.queryByRole("dialog", { name: `发布正式单 · ${temp.id}` })).toBeNull());
      const spawned = server.store.getSnapshot().teamTickets.find(t => t.linkedTempRef?.tempId === temp.id)!;
      expect(spawned).toMatchObject({
        kind: "polish",
        assignee: "DevBob",
        reporter: selfName,
        reviewer: selfName,
      });

      // 3. Legacy temp ticket without kind defaults to "bug" and inherits "bug" on spawnFormal
      const now = "2026-01-01T00:00:00.000Z";
      server.store.db.prepare("INSERT INTO local_temp_tickets VALUES (?, ?, ?)").run(
        projectId,
        "TMP-88",
        JSON.stringify({
          id: "TMP-88",
          projectId,
          title: "旧版临时缺陷单",
          summary: "旧记录无 kind 字段",
          status: "pending_handoff",
          priority: "P0",
          createdAt: now,
          updatedAt: now,
        }),
      );
      const spawnedLegacy = await server.executeCommand({
        type: "ticket.temp.spawnFormal",
        projectId,
        tempTicketId: "TMP-88",
        title: "旧临时单继承 bug",
        priority: "P0",
        useCase: "默认继承 bug 类别",
        assignee: "DevBob",
        acceptance: ["确认类别为 bug"],
      });
      expect(spawnedLegacy.formalTicket.kind).toBe("bug");
    } finally {
      unsub();
    }
  });

  it("handles legacy reporter/reviewer fallback, '我提的单子' preset, multi-dim filters, grouping & sorting", async () => {
    const { wt, projectId } = await createProject();
    const selfName = server.tickets.currentMemberName;

    // Ticket 1: reported & reviewed by self, in_review, P2
    const t1 = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      title: "我提的待验收需求",
      kind: "feature",
      priority: "P2",
      useCase: "自己提单且自己验收",
      assignee: "DevA",
      tags: ["core"],
      acceptance: ["功能正常"],
    })).ticket;
    await server.executeCommand({ type: "ticket.update", projectId, ticketId: t1.id, status: "in_review" });

    // Ticket 2: bug, P0, reported by Alice, reviewed by Bob, tag "regression"
    const t2 = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicId: t1.epicId,
      title: "崩溃修复缺陷",
      kind: "bug",
      priority: "P0",
      useCase: "修复空指针异常",
      assignee: "Carol",
      reporter: "Alice",
      reviewer: "Bob",
      tags: ["regression"],
      acceptance: ["不再崩溃"],
    })).ticket;

    // Ticket 3: simulate legacy ticket without reporter/reviewer falling back to epic.createdBy
    const now = "2026-01-02T00:00:00.000Z";
    const legacyEpic = {
      id: "E-09",
      projectId,
      title: "历史母单",
      summary: "旧单回退验证",
      createdBy: "LegacyLead",
      createdAt: now,
      updatedAt: now,
    };
    const legacyTicket = {
      id: "E-09-T1",
      epicId: "E-09",
      projectId,
      title: "旧单无提单人和验收人",
      priority: "P1" as const,
      status: "in_progress" as const,
      assignee: "DevB",
      useCase: "回退到母单创建人",
      dependsOn: [],
      acceptance: [{ id: "acc-1", text: "正常回退", checked: false }],
      createdAt: now,
      updatedAt: now,
    };
    const snapBefore = server.store.getSnapshot();
    server.store.replaceTickets(
      projectId,
      [...snapBefore.ticketEpics.filter(e => e.projectId === projectId), legacyEpic],
      [...snapBefore.teamTickets.filter(t => t.projectId === projectId), legacyTicket],
      "ticket.loaded",
    );

    const { unsub } = mountBoard(wt.id);
    try {
      // Legacy fallback displays LegacyLead as both reviewer and reporter on the row
      const legacyRow = document.getElementById(`formal-${projectId}-E-09-T1`)!;
      expect(legacyRow).toBeTruthy();
      expect(within(legacyRow).getByTitle(/验收人：LegacyLead（默认回退/)).toBeTruthy();
      // Reporter column is off by default; enable it via 列设置 to verify fallback cell
      fireEvent.click(screen.getByRole("button", { name: "列设置" }));
      fireEvent.click(within(screen.getByRole("dialog", { name: "列设置面板" })).getByRole("checkbox", { name: "提单人" }));
      fireEvent.click(screen.getByRole("button", { name: "列设置" }));
      expect(within(legacyRow).getByTitle("提单人：LegacyLead")).toBeTruthy();

      // "我提的单子" preset shows only t1
      fireEvent.click(screen.getByRole("tab", { name: /我提的单子/ }));
      expect(screen.getByText("我提的待验收需求")).toBeTruthy();
      expect(screen.queryByText("崩溃修复缺陷")).toBeNull();
      expect(screen.queryByText("旧单无提单人和验收人")).toBeNull();

      // "待验收" preset highlights "待我验收"
      fireEvent.click(screen.getByRole("tab", { name: /待验收/ }));
      expect(screen.getByText(/有 1 张单子待你验收/)).toBeTruthy();
      expect(screen.getByText("我提的待验收需求")).toBeTruthy();

      // Back to "全部单子" and verify multi-dim MultiSelectFilter popovers (kind + tag + reporter)
      fireEvent.click(screen.getByRole("tab", { name: /全部单子/ }));
      fireEvent.click(screen.getByRole("button", { name: "类别筛选" }));
      const kindDialog = within(screen.getByRole("dialog", { name: "类别筛选面板" }));
      fireEvent.click(kindDialog.getByRole("checkbox", { name: "缺陷" }));
      expect(screen.getByText("崩溃修复缺陷")).toBeTruthy();
      expect(screen.queryByText("我提的待验收需求")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "清除类别筛选" }));
      fireEvent.click(screen.getByRole("button", { name: "标签筛选" }));
      const tagDialog = within(screen.getByRole("dialog", { name: "标签筛选面板" }));
      fireEvent.click(tagDialog.getByRole("checkbox", { name: "#regression" }));
      expect(screen.getByText("崩溃修复缺陷")).toBeTruthy();
      expect(screen.queryByText("我提的待验收需求")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "重置筛选" }));
      fireEvent.click(screen.getByRole("button", { name: "提单人筛选" }));
      const reporterDialog = within(screen.getByRole("dialog", { name: "提单人筛选面板" }));
      fireEvent.click(reporterDialog.getByRole("checkbox", { name: "LegacyLead" }));
      expect(screen.getByText("旧单无提单人和验收人")).toBeTruthy();
      expect(screen.queryByText("崩溃修复缺陷")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "重置筛选" }));

      // Grouping modes: status -> reporter -> flat
      fireEvent.change(screen.getByLabelText("分组方式"), { target: { value: "status" } });
      expect(localStorage.getItem("flow.ticketGroupBy")).toBe("status");
      expect(screen.getByRole("button", { name: /待认领/ })).toBeTruthy();
      expect(screen.getByRole("button", { name: /待验收/ })).toBeTruthy();

      fireEvent.change(screen.getByLabelText("分组方式"), { target: { value: "reporter" } });
      expect(screen.getByRole("button", { name: new RegExp(`提单人：${selfName}`) })).toBeTruthy();
      expect(screen.getByRole("button", { name: /提单人：LegacyLead/ })).toBeTruthy();

      // Flat grouping + priority sorting puts P0 (t2) before P1 (legacy) before P2 (t1)
      fireEvent.change(screen.getByLabelText("分组方式"), { target: { value: "flat" } });
      fireEvent.change(screen.getByLabelText("排序方式"), { target: { value: "priority" } });
      expect(localStorage.getItem("flow.ticketSortBy")).toBe("priority");

      const bodyRows = Array.from(document.querySelectorAll("tbody.bitable-flat-body tr.bitable-row"));
      expect(bodyRows.map(r => r.id)).toEqual([
        `formal-${projectId}-${t2.id}`,
        `formal-${projectId}-E-09-T1`,
        `formal-${projectId}-${t1.id}`,
      ]);
    } finally {
      unsub();
    }
  });

  it("supports horizontal workflow stepper, Markdown description, and post-creation attachment upload/preview/delete in TicketDrawer", async () => {
    const { wt, projectId } = await createProject();
    const { ticket } = await server.executeCommand({
      type: "ticket.create",
      projectId,
      title: "抽屉流程条与附件测试",
      kind: "feature",
      priority: "P1",
      useCase: "验证抽屉工作流和贴图",
      acceptance: ["流程条可点", "附件可补传可删除"],
    });

    const { unsub } = mountBoard(wt.id);
    try {
      fireEvent.click(screen.getByText(ticket.title));
      const drawer = within(screen.getByLabelText(`单子详情 ${ticket.id}`));

      // 1. Horizontal 4-stage workflow stepper direct status transitions
      const stepper = within(drawer.getByRole("navigation", { name: "单子状态流程" }));
      expect(stepper.getByRole("button", { name: /待认领/ }).getAttribute("aria-current")).toBe("step");

      fireEvent.click(stepper.getByRole("button", { name: /待验收/ }));
      await waitFor(() => {
        expect(stepper.getByRole("button", { name: /待验收/ }).getAttribute("aria-current")).toBe("step");
      });
      expect(stepper.getByRole("button", { name: /待认领/ }).getAttribute("data-state")).toBe("passed");
      expect(stepper.getByRole("button", { name: /开发中/ }).getAttribute("data-state")).toBe("passed");
      expect(drawer.getByText("当前验收人")).toBeTruthy();

      // 2. Markdown description edit -> save -> preview
      fireEvent.click(drawer.getByRole("button", { name: "编辑" }));
      fireEvent.change(drawer.getByLabelText("正文描述"), {
        target: { value: "## 实现方案\n\n- [x] 支持 Markdown 渲染" },
      });
      fireEvent.click(drawer.getByRole("button", { name: /保存修改/ }));
      await waitFor(() => {
        expect(server.store.getSnapshot().teamTickets.find(t => t.id === ticket.id)?.description).toContain("## 实现方案");
      });
      fireEvent.click(drawer.getByRole("button", { name: "预览" }));
      expect(drawer.getByRole("heading", { name: "实现方案" })).toBeTruthy();

      // 3. Post-creation attachment upload (PNG + text) -> thumbnail grid -> lightbox -> delete
      const fileInput = drawer.getByLabelText("补传单子附件") as HTMLInputElement;
      const pngFile = new File([Uint8Array.from(Buffer.from(PNG_BASE64, "base64"))], "ui-shot.png", { type: "image/png" });
      const txtFile = new File(["repro log line 1"], "repro.log", { type: "text/plain" });
      fireEvent.change(fileInput, { target: { files: [pngFile, txtFile] } });

      await waitFor(() => {
        expect(drawer.getByRole("img", { name: "ui-shot.png" })).toBeTruthy();
        expect(drawer.getByText("repro.log")).toBeTruthy();
      });

      // Click thumbnail to open lightbox modal
      fireEvent.click(drawer.getByRole("img", { name: "ui-shot.png" }));
      const lightbox = within(screen.getByRole("dialog", { name: "ui-shot.png" }));
      expect(lightbox.getByRole("img", { name: "ui-shot.png" })).toBeTruthy();
      fireEvent.click(lightbox.getAllByRole("button", { name: "关闭" })[0]);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "ui-shot.png" })).toBeNull());

      // Delete uploaded image attachment
      fireEvent.click(drawer.getByRole("button", { name: "删除附件 ui-shot.png" }));
      await waitFor(() => {
        expect(drawer.queryByRole("img", { name: "ui-shot.png" })).toBeNull();
      });
      expect(server.store.getSnapshot().teamTickets.find(t => t.id === ticket.id)?.attachments?.map(a => a.name)).toEqual(["repro.log"]);
    } finally {
      unsub();
    }
  });

  it("supports comment stream with @member autocomplete, Ctrl+Enter submit, and drawer reject writing highlighted reject comment", async () => {
    const { wt, projectId } = await createProject();
    const selfName = server.tickets.currentMemberName;
    const members: TeamMemberRecord[] = [
      { id: "m-self", name: selfName, handle: "me", online: true, lastSeenAt: "2026-01-01T00:00:00.000Z" },
      { id: "m-alice", name: "Alice", handle: "alice-dev", online: true, lastSeenAt: "2026-01-01T00:00:00.000Z" },
      { id: "m-bob", name: "Bob", handle: "bob-qa", online: false, lastSeenAt: "2026-01-01T00:00:00.000Z" },
    ];

    const { ticket } = await server.executeCommand({
      type: "ticket.create",
      projectId,
      title: "评论流与打回联动",
      kind: "feature",
      priority: "P1",
      assignee: "Alice",
      useCase: "测试抽屉评论区与打回原因记录",
      acceptance: ["评论和打回记录清晰区分"],
    });
    await server.executeCommand({ type: "ticket.update", projectId, ticketId: ticket.id, status: "in_review" });

    const { unsub } = mountBoard(wt.id, {
      members,
      selfOverride: members[0],
      paired: true,
      connected: true,
    });
    try {
      fireEvent.click(screen.getByText(ticket.title));
      const drawer = within(screen.getByLabelText(`单子详情 ${ticket.id}`));

      // 1. Type @al to trigger team member autocomplete and select Alice via Enter
      const commentBox = drawer.getByLabelText("发表评论") as HTMLTextAreaElement;
      fireEvent.change(commentBox, { target: { value: "请 @al", selectionStart: 5 } });

      const listbox = within(drawer.getByRole("listbox", { name: "选择团队成员" }));
      expect(listbox.getByRole("option", { name: /Alice/ })).toBeTruthy();
      expect(listbox.queryByRole("option", { name: /Bob/ })).toBeNull();

      fireEvent.keyDown(commentBox, { key: "Enter" });
      expect(commentBox.value).toBe("请 @Alice ");
      expect(drawer.queryByRole("listbox", { name: "选择团队成员" })).toBeNull();

      // Append text and submit with Ctrl+Enter
      fireEvent.change(commentBox, { target: { value: "请 @Alice 确认验收细节", selectionStart: 15 } });
      fireEvent.keyDown(commentBox, { key: "Enter", ctrlKey: true });

      await waitFor(() => {
        const items = drawer.getAllByRole("listitem");
        expect(items.some(el => el.getAttribute("data-comment-kind") === "comment" && el.textContent?.includes("确认验收细节"))).toBe(true);
      });
      expect(commentBox.value).toBe("");

      // 2. Click 「打回修改」 in TicketDrawer -> enter reason -> confirm
      fireEvent.click(drawer.getByRole("button", { name: "打回修改" }));
      const rejectDialog = within(screen.getByRole("dialog", { name: `打回修改 · ${ticket.id}` }));
      fireEvent.click(rejectDialog.getByRole("button", { name: "+ 缺少边界处理或回归测试" }));
      const reasonInput = rejectDialog.getByLabelText("打回原因") as HTMLTextAreaElement;
      expect(reasonInput.value).toBe("缺少边界处理或回归测试");
      fireEvent.change(reasonInput, { target: { value: "缺少边界处理或回归测试，请补齐空态校验" } });
      fireEvent.click(rejectDialog.getByRole("button", { name: /确认打回/ }));

      await waitFor(() => expect(screen.queryByRole("dialog", { name: `打回修改 · ${ticket.id}` })).toBeNull());

      // Status switched back to in_progress & reject comment prominently highlighted in drawer comment stream
      const updated = server.store.getSnapshot().teamTickets.find(t => t.id === ticket.id)!;
      expect(updated.status).toBe("in_progress");
      expect(updated.comments).toHaveLength(2);
      expect(updated.comments?.[0]).toMatchObject({ kind: "comment", body: "请 @Alice 确认验收细节" });
      expect(updated.comments?.[1]).toMatchObject({ kind: "reject", body: "缺少边界处理或回归测试，请补齐空态校验" });

      const commentList = within(drawer.getByRole("list", { name: "单子评论列表" }));
      const items = commentList.getAllByRole("listitem");
      expect(items).toHaveLength(2);
      expect(items[0].getAttribute("data-comment-kind")).toBe("comment");
      expect(items[0].classList.contains("is-reject")).toBe(false);
      expect(items[1].getAttribute("data-comment-kind")).toBe("reject");
      expect(items[1].classList.contains("is-reject")).toBe(true);
      expect(within(items[1]).getByText("打回修改")).toBeTruthy();
      expect(within(items[1]).getByText(/请补齐空态校验/)).toBeTruthy();
      expect(drawer.getByText("含 1 条打回记录")).toBeTruthy();
    } finally {
      unsub();
    }
  });

  it("prompts for reject reason in TicketReview (including empty quick-confirm and Ctrl+Enter) and writes reject comment", async () => {
    const { wt, projectId } = await createProject();
    const { ticket } = await server.executeCommand({
      type: "ticket.create",
      projectId,
      title: "对比验收栏打回测试",
      kind: "bug",
      priority: "P0",
      useCase: "测试对比验收栏打回弹窗",
      acceptance: ["打回后写评论并切回开发中"],
    });
    await server.executeCommand({ type: "ticket.update", projectId, ticketId: ticket.id, status: "in_review" });

    // Case 1: Quick confirm with empty reason writes DEFAULT_REJECT_REASON
    const first = mountReview(wt.id, ticket.id);
    try {
      const reviewBar = within(screen.getByLabelText("单子对比验收栏"));
      fireEvent.click(reviewBar.getByRole("button", { name: "打回修改" }));
      const dialog = within(screen.getByRole("dialog", { name: `打回修改 · ${ticket.id}` }));
      fireEvent.click(dialog.getByRole("button", { name: /确认打回/ }));

      await waitFor(() => expect(screen.queryByLabelText("单子对比验收栏")).toBeNull());
      const afterQuick = server.store.getSnapshot().teamTickets.find(t => t.id === ticket.id)!;
      expect(afterQuick.status).toBe("in_progress");
      expect(afterQuick.comments).toHaveLength(1);
      expect(afterQuick.comments?.[0]).toMatchObject({ kind: "reject", body: DEFAULT_REJECT_REASON });
    } finally {
      first.unsub();
      cleanup();
    }

    // Case 2: Re-submit to in_review, then reject from TicketReview with custom reason via Ctrl+Enter
    await server.executeCommand({ type: "ticket.update", projectId, ticketId: ticket.id, status: "in_review" });
    const second = mountReview(wt.id, ticket.id);
    try {
      const reviewBar = within(screen.getByLabelText("单子对比验收栏"));
      fireEvent.click(reviewBar.getByRole("button", { name: "打回修改" }));
      const dialog = within(screen.getByRole("dialog", { name: `打回修改 · ${ticket.id}` }));
      const reasonInput = dialog.getByLabelText("打回原因");
      fireEvent.change(reasonInput, { target: { value: "浅色主题下对比度不足" } });
      fireEvent.keyDown(reasonInput, { key: "Enter", ctrlKey: true });

      await waitFor(() => expect(screen.queryByLabelText("单子对比验收栏")).toBeNull());
      const afterCustom = server.store.getSnapshot().teamTickets.find(t => t.id === ticket.id)!;
      expect(afterCustom.status).toBe("in_progress");
      expect(afterCustom.comments).toHaveLength(2);
      expect(afterCustom.comments?.[1]).toMatchObject({ kind: "reject", body: "浅色主题下对比度不足" });
    } finally {
      second.unsub();
    }
  });
});

describe("TicketBoard E-21-T2 multi-select filters, default hide-done, epic guardrails & kanban collapse", () => {
  it("supports MultiSelectFilter popover search, multi-select, select-all/clear, one-click clear and localStorage persistence", async () => {
    const { wt, projectId } = await createProject();
    await server.executeCommand({
      type: "ticket.create",
      projectId,
      title: "P0 缺陷单",
      kind: "bug",
      priority: "P0",
      useCase: "修复关键缺陷",
      assignee: "Alice",
      tags: ["urgent", "frontend"],
      acceptance: ["通过"],
    });
    const t2 = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      title: "P1 优化单",
      kind: "polish",
      priority: "P1",
      useCase: "体验打磨",
      assignee: "Bob",
      tags: ["ux", "frontend"],
      acceptance: ["通过"],
    })).ticket;
    await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicId: t2.epicId,
      title: "P3 任务单",
      kind: "task",
      priority: "P3",
      useCase: "工程杂项",
      assignee: "Carol",
      tags: ["infra"],
      acceptance: ["通过"],
    });

    const firstMount = mountBoard(wt.id);
    try {
      // All 7 filters are popover trigger buttons (not native selects)
      for (const name of ["类别筛选", "优先级筛选", "状态筛选", "负责人筛选", "验收人筛选", "提单人筛选", "标签筛选"]) {
        const el = screen.getByRole("button", { name });
        expect(el.tagName).toBe("BUTTON");
      }

      // Multi-select priorities P0 + P1 -> compact echo shows +1 and hides P3
      fireEvent.click(screen.getByRole("button", { name: "优先级筛选" }));
      const prioDialog = within(screen.getByRole("dialog", { name: "优先级筛选面板" }));
      fireEvent.click(prioDialog.getByRole("checkbox", { name: "P0" }));
      fireEvent.click(prioDialog.getByRole("checkbox", { name: "P1" }));
      expect(screen.getByRole("button", { name: "优先级筛选" }).textContent).toContain("+1");
      expect(screen.getByText("P0 缺陷单")).toBeTruthy();
      expect(screen.getByText("P1 优化单")).toBeTruthy();
      expect(screen.queryByText("P3 任务单")).toBeNull();

      // In-popover search + select-all on Tags
      fireEvent.click(screen.getByRole("button", { name: "标签筛选" }));
      const tagDialog = within(screen.getByRole("dialog", { name: "标签筛选面板" }));
      fireEvent.change(tagDialog.getByLabelText("搜索标签选项"), { target: { value: "ux" } });
      expect(tagDialog.getByRole("checkbox", { name: "#ux" })).toBeTruthy();
      expect(tagDialog.queryByRole("checkbox", { name: "#infra" })).toBeNull();
      fireEvent.click(tagDialog.getByRole("button", { name: "全选" }));
      expect(screen.getByText("P1 优化单")).toBeTruthy();
      expect(screen.queryByText("P0 缺陷单")).toBeNull();

      // One-click clear removes tag filter while keeping priority filter persisted
      fireEvent.click(screen.getByRole("button", { name: "清除标签筛选" }));
      expect(screen.getByText("P0 缺陷单")).toBeTruthy();
      expect(screen.getByText("P1 优化单")).toBeTruthy();
      expect(screen.queryByText("P3 任务单")).toBeNull();

      // Verify localStorage saved the priority filter
      const persisted = JSON.parse(localStorage.getItem("flow.ticketFilters.v1") ?? "{}");
      expect(persisted.priority).toEqual(["P0", "P1"]);
    } finally {
      firstMount.unsub();
      cleanup();
    }

    // Remounting TicketBoard restores persisted filters from localStorage
    const secondMount = mountBoard(wt.id);
    try {
      expect(screen.getByText("P0 缺陷单")).toBeTruthy();
      expect(screen.getByText("P1 优化单")).toBeTruthy();
      expect(screen.queryByText("P3 任务单")).toBeNull();
    } finally {
      secondMount.unsub();
    }
  });

  it("hides done tickets by default, reflects active scope in preset counts, auto-penetrates done tickets on search, and enforces epic guardrails", async () => {
    const { wt, projectId } = await createProject();
    const selfName = server.tickets.currentMemberName;
    const now = "2026-02-01T00:00:00.000Z";

    // Epic 1 (E-01): Half-done (1 open + 1 done)
    const epicHalf = {
      id: "E-01",
      projectId,
      title: "半完成母单",
      summary: "仍在进行中",
      createdBy: selfName,
      createdAt: now,
      updatedAt: now,
    };
    // Epic 2 (E-02): All done & landed (no pending delivery) -> should collapse to bottom 「已完成母单」
    const epicLanded = {
      id: "E-02",
      projectId,
      title: "已合入完成母单",
      summary: "全部完成并已合入主干",
      createdBy: selfName,
      createdAt: now,
      updatedAt: now,
    };
    // Epic 3 (E-03): All done BUT NOT landed yet -> MUST remain force-visible!
    const epicUnlanded = {
      id: "E-03",
      projectId,
      title: "未合入完成母单",
      summary: "代码待合入主分支",
      createdBy: selfName,
      createdAt: now,
      updatedAt: now,
    };

    const tickets = [
      {
        id: "E-01-T1",
        epicId: "E-01",
        projectId,
        title: "活跃未完成子单",
        priority: "P1" as const,
        status: "open" as const,
        assignee: selfName,
        reporter: selfName,
        useCase: "进行中的开发项",
        dependsOn: [],
        acceptance: [{ id: "a1", text: "完成", checked: false }],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "E-01-T2",
        epicId: "E-01",
        projectId,
        title: "半完成母单里的已完成子单",
        priority: "P2" as const,
        status: "done" as const,
        assignee: selfName,
        reporter: selfName,
        useCase: "已完结子单",
        dependsOn: [],
        acceptance: [{ id: "a2", text: "完成", checked: true }],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "E-02-T1",
        epicId: "E-02",
        projectId,
        title: "已合入归档子单",
        priority: "P1" as const,
        status: "done" as const,
        assignee: selfName,
        reporter: selfName,
        useCase: "合入主分支后自动收起",
        dependsOn: [],
        acceptance: [{ id: "a3", text: "完成", checked: true }],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "E-03-T1",
        epicId: "E-03",
        projectId,
        title: "待合入主分支子单",
        priority: "P0" as const,
        status: "done" as const,
        assignee: "DevBob",
        reporter: selfName,
        useCase: "子单已验收但母单尚未合入",
        dependsOn: [],
        acceptance: [{ id: "a4", text: "完成", checked: true }],
        worktreeId: "wt-e-03",
        branch: "flow/epic-e-03",
        createdAt: now,
        updatedAt: now,
      },
    ];

    server.store.replaceTickets(projectId, [epicHalf, epicLanded, epicUnlanded], tickets, "ticket.loaded");

    const baseSnap = server.store.getSnapshot();
    const epicUnlandedWt: WorktreeRecord = {
      id: "wt-e-03",
      projectId,
      name: "epic-e-03",
      path: join(root, "wt-e-03"),
      branch: "flow/epic-e-03",
      baseRef: "main",
      baseCommit: "abc000",
      isMainCheckout: false,
      status: "ready",
      createdAt: now,
      updatedAt: now,
    };
    const epicAutoRuns = [
      {
        epicId: "E-02",
        projectId,
        status: "completed" as const,
        completedTicketIds: ["E-02-T1"],
        delivery: {
          projectId,
          epicId: "E-02",
          status: "landed" as const,
          landedCommit: "abc12345",
          cleanedUp: true,
          policy: { autoLand: false, mode: "squash" as const, cleanupWorktree: true },
          conflictFiles: [],
        },
        updatedAt: now,
      },
      {
        epicId: "E-03",
        projectId,
        worktreeId: epicUnlandedWt.id,
        branch: epicUnlandedWt.branch,
        status: "completed" as const,
        completedTicketIds: ["E-03-T1"],
        delivery: {
          projectId,
          epicId: "E-03",
          worktreeId: epicUnlandedWt.id,
          status: "ready" as const,
          branch: "flow/epic-e-03",
          policy: { autoLand: false, mode: "squash" as const, cleanupWorktree: true },
          conflictFiles: [],
        },
        updatedAt: now,
      },
    ];

    const dispatchCommand = vi.fn().mockImplementation(async (cmd: { type: string; epicId?: string }) => {
      if (cmd.type === "ticket.epic.delivery.inspect") {
        const found = epicAutoRuns.find(r => r.epicId === cmd.epicId);
        return {
          delivery: found?.delivery ?? {
            projectId,
            epicId: cmd.epicId ?? "E-01",
            status: "unavailable",
            policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
            conflictFiles: [],
          },
        };
      }
      return server.executeCommand(cmd as Parameters<typeof server.executeCommand>[0]);
    });

    function BoardWithAutoRuns() {
      const snap = useFlowStore(s => s.snapshot);
      const curWt = snap.worktrees.find(w => w.id === wt.id)!;
      return createElement(TicketBoard, {
        wt: curWt,
        scope: "project",
        epics: snap.ticketEpics.filter(e => e.projectId === projectId),
        tickets: snap.teamTickets.filter(t => t.projectId === projectId),
        temps: [],
      });
    }

    useFlowStore.setState({
      snapshot: { ...baseSnap, worktrees: [...baseSnap.worktrees, epicUnlandedWt], epicAutoRuns },
      connected: true,
      selectedWorktreeId: wt.id,
      activeNav: "teamwork",
      refreshDiff: vi.fn(),
      dispatchCommand,
    });

    render(createElement(BoardWithAutoRuns));

    // 1. Status filter defaults to 「仅未完成」 and hides done tickets
    expect(screen.getByRole("button", { name: "状态筛选" }).textContent).toContain("仅未完成");
    expect(screen.getByText("活跃未完成子单")).toBeTruthy();
    expect(screen.queryByText("半完成母单里的已完成子单")).toBeNull();
    expect(screen.queryByText("已合入归档子单")).toBeNull();

    // 2. Top preset counts reflect active unfinished scope (1 active, not 4 total)
    expect(within(screen.getByRole("tab", { name: /全部单子/ })).getByText("1")).toBeTruthy();
    expect(within(screen.getByRole("tab", { name: /指派给我/ })).getByText("1")).toBeTruthy();

    // 3. Half-done epic E-01 keeps real progress (1/2) and shows inline 「已隐藏 1 张已完成子单 · 展开」
    const epicHalfGroup = screen.getByText(/E-01 · 半完成母单/).closest("tbody")!;
    expect(within(epicHalfGroup).getByText("子单 1/2")).toBeTruthy();
    const expandHalfBtn = within(epicHalfGroup).getByRole("button", { name: /已隐藏 1 张已完成子单 · 展开/ });
    fireEvent.click(expandHalfBtn);
    expect(within(epicHalfGroup).getByText("半完成母单里的已完成子单")).toBeTruthy();
    fireEvent.click(within(epicHalfGroup).getByRole("button", { name: /收起 1 张已完成子单/ }));
    expect(screen.queryByText("半完成母单里的已完成子单")).toBeNull();

    // 4. Unlanded completed epic E-03 is force-retained visible in main list with 「未合入主分支」 badge
    expect(screen.getByText(/E-03 · 未合入完成母单/)).toBeTruthy();
    expect(screen.getByText("未合入主分支")).toBeTruthy();

    // 5. Fully completed & landed epic E-02 is collapsed into bottom 「已完成母单 (1)」 section
    expect(screen.queryByText(/E-02 · 已合入完成母单/)).toBeNull();
    const completedEpicsToggle = screen.getByRole("button", { name: /已完成母单 \(1\)/ });
    expect(completedEpicsToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(completedEpicsToggle);
    expect(screen.getByText(/E-02 · 已合入完成母单/)).toBeTruthy();
    expect(screen.getByText("已合入归档子单")).toBeTruthy();
    // Collapse back
    fireEvent.click(completedEpicsToggle);
    expect(screen.queryByText("已合入归档子单")).toBeNull();

    // 6. Searching a keyword/ticket ID auto-penetrates hidden done tickets with light hint
    const searchInput = screen.getByLabelText("搜索单子");
    fireEvent.change(searchInput, { target: { value: "E-02-T1" } });
    expect(screen.getByText("已合入归档子单")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("搜索已自动穿透隐藏范围");
    expect(screen.getByRole("status").textContent).toContain("1");

    // Clearing search returns to default hidden state; clearing status filter shows all 4 in preset count
    fireEvent.change(searchInput, { target: { value: "" } });
    expect(screen.queryByText("已合入归档子单")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "清除状态筛选" }));
    expect(within(screen.getByRole("tab", { name: /全部单子/ })).getByText("4")).toBeTruthy();
    expect(screen.getByText("已合入归档子单")).toBeTruthy();

    // Re-applying 「仅未完成」 preset inside status popover hides done again
    fireEvent.click(screen.getByRole("button", { name: "状态筛选" }));
    const statusDialog = within(screen.getByRole("dialog", { name: "状态筛选面板" }));
    fireEvent.click(statusDialog.getByRole("button", { name: "仅未完成" }));
    expect(within(screen.getByRole("tab", { name: /全部单子/ })).getByText("1")).toBeTruthy();
  });

  it("collapses Kanban '已完成' column into a narrow vertical strip by default, supports click expand and drag-drop completion", async () => {
    const { wt, projectId } = await createProject();
    const openTicket = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      title: "看板待拖拽结单任务",
      kind: "task",
      priority: "P1",
      useCase: "拖到折叠已完成列直接结单",
      acceptance: ["状态变为已完成"],
    })).ticket;
    const doneTicket = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicId: openTicket.epicId,
      title: "看板历史已完成单",
      kind: "feature",
      priority: "P2",
      useCase: "默认折叠在竖条里",
      acceptance: ["已完成"],
    })).ticket;
    await server.executeCommand({ type: "ticket.update", projectId, ticketId: doneTicket.id, status: "done" });

    const { unsub } = mountBoard(wt.id);
    try {
      fireEvent.click(screen.getByRole("button", { name: "看板" }));

      // '已完成' column is collapsed by default as a narrow strip showing count (1)
      const doneCol = screen.getByLabelText("已完成");
      expect(doneCol.classList.contains("is-collapsed")).toBe(true);
      expect(within(doneCol).getByRole("button", { name: "展开已完成列（1 张）" })).toBeTruthy();
      expect(screen.queryByText("看板历史已完成单")).toBeNull();

      // Drag openTicket card directly onto the collapsed '已完成' strip to complete it
      const card = document.getElementById(`formal-${projectId}-${openTicket.id}`)!;
      const dataTransfer = {
        types: ["application/x-flow-ticket"],
        data: {} as Record<string, string>,
        effectAllowed: "move",
        dropEffect: "move",
        setData(type: string, val: string) { this.data[type] = val; },
        getData(type: string) { return this.data[type] ?? ""; },
      };
      fireEvent.dragStart(card, { dataTransfer });
      fireEvent.dragOver(doneCol, { dataTransfer });
      expect(doneCol.classList.contains("is-drop-target")).toBe(true);
      expect(within(doneCol).getByText("松手结单")).toBeTruthy();
      fireEvent.drop(doneCol, { dataTransfer });

      await waitFor(() => {
        expect(server.store.getSnapshot().teamTickets.find(t => t.id === openTicket.id)?.status).toBe("done");
      });
      await waitFor(() => {
        expect(within(doneCol).getByRole("button", { name: "展开已完成列（2 张）" })).toBeTruthy();
      });

      // Clicking collapsed strip expands '已完成' column to show both completed cards
      fireEvent.click(within(doneCol).getByRole("button", { name: "展开已完成列（2 张）" }));
      expect(doneCol.classList.contains("is-collapsed")).toBe(false);
      expect(screen.getByText("看板历史已完成单")).toBeTruthy();
      expect(screen.getByText("看板待拖拽结单任务")).toBeTruthy();

      // Collapse button folds it back into the narrow vertical strip
      fireEvent.click(within(doneCol).getByRole("button", { name: "折叠已完成列" }));
      expect(doneCol.classList.contains("is-collapsed")).toBe(true);
    } finally {
      unsub();
    }
  });
});

describe("TicketBoard E-21-T3 arbitrary multi-select batch bar, column settings & header sorting", () => {
  it("supports cross-group arbitrary multi-select and full batch editing + confirmed batch delete via floating bar", async () => {
    const { wt, projectId } = await createProject();

    // Epic 1: open (claimable) + in_progress (non-claimable) + dependent ticket
    const t1 = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicTitle: "母单一",
      title: "跨组批处理子单 A",
      kind: "feature",
      priority: "P2",
      useCase: "测试任意多选",
      assignee: "DevA",
      reviewer: "QaA",
      tags: ["legacy"],
      acceptance: ["通过"],
    })).ticket;

    const t2 = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicId: t1.epicId,
      title: "跨组批处理子单 B（进行中）",
      kind: "task",
      priority: "P3",
      useCase: "非待认领单也可勾选",
      assignee: "DevA",
      reviewer: "QaA",
      acceptance: ["通过"],
    })).ticket;
    await server.executeCommand({ type: "ticket.update", projectId, ticketId: t2.id, status: "in_progress" });

    // Dependent ticket that depends on t1 (to verify batch delete cleans dependsOn)
    const tDep = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicId: t1.epicId,
      title: "依赖 A 的留存子单",
      kind: "feature",
      priority: "P1",
      useCase: "删除 A 后应自动清理依赖",
      dependsOn: [t1.id],
      assignee: "DevC",
      acceptance: ["通过"],
    })).ticket;

    // Epic 2: in_review ticket (different epic group, non-claimable)
    const t3 = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicTitle: "母单二",
      title: "跨组批处理子单 C（待验收）",
      kind: "polish",
      priority: "P2",
      useCase: "跨母单勾选",
      assignee: "DevB",
      reviewer: "QaB",
      acceptance: ["通过"],
    })).ticket;
    await server.executeCommand({ type: "ticket.update", projectId, ticketId: t3.id, status: "in_review" });

    const { unsub, dispatchCommand } = mountBoard(wt.id);
    try {
      // Cross-group & arbitrary status selection: t1 (open), t2 (in_progress), t3 (in_review)
      const cb1 = screen.getByLabelText(`选择单子 ${t1.id}`) as HTMLInputElement;
      const cb2 = screen.getByLabelText(`选择单子 ${t2.id}`) as HTMLInputElement;
      const cb3 = screen.getByLabelText(`选择单子 ${t3.id}`) as HTMLInputElement;
      expect(cb1.disabled).toBe(false);
      expect(cb2.disabled).toBe(false);
      expect(cb3.disabled).toBe(false);

      fireEvent.click(cb1);
      fireEvent.click(cb2);
      fireEvent.click(cb3);

      const batchBar = within(screen.getByRole("region", { name: "批量操作浮动工具栏" }));
      expect(batchBar.getByText(/已选/)).toBeTruthy();
      // Only t1 is claimable (open & no unmet deps), while 3 total are selected
      expect(batchBar.getByRole("button", { name: "批量认领开工 (1)" })).toBeTruthy();

      // 1. Batch change priority -> P0
      fireEvent.click(batchBar.getByRole("button", { name: "批量改优先级" }));
      fireEvent.click(within(screen.getByRole("dialog", { name: "批量改优先级面板" })).getByRole("button", { name: "P0" }));
      await waitFor(() => {
        const snap = server.store.getSnapshot().teamTickets;
        expect([t1.id, t2.id, t3.id].every(id => snap.find(t => t.id === id)?.priority === "P0")).toBe(true);
      });

      // 2. Batch change kind -> bug
      fireEvent.click(batchBar.getByRole("button", { name: "批量改类别" }));
      fireEvent.click(within(screen.getByRole("dialog", { name: "批量改类别面板" })).getByRole("button", { name: "缺陷" }));
      await waitFor(() => {
        const snap = server.store.getSnapshot().teamTickets;
        expect([t1.id, t2.id, t3.id].every(tId => snap.find(t => t.id === tId)?.kind === "bug")).toBe(true);
      });

      // 3. Batch change assignee -> DevBatch
      fireEvent.click(batchBar.getByRole("button", { name: "批量改负责人" }));
      const assigneePop = within(screen.getByRole("dialog", { name: "批量改负责人面板" }));
      fireEvent.change(assigneePop.getByLabelText("输入批量负责人"), { target: { value: "DevBatch" } });
      fireEvent.click(assigneePop.getByRole("button", { name: "应用" }));
      await waitFor(() => {
        const snap = server.store.getSnapshot().teamTickets;
        expect([t1.id, t2.id, t3.id].every(id => snap.find(t => t.id === id)?.assignee === "DevBatch")).toBe(true);
      });

      // 4. Batch change reviewer -> QaBatch
      fireEvent.click(batchBar.getByRole("button", { name: "批量改验收人" }));
      const reviewerPop = within(screen.getByRole("dialog", { name: "批量改验收人面板" }));
      fireEvent.change(reviewerPop.getByLabelText("输入批量验收人"), { target: { value: "QaBatch" } });
      fireEvent.click(reviewerPop.getByRole("button", { name: "应用" }));
      await waitFor(() => {
        const snap = server.store.getSnapshot().teamTickets;
        expect([t1.id, t2.id, t3.id].every(id => snap.find(t => t.id === id)?.reviewer === "QaBatch")).toBe(true);
      });

      // 5. Batch add tags & remove tags
      fireEvent.click(batchBar.getByRole("button", { name: "批量打标签" }));
      const tagPop = within(screen.getByRole("dialog", { name: "批量打标签面板" }));
      fireEvent.change(tagPop.getByLabelText("批量标签输入"), { target: { value: "release hotfix" } });
      fireEvent.click(tagPop.getByRole("button", { name: "添加标签" }));
      await waitFor(() => {
        const snap = server.store.getSnapshot().teamTickets;
        expect([t1.id, t2.id, t3.id].every(id => {
          const tags = snap.find(t => t.id === id)?.tags ?? [];
          return tags.includes("release") && tags.includes("hotfix");
        })).toBe(true);
      });

      fireEvent.click(batchBar.getByRole("button", { name: "批量打标签" }));
      const tagPop2 = within(screen.getByRole("dialog", { name: "批量打标签面板" }));
      fireEvent.click(tagPop2.getByRole("button", { name: "× #hotfix" }));
      await waitFor(() => {
        const snap = server.store.getSnapshot().teamTickets;
        expect([t1.id, t2.id, t3.id].every(id => {
          const tags = snap.find(t => t.id === id)?.tags ?? [];
          return tags.includes("release") && !tags.includes("hotfix");
        })).toBe(true);
      });

      // 6. Batch change status -> in_review
      fireEvent.click(batchBar.getByRole("button", { name: "批量改状态" }));
      fireEvent.click(within(screen.getByRole("dialog", { name: "批量改状态面板" })).getByRole("button", { name: "待验收" }));
      await waitFor(() => {
        const snap = server.store.getSnapshot().teamTickets;
        expect([t1.id, t2.id, t3.id].every(id => snap.find(t => t.id === id)?.status === "in_review")).toBe(true);
      });

      // Verify ticket.batch.update RPC calls were dispatched
      expect(dispatchCommand).toHaveBeenCalledWith(expect.objectContaining({
        type: "ticket.batch.update",
        projectId,
        ticketIds: expect.arrayContaining([t1.id, t2.id, t3.id]),
      }));

      // 7. Batch delete with secondary confirmation modal (cancel then confirm)
      fireEvent.click(batchBar.getByRole("button", { name: "批量删除" }));
      const confirmModal1 = within(screen.getByRole("dialog", { name: "确认批量删除单子" }));
      expect(confirmModal1.getByText(/确定要永久删除已选的/)).toBeTruthy();
      fireEvent.click(confirmModal1.getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "确认批量删除单子" })).toBeNull());
      expect(server.store.getSnapshot().teamTickets.some(t => t.id === t1.id)).toBe(true);

      fireEvent.click(batchBar.getByRole("button", { name: "批量删除" }));
      const confirmModal2 = within(screen.getByRole("dialog", { name: "确认批量删除单子" }));
      fireEvent.click(confirmModal2.getByRole("button", { name: "确认删除 (3)" }));

      await waitFor(() => {
        const remaining = server.store.getSnapshot().teamTickets;
        expect(remaining.map(t => t.id)).toEqual([tDep.id]);
        expect(remaining[0].dependsOn).toEqual([]);
      });
      // Floating bar disappears once deleted selection is cleared
      expect(screen.queryByRole("region", { name: "批量操作浮动工具栏" })).toBeNull();
    } finally {
      unsub();
    }
  });

  it("supports optimized default columns, column visibility Popover configuration, minWidth scaling, and localStorage persistence", async () => {
    const { wt, projectId } = await createProject();
    await server.executeCommand({
      type: "ticket.create",
      projectId,
      title: "列显隐配置测试单",
      kind: "feature",
      priority: "P1",
      useCase: "验证默认列与列设置显隐及刷新持久化",
      assignee: "Alice",
      reviewer: "Bob",
      acceptance: ["列显隐生效"],
    });

    const first = mountBoard(wt.id);
    try {
      const table = document.querySelector("table.bitable-table") as HTMLTableElement;
      const defaultMinWidth = Number.parseInt(table.style.minWidth, 10);
      expect(defaultMinWidth).toBeLessThanOrEqual(960);

      // No standalone kind column; core columns visible by default; secondary columns hidden by default
      expect(document.querySelector("th.col-kind")).toBeNull();
      expect(document.querySelector("td.col-kind")).toBeNull();
      expect(document.querySelector("th.col-priority")).toBeTruthy();
      expect(document.querySelector("th.col-status")).toBeTruthy();
      expect(document.querySelector("th.col-assignee")).toBeTruthy();
      expect(document.querySelector("th.col-reviewer")).toBeTruthy();
      expect(document.querySelector("th.col-reporter")).toBeNull();
      expect(document.querySelector("th.col-checks")).toBeNull();
      expect(document.querySelector("th.col-updated")).toBeNull();

      // Open 「列设置」 popover: no 类别 switch; enable all columns -> minWidth expands
      fireEvent.click(screen.getByRole("button", { name: "列设置" }));
      const colDialog = within(screen.getByRole("dialog", { name: "列设置面板" }));
      expect(colDialog.queryByRole("checkbox", { name: "类别" })).toBeNull();
      expect((colDialog.getByRole("checkbox", { name: "提单人" }) as HTMLInputElement).checked).toBe(false);
      expect((colDialog.getByRole("checkbox", { name: "验收进度" }) as HTMLInputElement).checked).toBe(false);
      expect((colDialog.getByRole("checkbox", { name: "更新时间" }) as HTMLInputElement).checked).toBe(false);

      fireEvent.click(colDialog.getByRole("button", { name: "全部显示" }));
      expect(document.querySelector("th.col-kind")).toBeNull();
      expect(document.querySelector("th.col-reporter")).toBeTruthy();
      expect(document.querySelector("th.col-checks")).toBeTruthy();
      expect(document.querySelector("th.col-updated")).toBeTruthy();
      const allVisibleMinWidth = Number.parseInt(table.style.minWidth, 10);
      expect(allVisibleMinWidth).toBeGreaterThan(defaultMinWidth + 200);

      // Hide reviewer, reporter, checks, updated
      fireEvent.click(colDialog.getByRole("checkbox", { name: "验收人" }));
      fireEvent.click(colDialog.getByRole("checkbox", { name: "提单人" }));
      fireEvent.click(colDialog.getByRole("checkbox", { name: "验收进度" }));
      fireEvent.click(colDialog.getByRole("checkbox", { name: "更新时间" }));

      expect(document.querySelector("th.col-reviewer")).toBeNull();
      expect(document.querySelector("th.col-reporter")).toBeNull();
      expect(document.querySelector("th.col-checks")).toBeNull();
      expect(document.querySelector("th.col-updated")).toBeNull();
      expect(document.querySelector("td.col-reviewer")).toBeNull();
      expect(document.querySelector("td.col-updated")).toBeNull();

      // Table minWidth shrinks proportionally so narrow viewports preserve generous title width
      const shrunkMinWidth = Number.parseInt(table.style.minWidth, 10);
      expect(shrunkMinWidth).toBeLessThan(allVisibleMinWidth - 300);

      const saved = JSON.parse(localStorage.getItem(COLUMN_PREFS_KEY) ?? "{}");
      expect(saved).toMatchObject({
        reviewer: false,
        reporter: false,
        checks: false,
        updated: false,
        priority: true,
        status: true,
      });
      expect("kind" in saved).toBe(false);
    } finally {
      first.unsub();
      cleanup();
    }

    // Remounting TicketBoard restores persisted hidden columns
    const second = mountBoard(wt.id);
    try {
      expect(document.querySelector("th.col-reviewer")).toBeNull();
      expect(document.querySelector("th.col-reporter")).toBeNull();
      expect(document.querySelector("th.col-checks")).toBeNull();
      expect(document.querySelector("th.col-updated")).toBeNull();
      expect(document.querySelector("th.col-priority")).toBeTruthy();

      // Click 「全部显示」 to show all optional columns, then 「重置」 to restore optimized defaults
      fireEvent.click(screen.getByRole("button", { name: "列设置" }));
      const colDialog = within(screen.getByRole("dialog", { name: "列设置面板" }));
      fireEvent.click(colDialog.getByRole("button", { name: "全部显示" }));
      expect(document.querySelector("th.col-reviewer")).toBeTruthy();
      expect(document.querySelector("th.col-updated")).toBeTruthy();

      fireEvent.click(colDialog.getByRole("button", { name: "重置" }));
      expect(document.querySelector("th.col-reviewer")).toBeTruthy();
      expect(document.querySelector("th.col-reporter")).toBeNull();
      expect(document.querySelector("th.col-checks")).toBeNull();
      expect(document.querySelector("th.col-updated")).toBeNull();
    } finally {
      second.unsub();
    }
  });

  it("supports clicking table column headers to toggle asc/desc sort with indicators synced to sort selector", async () => {
    const { wt, projectId } = await createProject();
    const selfName = server.tickets.currentMemberName;
    const epic = {
      id: "E-01",
      projectId,
      title: "排序母单",
      summary: "测试表头点击升降序",
      createdBy: selfName,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const tickets = [
      {
        id: "E-01-T1",
        epicId: "E-01",
        projectId,
        title: "一号单（P2 / 待验收 / 最旧）",
        priority: "P2" as const,
        status: "in_review" as const,
        assignee: selfName,
        reporter: selfName,
        useCase: "排序样本1",
        dependsOn: [],
        acceptance: [{ id: "a1", text: "ok", checked: false }],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T01:00:00.000Z",
      },
      {
        id: "E-01-T2",
        epicId: "E-01",
        projectId,
        title: "二号单（P0 / 开发中 / 最新）",
        priority: "P0" as const,
        status: "in_progress" as const,
        assignee: selfName,
        reporter: selfName,
        useCase: "排序样本2",
        dependsOn: [],
        acceptance: [{ id: "a2", text: "ok", checked: false }],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-03T01:00:00.000Z",
      },
      {
        id: "E-01-T3",
        epicId: "E-01",
        projectId,
        title: "三号单（P1 / 待认领 / 居中）",
        priority: "P1" as const,
        status: "open" as const,
        assignee: selfName,
        reporter: selfName,
        useCase: "排序样本3",
        dependsOn: [],
        acceptance: [{ id: "a3", text: "ok", checked: false }],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T01:00:00.000Z",
      },
    ];
    server.store.replaceTickets(projectId, [epic], tickets, "ticket.loaded");

    const rowOrder = () =>
      Array.from(document.querySelectorAll("tbody.bitable-flat-body tr.bitable-row"))
        .map(r => r.id.replace(`formal-${projectId}-`, ""));

    const first = mountBoard(wt.id);
    try {
      fireEvent.change(screen.getByLabelText("分组方式"), { target: { value: "flat" } });
      const sortSelect = screen.getByLabelText("排序方式") as HTMLSelectElement;

      // 1. Click 「单号」 header -> asc then desc
      fireEvent.click(screen.getByRole("button", { name: "按单号排序" }));
      expect(sortSelect.value).toBe("id");
      expect(document.querySelector("th.col-id")?.getAttribute("aria-sort")).toBe("ascending");
      expect(rowOrder()).toEqual(["E-01-T1", "E-01-T2", "E-01-T3"]);

      fireEvent.click(screen.getByRole("button", { name: "按单号排序" }));
      expect(document.querySelector("th.col-id")?.getAttribute("aria-sort")).toBe("descending");
      expect(rowOrder()).toEqual(["E-01-T3", "E-01-T2", "E-01-T1"]);

      // 2. Click 「优先级」 header -> asc (P0, P1, P2) then desc (P2, P1, P0)
      fireEvent.click(screen.getByRole("button", { name: "按优先级排序" }));
      expect(sortSelect.value).toBe("priority");
      expect(document.querySelector("th.col-priority")?.getAttribute("aria-sort")).toBe("ascending");
      expect(document.querySelector("th.col-id")?.getAttribute("aria-sort")).toBe("none");
      expect(rowOrder()).toEqual(["E-01-T2", "E-01-T3", "E-01-T1"]);

      fireEvent.click(screen.getByRole("button", { name: "按优先级排序" }));
      expect(document.querySelector("th.col-priority")?.getAttribute("aria-sort")).toBe("descending");
      expect(rowOrder()).toEqual(["E-01-T1", "E-01-T3", "E-01-T2"]);

      // 3. Click 「状态」 header -> asc (open, in_progress, in_review) then desc
      fireEvent.click(screen.getByRole("button", { name: "按状态排序" }));
      expect(sortSelect.value).toBe("status");
      expect(document.querySelector("th.col-status")?.getAttribute("aria-sort")).toBe("ascending");
      expect(rowOrder()).toEqual(["E-01-T3", "E-01-T2", "E-01-T1"]);

      fireEvent.click(screen.getByRole("button", { name: "按状态排序" }));
      expect(document.querySelector("th.col-status")?.getAttribute("aria-sort")).toBe("descending");
      expect(rowOrder()).toEqual(["E-01-T1", "E-01-T2", "E-01-T3"]);

      // 4. Enable 「更新时间」 column then click its header -> desc (newest first) then asc (oldest first)
      fireEvent.click(screen.getByRole("button", { name: "列设置" }));
      fireEvent.click(within(screen.getByRole("dialog", { name: "列设置面板" })).getByRole("checkbox", { name: "更新时间" }));
      fireEvent.click(screen.getByRole("button", { name: "列设置" }));
      fireEvent.click(screen.getByRole("button", { name: "按更新时间排序" }));
      expect(sortSelect.value).toBe("updated");
      expect(document.querySelector("th.col-updated")?.getAttribute("aria-sort")).toBe("descending");
      expect(rowOrder()).toEqual(["E-01-T2", "E-01-T3", "E-01-T1"]);

      fireEvent.click(screen.getByRole("button", { name: "按更新时间排序" }));
      expect(document.querySelector("th.col-updated")?.getAttribute("aria-sort")).toBe("ascending");
      expect(rowOrder()).toEqual(["E-01-T1", "E-01-T3", "E-01-T2"]);

      // 5. Changing toolbar 「排序方式」 select & direction button syncs back to table header
      fireEvent.change(sortSelect, { target: { value: "priority" } });
      expect(document.querySelector("th.col-priority")?.getAttribute("aria-sort")).toBe("ascending");
      fireEvent.click(screen.getByRole("button", { name: "切换排序方向" }));
      expect(document.querySelector("th.col-priority")?.getAttribute("aria-sort")).toBe("descending");
      expect(localStorage.getItem("flow.ticketSortBy")).toBe("priority");
      expect(localStorage.getItem("flow.ticketSortDir")).toBe("desc");
    } finally {
      first.unsub();
      cleanup();
    }

    // Remount restores both sortBy and sortDir
    const second = mountBoard(wt.id);
    try {
      expect((screen.getByLabelText("排序方式") as HTMLSelectElement).value).toBe("priority");
      expect(document.querySelector("th.col-priority")?.getAttribute("aria-sort")).toBe("descending");
      expect(rowOrder()).toEqual(["E-01-T1", "E-01-T3", "E-01-T2"]);
    } finally {
      second.unsub();
    }
  });
});

describe("TicketBoard E-21-T4 epic edit/delete, row inline edit/copy/context-menu & switch flush", () => {
  it("supports editing epic title/summary and deleting empty or non-empty (cascade-confirmed) epics with live refresh", async () => {
    const { wt, projectId } = await createProject();

    // Epic 1 with 2 child tickets (for edit + cascade delete)
    const t1 = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicTitle: "原始母单标题",
      epicSummary: "原始母单总目标",
      title: "母单一子单 1",
      kind: "feature",
      priority: "P1",
      useCase: "测试母单编辑与级联删除",
      acceptance: ["ok"],
    })).ticket;
    await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicId: t1.epicId,
      title: "母单一子单 2",
      kind: "task",
      priority: "P2",
      useCase: "同母单第二张子单",
      acceptance: ["ok"],
    });

    // Epic 2: create a ticket then delete it so Epic 2 becomes an empty epic
    const tEmpty = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicTitle: "待删空母单",
      epicSummary: "删除子单后留空",
      title: "将被删掉的唯一子单",
      kind: "task",
      priority: "P3",
      useCase: "制造空母单",
      acceptance: ["ok"],
    })).ticket;
    await server.executeCommand({ type: "ticket.delete", projectId, ticketId: tEmpty.id });

    const { unsub, dispatchCommand } = mountBoard(wt.id);
    try {
      // 1. Edit Epic 1 title & summary via lightweight modal
      fireEvent.click(screen.getByRole("button", { name: `编辑母单 ${t1.epicId}` }));
      const editDialog = within(screen.getByRole("dialog", { name: `编辑母单 · ${t1.epicId}` }));
      fireEvent.change(editDialog.getByLabelText("母单标题"), { target: { value: "更新后的母单标题" } });
      fireEvent.change(editDialog.getByLabelText("母单总目标"), { target: { value: "更新后的母单总目标描述" } });
      fireEvent.click(editDialog.getByRole("button", { name: "保存母单" }));

      await waitFor(() => expect(screen.queryByRole("dialog", { name: `编辑母单 · ${t1.epicId}` })).toBeNull());
      expect(dispatchCommand).toHaveBeenCalledWith({
        type: "ticket.epic.update",
        projectId,
        epicId: t1.epicId,
        title: "更新后的母单标题",
        summary: "更新后的母单总目标描述",
      });
      expect(screen.getByText(new RegExp(`${t1.epicId} · 更新后的母单标题`))).toBeTruthy();
      expect(screen.getByText("更新后的母单总目标描述")).toBeTruthy();

      // 2. Empty Epic 2 is visible and can be deleted cleanly (cascade: false)
      expect(screen.getByText(new RegExp(`${tEmpty.epicId} · 待删空母单`))).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: `删除母单 ${tEmpty.epicId}` }));
      const emptyDelDialog = within(screen.getByRole("dialog", { name: `删除空母单 · ${tEmpty.epicId}` }));
      fireEvent.click(emptyDelDialog.getByRole("button", { name: "删除空母单" }));

      await waitFor(() => expect(screen.queryByRole("dialog", { name: `删除空母单 · ${tEmpty.epicId}` })).toBeNull());
      expect(dispatchCommand).toHaveBeenCalledWith({
        type: "ticket.epic.delete",
        projectId,
        epicId: tEmpty.epicId,
        cascade: false,
      });
      expect(screen.queryByText(new RegExp(`${tEmpty.epicId} · 待删空母单`))).toBeNull();

      // 3. Open drawer for t1, then cascade-delete Epic 1 with secondary confirmation checkbox
      fireEvent.click(screen.getByText("母单一子单 1"));
      expect(screen.getByLabelText(`单子详情 ${t1.id}`)).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: `删除母单 ${t1.epicId}` }));
      const cascadeDialog = within(screen.getByRole("dialog", { name: `删除母单 · ${t1.epicId}` }));
      const confirmBtn = cascadeDialog.getByRole("button", { name: /确认级联删除 \(2 张子单\)/ }) as HTMLButtonElement;
      expect(confirmBtn.disabled).toBe(true);

      fireEvent.click(cascadeDialog.getByRole("checkbox", { name: /确认级联删除该母单及其全部 2 张子单/ }));
      expect(confirmBtn.disabled).toBe(false);
      fireEvent.click(confirmBtn);

      await waitFor(() => expect(screen.queryByRole("dialog", { name: `删除母单 · ${t1.epicId}` })).toBeNull());
      expect(dispatchCommand).toHaveBeenCalledWith({
        type: "ticket.epic.delete",
        projectId,
        epicId: t1.epicId,
        cascade: true,
      });
      expect(server.store.getSnapshot().ticketEpics.some(e => e.id === t1.epicId)).toBe(false);
      expect(server.store.getSnapshot().teamTickets).toHaveLength(0);
      // Drawer closes automatically because active ticket was deleted
      expect(screen.queryByLabelText(`单子详情 ${t1.id}`)).toBeNull();
    } finally {
      unsub();
    }
  });

  it("supports row double-click inline title editing (Enter save / Esc cancel), ID hover copy, and row context menu actions", async () => {
    const { wt, projectId } = await createProject();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const t1 = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicTitle: "行内快捷操作母单",
      title: "原始子单标题",
      kind: "polish",
      priority: "P1",
      useCase: "测试双击编辑和右键菜单",
      tags: ["ux"],
      acceptance: ["验收项 A", "验收项 B"],
      verifyCommand: "npm run typecheck",
    })).ticket;

    const { unsub, dispatchCommand } = mountBoard(wt.id);
    try {
      const row = document.getElementById(`formal-${projectId}-${t1.id}`)!;
      expect(row).toBeTruthy();

      // 1. Hover ID one-click copy
      fireEvent.click(within(row).getByRole("button", { name: `复制单号 ${t1.id}` }));
      expect(writeText).toHaveBeenCalledWith(t1.id);

      // 2. Double-click title -> edit -> Escape cancels without dispatching ticket.update
      fireEvent.doubleClick(within(row).getByText("原始子单标题"));
      const editInputEsc = within(row).getByLabelText(`编辑 ${t1.id} 标题`) as HTMLInputElement;
      fireEvent.change(editInputEsc, { target: { value: "按 Esc 应取消的改动" } });
      fireEvent.keyDown(editInputEsc, { key: "Escape" });
      expect(within(row).queryByLabelText(`编辑 ${t1.id} 标题`)).toBeNull();
      expect(within(row).getByText("原始子单标题")).toBeTruthy();
      expect(dispatchCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "ticket.update" }));

      // 3. Double-click title -> edit -> Enter saves via ticket.update
      fireEvent.doubleClick(within(row).getByText("原始子单标题"));
      const editInputSave = within(row).getByLabelText(`编辑 ${t1.id} 标题`) as HTMLInputElement;
      fireEvent.change(editInputSave, { target: { value: "双击回车保存后的标题" } });
      fireEvent.keyDown(editInputSave, { key: "Enter" });

      await waitFor(() => {
        expect(server.store.getSnapshot().teamTickets.find(t => t.id === t1.id)?.title).toBe("双击回车保存后的标题");
      });
      expect(within(row).getByText("双击回车保存后的标题")).toBeTruthy();

      // 4. Context menu -> 复制单号与标题
      fireEvent.contextMenu(row, { clientX: 180, clientY: 160 });
      const menu1 = within(screen.getByRole("menu", { name: `单子 ${t1.id} 快捷菜单` }));
      fireEvent.click(menu1.getByRole("menuitem", { name: "复制单号与标题" }));
      expect(writeText).toHaveBeenCalledWith(`${t1.id} 双击回车保存后的标题`);

      // 5. Context menu -> 克隆为新子单
      fireEvent.contextMenu(row, { clientX: 180, clientY: 160 });
      const menu2 = within(screen.getByRole("menu", { name: `单子 ${t1.id} 快捷菜单` }));
      fireEvent.click(menu2.getByRole("menuitem", { name: "克隆为新子单" }));

      await waitFor(() => {
        expect(server.store.getSnapshot().teamTickets).toHaveLength(2);
      });
      const cloned = server.store.getSnapshot().teamTickets.find(t => t.id !== t1.id)!;
      expect(cloned).toMatchObject({
        epicId: t1.epicId,
        title: "双击回车保存后的标题（副本）",
        kind: "polish",
        priority: "P1",
        tags: ["ux"],
        verifyCommand: "npm run typecheck",
      });
      expect(cloned.acceptance.map(a => a.text)).toEqual(["验收项 A", "验收项 B"]);

      // 6. Context menu -> 进入工作区 (no checked-out worktree on fresh git-less/unclaimed ticket triggers notice)
      fireEvent.contextMenu(row, { clientX: 180, clientY: 160 });
      const menu3 = within(screen.getByRole("menu", { name: `单子 ${t1.id} 快捷菜单` }));
      fireEvent.click(menu3.getByRole("menuitem", { name: "进入工作区" }));
      // Either switched worktree or notified; verify no uncaught error
      expect(useFlowStore.getState().lastError).toBeNull();

      // 7. Context menu -> 删除 (with confirmation modal)
      fireEvent.contextMenu(row, { clientX: 180, clientY: 160 });
      const menu4 = within(screen.getByRole("menu", { name: `单子 ${t1.id} 快捷菜单` }));
      fireEvent.click(menu4.getByRole("menuitem", { name: "删除" }));
      const delModal = within(screen.getByRole("dialog", { name: `删除单子 · ${t1.id}` }));
      fireEvent.click(delModal.getByRole("button", { name: "确认删除" }));

      await waitFor(() => {
        expect(server.store.getSnapshot().teamTickets.some(t => t.id === t1.id)).toBe(false);
      });
      expect(document.getElementById(`formal-${projectId}-${t1.id}`)).toBeNull();
    } finally {
      unsub();
    }
  });

  it("flushes pending TicketDrawer edits automatically when switching selected rows in TicketBoard", async () => {
    const { wt, projectId } = await createProject();
    const t1 = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicTitle: "切行自动保存母单",
      title: "第一张子单",
      kind: "feature",
      priority: "P1",
      useCase: "原描述 1",
      acceptance: ["ok"],
    })).ticket;
    const t2 = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicId: t1.epicId,
      title: "第二张子单",
      kind: "task",
      priority: "P2",
      useCase: "原描述 2",
      acceptance: ["ok"],
    })).ticket;

    const { unsub } = mountBoard(wt.id);
    try {
      // Open Ticket 1 and edit its title & verify command without clicking any save button
      fireEvent.click(screen.getByText("第一张子单"));
      const drawer1 = within(screen.getByLabelText(`单子详情 ${t1.id}`));
      fireEvent.change(drawer1.getByLabelText("单子标题"), { target: { value: "第一张子单（切行前自动落盘）" } });
      fireEvent.change(drawer1.getByLabelText("验收命令"), { target: { value: "npm run typecheck" } });

      // Immediately switch to Ticket 2 before debounce expires
      fireEvent.click(screen.getByText("第二张子单"));

      // Drawer now shows Ticket 2 cleanly, while Ticket 1's edits were flushed to backend
      const drawer2 = within(screen.getByLabelText(`单子详情 ${t2.id}`));
      expect((drawer2.getByLabelText("单子标题") as HTMLInputElement).value).toBe("第二张子单");

      await waitFor(() => {
        const saved1 = server.store.getSnapshot().teamTickets.find(t => t.id === t1.id)!;
        expect(saved1.title).toBe("第一张子单（切行前自动落盘）");
        expect(saved1.verifyCommand).toBe("npm run typecheck");
      });
    } finally {
      unsub();
    }
  });
});

describe("TicketBoard E-24-T1 title-prefixed kind badge, non-overlapping ID/block cell & default columns", () => {
  it("renders kind badge prefixed in title cell (with click-to-filter), removes col-kind, places block badge in title cell, and uses compact default columns", async () => {
    const { wt, projectId } = await createProject();

    const t1 = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicTitle: "表格视觉规范母单",
      title: "前置需求子单",
      kind: "feature",
      priority: "P0",
      useCase: "验证前置类别标签和优先级列",
      acceptance: ["ok"],
    })).ticket;

    const t2 = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicId: t1.epicId,
      title: "被阻塞的缺陷子单",
      kind: "bug",
      priority: "P0",
      useCase: "验证阻塞徽标移至标题单元格",
      dependsOn: [t1.id],
      acceptance: ["ok"],
    })).ticket;

    const { unsub } = mountBoard(wt.id);
    try {
      // 1. Default column preferences expose core columns and hide secondary columns, with no kind column
      expect(DEFAULT_COLUMN_PREFS).toEqual({
        project: true,
        priority: true,
        status: true,
        assignee: true,
        reviewer: true,
        reporter: false,
        checks: false,
        updated: false,
      });
      expect(document.querySelector("th.col-kind")).toBeNull();
      expect(document.querySelector("td.col-kind")).toBeNull();
      expect(document.querySelector("th.col-priority")).toBeTruthy();
      expect(document.querySelector("th.col-status")).toBeTruthy();
      expect(document.querySelector("th.col-assignee")).toBeTruthy();
      expect(document.querySelector("th.col-reviewer")).toBeTruthy();
      expect(document.querySelector("th.col-reporter")).toBeNull();
      expect(document.querySelector("th.col-checks")).toBeNull();
      expect(document.querySelector("th.col-updated")).toBeNull();

      // 2. Blocked ticket: col-id renders pure ID + hover copy button only (no 阻塞 badge in col-id)
      const blockedRow = document.getElementById(`formal-${projectId}-${t2.id}`)!;
      const idCell = blockedRow.querySelector("td.col-id") as HTMLTableCellElement;
      const titleCell = blockedRow.querySelector("td.col-title") as HTMLTableCellElement;
      expect(idCell).toBeTruthy();
      expect(titleCell).toBeTruthy();
      expect(within(idCell).getByText(t2.id)).toBeTruthy();
      expect(within(idCell).getByRole("button", { name: `复制单号 ${t2.id}` })).toBeTruthy();
      expect(idCell.querySelector(".ticket-block")).toBeNull();

      // 3. Title cell places TicketKindBadge first (immediately before title text) and 阻塞 badge inside title flex container
      const titleFlex = titleCell.querySelector(".bitable-title-cell") as HTMLElement;
      expect(titleFlex).toBeTruthy();
      const firstChild = titleFlex.firstElementChild as HTMLElement;
      expect(firstChild.classList.contains("ticket-kind-badge")).toBe(true);
      expect(firstChild.getAttribute("data-kind")).toBe("bug");
      expect(firstChild.textContent).toContain("缺陷");
      expect(firstChild.nextElementSibling?.classList.contains("bitable-title-text")).toBe(true);
      expect(within(titleFlex).getByText("阻塞")).toBeTruthy();
      expect(titleFlex.querySelector(".ticket-block")).toBeTruthy();

      // 4. Priority P0 select renders intact inside td.col-priority
      const prioritySelect = within(blockedRow).getByLabelText(`${t2.id} 优先级`) as HTMLSelectElement;
      expect(prioritySelect.value).toBe("P0");

      // 5. Clicking the title-prefixed TicketKindBadge filters by kind without opening the drawer
      fireEvent.click(firstChild);
      expect(screen.queryByLabelText(`单子详情 ${t2.id}`)).toBeNull();
      expect(screen.getByText("被阻塞的缺陷子单")).toBeTruthy();
      expect(screen.queryByText("前置需求子单")).toBeNull();

      // Clicking again clears the kind filter
      const activeBugBadge = document.getElementById(`formal-${projectId}-${t2.id}`)!.querySelector("td.col-title .ticket-kind-badge") as HTMLElement;
      expect(activeBugBadge.classList.contains("is-active")).toBe(true);
      fireEvent.click(activeBugBadge);
      expect(screen.getByText("前置需求子单")).toBeTruthy();
      expect(screen.getByText("被阻塞的缺陷子单")).toBeTruthy();
    } finally {
      unsub();
    }
  });
});

describe("TicketBoard E-26-T1 completed epic pending delivery & real-time inspection folding", () => {
  it("never flags completed epics without active isolated worktrees or with live unavailable/landed/no_changes delivery as pending", () => {
    const now = "2026-03-01T00:00:00.000Z";
    const epic = { projectId: "proj-1", id: "E-26" };
    const mainWt: WorktreeRecord = {
      id: "wt-main",
      projectId: "proj-1",
      name: "main",
      path: "/repo",
      branch: "main",
      baseRef: "main",
      baseCommit: "aaa",
      isMainCheckout: true,
      status: "ready",
      createdAt: now,
      updatedAt: now,
    };
    const activeWt: WorktreeRecord = {
      id: "wt-epic",
      projectId: "proj-1",
      name: "feature/E-26",
      path: "/trees/e-26",
      branch: "flow/feature-e-26-abc123",
      baseRef: "main",
      baseCommit: "aaa",
      isMainCheckout: false,
      status: "ready",
      createdAt: now,
      updatedAt: now,
    };
    const archivedWt: WorktreeRecord = { ...activeWt, status: "archived" };
    const doneSibling = {
      id: "E-26-T1",
      epicId: "E-26",
      projectId: "proj-1",
      title: "历史子单",
      priority: "P1" as const,
      status: "done" as const,
      useCase: "已完成",
      dependsOn: [],
      acceptance: [],
      worktreeId: activeWt.id,
      branch: activeWt.branch,
      createdAt: now,
      updatedAt: now,
    };
    const stalePausedAutoRun: EpicAutoRunRecord = {
      epicId: "E-26",
      projectId: "proj-1",
      worktreeId: activeWt.id,
      branch: activeWt.branch,
      status: "paused",
      completedTicketIds: ["E-26-T1"],
      delivery: {
        projectId: "proj-1",
        epicId: "E-26",
        worktreeId: activeWt.id,
        branch: activeWt.branch,
        status: "conflict",
        policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
        conflictFiles: ["a.ts"],
      },
      updatedAt: now,
    };
    const staleFailedAutoRun: EpicAutoRunRecord = {
      ...stalePausedAutoRun,
      status: "failed",
      delivery: undefined,
    };

    // 1. Removed or archived worktree: never pending even with stale paused/failed/conflict autoRun
    expect(isCompletedEpicPendingDelivery(epic, [doneSibling], stalePausedAutoRun, [mainWt], undefined)).toBe(false);
    expect(isCompletedEpicPendingDelivery(epic, [doneSibling], staleFailedAutoRun, [mainWt], undefined)).toBe(false);
    expect(isCompletedEpicPendingDelivery(epic, [doneSibling], stalePausedAutoRun, [mainWt, archivedWt], undefined)).toBe(false);

    // 2. Active worktree + stale paused/conflict autoRun: pending before live inspect,
    //    but live delivery returning unavailable / landed / no_changes immediately clears pending!
    expect(isCompletedEpicPendingDelivery(epic, [doneSibling], stalePausedAutoRun, [mainWt, activeWt], undefined)).toBe(true);
    for (const status of ["unavailable", "landed", "no_changes"] as const) {
      const liveDelivery: EpicDeliveryState = {
        projectId: "proj-1",
        epicId: "E-26",
        worktreeId: activeWt.id,
        branch: activeWt.branch,
        status,
        policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
        conflictFiles: [],
      };
      expect(
        isCompletedEpicPendingDelivery(epic, [doneSibling], stalePausedAutoRun, [mainWt, activeWt], undefined, liveDelivery)
      ).toBe(false);
    }

    // 3. Live delivery returning ready/conflict with active worktree remains pending
    const liveReady: EpicDeliveryState = {
      projectId: "proj-1",
      epicId: "E-26",
      worktreeId: activeWt.id,
      branch: activeWt.branch,
      status: "ready",
      policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
      conflictFiles: [],
    };
    expect(
      isCompletedEpicPendingDelivery(epic, [doneSibling], staleFailedAutoRun, [mainWt, activeWt], undefined, liveReady)
    ).toBe(true);

    // 4. Live delivery with PR state === "MERGED" is NEVER pending even if local status is ready/conflict/blocked
    const mergedPr = {
      number: 84,
      url: "https://github.com/acme/flow/pull/84",
      state: "MERGED" as const,
      title: "fix(tickets): already merged PR",
      headBranch: activeWt.branch,
      baseBranch: "main",
    };
    for (const status of ["ready", "conflict", "blocked", "base_dirty"] as const) {
      expect(
        isCompletedEpicPendingDelivery(epic, [doneSibling], stalePausedAutoRun, [mainWt, activeWt], undefined, {
          ...liveReady,
          status,
          pullRequest: mergedPr,
        })
      ).toBe(false);
    }
    // Open PR still counts as pending when local worktree is not yet landed
    expect(
      isCompletedEpicPendingDelivery(epic, [doneSibling], stalePausedAutoRun, [mainWt, activeWt], undefined, {
        ...liveReady,
        pullRequest: { ...mergedPr, state: "OPEN" },
      })
    ).toBe(true);
    // Persisted autoRun delivery with MERGED PR also resolves to not pending before live inspect returns
    expect(
      isCompletedEpicPendingDelivery(
        epic,
        [doneSibling],
        {
          ...stalePausedAutoRun,
          delivery: { ...stalePausedAutoRun.delivery!, pullRequest: mergedPr },
        },
        [mainWt, activeWt],
        undefined,
      )
    ).toBe(false);
  });

  it("folds historical completed epics without active worktrees immediately and auto-folds epics once live inspect returns unavailable or landed", async () => {
    const { wt, projectId } = await createProject();
    const selfName = server.tickets.currentMemberName;
    const now = "2026-03-01T00:00:00.000Z";

    // E-10: historical all-done epic with stale failed autoRun and removed worktree -> collapsed immediately
    const epicRemovedWt = {
      id: "E-10",
      projectId,
      title: "历史无工作树母单",
      summary: "工作树已清理但 autoRun 残留 failed",
      createdBy: selfName,
      createdAt: now,
      updatedAt: now,
    };
    // E-11: all-done epic with active worktree whose live inspect returns unavailable -> auto-folds
    const epicLiveUnavailable = {
      id: "E-11",
      projectId,
      title: "实时预检无工作树母单",
      summary: "实时预检返回 unavailable",
      createdBy: selfName,
      createdAt: now,
      updatedAt: now,
    };
    // E-12: all-done epic with active worktree + stale paused/conflict autoRun whose live inspect returns landed -> auto-folds
    const epicLiveLanded = {
      id: "E-12",
      projectId,
      title: "实时预检已合入母单",
      summary: "Squash PR 已合入主干",
      createdBy: selfName,
      createdAt: now,
      updatedAt: now,
    };
    // E-13: all-done epic with active worktree whose live inspect returns ready -> remains pinned with badge
    const epicStillPending = {
      id: "E-13",
      projectId,
      title: "真正待合入母单",
      summary: "活跃工作树确有未合入改动",
      createdBy: selfName,
      createdAt: now,
      updatedAt: now,
    };

    const makeDoneTicket = (id: string, epicId: string, worktreeId: string, branch: string) => ({
      id,
      epicId,
      projectId,
      title: `${epicId} 已完成子单`,
      priority: "P1" as const,
      status: "done" as const,
      assignee: selfName,
      reporter: selfName,
      useCase: "测试已完成母单折叠逻辑",
      dependsOn: [],
      acceptance: [{ id: `acc-${id}`, text: "ok", checked: true }],
      worktreeId,
      branch,
      createdAt: now,
      updatedAt: now,
    });

    const wt11: WorktreeRecord = {
      id: "wt-e-11",
      projectId,
      name: "feature/E-11",
      path: join(root, "wt-e-11"),
      branch: "flow/feature-e-11-aaa111",
      baseRef: "main",
      baseCommit: "aaa",
      isMainCheckout: false,
      status: "ready",
      createdAt: now,
      updatedAt: now,
    };
    const wt12: WorktreeRecord = {
      id: "wt-e-12",
      projectId,
      name: "feature/E-12",
      path: join(root, "wt-e-12"),
      branch: "flow/feature-e-12-bbb222",
      baseRef: "main",
      baseCommit: "aaa",
      isMainCheckout: false,
      status: "ready",
      createdAt: now,
      updatedAt: now,
    };
    const wt13: WorktreeRecord = {
      id: "wt-e-13",
      projectId,
      name: "feature/E-13",
      path: join(root, "wt-e-13"),
      branch: "flow/feature-e-13-ccc333",
      baseRef: "main",
      baseCommit: "aaa",
      isMainCheckout: false,
      status: "ready",
      createdAt: now,
      updatedAt: now,
    };

    server.store.replaceTickets(
      projectId,
      [epicRemovedWt, epicLiveUnavailable, epicLiveLanded, epicStillPending],
      [
        makeDoneTicket("E-10-T1", "E-10", "wt-deleted-10", "flow/feature-e-10-old"),
        makeDoneTicket("E-11-T1", "E-11", wt11.id, wt11.branch),
        makeDoneTicket("E-12-T1", "E-12", wt12.id, wt12.branch),
        makeDoneTicket("E-13-T1", "E-13", wt13.id, wt13.branch),
      ],
      "ticket.loaded",
    );

    const epicAutoRuns: EpicAutoRunRecord[] = [
      {
        epicId: "E-10",
        projectId,
        worktreeId: "wt-deleted-10",
        branch: "flow/feature-e-10-old",
        status: "failed",
        completedTicketIds: ["E-10-T1"],
        lastError: "历史连跑失败记录",
        updatedAt: now,
      },
      {
        epicId: "E-12",
        projectId,
        worktreeId: wt12.id,
        branch: wt12.branch,
        status: "paused",
        completedTicketIds: ["E-12-T1"],
        delivery: {
          projectId,
          epicId: "E-12",
          worktreeId: wt12.id,
          branch: wt12.branch,
          status: "conflict",
          policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
          conflictFiles: ["old.ts"],
        },
        updatedAt: now,
      },
    ];

    const resolvers: Record<string, (delivery: EpicDeliveryState) => void> = {};
    const dispatchCommand = vi.fn().mockImplementation((cmd: { type: string; epicId?: string }) => {
      if (cmd.type === "ticket.epic.delivery.inspect" && cmd.epicId) {
        return new Promise<{ delivery: EpicDeliveryState }>(resolve => {
          resolvers[cmd.epicId!] = delivery => resolve({ delivery });
        });
      }
      return server.executeCommand(cmd as Parameters<typeof server.executeCommand>[0]);
    });

    const baseSnap = server.store.getSnapshot();
    useFlowStore.setState({
      snapshot: { ...baseSnap, worktrees: [...baseSnap.worktrees, wt11, wt12, wt13], epicAutoRuns },
      connected: true,
      selectedWorktreeId: wt.id,
      activeNav: "teamwork",
      refreshDiff: vi.fn(),
      dispatchCommand,
    });

    function BoardSurface() {
      const snap = useFlowStore(s => s.snapshot);
      const curWt = snap.worktrees.find(w => w.id === wt.id)!;
      return createElement(TicketBoard, {
        wt: curWt,
        scope: "project",
        epics: snap.ticketEpics.filter(e => e.projectId === projectId),
        tickets: snap.teamTickets.filter(t => t.projectId === projectId),
        temps: [],
      });
    }

    render(createElement(BoardSurface));

    // E-10 (no active isolated worktree, stale failed autoRun) is immediately folded into 「已完成母单 (1)」
    expect(screen.queryByText(/E-10 · 历史无工作树母单/)).toBeNull();
    expect(screen.getByRole("button", { name: /已完成母单 \(1\)/ })).toBeTruthy();

    // E-11, E-12, E-13 start visible in main list until live inspect resolves
    expect(screen.getByText(/E-11 · 实时预检无工作树母单/)).toBeTruthy();
    expect(screen.getByText(/E-12 · 实时预检已合入母单/)).toBeTruthy();
    expect(screen.getByText(/E-13 · 真正待合入母单/)).toBeTruthy();

    // Resolve live inspections: E-11 -> unavailable, E-12 -> landed, E-13 -> ready
    await waitFor(() => {
      expect(resolvers["E-11"]).toBeTypeOf("function");
      expect(resolvers["E-12"]).toBeTypeOf("function");
      expect(resolvers["E-13"]).toBeTypeOf("function");
    });

    resolvers["E-11"]({
      projectId,
      epicId: "E-11",
      status: "unavailable",
      policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
      conflictFiles: [],
    });
    resolvers["E-12"]({
      projectId,
      epicId: "E-12",
      worktreeId: wt12.id,
      branch: wt12.branch,
      status: "landed",
      landedSource: "squash_equivalent",
      landedCommit: "fedcba98",
      cleanedUp: false,
      policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
      conflictFiles: [],
    });
    resolvers["E-13"]({
      projectId,
      epicId: "E-13",
      worktreeId: wt13.id,
      branch: wt13.branch,
      status: "ready",
      policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
      conflictFiles: [],
    });

    // E-11 & E-12 automatically drop 「未合入主分支」 and fold into 「已完成母单 (3)」; only E-13 stays pinned
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /已完成母单 \(3\)/ })).toBeTruthy();
    });
    expect(screen.queryByText(/E-10 · 历史无工作树母单/)).toBeNull();
    expect(screen.queryByText(/E-11 · 实时预检无工作树母单/)).toBeNull();
    expect(screen.queryByText(/E-12 · 实时预检已合入母单/)).toBeNull();
    expect(screen.getByText(/E-13 · 真正待合入母单/)).toBeTruthy();
    expect(screen.getAllByText("未合入主分支")).toHaveLength(1);
  });

  it("folds completed epic and omits 「未合入主分支」 badge when live delivery reports PR state MERGED", async () => {
    const { wt, projectId } = await createProject();
    const selfName = server.tickets.currentMemberName;
    const now = "2026-03-02T00:00:00.000Z";

    const epicMergedPr = {
      id: "E-23",
      projectId,
      title: "远端 PR 已合并母单",
      summary: "PR #84 已合并，不应再同时显示未合入主分支",
      createdBy: selfName,
      createdAt: now,
      updatedAt: now,
    };
    const wt23: WorktreeRecord = {
      id: "wt-e-23",
      projectId,
      name: "bug/E-23 · 远端 PR 已合并",
      path: join(root, "wt-e-23"),
      branch: "flow/bug-e-23-pr-merged-aaa111",
      baseRef: "main",
      baseCommit: "aaa",
      isMainCheckout: false,
      status: "ready",
      createdAt: now,
      updatedAt: now,
    };

    server.store.replaceTickets(
      projectId,
      [epicMergedPr],
      [
        {
          id: "E-23-T1",
          epicId: "E-23",
          projectId,
          title: "已通过远端 PR 合并子单",
          priority: "P1" as const,
          status: "done" as const,
          assignee: selfName,
          reporter: selfName,
          useCase: "验证 PR MERGED 不标未合入主分支",
          dependsOn: [],
          acceptance: [{ id: "acc-23", text: "ok", checked: true }],
          worktreeId: wt23.id,
          branch: wt23.branch,
          createdAt: now,
          updatedAt: now,
        },
      ],
      "ticket.loaded",
    );

    const mergedDelivery: EpicDeliveryState = {
      projectId,
      epicId: "E-23",
      worktreeId: wt23.id,
      branch: wt23.branch,
      baseBranch: "main",
      status: "conflict",
      reason: "远端已 Squash 合并，本地预检冲突",
      policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
      conflictFiles: ["apps/server/src/tickets/epicDeliveryService.ts"],
      pullRequest: {
        number: 84,
        url: "https://github.com/acme/flow/pull/84",
        state: "MERGED",
        title: "fix(tickets): 远端 PR 已合并 (E-23)",
        headBranch: wt23.branch,
        baseBranch: "main",
      },
    };

    const dispatchCommand = vi.fn().mockImplementation(async (cmd: { type: string; epicId?: string }) => {
      if (cmd.type === "ticket.epic.delivery.inspect" && cmd.epicId === "E-23") {
        return { delivery: mergedDelivery };
      }
      return server.executeCommand(cmd as Parameters<typeof server.executeCommand>[0]);
    });

    const baseSnap = server.store.getSnapshot();
    useFlowStore.setState({
      snapshot: { ...baseSnap, worktrees: [...baseSnap.worktrees, wt23] },
      connected: true,
      selectedWorktreeId: wt.id,
      activeNav: "teamwork",
      refreshDiff: vi.fn(),
      dispatchCommand,
    });

    function BoardSurface() {
      const snap = useFlowStore(s => s.snapshot);
      const curWt = snap.worktrees.find(w => w.id === wt.id)!;
      return createElement(TicketBoard, {
        wt: curWt,
        scope: "project",
        epics: snap.ticketEpics.filter(e => e.projectId === projectId),
        tickets: snap.teamTickets.filter(t => t.projectId === projectId),
        temps: [],
      });
    }

    render(createElement(BoardSurface));

    // Once live inspect resolves with PR state === "MERGED", epic folds into 「已完成母单 (1)」 and never shows 「未合入主分支」
    const collapsedToggle = await screen.findByRole("button", { name: /已完成母单 \(1\)/ });
    expect(screen.queryByText("未合入主分支")).toBeNull();

    // Expand 「已完成母单 (1)」: shows 「PR #84 · 已合并」 cleanly without 「未合入主分支」
    fireEvent.click(collapsedToggle);
    expect(await screen.findByRole("button", { name: /PR #84 · 已合并/ })).toBeTruthy();
    expect(screen.queryByText("未合入主分支")).toBeNull();
  });
});

function createGitProjectWithRemote() {
  const remotePath = mkdtempSync(join(root, `remote-${++projectCounter}-`));
  const repoPath = mkdtempSync(join(root, `git-proj-${projectCounter}-`));
  execFileSync("git", ["init", "--bare", remotePath], { stdio: "ignore" });
  execFileSync("git", ["init", "-b", "main", repoPath], { stdio: "ignore" });
  execFileSync("git", ["-C", repoPath, "config", "user.email", "demo@flow.local"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Flow Demo"], { stdio: "ignore" });
  writeFileSync(join(repoPath, "README.md"), "# Demo Repo\n");
  execFileSync("git", ["-C", repoPath, "add", "README.md"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoPath, "commit", "-m", "init"], { stdio: "ignore" });
  execFileSync("git", ["-C", repoPath, "remote", "add", "origin", remotePath], { stdio: "ignore" });
  execFileSync("git", ["-C", repoPath, "push", "-u", "origin", "main"], { stdio: "ignore" });
  return { repoPath, remotePath };
}

describe("TicketBoard & Chat E-29-T2 Demo ticket UI, attachments, branch retention, cleanup & sequential formal publish", () => {
  it("uses Demo naming everywhere without merge-to-main copy, defaults to isolated branch, and supports create/edit attachment upload, preview & removal", async () => {
    const { repoPath } = createGitProjectWithRemote();
    const { mainWorktree: wt, project } = await server.executeCommand({
      type: "project.import",
      repoPath,
    });
    const { unsub } = mountBoard(wt.id);
    try {
      // Top tab & action button use 「Demo 单」
      const demoTab = screen.getByRole("tab", { name: /Demo 单/ });
      expect(demoTab).toBeTruthy();
      expect(screen.queryByRole("tab", { name: /临时单/ })).toBeNull();

      // Switch to Demo tab and check status filter labels
      fireEvent.click(demoTab);
      fireEvent.click(screen.getByRole("button", { name: "状态筛选" }));
      const statusDialog = within(screen.getByRole("dialog", { name: "状态筛选面板" }));
      expect(statusDialog.getByRole("checkbox", { name: "Demo 开发中" })).toBeTruthy();
      expect(statusDialog.getByRole("checkbox", { name: "Demo 已完成 · 待发正式单" })).toBeTruthy();
      expect(statusDialog.getByRole("checkbox", { name: "已发布正式单" })).toBeTruthy();
      expect(document.body.textContent).not.toContain("本地临时单");
      expect(document.body.textContent).not.toContain("合入主分支");

      // Open Create Demo modal: Git project defaults to checking isolated Demo session + local_fixing
      fireEvent.click(screen.getByRole("button", { name: /^Demo 单$/ }));
      const createDialog = within(screen.getByRole("dialog", { name: "新建 Demo 单" }));
      const isolatedCheck = createDialog.getByRole("checkbox", { name: /在本地隔离分支开启 Demo 会话先行验证/ }) as HTMLInputElement;
      expect(isolatedCheck.checked).toBe(true);
      expect((createDialog.getByLabelText("初始状态") as HTMLSelectElement).value).toBe("local_fixing");

      // Upload screenshot + text attachment on create
      fireEvent.change(createDialog.getByLabelText("标题"), { target: { value: "新导航栏交互原型" } });
      fireEvent.change(createDialog.getByLabelText("Demo 验证目标与说明"), { target: { value: "验证折叠态图标与悬浮提示" } });
      const fileInput = createDialog.getByLabelText("选择单子附件") as HTMLInputElement;
      const pngFile = new File([Uint8Array.from(Buffer.from(PNG_BASE64, "base64"))], "nav-demo.png", { type: "image/png" });
      const txtFile = new File(["demo notes"], "notes.txt", { type: "text/plain" });
      fireEvent.change(fileInput, { target: { files: [pngFile, txtFile] } });

      await waitFor(() => {
        expect(createDialog.getByText("nav-demo.png")).toBeTruthy();
        expect(createDialog.getByText("notes.txt")).toBeTruthy();
      });

      fireEvent.click(createDialog.getByRole("button", { name: "创建 Demo 单" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建 Demo 单" })).toBeNull());

      const created = server.store.getSnapshot().localTempTickets.find(t => t.projectId === project.id && t.title === "新导航栏交互原型")!;
      expect(created.status).toBe("local_fixing");
      expect(created.worktreeId).toBeTruthy();
      expect(created.sessionId).toBeTruthy();
      expect(created.attachments?.map(a => a.name)).toEqual(["nav-demo.png", "notes.txt"]);

      // Edit Demo modal: shows existing attachments, supports preview, adding new file, and removing existing file
      fireEvent.click(screen.getByRole("button", { name: `编辑 Demo 单 ${created.id}` }));
      const editDialog = within(screen.getByRole("dialog", { name: `编辑 Demo 单 · ${created.id}` }));
      expect(editDialog.getByText("已有附件（2/2）")).toBeTruthy();
      expect(editDialog.getByText("nav-demo.png")).toBeTruthy();
      expect(editDialog.getByText("notes.txt")).toBeTruthy();

      // Preview existing text attachment
      fireEvent.click(editDialog.getByTitle("预览 notes.txt"));
      const textPreview = within(await screen.findByRole("dialog", { name: "notes.txt" }));
      expect(textPreview.getByText("demo notes")).toBeTruthy();
      fireEvent.click(textPreview.getAllByRole("button", { name: "关闭" })[0]);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "notes.txt" })).toBeNull());

      // Remove existing notes.txt & add extra.txt
      fireEvent.click(editDialog.getByRole("button", { name: "移除已有附件 notes.txt" }));
      expect(editDialog.getByText("已有附件（1/2）")).toBeTruthy();
      const extraTxt = new File(["updated log"], "extra.txt", { type: "text/plain" });
      fireEvent.change(editDialog.getByLabelText("选择单子附件"), { target: { files: [extraTxt] } });
      await waitFor(() => expect(editDialog.getByText("extra.txt")).toBeTruthy());

      fireEvent.click(editDialog.getByRole("button", { name: "保存" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: `编辑 Demo 单 · ${created.id}` })).toBeNull());

      const updated = server.store.getSnapshot().localTempTickets.find(t => t.id === created.id)!;
      expect(updated.attachments?.map(a => a.name)).toEqual(["nav-demo.png", "extra.txt"]);
    } finally {
      unsub();
    }
  });

  it("enforces sequential Demo completion -> formal publish with prefilled branch/summary/attachments, branch push + copy, and cleanup with unpushed confirmation", async () => {
    const { repoPath } = createGitProjectWithRemote();
    const { mainWorktree: wt, project } = await server.executeCommand({
      type: "project.import",
      repoPath,
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const { tempTicket, worktree: demoWt, session: demoSession } = await server.executeCommand({
      type: "ticket.temp.create",
      projectId: project.id,
      baseWorktreeId: wt.id,
      title: "侧边栏拖拽排序原型",
      summary: "已完成基础交互验证，附上效果图和边界说明",
      kind: "feature",
      priority: "P1",
      startLocalFix: true,
      attachments: [
        { name: "demo-shot.png", mime: "image/png", base64: PNG_BASE64 },
        { name: "spec.txt", mime: "text/plain", text: "drag reorder spec" },
      ],
    });
    expect(demoWt).toBeTruthy();
    expect(demoSession).toBeTruthy();

    // Introduce an uncommitted change in the Demo isolated worktree
    writeFileSync(join(demoWt!.path, "demo-draft.txt"), "demo work in progress\n");

    const { unsub } = mountBoard(wt.id);
    try {
      fireEvent.click(screen.getByRole("tab", { name: /Demo 单/ }));

      // Before completion: status is 「Demo 开发中」, primary actions guide 「进入 Demo 会话 / 完成 Demo」, 「发布正式单」 is disabled
      const card = screen.getByText("侧边栏拖拽排序原型").closest("article")!;
      expect(within(card).getByText("Demo 开发中")).toBeTruthy();
      expect(within(card).getByRole("button", { name: /进入 Demo 会话/ })).toBeTruthy();
      expect(within(card).getByRole("button", { name: /完成 Demo/ })).toBeTruthy();
      const disabledPublishBtn = within(card).getByRole("button", { name: /发布正式单/ }) as HTMLButtonElement;
      expect(disabledPublishBtn.disabled).toBe(true);
      expect(card.textContent).not.toContain("合入主分支");
      expect(card.textContent).not.toContain("临时绕过");

      // Attempt cleanup while unpushed changes exist -> triggers secondary confirmation modal
      fireEvent.click(within(card).getByRole("button", { name: /清理本地工作区并关闭会话/ }));
      const confirmDialog = within(await screen.findByRole("dialog", { name: `存在未推送改动，确认清理 ${tempTicket.id} 本地工作区？` }));
      expect(confirmDialog.getByText(/未提交改动/)).toBeTruthy();

      // Choose 「先推送 Demo 分支」 -> opens push modal -> pushes with autoCommit
      fireEvent.click(confirmDialog.getByRole("button", { name: "先推送 Demo 分支" }));
      const pushDialog = within(await screen.findByRole("dialog", { name: `推送 Demo 分支到远端 · ${tempTicket.id}` }));
      fireEvent.click(pushDialog.getByRole("button", { name: "确认推送到远端" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: `推送 Demo 分支到远端 · ${tempTicket.id}` })).toBeNull());

      // Retained remote branch & copy button appear
      await waitFor(() => {
        expect(within(card).getByText("已留存远端分支")).toBeTruthy();
      });
      const pushed = server.store.getSnapshot().localTempTickets.find(t => t.id === tempTicket.id)!;
      expect(pushed.pushedBranch).toBeTruthy();
      fireEvent.click(within(card).getByRole("button", { name: "复制远端 Demo 分支" }));
      expect(writeText).toHaveBeenCalledWith(pushed.pushedBranch);

      // Now cleanup succeeds cleanly (all committed & pushed) and remote branch remains displayed as 待替换
      fireEvent.click(within(card).getByRole("button", { name: /清理本地工作区并关闭会话/ }));
      await waitFor(() => {
        expect(within(card).getByText("已留存远端分支 · 待替换")).toBeTruthy();
        expect(within(card).getByText("本地工作区已清理")).toBeTruthy();
      });
      expect(within(card).getByRole("button", { name: "复制远端 Demo 分支" })).toBeTruthy();
      expect(within(card).queryByRole("button", { name: /进入 Demo 会话/ })).toBeNull();

      // Mark Demo completed -> status switches to 「Demo 已完成 · 待发正式单」 and unlocks 「发布正式单」
      fireEvent.click(within(card).getByRole("button", { name: /完成 Demo/ }));
      await waitFor(() => {
        expect(within(card).getByText("Demo 已完成 · 待发正式单")).toBeTruthy();
      });
      const publishBtn = within(card).getByRole("button", { name: /发布正式单/ }) as HTMLButtonElement;
      expect(publishBtn.disabled).toBe(false);

      // Open Publish Formal Ticket modal -> verify auto-prefilled Demo branch, summary, and inherited attachments
      fireEvent.click(publishBtn);
      const publishDialog = within(screen.getByRole("dialog", { name: `发布正式单 · ${tempTicket.id}` }));
      const branchInput = publishDialog.getByLabelText("Demo 分支号") as HTMLInputElement;
      expect(branchInput.value).toBe(`${pushed.pushedRemote}/${pushed.pushedBranch}`);
      expect((publishDialog.getByLabelText(/简短描述/) as HTMLTextAreaElement).value).toBe("已完成基础交互验证，附上效果图和边界说明");
      expect((publishDialog.getByLabelText(/Demo 说明文字/) as HTMLTextAreaElement).value).toBe("已完成基础交互验证，附上效果图和边界说明");
      expect(publishDialog.getByText("继承 Demo 图文附件（2/2）")).toBeTruthy();
      expect(publishDialog.getByText("demo-shot.png")).toBeTruthy();
      expect(publishDialog.getByText("spec.txt")).toBeTruthy();

      // Publish formal ticket
      fireEvent.change(publishDialog.getByLabelText("负责人"), { target: { value: "DevCarol" } });
      fireEvent.change(publishDialog.getByLabelText("验收项"), { target: { value: "正式实现拖拽排序并通过单测" } });
      fireEvent.click(publishDialog.getByRole("button", { name: "确认发布正式单" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: `发布正式单 · ${tempTicket.id}` })).toBeNull());

      // After publish: card shows 「已发布正式单」 + 「定位正式单」 button, zero old parallel-bypass copy
      const formal = server.store.getSnapshot().teamTickets.find(t => t.linkedTempRef?.tempId === tempTicket.id)!;
      expect(formal.attachments?.map(a => a.name)).toEqual(["demo-shot.png", "spec.txt"]);
      expect(formal.linkedTempRef?.pushedBranch).toBe(pushed.pushedBranch);

      await waitFor(() => {
        expect(within(card).getByText("已发布正式单")).toBeTruthy();
        expect(within(card).getByText(formal.id)).toBeTruthy();
      });
      expect(card.textContent).not.toContain("请清理本地临时绕过");
      expect(card.textContent).not.toContain("完成并关闭临时单");

      // Click 「定位正式单」 -> reveals formal ticket and opens its drawer
      fireEvent.click(within(card).getByRole("button", { name: /定位正式单/ }));
      await waitFor(() => {
        expect(screen.getByLabelText(`单子详情 ${formal.id}`)).toBeTruthy();
      });
    } finally {
      unsub();
    }
  });

  it("renders Demo status bar in Chat with branch push, copy, unpushed cleanup confirm, and completion flow", async () => {
    const { repoPath } = createGitProjectWithRemote();
    const { mainWorktree: wt, project } = await server.executeCommand({
      type: "project.import",
      repoPath,
    });
    const { tempTicket, worktree: demoWt, session: demoSession } = await server.executeCommand({
      type: "ticket.temp.create",
      projectId: project.id,
      baseWorktreeId: wt.id,
      title: "聊天横幅 Demo 控制验证",
      summary: "验证聊天页顶部状态条推送、清理与标记完成",
      startLocalFix: true,
    });
    writeFileSync(join(demoWt!.path, "chat-demo.txt"), "uncommitted\n");

    const dispatchCommand = vi.fn(server.executeCommand);
    useFlowStore.setState({
      snapshot: server.store.getSnapshot(),
      connected: true,
      selectedWorktreeId: demoWt!.id,
      activeNav: "workspace",
      messagesBySession: { [demoSession!.id]: [] },
      fetchSessionMessages: vi.fn().mockResolvedValue(undefined),
      refreshDiff: vi.fn(),
      dispatchCommand,
    });
    const unsub = server.store.subscribe((_, nextSnap) => {
      useFlowStore.setState({ snapshot: nextSnap });
    });

    function ChatSurface() {
      const snap = useFlowStore(s => s.snapshot);
      const curWt = snap.worktrees.find(w => w.id === demoWt!.id) ?? demoWt!;
      const curSession = snap.agentSessions.find(s => s.id === demoSession!.id) ?? demoSession!;
      return createElement(Chat, { wt: curWt, chat: curSession, focused: true });
    }

    render(createElement(ChatSurface));
    try {
      const bar = within(screen.getByRole("status", { name: `Demo 单 ${tempTicket.id} 状态条` }));
      expect(bar.getByText("Demo 开发中")).toBeTruthy();
      expect(bar.queryByText(/临时单/)).toBeNull();
      expect(bar.getByRole("button", { name: "推送 Demo 分支到远端" })).toBeTruthy();
      expect(bar.getByRole("button", { name: "清理本地工作区并关闭会话" })).toBeTruthy();
      expect((bar.getByRole("button", { name: "发布正式单" }) as HTMLButtonElement).disabled).toBe(true);

      // Push branch from Chat status bar
      fireEvent.click(bar.getByRole("button", { name: "推送 Demo 分支到远端" }));
      const pushDialog = within(screen.getByRole("dialog", { name: `推送 Demo 分支到远端 · ${tempTicket.id}` }));
      fireEvent.click(pushDialog.getByRole("button", { name: "确认推送到远端" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: `推送 Demo 分支到远端 · ${tempTicket.id}` })).toBeNull());
      await waitFor(() => expect(bar.getByRole("button", { name: "复制远端 Demo 分支" })).toBeTruthy());

      // Mark Demo completed from Chat status bar -> unlocks 「发布正式单」
      fireEvent.click(bar.getByRole("button", { name: "完成 Demo" }));
      await waitFor(() => {
        expect(bar.getByText("Demo 已完成 · 待发正式单")).toBeTruthy();
      });
      expect((bar.getByRole("button", { name: "发布正式单" }) as HTMLButtonElement).disabled).toBe(false);

      // Make another dirty file -> clicking cleanup triggers secondary confirm -> force cleanup succeeds
      writeFileSync(join(demoWt!.path, "chat-demo-2.txt"), "dirty again\n");
      fireEvent.click(bar.getByRole("button", { name: "清理本地工作区并关闭会话" }));
      const confirmDialog = within(await screen.findByRole("dialog", { name: `存在未推送改动，确认清理 ${tempTicket.id} 本地工作区？` }));
      fireEvent.click(confirmDialog.getByRole("button", { name: "确认放弃未推送改动并清理" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: `存在未推送改动，确认清理 ${tempTicket.id} 本地工作区？` })).toBeNull());

      const cleaned = server.store.getSnapshot().localTempTickets.find(t => t.id === tempTicket.id)!;
      expect(cleaned.cleanedUpAt).toBeTruthy();
      expect(cleaned.worktreeId).toBeUndefined();
      expect(cleaned.sessionId).toBeUndefined();
      expect(cleaned.pushedBranch).toBeTruthy();
    } finally {
      unsub();
    }
  });
});

describe("TicketBoard, TicketDrawer, TicketAttachments & ticketBrief E-29-T3 formal ticket Demo linkage & media preview", () => {
  it("displays Linked Demo section (surviving local cleanup & missing local Demo), multi-image lightbox + text copy, table/kanban Demo badges, and Demo-enriched claim ticketBrief", async () => {
    const { repoPath } = createGitProjectWithRemote();
    const { mainWorktree: wt, project } = await server.executeCommand({
      type: "project.import",
      repoPath,
    });
    const selfName = server.tickets.currentMemberName;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    // 1. Create a Demo ticket on an isolated branch with 2 screenshots + 1 text log
    const { tempTicket, worktree: demoWt } = await server.executeCommand({
      type: "ticket.temp.create",
      projectId: project.id,
      baseWorktreeId: wt.id,
      title: "拖拽排序交互 Demo",
      summary: "已验证拖拽排序动画曲线和边界回弹，供正式版对照重写",
      kind: "feature",
      priority: "P1",
      startLocalFix: true,
      attachments: [
        { name: "demo-before.png", mime: "image/png", base64: PNG_BASE64 },
        { name: "demo-after.png", mime: "image/png", base64: PNG_BASE64 },
        { name: "demo-notes.log", mime: "text/plain", text: "drag threshold = 6px" },
      ],
    });
    writeFileSync(join(demoWt!.path, "demo-proto.ts"), "export const demoProto = true;\n");

    // Push Demo branch to remote and clean up local worktree + session
    const pushRes = await server.executeCommand({
      type: "ticket.temp.pushBranch",
      projectId: project.id,
      tempTicketId: tempTicket.id,
      autoCommit: true,
    });
    await server.executeCommand({
      type: "ticket.temp.cleanup",
      projectId: project.id,
      tempTicketId: tempTicket.id,
      force: false,
    });
    await server.executeCommand({
      type: "ticket.temp.update",
      projectId: project.id,
      tempTicketId: tempTicket.id,
      status: "pending_handoff",
    });

    // Publish formal ticket from cleaned Demo ticket (inheriting all 3 attachments + remote branch)
    const { formalTicket } = await server.executeCommand({
      type: "ticket.temp.spawnFormal",
      projectId: project.id,
      tempTicketId: tempTicket.id,
      title: "正式实现列表拖拽排序",
      kind: "feature",
      priority: "P1",
      useCase: "参照 Demo 分支正式实现列表拖拽排序",
      assignee: selfName,
      acceptance: ["支持键盘与鼠标拖拽排序", "补齐单测"],
    });
    const expectedRemoteRef = `${pushRes.remote}/${pushRes.branch}`;

    // Verify ticketBrief directly includes Demo ID, remote branch, and Demo summary
    const brief = ticketBrief(formalTicket);
    expect(brief).toContain(`关联 Demo 单：${tempTicket.id} · 拖拽排序交互 Demo（发起人：${selfName}）`);
    expect(brief).toContain(`关联 Demo 分支：${expectedRemoteRef}`);
    expect(brief).toContain("请对照该 Demo 分支实现正式版替换");
    expect(brief).toContain("关联 Demo 说明：已验证拖拽排序动画曲线和边界回弹，供正式版对照重写");

    const { unsub } = mountBoard(wt.id);
    try {
      // 2. Table view displays linked Demo badge with hover tooltip containing Demo branch
      const tableRow = document.getElementById(`formal-${project.id}-${formalTicket.id}`)!;
      expect(tableRow).toBeTruthy();
      const tableDemoBadge = tableRow.querySelector(`[data-demo-id="${tempTicket.id}"]`) as HTMLElement;
      expect(tableDemoBadge).toBeTruthy();
      expect(tableDemoBadge.textContent).toContain(tempTicket.id);
      expect(tableDemoBadge.getAttribute("title")).toContain(expectedRemoteRef);
      expect(tableDemoBadge.getAttribute("title")).toContain(`发起人：${selfName}`);

      // 3. Switch to Kanban view and verify Kanban card displays Demo badge & branch hover tooltip
      fireEvent.click(screen.getByRole("button", { name: /看板/ }));
      const kanbanCard = document.getElementById(`formal-${project.id}-${formalTicket.id}`)!;
      expect(kanbanCard).toBeTruthy();
      const kanbanDemoRow = kanbanCard.querySelector(`[data-demo-id="${tempTicket.id}"]`) as HTMLElement;
      expect(kanbanDemoRow).toBeTruthy();
      expect(kanbanDemoRow.textContent).toContain(`Demo · ${tempTicket.id}`);
      expect(kanbanDemoRow.textContent).toContain(expectedRemoteRef);
      expect(kanbanDemoRow.getAttribute("title")).toContain(expectedRemoteRef);

      // 4. Open TicketDrawer -> inspect 「关联 Demo 单」 section
      fireEvent.click(kanbanCard);
      const drawer = within(await screen.findByLabelText(`单子详情 ${formalTicket.id}`));
      const demoSection = within(drawer.getByLabelText("关联 Demo 单"));
      expect(demoSection.getByText(tempTicket.id)).toBeTruthy();
      expect(demoSection.getByText("拖拽排序交互 Demo")).toBeTruthy();
      expect(demoSection.getByText(`发起人：${selfName}`)).toBeTruthy();
      expect(demoSection.getByText("已留存远端 · 本地已清理")).toBeTruthy();
      expect(demoSection.getByText(expectedRemoteRef)).toBeTruthy();
      expect(demoSection.getByText("已验证拖拽排序动画曲线和边界回弹，供正式版对照重写")).toBeTruthy();
      expect(drawer.queryByText(/本地临时单/)).toBeNull();

      // Copy Demo branch name (pure branch name)
      fireEvent.click(demoSection.getByRole("button", { name: "复制关联 Demo 分支" }));
      expect(writeText).toHaveBeenCalledWith(pushRes.branch);

      // 5. Formal attachments section: eager image thumbnail grid + multi-image lightbox navigation + text view & inline copy
      expect(drawer.getByText("含 Demo 图文资料")).toBeTruthy();
      await waitFor(() => {
        expect(drawer.getByRole("img", { name: "demo-before.png" })).toBeTruthy();
        expect(drawer.getByRole("img", { name: "demo-after.png" })).toBeTruthy();
      });

      // Click first thumbnail to open lightbox -> navigate to second image -> toggle actual size -> close
      fireEvent.click(drawer.getByRole("img", { name: "demo-before.png" }));
      const lightbox1 = within(await screen.findByRole("dialog", { name: "demo-before.png" }));
      expect(lightbox1.getByLabelText("当前图片序号").textContent).toBe("1 / 2");
      fireEvent.click(lightbox1.getByRole("button", { name: "下一张图片" }));
      const lightbox2 = within(await screen.findByRole("dialog", { name: "demo-after.png" }));
      expect(lightbox2.getByLabelText("当前图片序号").textContent).toBe("2 / 2");
      fireEvent.click(lightbox2.getByRole("button", { name: /原图尺寸/ }));
      expect(lightbox2.getByRole("button", { name: /适应窗口/ })).toBeTruthy();
      fireEvent.click(lightbox2.getAllByRole("button", { name: "关闭" })[0]);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "demo-after.png" })).toBeNull());

      // Text attachment: inline one-click copy + modal view & copy
      fireEvent.click(drawer.getByRole("button", { name: "复制文本附件 demo-notes.log" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("drag threshold = 6px"));
      fireEvent.click(drawer.getByRole("button", { name: /^demo-notes\.log/ }));
      const textModal = within(await screen.findByRole("dialog", { name: "demo-notes.log" }));
      expect(textModal.getByText("drag threshold = 6px")).toBeTruthy();
      fireEvent.click(textModal.getAllByRole("button", { name: "关闭" })[0]);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "demo-notes.log" })).toBeNull());

      // 6. Claim formal ticket from drawer -> generated prompt buffer contains Demo ID, Demo branch, Demo summary & text log
      useBuffers.setState({ prompts: {} });
      fireEvent.click(drawer.getByRole("button", { name: "认领并开工" }));
      await waitFor(() => {
        const claimed = server.store.getSnapshot().teamTickets.find(t => t.id === formalTicket.id)!;
        expect(claimed.status).toBe("in_progress");
        expect(claimed.sessionId).toBeTruthy();
        const promptText = useBuffers.getState().prompts[claimed.sessionId!]?.text ?? "";
        expect(promptText).toContain(`关联 Demo 单：${tempTicket.id}`);
        expect(promptText).toContain(`关联 Demo 分支：${expectedRemoteRef}`);
        expect(promptText).toContain("关联 Demo 说明：已验证拖拽排序动画曲线和边界回弹，供正式版对照重写");
        expect(promptText).toContain("drag threshold = 6px");
      });

      // 7. Click 「查看 Demo 单」 in drawer -> jumps to Demo tab and displays the local Demo card
      fireEvent.click(demoSection.getByRole("button", { name: /查看 Demo 单/ }));
      await waitFor(() => {
        expect(screen.getByRole("tab", { name: /Demo 单/ }).getAttribute("aria-selected")).toBe("true");
        expect(document.getElementById(`demo-${project.id}-${tempTicket.id}`)).toBeTruthy();
      });

      // 8. Delete local Demo ticket (simulating another machine without local Demo) -> formal drawer still shows remote branch & summary without jump button
      await server.executeCommand({
        type: "ticket.temp.delete",
        projectId: project.id,
        tempTicketId: tempTicket.id,
      });
      fireEvent.click(screen.getByRole("tab", { name: /全部单子/ }));
      fireEvent.click(document.getElementById(`formal-${project.id}-${formalTicket.id}`)!);
      const drawerAfterDelete = within(await screen.findByLabelText(`单子详情 ${formalTicket.id}`));
      const demoSectionRemoteOnly = within(drawerAfterDelete.getByLabelText("关联 Demo 单"));
      expect(demoSectionRemoteOnly.getByText(tempTicket.id)).toBeTruthy();
      expect(demoSectionRemoteOnly.getByText(expectedRemoteRef)).toBeTruthy();
      expect(demoSectionRemoteOnly.getByText("已验证拖拽排序动画曲线和边界回弹，供正式版对照重写")).toBeTruthy();
      expect(demoSectionRemoteOnly.queryByRole("button", { name: /查看 Demo 单/ })).toBeNull();
      expect(demoSectionRemoteOnly.getByRole("button", { name: "复制关联 Demo 分支" })).toBeTruthy();
    } finally {
      unsub();
    }
  });
});
