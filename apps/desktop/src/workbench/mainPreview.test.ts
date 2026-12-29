// @vitest-environment happy-dom
import { createElement, Fragment } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AppStateSnapshot,
  FlowCommand,
  FlowCommandResultMap,
  MainPreviewRecord,
  ProjectRecord,
  TeamTicketRecord,
  TicketEpicRecord,
  WorktreeRecord,
} from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { TicketBoard } from "../components/teamwork/TicketBoard";
import { TicketReview, useTicketReview } from "../components/teamwork/TicketReview";
import { useOverlay } from "./actions";
import { Dialogs } from "./Dialogs";
import { Sidebar } from "./Sidebar";
import { MainPreviewBanner } from "./Workspace";

const now = "2026-12-29T00:00:00.000Z";

const project: ProjectRecord = {
  id: "proj-1",
  name: "DemoGame",
  repoPath: "/repos/demo-game",
  defaultBranch: "main",
  isGitRepo: true,
  createdAt: now,
  updatedAt: now,
};

const mainWt: WorktreeRecord = {
  id: "wt-main",
  projectId: project.id,
  name: "DemoGame (main)",
  branch: "main",
  path: "/repos/demo-game",
  baseRef: "main",
  baseCommit: "0000000000000000000000000000000000000000",
  isMainCheckout: true,
  status: "ready",
  createdAt: now,
  updatedAt: now,
};

const wtA: WorktreeRecord = {
  id: "wt-a",
  projectId: project.id,
  name: "feature-a",
  branch: "flow/feature-a",
  path: "/worktrees/feature-a",
  baseRef: "main",
  baseCommit: "0000000000000000000000000000000000000000",
  isMainCheckout: false,
  status: "ready",
  createdAt: now,
  updatedAt: now,
};

const wtB: WorktreeRecord = {
  id: "wt-b",
  projectId: project.id,
  name: "feature-b",
  branch: "flow/feature-b",
  path: "/worktrees/feature-b",
  baseRef: "main",
  baseCommit: "0000000000000000000000000000000000000000",
  isMainCheckout: false,
  status: "ready",
  createdAt: now,
  updatedAt: now,
};

const epic: TicketEpicRecord = {
  id: "E-13",
  projectId: project.id,
  title: "主工程临时试玩",
  summary: "支持在主工程中临时试玩隔离工作树",
  createdBy: "tester",
  createdAt: now,
  updatedAt: now,
};

const ticketA: TeamTicketRecord = {
  id: "E-13-T1",
  projectId: project.id,
  epicId: epic.id,
  title: "功能 A 验收单",
  priority: "P1",
  status: "in_review",
  useCase: "试玩 A",
  acceptance: [{ id: "acc-a", text: "完成 A", checked: false }],
  dependsOn: [],
  worktreeId: wtA.id,
  branch: wtA.branch,
  createdAt: now,
  updatedAt: now,
};

const ticketB: TeamTicketRecord = {
  id: "E-13-T2",
  projectId: project.id,
  epicId: epic.id,
  title: "功能 B 验收单",
  priority: "P1",
  status: "in_progress",
  useCase: "试玩 B",
  acceptance: [{ id: "acc-b", text: "完成 B", checked: false }],
  dependsOn: [],
  worktreeId: wtB.id,
  branch: wtB.branch,
  createdAt: now,
  updatedAt: now,
};

const ticketOpen: TeamTicketRecord = {
  id: "E-13-T3",
  projectId: project.id,
  epicId: epic.id,
  title: "未开工单子",
  priority: "P2",
  status: "open",
  useCase: "尚未创建工作树",
  acceptance: [{ id: "acc-c", text: "待开工", checked: false }],
  dependsOn: [],
  createdAt: now,
  updatedAt: now,
};

