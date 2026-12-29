/// <reference lib="dom.asynciterable" />
// @vitest-environment happy-dom
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamMemberRecord } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "../../../../server/src/server";
import { useFlowStore, useTicketScope } from "../../store/useFlowStore";
import { TicketBoard } from "./TicketBoard";
import { DEFAULT_REJECT_REASON, TicketReview, useTicketReview } from "./TicketReview";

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
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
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

      // 2. Create a local temp ticket with kind "polish" and spawn formal ticket inheriting "polish"
      fireEvent.click(screen.getByRole("button", { name: /^临时单$/ }));
      const tempDialog = within(screen.getByRole("dialog", { name: "新建临时单" }));
      fireEvent.change(tempDialog.getByLabelText("标题"), { target: { value: "优化列表行距" } });
      fireEvent.change(tempDialog.getByLabelText("现象或临时修复说明"), { target: { value: "表格在高分屏略拥挤" } });
      fireEvent.change(tempDialog.getByLabelText("类别"), { target: { value: "polish" } });
      fireEvent.click(tempDialog.getByRole("button", { name: "创建临时单" }));

      await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建临时单" })).toBeNull());
      const temp = server.store.getSnapshot().localTempTickets.find(t => t.title === "优化列表行距")!;
      expect(temp.kind).toBe("polish");

      // Spawn formal ticket from temp card
      fireEvent.click(screen.getByRole("button", { name: "关联派发正式单" }));
      const handoffDialog = within(screen.getByRole("dialog", { name: `关联派发正式单 · ${temp.id}` }));
      expect((handoffDialog.getByLabelText("类别") as HTMLSelectElement).value).toBe("polish");
      fireEvent.change(handoffDialog.getByLabelText("负责人"), { target: { value: "DevBob" } });
      fireEvent.change(handoffDialog.getByLabelText("验收项"), { target: { value: "行距对齐设计稿" } });
      fireEvent.click(handoffDialog.getByRole("button", { name: "确认派发" }));

      await waitFor(() => expect(screen.queryByRole("dialog", { name: `关联派发正式单 · ${temp.id}` })).toBeNull());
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

      // Back to "全部单子" and verify multi-dim filters (kind + tag + reviewer + reporter)
      fireEvent.click(screen.getByRole("tab", { name: /全部单子/ }));
      fireEvent.change(screen.getByLabelText("类别筛选"), { target: { value: "bug" } });
      expect(screen.getByText("崩溃修复缺陷")).toBeTruthy();
      expect(screen.queryByText("我提的待验收需求")).toBeNull();

      fireEvent.change(screen.getByLabelText("类别筛选"), { target: { value: "" } });
      fireEvent.change(screen.getByLabelText("标签筛选"), { target: { value: "regression" } });
      expect(screen.getByText("崩溃修复缺陷")).toBeTruthy();
      expect(screen.queryByText("我提的待验收需求")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "重置筛选" }));
      fireEvent.change(screen.getByLabelText("提单人筛选"), { target: { value: "LegacyLead" } });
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