function makeSnapshot(mainPreviews: MainPreviewRecord[] = []): AppStateSnapshot {
  return {
    projects: [project],
    worktrees: [mainWt, wtA, wtB],
    mainPreviews,
    terminals: [],
    agentSessions: [],
    plans: [],
    workflows: [],
    workflowRuns: [],
    roleBots: [],
    teamPipelines: [],
    teamRooms: [],
    ticketEpics: [epic],
    teamTickets: [ticketA, ticketB, ticketOpen],
    uiReviewItems: [],
    teamHub: { paired: false, connected: false, members: [] },
    localTempTickets: [],
    decisionGates: [],
    installedAgents: [],
    recentEvents: [],
  };
}

function makePreview(source: WorktreeRecord, snapshotCommit: string): MainPreviewRecord {
  return {
    projectId: project.id,
    mainWorktreeId: mainWt.id,
    sourceWorktreeId: source.id,
    sourceBranch: source.branch,
    originalBranch: "main",
    originalHead: mainWt.baseCommit,
    snapshotCommit,
    startedAt: now,
    updatedAt: now,
  };
}

function setPreviews(previews: MainPreviewRecord[]) {
  useFlowStore.setState(state => ({
    snapshot: { ...state.snapshot, mainPreviews: previews },
  }));
}

beforeEach(() => {
  localStorage.clear();
  useOverlay.setState({ overlay: null });
  useTicketReview.setState({}, true);
  useFlowStore.setState({
    ...useFlowStore.getInitialState(),
    ready: true,
    connected: true,
    selectedProjectId: project.id,
    selectedWorktreeId: mainWt.id,
    snapshot: makeSnapshot(),
    refreshDiff: vi.fn(async () => {}),
  });
});

afterEach(() => {
  cleanup();
  useOverlay.setState({ overlay: null });
  useTicketReview.setState({}, true);
  useFlowStore.setState(useFlowStore.getInitialState(), true);
});

describe("Main Preview frontend interactions", () => {
  it("shows Sidebar preview entry, switches from A to B, renders main badge and amber top banner, and handles refresh and clean stop", async () => {
    let refreshCount = 0;
    const dispatchCommand = vi.fn(async <C extends FlowCommand>(cmd: C) => {
      if (cmd.type === "worktree.preview.start") {
        const src = cmd.worktreeId === wtA.id ? wtA : wtB;
        const sha = cmd.worktreeId === wtA.id
          ? "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
          : "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        const preview = makePreview(src, sha);
        setPreviews([preview]);
        return { status: "started", preview } as FlowCommandResultMap[C["type"]];
      }
      if (cmd.type === "worktree.preview.refresh") {
        refreshCount += 1;
        const current = useFlowStore.getState().snapshot.mainPreviews?.[0]!;
        const updated = {
          ...current,
          snapshotCommit: `333333${refreshCount}ccccccccccccccccccccccccccccccccc`,
        };
        setPreviews([updated]);
        return { status: "refreshed", preview: updated } as FlowCommandResultMap[C["type"]];
      }
      if (cmd.type === "worktree.preview.stop") {
        setPreviews([]);
        return {
          status: "stopped",
          projectId: cmd.projectId,
          restoredBranch: "main",
          restoredHead: mainWt.baseCommit,
        } as FlowCommandResultMap[C["type"]];
      }
      throw new Error("Unexpected command: " + cmd.type);
    });
    useFlowStore.setState({ dispatchCommand });

    function Harness() {
      const wt = useFlowStore(s => s.snapshot.worktrees.find(w => w.id === s.selectedWorktreeId)!);
      return createElement(
        Fragment,
        null,
        createElement(Sidebar),
        createElement(MainPreviewBanner, { wt }),
        createElement(Dialogs)
      );
    }
    render(createElement(Harness));

    // Initially no badge and no banner
    expect(screen.queryByLabelText("主工程临时试玩横幅")).toBeNull();
    expect(screen.queryByText("试玩中")).toBeNull();

    // Start preview from isolated worktree A menu in Sidebar
    fireEvent.click(screen.getByRole("button", { name: "feature-a 的工作区操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "在主工程试玩" }));

    await waitFor(() => {
      expect(dispatchCommand).toHaveBeenCalledWith({
        type: "worktree.preview.start",
        worktreeId: wtA.id,
      });
    });

    // Main row displays 「试玩中」 badge and Workspace top displays amber banner with A info
    const mainRow = document.getElementById("wt-wt-main")!;
    expect(within(mainRow).getByText("试玩中")).toBeTruthy();

    const banner = screen.getByLabelText("主工程临时试玩横幅");
    expect(within(banner).getByText("feature-a")).toBeTruthy();
    expect(within(banner).getByText("flow/feature-a")).toBeTruthy();
    expect(within(banner).getByText("1111111")).toBeTruthy();
    expect(within(banner).getByRole("button", { name: "刷新试玩" })).toBeTruthy();
    expect(within(banner).getByRole("button", { name: "结束试玩 · 还原 main" })).toBeTruthy();

    // Switch directly from preview A to preview B from Sidebar
    fireEvent.click(screen.getByRole("button", { name: "feature-b 的工作区操作" }));
    const switchItem = screen.getByRole("menuitem", { name: /在主工程试玩/ });
    expect(switchItem.textContent).toContain("切换试玩");
    fireEvent.click(switchItem);

    await waitFor(() => {
      expect(dispatchCommand).toHaveBeenCalledWith({
        type: "worktree.preview.start",
        worktreeId: wtB.id,
      });
    });
    expect(within(banner).getByText("feature-b")).toBeTruthy();
    expect(within(banner).getByText("flow/feature-b")).toBeTruthy();
    expect(within(banner).getByText("2222222")).toBeTruthy();

    // Refresh preview from top banner
    fireEvent.click(within(banner).getByRole("button", { name: "刷新试玩" }));
    await waitFor(() => {
      expect(dispatchCommand).toHaveBeenCalledWith({
        type: "worktree.preview.refresh",
        projectId: project.id,
      });
    });
    expect(within(banner).getByText("3333331")).toBeTruthy();

    // Stop preview cleanly from top banner
    fireEvent.click(within(banner).getByRole("button", { name: "结束试玩 · 还原 main" }));
    await waitFor(() => {
      expect(dispatchCommand).toHaveBeenCalledWith({
        type: "worktree.preview.stop",
        projectId: project.id,
      });
    });
    await waitFor(() => {
      expect(screen.queryByLabelText("主工程临时试玩横幅")).toBeNull();
    });
    expect(within(mainRow).queryByText("试玩中")).toBeNull();
  });

  it("opens dirty-files confirmation dialog on stop/refresh, preserves state on cancel, and forces discard on confirm", async () => {
    const activePreview = makePreview(wtA, "aaaa111222222222222222222222222222222222");
    setPreviews([activePreview]);

    const dispatchCommand = vi.fn(async <C extends FlowCommand>(cmd: C) => {
      if (cmd.type === "worktree.preview.stop") {
        if (!cmd.force) {
          return {
            status: "dirty",
            dirtyFiles: ["scenes/level.tscn", "tmp/debug.log"],
            message: "试玩期间主工程产生了 2 个未提交改动，默认拒绝覆盖；确认丢弃并还原请使用 force=true。",
            preview: activePreview,
          } as FlowCommandResultMap[C["type"]];
        }
        setPreviews([]);
        return {
          status: "stopped",
          projectId: cmd.projectId,
          restoredBranch: "main",
          restoredHead: mainWt.baseCommit,
        } as FlowCommandResultMap[C["type"]];
      }
      if (cmd.type === "worktree.preview.refresh") {
        if (!cmd.force) {
          return {
            status: "dirty",
            dirtyFiles: ["scripts/player.gd"],
            message: "试玩期间主工程产生了 1 个未提交改动，默认拒绝覆盖；确认丢弃请使用 force=true。",
            preview: activePreview,
          } as FlowCommandResultMap[C["type"]];
        }
        const refreshed = { ...activePreview, snapshotCommit: "bbbb222333333333333333333333333333333333" };
        setPreviews([refreshed]);
        return { status: "refreshed", preview: refreshed } as FlowCommandResultMap[C["type"]];
      }
      throw new Error("Unexpected command: " + cmd.type);
    });
    useFlowStore.setState({ dispatchCommand });

    render(createElement(
      Fragment,
      null,
      createElement(MainPreviewBanner, { wt: mainWt }),
      createElement(Dialogs)
    ));

    // 1. Dirty refresh -> confirm discard
    fireEvent.click(screen.getByRole("button", { name: "刷新试玩" }));
    const refreshDialog = await screen.findByRole("dialog", { name: "主工程在试玩期间有未提交改动" });
    expect(within(refreshDialog).getByText("scripts/player.gd")).toBeTruthy();
    fireEvent.click(within(refreshDialog).getByRole("button", { name: "丢弃改动并刷新试玩" }));
    await waitFor(() => {
      expect(dispatchCommand).toHaveBeenCalledWith({
        type: "worktree.preview.refresh",
        projectId: project.id,
        force: true,
      });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("bbbb222")).toBeTruthy();

    // 2. Dirty stop -> cancel preserves preview state
    fireEvent.click(screen.getByRole("button", { name: "结束试玩 · 还原 main" }));
    const stopDialog1 = await screen.findByRole("dialog", { name: "主工程在试玩期间有未提交改动" });
    const fileList = within(stopDialog1).getByLabelText("主工程未提交改动文件");
    expect(within(fileList).getByText("scenes/level.tscn")).toBeTruthy();
    expect(within(fileList).getByText("tmp/debug.log")).toBeTruthy();

    fireEvent.click(within(stopDialog1).getByRole("button", { name: "取消（保留现场）" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(dispatchCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "worktree.preview.stop", force: true }));
    expect(screen.getByLabelText("主工程临时试玩横幅")).toBeTruthy();

    // 3. Dirty stop -> confirm discards edits and restores main
    fireEvent.click(screen.getByRole("button", { name: "结束试玩 · 还原 main" }));
    const stopDialog2 = await screen.findByRole("dialog", { name: "主工程在试玩期间有未提交改动" });
    fireEvent.click(within(stopDialog2).getByRole("button", { name: "丢弃改动并还原 main" }));

    await waitFor(() => {
      expect(dispatchCommand).toHaveBeenCalledWith({
        type: "worktree.preview.stop",
        projectId: project.id,
        force: true,
      });
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByLabelText("主工程临时试玩横幅")).toBeNull();
    });
  });

  it("shows non-destructive dirty warning when main checkout already has uncommitted changes before preview starts", async () => {
    const dispatchCommand = vi.fn(async <C extends FlowCommand>(cmd: C) => {
      if (cmd.type === "worktree.preview.start") {
        return {
          status: "dirty",
          dirtyFiles: ["main-wip.ts"],
          message: "主工程存在 1 个未提交改动，请先提交、暂存或清理后再开始临时试玩。",
        } as FlowCommandResultMap[C["type"]];
      }
      throw new Error("Unexpected command: " + cmd.type);
    });
    useFlowStore.setState({ dispatchCommand });

    render(createElement(
      Fragment,
      null,
      createElement(Sidebar),
      createElement(Dialogs)
    ));

    fireEvent.click(screen.getByRole("button", { name: "feature-a 的工作区操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "在主工程试玩" }));

    const dialog = await screen.findByRole("dialog", { name: "主工程存在未提交改动，无法开始试玩" });
    expect(within(dialog).getByText("main-wip.ts")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /丢弃/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("provides Preview in Main buttons in TicketBoard and TicketReview only for isolated-worktree tickets and reflects active/switch state", async () => {
    const dispatchCommand = vi.fn(async <C extends FlowCommand>(cmd: C) => {
      if (cmd.type === "worktree.preview.start") {
        const src = cmd.worktreeId === wtA.id ? wtA : wtB;
        const sha = cmd.worktreeId === wtA.id
          ? "aaaaaaa111111111111111111111111111111111"
          : "bbbbbbb222222222222222222222222222222222";
        const preview = makePreview(src, sha);
        setPreviews([preview]);
        return { status: "started", preview } as FlowCommandResultMap[C["type"]];
      }
      if (cmd.type === "worktree.preview.refresh") {
        const current = useFlowStore.getState().snapshot.mainPreviews?.[0]!;
        const updated = { ...current, snapshotCommit: "ccccccc333333333333333333333333333333333" };
        setPreviews([updated]);
        return { status: "refreshed", preview: updated } as FlowCommandResultMap[C["type"]];
      }
      if (cmd.type === "worktree.preview.stop") {
        setPreviews([]);
        return {
          status: "stopped",
          projectId: cmd.projectId,
          restoredBranch: "main",
          restoredHead: mainWt.baseCommit,
        } as FlowCommandResultMap[C["type"]];
      }
      throw new Error("Unexpected command: " + cmd.type);
    });
    useFlowStore.setState({ dispatchCommand });

    const { rerender } = render(createElement(TicketBoard, {
      wt: mainWt,
      scope: "project",
      epics: [epic],
      tickets: [ticketA, ticketB, ticketOpen],
      temps: [],
    }));

    const rowA = document.getElementById(`formal-${project.id}-${ticketA.id}`)!;
    const rowB = document.getElementById(`formal-${project.id}-${ticketB.id}`)!;
    const rowOpen = document.getElementById(`formal-${project.id}-${ticketOpen.id}`)!;

    // Linked isolated worktree tickets show preview button; unlinked open ticket does not
    expect(within(rowA).getByRole("button", { name: "在主工程试玩" })).toBeTruthy();
    expect(within(rowB).getByRole("button", { name: "在主工程试玩" })).toBeTruthy();
    expect(within(rowOpen).queryByRole("button", { name: /主工程试玩/ })).toBeNull();

    // Start preview for ticket A from TicketBoard
    fireEvent.click(within(rowA).getByRole("button", { name: "在主工程试玩" }));
    await waitFor(() => {
      expect(dispatchCommand).toHaveBeenCalledWith({
        type: "worktree.preview.start",
        worktreeId: wtA.id,
      });
    });

    // Ticket A now shows active refresh state; Ticket B shows switch state
    expect(within(rowA).getByRole("button", { name: /试玩中 · 刷新/ })).toBeTruthy();
    expect(within(rowB).getByRole("button", { name: "在主工程试玩（切换）" })).toBeTruthy();

    // Switch directly to ticket B from TicketBoard
    fireEvent.click(within(rowB).getByRole("button", { name: "在主工程试玩（切换）" }));
    await waitFor(() => {
      expect(dispatchCommand).toHaveBeenCalledWith({
        type: "worktree.preview.start",
        worktreeId: wtB.id,
      });
    });
    expect(within(rowB).getByRole("button", { name: /试玩中 · 刷新/ })).toBeTruthy();

    // Verify TicketReview bar on wtA while wtB is currently previewed -> shows switch button
    useTicketReview.setState({ target: { wtId: wtA.id, ticketId: ticketA.id } });
    rerender(createElement(TicketReview, { wt: wtA }));

    const reviewBar = screen.getByLabelText("单子对比验收栏");
    const switchBtn = within(reviewBar).getByRole("button", { name: "在主工程试玩（切换）" });
    fireEvent.click(switchBtn);
    await waitFor(() => {
      expect(dispatchCommand).toHaveBeenCalledWith({
        type: "worktree.preview.start",
        worktreeId: wtA.id,
      });
    });

    // TicketReview now reflects active preview on wtA with refresh + stop controls
    expect(within(reviewBar).getByText("主工程试玩中 · aaaaaaa")).toBeTruthy();
    fireEvent.click(within(reviewBar).getByRole("button", { name: "刷新试玩" }));
    await waitFor(() => {
      expect(dispatchCommand).toHaveBeenCalledWith({
        type: "worktree.preview.refresh",
        projectId: project.id,
      });
    });
    expect(within(reviewBar).getByText("主工程试玩中 · ccccccc")).toBeTruthy();

    fireEvent.click(within(reviewBar).getByRole("button", { name: "结束试玩 · 还原 main" }));
    await waitFor(() => {
      expect(dispatchCommand).toHaveBeenCalledWith({
        type: "worktree.preview.stop",
        projectId: project.id,
      });
    });
    expect(within(reviewBar).getByRole("button", { name: "在主工程试玩" })).toBeTruthy();
  });
});
