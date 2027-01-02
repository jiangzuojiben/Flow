// @vitest-environment happy-dom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  EpicAutoRunRecord, EpicDeliveryState, EpicGitStatusSnapshot, MergeTrainEntry, TeamTicketRecord, TicketEpicRecord, WorktreeRecord,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { useOverlay } from "../../workbench/actions";
import { useDesk } from "../../workbench/desk";
import Reply, { parseFlowTicketsProposal } from "../../workbench/Reply";
import { Sidebar } from "../../workbench/Sidebar";
import { EpicDeliveryControls, EpicLandDialog } from "./EpicLandDialog";
import { TicketBoard } from "./TicketBoard";
import { TicketSplitDialog } from "./TicketSplitDialog";

const dates = { createdAt: "2026-01-01", updatedAt: "2026-01-01" };

function makeEpic(id = "E-16", projectId = "project"): TicketEpicRecord {
  return { ...dates, id, projectId, title: "AI 合入列车", summary: "test", createdBy: "local" };
}

function makeWorktree(overrides: Partial<WorktreeRecord> = {}): WorktreeRecord {
  return {
    ...dates,
    id: "isolated",
    projectId: "project",
    name: "epic-e-16",
    path: "/isolated",
    branch: "flow/epic-e-16-abc123",
    baseRef: "main",
    baseCommit: "original",
    isMainCheckout: false,
    status: "ready",
    ...overrides,
  };
}

function makeTicket(overrides: Partial<TeamTicketRecord> = {}): TeamTicketRecord {
  return {
    ...dates,
    id: "E-16-T1",
    epicId: "E-16",
    projectId: "project",
    title: "子单 1",
    priority: "P1",
    useCase: "用例",
    dependsOn: [],
    status: "done",
    acceptance: [{ id: "a1", text: "通过验收", checked: true }],
    worktreeId: "isolated",
    branch: "flow/epic-e-16-abc123",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useOverlay.setState(useOverlay.getInitialState(), true);
});

it("opens a conflict chat in the epic checkout and sends the pinned base and literal paths without landing", async () => {
  const epic = { ...dates, id: "E-03", projectId: "project", title: "交付", summary: "test", createdBy: "local" };
  const delivery: EpicDeliveryState = {
    projectId: epic.projectId, epicId: epic.id, status: "conflict", conflictFiles: ["交付 [1].txt"],
    policy: { autoLand: true, mode: "merge", cleanupWorktree: true },
    worktreeId: "isolated", branch: "flow/epic", baseBranch: "main", baseCommit: "abc12345",
  };
  const dispatchCommand = vi.fn().mockResolvedValueOnce({ session: { id: "resolution" } }).mockResolvedValueOnce({});
  useFlowStore.setState({
    activeNav: "teamwork", selectedWorktreeId: "main", dispatchCommand, refreshDiff: vi.fn(),
    snapshot: {
      ...useFlowStore.getState().snapshot,
      worktrees: [{ ...dates, id: "isolated", projectId: epic.projectId, name: "epic", path: "/isolated",
        branch: "flow/epic", baseRef: "main", baseCommit: "original", isMainCheckout: false, status: "ready" }],
      installedAgents: [{ providerId: "codex", displayName: "Codex", installed: true,
        supportsStructuredChat: true, supportsInteractiveCli: true, supportsSessionResume: true }],
    },
  });
  const close = vi.fn();
  render(createElement(EpicLandDialog, {
    epic, delivery, siblings: [], action: "合入主分支", status: "存在冲突", pr: false, checking: false,
    error: "", canSubmit: false, refresh: vi.fn(), close, onResult: vi.fn(),
  }));
  expect(screen.getByRole("button", { name: "确认合入" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: /让智能体解冲突/ }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(dispatchCommand.mock.calls).toEqual([
    [expect.objectContaining({ type: "session.create", worktreeId: "isolated", surface: "chat", providerId: "codex" })],
    [{ type: "session.send", sessionId: "resolution", prompt: expect.stringContaining("abc12345") }],
  ]);
  expect(dispatchCommand.mock.calls[1][0].prompt).toContain(delivery.conflictFiles[0]);
  expect(useFlowStore.getState()).toMatchObject({ selectedWorktreeId: "isolated", activeNav: "workspace" });
  expect(useDesk.getState().layouts.isolated.groups[0].tabs).toContainEqual({ kind: "session", id: "resolution" });
});

it("displays serial merge train queue and AI conflict progress in controls and dialog", async () => {
  const epic = makeEpic("E-16");
  const wt = makeWorktree();
  const trainEntries: MergeTrainEntry[] = [
    {
      projectId: "project",
      epicId: "E-15",
      worktreeId: "other-wt",
      branch: "flow/epic-e-15",
      baseBranch: "main",
      position: 1,
      phase: "landing",
      autoResolveConflicts: false,
      enqueuedAt: dates.createdAt,
      updatedAt: dates.updatedAt,
    },
    {
      projectId: "project",
      epicId: "E-16",
      worktreeId: wt.id,
      branch: wt.branch,
      baseBranch: "main",
      position: 2,
      phase: "ai_resolving",
      autoResolveConflicts: true,
      sessionId: "ai-session-1",
      conflictFiles: ["src/app.ts"],
      enqueuedAt: dates.createdAt,
      updatedAt: dates.updatedAt,
    },
  ];
  const delivery: EpicDeliveryState = {
    projectId: epic.projectId,
    epicId: epic.id,
    status: "blocked",
    reason: "合入列车 AI 受控变基解冲突中（队列第 2 位）",
    policy: { autoLand: false, mode: "squash", cleanupWorktree: false, autoResolveConflicts: true },
    worktreeId: wt.id,
    branch: wt.branch,
    baseBranch: "main",
    conflictFiles: ["src/app.ts"],
    train: trainEntries[1],
  };
  const dispatchCommand = vi.fn().mockResolvedValue({ delivery });
  useFlowStore.setState({
    activeNav: "teamwork",
    selectedWorktreeId: "main",
    dispatchCommand,
    refreshDiff: vi.fn(),
    snapshot: {
      ...useFlowStore.getState().snapshot,
      worktrees: [wt],
      mergeTrains: trainEntries,
    },
  });

  render(createElement(EpicDeliveryControls, {
    epic,
    siblings: [makeTicket()],
    syncing: false,
  }));

  expect(await screen.findByRole("button", { name: /AI 变基解冲突中 2\/2/ })).toBeTruthy();
  const jumpBtn = screen.getByRole("button", { name: /查看 AI 解冲突/ });
  fireEvent.click(jumpBtn);
  expect(useFlowStore.getState()).toMatchObject({ selectedWorktreeId: wt.id, activeNav: "workspace" });
  expect(useDesk.getState().layouts[wt.id].groups[0].tabs).toContainEqual({ kind: "session", id: "ai-session-1" });

  fireEvent.click(screen.getByRole("button", { name: /AI 变基解冲突中 2\/2/ }));
  expect(await screen.findByText(/合入列车执行中 · AI 受控变基解冲突/)).toBeTruthy();
  expect(screen.getByText(/项目级串行 · 共 2 项/)).toBeTruthy();
  expect(screen.getByText("E-15")).toBeTruthy();
  expect(screen.getByText("src/app.ts")).toBeTruthy();
});

it("persists autoResolveConflicts toggle in controls and dialog and allows AI conflict landing", async () => {
  const epic = makeEpic("E-16");
  const wt = makeWorktree();
  const ticket = makeTicket({ status: "done" });
  const initialDelivery: EpicDeliveryState = {
    projectId: epic.projectId,
    epicId: epic.id,
    status: "conflict",
    conflictFiles: ["src/conflict.ts"],
    policy: { autoLand: false, mode: "squash", cleanupWorktree: false, autoResolveConflicts: false },
    worktreeId: wt.id,
    branch: wt.branch,
    baseBranch: "main",
    baseCommit: "base1234",
    headCommit: "head5678",
    hasUncommittedChanges: false,
  };
  const updatedPolicy = { ...initialDelivery.policy, autoResolveConflicts: true };
  const dispatchCommand = vi.fn().mockImplementation(async (cmd: { type: string }) => {
    if (cmd.type === "ticket.epic.policy.set") return { policy: updatedPolicy };
    if (cmd.type === "ticket.epic.delivery.inspect") return { delivery: { ...initialDelivery, policy: updatedPolicy } };
    if (cmd.type === "ticket.epic.land") {
      return { delivery: { ...initialDelivery, policy: updatedPolicy, status: "landed", landedCommit: "landed99" } };
    }
    return {};
  });
  useFlowStore.setState({
    activeNav: "teamwork",
    selectedWorktreeId: "main",
    dispatchCommand,
    refreshDiff: vi.fn(),
    snapshot: {
      ...useFlowStore.getState().snapshot,
      ticketEpics: [epic],
      teamTickets: [ticket],
      worktrees: [wt],
    },
  });

  const onPolicyChange = vi.fn();
  const onResult = vi.fn();
  render(createElement(EpicLandDialog, {
    epic,
    siblings: [ticket],
    delivery: initialDelivery,
    summary: { baseCommit: "base1234", headCommit: "head5678", changedFiles: [{ path: "src/conflict.ts", status: "M", additions: 2, deletions: 1 }] },
    action: "合入主分支",
    status: "存在冲突",
    pr: false,
    checking: false,
    error: "",
    canSubmit: true,
    refresh: vi.fn(),
    close: vi.fn(),
    onResult,
    onPolicyChange,
  }));

  expect(screen.getByRole("button", { name: "确认合入" }).hasAttribute("disabled")).toBe(true);
  const checkbox = screen.getByRole("checkbox", { name: /遇冲突时启用 AI 自动变基解冲突/ });
  fireEvent.click(checkbox);

  await waitFor(() => expect(dispatchCommand).toHaveBeenCalledWith({
    type: "ticket.epic.policy.set",
    projectId: epic.projectId,
    epicId: epic.id,
    policy: { autoResolveConflicts: true },
  }));
  expect(onPolicyChange).toHaveBeenCalledWith(updatedPolicy);

  const landBtn = await screen.findByRole("button", { name: "AI 解冲突并合入" });
  expect(landBtn.hasAttribute("disabled")).toBe(false);
  fireEvent.click(landBtn);

  await waitFor(() => expect(dispatchCommand).toHaveBeenCalledWith({
    type: "ticket.epic.land",
    projectId: epic.projectId,
    epicId: epic.id,
    mode: "squash",
    cleanupWorktree: false,
    autoResolveConflicts: true,
  }));
  expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ status: "landed", landedCommit: "landed99" }));
});

it("offers one-click worktree archive in controls and dialog for Squash-equivalent landed epics", async () => {
  const epic = makeEpic("E-16");
  const wt = makeWorktree();
  const squashDelivery: EpicDeliveryState = {
    projectId: epic.projectId,
    epicId: epic.id,
    status: "landed",
    landedSource: "squash_equivalent",
    landedCommit: "abcdef123456",
    cleanedUp: false,
    hasUncommittedChanges: false,
    reason: "Squash/等价改动已合入目标分支，可一键归档清理隔离工作树。",
    policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
    worktreeId: wt.id,
    branch: wt.branch,
    baseBranch: "main",
    conflictFiles: [],
  };
  const archivedDelivery: EpicDeliveryState = {
    ...squashDelivery,
    cleanedUp: true,
  };
  let cleaned = false;
  const dispatchCommand = vi.fn().mockImplementation(async (cmd: { type: string }) => {
    if (cmd.type === "ticket.epic.delivery.inspect") {
      return { delivery: cleaned ? archivedDelivery : squashDelivery };
    }
    if (cmd.type === "ticket.epic.cleanup") {
      cleaned = true;
      return { delivery: archivedDelivery };
    }
    return {};
  });
  useFlowStore.setState({
    activeNav: "teamwork",
    selectedWorktreeId: "main",
    dispatchCommand,
    refreshDiff: vi.fn(),
    snapshot: {
      ...useFlowStore.getState().snapshot,
      worktrees: [wt],
    },
  });

  render(createElement(EpicDeliveryControls, {
    epic,
    siblings: [makeTicket()],
    syncing: false,
  }));

  expect(await screen.findByRole("button", { name: /Squash 已合入 · 待归档/ })).toBeTruthy();
  const archiveBtn = screen.getByRole("button", { name: /一键归档工作树/ });
  fireEvent.click(archiveBtn);

  await waitFor(() => expect(dispatchCommand).toHaveBeenCalledWith({
    type: "ticket.epic.cleanup",
    projectId: epic.projectId,
    epicId: epic.id,
  }));
  expect(await screen.findByRole("button", { name: /Squash 已合入 · 已归档/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /一键归档工作树/ })).toBeNull();

  // Also verify the archive button inside EpicLandDialog directly
  cleaned = false;
  const onResult = vi.fn();
  const refresh = vi.fn();
  render(createElement(EpicLandDialog, {
    epic,
    siblings: [makeTicket()],
    delivery: squashDelivery,
    action: "合入主分支",
    status: "Squash 已合入 · 待归档",
    pr: false,
    checking: false,
    error: "",
    canSubmit: true,
    refresh,
    close: vi.fn(),
    onResult,
  }));

  const dialogArchiveBtn = screen.getByRole("button", { name: /一键归档清理工作树/ });
  fireEvent.click(dialogArchiveBtn);
  await waitFor(() => expect(onResult).toHaveBeenCalledWith(archivedDelivery));
  expect(refresh).toHaveBeenCalled();
});

it("shows one-click dirty checkpoint & resume button on TicketBoard when epic auto-run fails due to uncommitted changes", async () => {
  const epic = makeEpic("E-16");
  const mainWt = makeWorktree({ id: "main", name: "main", branch: "main", isMainCheckout: true, path: "/repo" });
  const epicWt = makeWorktree({ id: "isolated", status: "dirty" });
  const t1 = makeTicket({ id: "E-16-T1", status: "done", assignee: "alice" });
  const t2 = makeTicket({ id: "E-16-T2", title: "续跑子单", status: "open", dependsOn: ["E-16-T1"], assignee: "alice" });
  const autoRun: EpicAutoRunRecord = {
    epicId: epic.id,
    projectId: epic.projectId,
    worktreeId: epicWt.id,
    branch: epicWt.branch,
    status: "failed",
    completedTicketIds: ["E-16-T1"],
    lastError: "母单隔离工作树已有未提交的改动，请先核对再开始下一张子单。",
    updatedAt: dates.updatedAt,
  };
  const dispatchCommand = vi.fn().mockImplementation(async (cmd: { type: string }) => {
    if (cmd.type === "ticket.epic.delivery.inspect") {
      return {
        delivery: {
          projectId: epic.projectId,
          epicId: epic.id,
          status: "unavailable",
          policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
          conflictFiles: [],
        },
      };
    }
    if (cmd.type === "ticket.epic.autorun") return { autoRun: { ...autoRun, status: "running" } };
    return {};
  });
  useFlowStore.setState({
    activeNav: "teamwork",
    selectedWorktreeId: mainWt.id,
    dispatchCommand,
    refreshDiff: vi.fn(),
    snapshot: {
      ...useFlowStore.getState().snapshot,
      projects: [{ ...dates, id: "project", name: "Flow", repoPath: "/repo", defaultBranch: "main", isGitRepo: true }],
      worktrees: [mainWt, epicWt],
      ticketEpics: [epic],
      teamTickets: [t1, t2],
      epicAutoRuns: [autoRun],
      teamHub: {
        paired: false,
        connected: false,
        self: { id: "u1", name: "alice", handle: "alice", lastSeenAt: dates.updatedAt },
        members: [],
      },
    },
  });

  render(createElement(TicketBoard, {
    wt: mainWt,
    scope: "project",
    epics: [epic],
    tickets: [t1, t2],
    temps: [],
  }));

  const checkpointBtn = await screen.findByRole("button", { name: /一键收口提交并继续连跑/ });
  fireEvent.click(checkpointBtn);

  await waitFor(() => expect(dispatchCommand).toHaveBeenCalledWith({
    type: "ticket.epic.autorun",
    projectId: epic.projectId,
    epicId: epic.id,
    action: "start",
    baseWorktreeId: mainWt.id,
    checkpointDirty: true,
  }));
});

it("persists autoResolveConflicts toggle from EpicDeliveryControls bar and hides dirty checkpoint button for non-dirty alerts", async () => {
  const epic = makeEpic("E-16");
  const mainWt = makeWorktree({ id: "main", name: "main", branch: "main", isMainCheckout: true, path: "/repo" });
  const epicWt = makeWorktree({ id: "isolated", status: "ready" });
  const t1 = makeTicket({ id: "E-16-T1", status: "open", assignee: "alice" });
  const delivery: EpicDeliveryState = {
    projectId: epic.projectId,
    epicId: epic.id,
    status: "ready",
    policy: { autoLand: false, mode: "squash", cleanupWorktree: false, autoResolveConflicts: false },
    worktreeId: epicWt.id,
    branch: epicWt.branch,
    baseBranch: "main",
    conflictFiles: [],
  };
  const updatedPolicy = { ...delivery.policy, autoResolveConflicts: true };
  const dispatchCommand = vi.fn().mockImplementation(async (cmd: { type: string }) => {
    if (cmd.type === "ticket.epic.delivery.inspect") return { delivery };
    if (cmd.type === "ticket.epic.policy.set") return { policy: updatedPolicy };
    return {};
  });
  const nonDirtyRun: EpicAutoRunRecord = {
    epicId: epic.id,
    projectId: epic.projectId,
    worktreeId: epicWt.id,
    branch: epicWt.branch,
    status: "paused",
    completedTicketIds: [],
    lastError: "等待其他成员完成前置单（E-16-T0）",
    updatedAt: dates.updatedAt,
  };
  useFlowStore.setState({
    activeNav: "teamwork",
    selectedWorktreeId: mainWt.id,
    dispatchCommand,
    refreshDiff: vi.fn(),
    snapshot: {
      ...useFlowStore.getState().snapshot,
      projects: [{ ...dates, id: "project", name: "Flow", repoPath: "/repo", defaultBranch: "main", isGitRepo: true }],
      worktrees: [mainWt, epicWt],
      ticketEpics: [epic],
      teamTickets: [t1],
      epicAutoRuns: [nonDirtyRun],
      teamHub: {
        paired: false,
        connected: false,
        self: { id: "u1", name: "alice", handle: "alice", lastSeenAt: dates.updatedAt },
        members: [],
      },
    },
  });

  render(createElement(TicketBoard, {
    wt: mainWt,
    scope: "project",
    epics: [epic],
    tickets: [t1],
    temps: [],
  }));

  const barToggle = await screen.findByRole("checkbox", { name: "E-16 AI 自动解冲突" });
  expect((barToggle as HTMLInputElement).checked).toBe(false);
  expect(screen.queryByRole("button", { name: /一键收口提交并继续连跑/ })).toBeNull();

  fireEvent.click(barToggle);
  await waitFor(() => expect(dispatchCommand).toHaveBeenCalledWith({
    type: "ticket.epic.policy.set",
    projectId: epic.projectId,
    epicId: epic.id,
    policy: { autoResolveConflicts: true },
  }));
  await waitFor(() => expect((barToggle as HTMLInputElement).checked).toBe(true));
});

it("uses unified ticket.epic.git.status and ticket.epic.git.push RPCs instead of terminal gh pr create and displays persisted PR receipt", async () => {
  const epic = { ...dates, id: "E-10", projectId: "project", title: "远端上传", summary: "test", createdBy: "local" };
  const delivery: EpicDeliveryState = {
    projectId: epic.projectId, epicId: epic.id, status: "landed", conflictFiles: [],
    policy: { autoLand: false, mode: "squash", cleanupWorktree: true },
    baseBranch: "main", landedCommit: "1111222233334444", cleanedUp: true,
  };
  const gitStatus: EpicGitStatusSnapshot = {
    projectId: epic.projectId, epicId: epic.id, revision: "rev-clean-pr", strategy: "cherry_pick_pr",
    policy: { uploadMode: "branch_pr", remoteName: "origin", branchPrefix: "feat/" },
    defaultBranch: "main", remotes: [{ name: "origin", url: "https://github.com/acme/flow.git" }],
    selectedRemote: "origin", targetBranch: "feat/e-10", suggestedBranch: "feat/e-10",
    landedCommit: "1111222233334444", remoteDefaultCommit: "aaaabbbbccccdddd",
    needsRebase: false, hasUncommittedChanges: false, ahead: 1, behind: 0, remoteBranchExists: false,
    verifyCommands: [], conflictFiles: [],
    compareUrl: "https://github.com/acme/flow/compare/main...feat/e-10?expand=1",
    upToDateWithDelivery: false, canPush: true,
  };
  const gitDelivery = {
    remote: "origin", branch: "feat/e-10", commitSha: "9999888877776666",
    pushedAt: "2026-12-29T00:00:00.000Z", pushedBy: "alice",
    compareUrl: "https://github.com/acme/flow/compare/main...feat/e-10?expand=1",
  };
  const updatedDelivery: EpicDeliveryState = { ...delivery, gitDelivery };

  const dispatchCommand = vi.fn().mockImplementation(async (cmd: { type: string }) => {
    if (cmd.type === "ticket.epic.git.status") {
      return { ...gitStatus, latestDelivery: dispatchCommand.mock.calls.some(c => c[0].type === "ticket.epic.git.push") ? gitDelivery : undefined };
    }
    if (cmd.type === "ticket.epic.git.push") {
      return { delivery: updatedDelivery, gitDelivery, strategy: "cherry_pick_pr", rebased: false };
    }
    throw new Error(`Unexpected command: ${cmd.type}`);
  });

  useFlowStore.setState({
    dispatchCommand, refreshDiff: vi.fn(),
    snapshot: {
      ...useFlowStore.getState().snapshot,
      projects: [{
        ...dates, id: "project", name: "Flow", repoPath: "/repo", defaultBranch: "main", isGitRepo: true,
        gitDeliveryPolicy: { uploadMode: "branch_pr", remoteName: "origin", branchPrefix: "feat/" },
      }],
    },
  });

  const onResult = vi.fn();
  render(createElement(EpicLandDialog, {
    epic, delivery, siblings: [], action: "抽干净分支提 PR", status: "已合入 11112222", pr: false, checking: false,
    error: "", canSubmit: true, refresh: vi.fn(), close: vi.fn(), onResult,
  }));

  const pushBtn = await screen.findByRole("button", { name: "抽干净分支并推送提 PR" });
  expect(pushBtn.hasAttribute("disabled")).toBe(false);
  fireEvent.click(pushBtn);

  await waitFor(() => expect(onResult).toHaveBeenCalledWith(updatedDelivery));
  expect(dispatchCommand).toHaveBeenCalledWith({
    type: "ticket.epic.git.push",
    projectId: "project",
    epicId: "E-10",
    revision: "rev-clean-pr",
    remote: "origin",
    targetBranch: "feat/e-10",
  });
  // Must NEVER shell out to terminal / gh pr create.
  expect(dispatchCommand.mock.calls.some(c => c[0].type === "terminal.create")).toBe(false);

  const prLink = await screen.findByRole("link", { name: /一键创建 PR/ });
  expect(prLink.getAttribute("href")).toBe("https://github.com/acme/flow/compare/main...feat/e-10?expand=1");
});

it("prefills Conventional Commits title/body for all-bug and mixed epics, lets user edit safely, creates PR via server API, and echoes PR #84", async () => {
  const epic = {
    ...dates,
    id: "E-23",
    projectId: "project",
    title: '修复 $(echo pwned) `id` "创建 PR" 异常',
    summary: "生成规范 PR 标题并回显状态",
    createdBy: "local",
  };
  const wt = makeWorktree({ id: "isolated", branch: "flow/epic-e-23-d24bce" });
  const bugTickets = [
    makeTicket({ id: "E-23-T1", epicId: "E-23", kind: "bug", title: "修复默认 PR 标题", branch: wt.branch }),
    makeTicket({ id: "E-23-T2", epicId: "E-23", kind: "bug", title: "回显已创建 PR 状态", branch: wt.branch }),
  ];
  const delivery: EpicDeliveryState = {
    projectId: epic.projectId,
    epicId: epic.id,
    status: "ready",
    conflictFiles: [],
    policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
    worktreeId: wt.id,
    branch: wt.branch,
    baseBranch: "main",
    baseCommit: "base1111",
    headCommit: "head2222",
    hasUncommittedChanges: false,
  };
  const createdPr = {
    number: 84,
    url: "https://github.com/acme/flow/pull/84",
    state: "OPEN" as const,
    title: 'fix(tickets): 自定义 $(safe) PR 标题 (E-23)',
    draft: true,
    headBranch: wt.branch,
    baseBranch: "main",
    headSha: "head2222",
  };
  const gitDelivery = {
    remote: "origin",
    branch: wt.branch,
    commitSha: "head2222",
    pushedAt: "2026-12-30T15:00:00.000Z",
    pushedBy: "alice",
    compareUrl: "https://github.com/acme/flow/compare/main...flow/epic-e-23-d24bce?expand=1",
  };
  let prCreated = false;
  const baseGitStatus: EpicGitStatusSnapshot = {
    projectId: epic.projectId,
    epicId: epic.id,
    revision: "rev-e23-pr",
    strategy: "worktree_pr",
    policy: { uploadMode: "branch_pr", remoteName: "origin" },
    defaultBranch: "main",
    remotes: [{ name: "origin", url: "https://github.com/acme/flow.git" }],
    selectedRemote: "origin",
    targetBranch: wt.branch,
    suggestedBranch: wt.branch,
    sourceWorktreeId: wt.id,
    sourceBranch: wt.branch,
    headCommit: "head2222",
    needsRebase: false,
    hasUncommittedChanges: false,
    ahead: 2,
    behind: 0,
    remoteBranchExists: false,
    verifyCommands: [],
    conflictFiles: [],
    githubRepo: "acme/flow",
    suggestedPrTitle: 'fix(tickets): 修复 $(echo pwned) `id` "创建 PR" 异常 (E-23)',
    suggestedPrBody: "## 母单概要\n- **母单**：E-23\n\n## 提交摘要\n- `1111111` fix(E-23-T1): 修复默认 PR 标题",
    compareUrl: gitDelivery.compareUrl,
    upToDateWithDelivery: false,
    canPush: true,
  };
  const updatedDelivery: EpicDeliveryState = { ...delivery, gitDelivery, pullRequest: createdPr };

  const dispatchCommand = vi.fn().mockImplementation(async (cmd: { type: string }) => {
    if (cmd.type === "ticket.epic.git.status") {
      return prCreated
        ? { ...baseGitStatus, ahead: 0, remoteBranchExists: true, latestDelivery: gitDelivery, pullRequest: createdPr }
        : baseGitStatus;
    }
    if (cmd.type === "ticket.epic.git.push") {
      prCreated = true;
      return { delivery: updatedDelivery, gitDelivery, pullRequest: createdPr, strategy: "worktree_pr", rebased: false };
    }
    throw new Error(`Unexpected command: ${cmd.type}`);
  });

  useFlowStore.setState({
    dispatchCommand,
    refreshDiff: vi.fn(),
    snapshot: {
      ...useFlowStore.getState().snapshot,
      projects: [{
        ...dates,
        id: "project",
        name: "Flow",
        repoPath: "/repo",
        defaultBranch: "main",
        isGitRepo: true,
        gitDeliveryPolicy: { uploadMode: "branch_pr", remoteName: "origin" },
      }],
      worktrees: [wt],
    },
  });

  const onResult = vi.fn();
  render(createElement(EpicLandDialog, {
    epic,
    delivery,
    siblings: bugTickets,
    action: "创建 PR",
    status: "待创建 PR",
    pr: true,
    checking: false,
    error: "",
    canSubmit: true,
    refresh: vi.fn(),
    close: vi.fn(),
    onResult,
  }));

  const titleInput = await screen.findByLabelText("PR 标题") as HTMLInputElement;
  const bodyInput = screen.getByLabelText("PR 正文") as HTMLTextAreaElement;
  expect(titleInput.value).toBe('fix(tickets): 修复 $(echo pwned) `id` "创建 PR" 异常 (E-23)');
  expect(titleInput.value).not.toContain("flow/epic");
  expect(bodyInput.value).toContain("fix(E-23-T1)");

  // User tweaks title, body, and draft toggle before confirming
  fireEvent.change(titleInput, { target: { value: 'fix(tickets): 自定义 $(safe) PR 标题 (E-23)' } });
  fireEvent.change(bodyInput, { target: { value: "自定义 PR 正文\n- 包含 `special` 字符" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "创建为草稿 PR" }));

  const createBtn = screen.getByRole("button", { name: "推送并创建 PR" });
  fireEvent.click(createBtn);

  await waitFor(() => expect(dispatchCommand).toHaveBeenCalledWith({
    type: "ticket.epic.git.push",
    projectId: "project",
    epicId: "E-23",
    revision: "rev-e23-pr",
    remote: "origin",
    targetBranch: wt.branch,
    createPr: true,
    prTitle: 'fix(tickets): 自定义 $(safe) PR 标题 (E-23)',
    prBody: "自定义 PR 正文\n- 包含 `special` 字符",
    prDraft: true,
  }));
  expect(onResult).toHaveBeenCalledWith(updatedDelivery);
  expect(dispatchCommand.mock.calls.some(c => c[0].type === "terminal.create")).toBe(false);

  // After creation, dialog echoes PR #84 and hides the create-PR button
  const prLinks = await screen.findAllByRole("link", { name: /PR #84/ });
  expect(prLinks.some(link => link.getAttribute("href") === "https://github.com/acme/flow/pull/84")).toBe(true);
  expect(screen.queryByRole("button", { name: /推送并创建 PR|创建 PR/ })).toBeNull();
  expect(screen.queryByRole("link", { name: /一键创建 PR/ })).toBeNull();

  // Also verify mixed epic (bug + feature) defaults to feat(tickets):
  cleanup();
  const mixedDispatch = vi.fn().mockResolvedValue({
    ...baseGitStatus,
    suggestedPrTitle: undefined,
    suggestedPrBody: undefined,
  });
  useFlowStore.setState({ dispatchCommand: mixedDispatch });
  render(createElement(EpicLandDialog, {
    epic: { ...epic, id: "E-21", title: "单子工作台增强" },
    delivery: { ...delivery, epicId: "E-21" },
    siblings: [
      makeTicket({ id: "E-21-T1", epicId: "E-21", kind: "bug" }),
      makeTicket({ id: "E-21-T2", epicId: "E-21", kind: "feature" }),
    ],
    action: "创建 PR",
    status: "待创建 PR",
    pr: true,
    checking: false,
    error: "",
    canSubmit: true,
    refresh: vi.fn(),
    close: vi.fn(),
    onResult: vi.fn(),
  }));
  const mixedTitle = await screen.findByLabelText("PR 标题") as HTMLInputElement;
  expect(mixedTitle.value).toBe("feat(tickets): 单子工作台增强 (E-21)");
});

it("echoes existing PR #84 in EpicDeliveryControls status chip and hides pending-PR text and duplicate create button", async () => {
  const epic = makeEpic("E-23");
  const wt = makeWorktree({ id: "isolated", branch: "flow/epic-e-23-d24bce" });
  const prefKey = `flow.epicPrOnly:${epic.projectId}:${epic.id}:${epic.createdAt}`;
  localStorage.setItem(prefKey, "1");
  try {
    const existingPr = {
      number: 84,
      url: "https://github.com/acme/flow/pull/84",
      state: "OPEN" as const,
      title: "feat(tickets): AI 合入列车 (E-23)",
      draft: false,
      headBranch: wt.branch,
      baseBranch: "main",
      headSha: "head2222",
    };
    const delivery: EpicDeliveryState = {
      projectId: epic.projectId,
      epicId: epic.id,
      status: "ready",
      conflictFiles: [],
      policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
      worktreeId: wt.id,
      branch: wt.branch,
      baseBranch: "main",
      headCommit: "head2222",
      pullRequest: existingPr,
    };
    const dispatchCommand = vi.fn().mockImplementation(async (cmd: { type: string }) => {
      if (cmd.type === "ticket.epic.delivery.inspect") return { delivery };
      return {};
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      json: async () => ({
        ok: true,
        diff: {
          worktreeId: wt.id,
          branch: wt.branch,
          baseCommit: "base1111",
          headCommit: "head2222",
          changedFiles: [{ path: "src/a.ts", status: "M", additions: 5, deletions: 1 }],
        },
      }),
    } as Response);
    useFlowStore.setState({
      dispatchCommand,
      refreshDiff: vi.fn(),
      snapshot: {
        ...useFlowStore.getState().snapshot,
        projects: [{ ...dates, id: "project", name: "Flow", repoPath: "/repo", defaultBranch: "main", isGitRepo: true }],
        worktrees: [wt],
      },
    });

    render(createElement(EpicDeliveryControls, {
      epic,
      siblings: [makeTicket({ id: "E-23-T1", epicId: "E-23", status: "done", branch: wt.branch })],
      syncing: false,
    }));

    expect(await screen.findByRole("button", { name: /PR #84 · 查看 PR/ })).toBeTruthy();
    const openLink = screen.getByRole("link", { name: /打开 PR #84/ });
    expect(openLink.getAttribute("href")).toBe("https://github.com/acme/flow/pull/84");
    expect(screen.queryByText(/待创建 PR/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^创建 PR$|^推送提 PR$/ })).toBeNull();
  } finally {
    localStorage.removeItem(prefKey);
  }
});

it("recognizes flow/feature-e-*, flow/bug-e-* and legacy flow/epic-* for archive button while rejecting non-managed branches", async () => {
  const cases = [
    {
      epicId: "E-20",
      wtName: "feature/E-20 · 单子工作区与分支语义化命名规范",
      branch: "flow/feature-e-20-semantic-naming-a82434",
      expectedArchive: true,
    },
    {
      epicId: "E-21",
      wtName: "bug/E-21 · 修复登录页白屏",
      branch: "flow/bug-e-21-fix-login-b2c3d4",
      expectedArchive: true,
    },
    {
      epicId: "E-16",
      wtName: "epic-e-16",
      branch: "flow/epic-e-16-abc123",
      expectedArchive: true,
    },
    {
      epicId: "E-22",
      wtName: "manual-branch",
      branch: "flow/manual-test",
      expectedArchive: false,
    },
    {
      epicId: "E-23",
      wtName: "custom-main",
      branch: "feature/custom-e-23",
      expectedArchive: false,
    },
  ];

  for (const c of cases) {
    cleanup();
    const epic = makeEpic(c.epicId);
    const wt = makeWorktree({ id: `wt-${c.epicId}`, name: c.wtName, branch: c.branch });
    const delivery: EpicDeliveryState = {
      projectId: epic.projectId,
      epicId: epic.id,
      status: "landed",
      landedSource: "squash_equivalent",
      landedCommit: "abcdef123456",
      cleanedUp: false,
      hasUncommittedChanges: false,
      policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
      worktreeId: wt.id,
      branch: c.branch,
      baseBranch: "main",
      conflictFiles: [],
    };
    const dispatchCommand = vi.fn().mockImplementation(async (cmd: { type: string }) => {
      if (cmd.type === "ticket.epic.delivery.inspect") return { delivery };
      if (cmd.type === "ticket.epic.cleanup") return { delivery: { ...delivery, cleanedUp: true } };
      return {};
    });
    useFlowStore.setState({
      activeNav: "teamwork",
      selectedWorktreeId: "main",
      dispatchCommand,
      refreshDiff: vi.fn(),
      snapshot: {
        ...useFlowStore.getState().snapshot,
        worktrees: [wt],
      },
    });

    render(createElement(EpicDeliveryControls, {
      epic,
      siblings: [makeTicket({ id: `${c.epicId}-T1`, epicId: c.epicId, worktreeId: wt.id, branch: c.branch })],
      syncing: false,
    }));

    expect(await screen.findByRole("button", { name: /Squash 已合入 · 待归档/ })).toBeTruthy();
    const archiveBtn = screen.queryByRole("button", { name: /一键归档工作树/ });
    expect(Boolean(archiveBtn)).toBe(c.expectedArchive);

    if (c.expectedArchive && archiveBtn) {
      fireEvent.click(archiveBtn);
      await waitFor(() => expect(dispatchCommand).toHaveBeenCalledWith({
        type: "ticket.epic.cleanup",
        projectId: epic.projectId,
        epicId: epic.id,
      }));
    }

    cleanup();
    render(createElement(EpicLandDialog, {
      epic,
      siblings: [makeTicket({ id: `${c.epicId}-T1`, epicId: c.epicId, worktreeId: wt.id, branch: c.branch })],
      delivery,
      action: "合入主分支",
      status: "Squash 已合入 · 待归档",
      pr: false,
      checking: false,
      error: "",
      canSubmit: true,
      refresh: vi.fn(),
      close: vi.fn(),
      onResult: vi.fn(),
    }));
    expect(Boolean(screen.queryByRole("button", { name: /一键归档清理工作树/ }))).toBe(c.expectedArchive);
  }
});

it("parses, edits, and forwards optional branchSlug in Reply proposal card and TicketSplitDialog", async () => {
  const parsed = parseFlowTicketsProposal(JSON.stringify({
    epicTitle: "单子工作区语义化命名",
    epicSummary: "按类别与短英文 slug 命名工作区与分支",
    branchSlug: "Semantic_Naming_V2",
    tickets: [
      {
        tempKey: "T1",
        title: "核心命名工具",
        kind: "feature",
        branch_slug: "Core_Naming",
        priority: "P1",
        useCase: "生成 feature/bug 语义化命名",
        dependsOn: [],
        acceptance: ["测试通过"],
      },
      {
        tempKey: "T2",
        title: "前端对齐",
        kind: "bug",
        branchSlug: "纯中文无英文",
        priority: "P2",
        useCase: "兼容新旧归档护栏",
        dependsOn: ["T1"],
        acceptance: ["单测通过"],
      },
    ],
  }));

  expect(parsed).toMatchObject({
    epicTitle: "单子工作区语义化命名",
    branchSlug: "semantic-naming-v2",
  });
  expect(parsed?.tickets[0].branchSlug).toBe("core-naming");
  expect(parsed?.tickets[1].branchSlug).toBeUndefined();

  const mainWt = makeWorktree({ id: "main", name: "main", branch: "main", isMainCheckout: true, path: "/repo" });
  const dispatchCommand = vi.fn().mockImplementation(async (cmd: { type: string }) => {
    if (cmd.type === "ticket.split.publish") {
      return { epic: makeEpic("E-20"), tickets: [makeTicket({ id: "E-20-T1", epicId: "E-20" })] };
    }
    return {};
  });
  useFlowStore.setState({
    connected: true,
    activeNav: "workspace",
    selectedWorktreeId: mainWt.id,
    dispatchCommand,
    refreshDiff: vi.fn(),
    snapshot: {
      ...useFlowStore.getState().snapshot,
      projects: [{ ...dates, id: "project", name: "Flow", repoPath: "/repo", defaultBranch: "main", isGitRepo: true }],
      worktrees: [mainWt],
      installedAgents: [{
        providerId: "codex", displayName: "Codex", installed: true,
        supportsStructuredChat: true, supportsInteractiveCli: true, supportsSessionResume: true,
      }],
    },
  });

  const markdown = [
    "```flow-tickets",
    JSON.stringify({
      epicTitle: "单子语义化命名",
      epicSummary: "统一分支与工作区命名",
      branchSlug: "semantic-naming",
      tickets: [
        {
          tempKey: "T1",
          title: "前端对齐",
          kind: "feature",
          branchSlug: "ui-align",
          priority: "P2",
          useCase: "透传并编辑 branchSlug",
          dependsOn: [],
          acceptance: ["测试通过"],
        },
      ],
    }),
    "```",
  ].join("\n");

  render(createElement(Reply, { content: markdown, wt: mainWt, sessionId: "sess-1" }));

  const cardSlugInput = screen.getByLabelText("母单分支别名") as HTMLInputElement;
  expect(cardSlugInput.value).toBe("semantic-naming");
  fireEvent.change(cardSlugInput, { target: { value: "custom-epic-slug" } });

  // Forward edited slug into TicketSplitDialog overlay
  fireEvent.click(screen.getByRole("button", { name: /审阅并调整入池/ }));
  const overlay = useOverlay.getState().overlay;
  expect(overlay?.type).toBe("ticketSplit");
  if (overlay?.type === "ticketSplit") {
    expect(overlay.initialDraft?.branchSlug).toBe("custom-epic-slug");
    expect(overlay.initialDraft?.tickets[0].branchSlug).toBe("ui-align");
  }

  // Publish directly from Reply card with edited slug
  fireEvent.click(screen.getByRole("button", { name: /一键直接入池/ }));
  await waitFor(() => expect(dispatchCommand).toHaveBeenCalledWith(expect.objectContaining({
    type: "ticket.split.publish",
    branchSlug: "custom-epic-slug",
    tickets: [expect.objectContaining({ tempKey: "T1", branchSlug: "ui-align" })],
  })));

  // Now test TicketSplitDialog editing and clearing branchSlug (blank -> omitted so server infers)
  cleanup();
  dispatchCommand.mockClear();
  render(createElement(TicketSplitDialog, {
    type: "ticketSplit",
    wt: mainWt,
    sessionId: "sess-1",
    initialDraft: {
      epicTitle: "单子语义化命名",
      epicSummary: "统一分支与工作区命名",
      branchSlug: "custom-epic-slug",
      tickets: [
        {
          tempKey: "T1",
          title: "前端对齐",
          kind: "feature",
          branchSlug: "ui-align",
          priority: "P2",
          useCase: "透传并编辑 branchSlug",
          dependsOn: [],
          acceptance: ["测试通过"],
        },
      ],
    },
  }));

  const dialogEpicSlug = screen.getByLabelText("母单分支别名") as HTMLInputElement;
  const dialogTicketSlug = screen.getByLabelText("T1 分支别名") as HTMLInputElement;
  expect(dialogEpicSlug.value).toBe("custom-epic-slug");
  expect(dialogTicketSlug.value).toBe("ui-align");

  // Reject invalid branchSlug with clear validation message
  fireEvent.change(dialogEpicSlug, { target: { value: "Invalid_Slug" } });
  fireEvent.click(screen.getByRole("button", { name: "确认入池" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/小写字母、数字和连字符/);
  expect(dispatchCommand).not.toHaveBeenCalled();

  // Clear both slugs -> publish omits branchSlug so server infers automatically
  fireEvent.change(dialogEpicSlug, { target: { value: "" } });
  fireEvent.change(dialogTicketSlug, { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "确认入池" }));
  await waitFor(() => expect(dispatchCommand).toHaveBeenCalledTimes(1));
  const publishCall = dispatchCommand.mock.calls[0][0] as Record<string, unknown>;
  expect(publishCall.type).toBe("ticket.split.publish");
  expect("branchSlug" in publishCall).toBe(false);
  expect("branchSlug" in ((publishCall.tickets as Record<string, unknown>[])[0])).toBe(false);
});

it("displays semantic feature/bug workspace names and branches cleanly in Sidebar and TicketBoard", async () => {
  const mainWt = makeWorktree({ id: "main", name: "main", branch: "main", isMainCheckout: true, path: "/repo" });
  const featureWt = makeWorktree({
    id: "wt-feature",
    name: "feature/E-20 · 单子工作区与分支语义化命名规范",
    branch: "flow/feature-e-20-semantic-naming-a82434",
    path: "/wt/feature-e-20",
  });
  const bugWt = makeWorktree({
    id: "wt-bug",
    name: "bug/E-21 · 修复登录页偶发白屏问题",
    branch: "flow/bug-e-21-login-blank-b2c3d4",
    path: "/wt/bug-e-21",
  });
  const epicFeature = makeEpic("E-20");
  const epicBug = makeEpic("E-21");
  const tFeature = makeTicket({
    id: "E-20-T1",
    epicId: "E-20",
    title: "实现语义化命名",
    kind: "feature",
    status: "in_progress",
    worktreeId: featureWt.id,
    branch: featureWt.branch,
  });
  const tBug = makeTicket({
    id: "E-21-T1",
    epicId: "E-21",
    title: "修复白屏",
    kind: "bug",
    status: "in_progress",
    worktreeId: bugWt.id,
    branch: bugWt.branch,
  });

  const dispatchCommand = vi.fn().mockResolvedValue({
    delivery: {
      projectId: "project",
      epicId: "E-20",
      status: "unavailable",
      policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
      conflictFiles: [],
    },
  });

  useFlowStore.setState({
    activeNav: "workspace",
    selectedWorktreeId: featureWt.id,
    dispatchCommand,
    refreshDiff: vi.fn(),
    snapshot: {
      ...useFlowStore.getState().snapshot,
      projects: [{ ...dates, id: "project", name: "Flow", repoPath: "/repo", defaultBranch: "main", isGitRepo: true }],
      worktrees: [mainWt, featureWt, bugWt],
      ticketEpics: [epicFeature, epicBug],
      teamTickets: [tFeature, tBug],
    },
  });

  const { unmount } = render(createElement(Sidebar));
  expect(screen.getByText("feature/E-20 · 单子工作区与分支语义化命名规范")).toBeTruthy();
  expect(screen.getByText("bug/E-21 · 修复登录页偶发白屏问题")).toBeTruthy();
  const featureBranchEl = screen.getByText("flow/feature-e-20-semantic-naming-a82434");
  const bugBranchEl = screen.getByText("flow/bug-e-21-login-blank-b2c3d4");
  expect(featureBranchEl.getAttribute("title")).toBe("flow/feature-e-20-semantic-naming-a82434");
  expect(bugBranchEl.getAttribute("title")).toBe("flow/bug-e-21-login-blank-b2c3d4");
  unmount();

  render(createElement(TicketBoard, {
    wt: mainWt,
    scope: "project",
    epics: [epicFeature, epicBug],
    tickets: [tFeature, tBug],
    temps: [],
  }));

  expect(screen.getByText("feature/E-20 · 单子工作区与分支语义化命名规范")).toBeTruthy();
  expect(screen.getByText("bug/E-21 · 修复登录页偶发白屏问题")).toBeTruthy();

  // Switch to kanban view and verify both semantic workspace name & branch render with truncation
  fireEvent.click(screen.getByRole("button", { name: /看板/ }));
  expect(screen.getByText("feature/E-20 · 单子工作区与分支语义化命名规范")).toBeTruthy();
  expect(screen.getByText("flow/feature-e-20-semantic-naming-a82434")).toBeTruthy();
  expect(screen.getByText("bug/E-21 · 修复登录页偶发白屏问题")).toBeTruthy();
  expect(screen.getByText("flow/bug-e-21-login-blank-b2c3d4")).toBeTruthy();
});

it("offers confirmed remote-PR force archive cleanup for conflicted managed epic branches and hides it for unmanaged or dirty worktrees", async () => {
  const epic = makeEpic("E-26");
  const managedWt = makeWorktree({
    id: "wt-e-26",
    name: "feature/E-26 · 远端PR冲突清理",
    branch: "flow/feature-e-26-pr-archive-a1b2c3",
  });
  const conflictDelivery: EpicDeliveryState = {
    projectId: epic.projectId,
    epicId: epic.id,
    status: "conflict",
    conflictFiles: ["apps/desktop/src/components/teamwork/TicketBoard.tsx"],
    hasUncommittedChanges: false,
    reason: "与主干最新提交存在冲突",
    policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
    worktreeId: managedWt.id,
    branch: managedWt.branch,
    baseBranch: "main",
    baseCommit: "base1111",
    headCommit: "head2222",
  };
  const archivedDelivery: EpicDeliveryState = {
    ...conflictDelivery,
    status: "landed",
    landedSource: "remote_pr_confirmed",
    landedCommit: "base1111",
    cleanedUp: true,
    conflictFiles: [],
  };

  const dispatchCommand = vi.fn().mockImplementation(async (cmd: { type: string }) => {
    if (cmd.type === "ticket.epic.cleanup") return { delivery: archivedDelivery };
    return {};
  });
  useFlowStore.setState({
    activeNav: "teamwork",
    selectedWorktreeId: "main",
    dispatchCommand,
    refreshDiff: vi.fn(),
    snapshot: {
      ...useFlowStore.getState().snapshot,
      worktrees: [managedWt],
    },
  });

  const onResult = vi.fn();
  const refresh = vi.fn();
  render(createElement(EpicLandDialog, {
    epic,
    siblings: [makeTicket({ id: "E-26-T1", epicId: "E-26", worktreeId: managedWt.id, branch: managedWt.branch })],
    delivery: conflictDelivery,
    action: "合入主分支",
    status: "存在冲突",
    pr: false,
    checking: false,
    error: "",
    canSubmit: true,
    refresh,
    close: vi.fn(),
    onResult,
  }));

  // Step 1: clicking trigger opens explicit confirmation panel without dispatching cleanup yet
  const triggerBtn = screen.getByRole("button", { name: /已通过远端 PR 合入 · 强制归档清理工作树/ });
  fireEvent.click(triggerBtn);
  expect(dispatchCommand).not.toHaveBeenCalled();

  const confirmRegion = screen.getByRole("region", { name: "确认远端 PR 已合入并强制归档清理" });
  expect(confirmRegion.textContent).toContain(managedWt.branch);
  expect(confirmRegion.textContent).toContain("不会改动主干代码或工作区");

  // Step 2: confirming dispatches ticket.epic.cleanup with forceRemoteMerged: true
  fireEvent.click(screen.getByRole("button", { name: "确认强制归档清理" }));
  await waitFor(() => expect(dispatchCommand).toHaveBeenCalledWith({
    type: "ticket.epic.cleanup",
    projectId: epic.projectId,
    epicId: epic.id,
    forceRemoteMerged: true,
  }));
  expect(onResult).toHaveBeenCalledWith(archivedDelivery);
  expect(refresh).toHaveBeenCalled();

  // Guardrail 1: unmanaged branch must NOT expose force archive button
  cleanup();
  const unmanagedWt = makeWorktree({ id: "wt-unmanaged", name: "manual", branch: "flow/manual-branch" });
  useFlowStore.setState({
    snapshot: { ...useFlowStore.getState().snapshot, worktrees: [unmanagedWt] },
  });
  render(createElement(EpicLandDialog, {
    epic,
    siblings: [makeTicket({ id: "E-26-T1", epicId: "E-26", worktreeId: unmanagedWt.id, branch: unmanagedWt.branch })],
    delivery: { ...conflictDelivery, worktreeId: unmanagedWt.id, branch: unmanagedWt.branch },
    action: "合入主分支",
    status: "存在冲突",
    pr: false,
    checking: false,
    error: "",
    canSubmit: true,
    refresh: vi.fn(),
    close: vi.fn(),
    onResult: vi.fn(),
  }));
  expect(screen.queryByRole("button", { name: /已通过远端 PR 合入 · 强制归档清理工作树/ })).toBeNull();

  // Guardrail 2: dirty isolated worktree must NOT expose force archive button
  cleanup();
  useFlowStore.setState({
    snapshot: { ...useFlowStore.getState().snapshot, worktrees: [managedWt] },
  });
  render(createElement(EpicLandDialog, {
    epic,
    siblings: [makeTicket({ id: "E-26-T1", epicId: "E-26", worktreeId: managedWt.id, branch: managedWt.branch })],
    delivery: { ...conflictDelivery, hasUncommittedChanges: true },
    action: "合入主分支",
    status: "存在冲突",
    pr: false,
    checking: false,
    error: "",
    canSubmit: true,
    refresh: vi.fn(),
    close: vi.fn(),
    onResult: vi.fn(),
  }));
  expect(screen.queryByRole("button", { name: /已通过远端 PR 合入 · 强制归档清理工作树/ })).toBeNull();

  // Blocked dangling/missing-baseRef worktree with MERGED PR still allows force archive and hides "合入主分支" button
  cleanup();
  const blockedMergedDelivery: EpicDeliveryState = {
    projectId: epic.projectId,
    epicId: epic.id,
    status: "ready",
    conflictFiles: [],
    hasUncommittedChanges: false,
    policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
    worktreeId: managedWt.id,
    branch: managedWt.branch,
    baseBranch: "main",
    pullRequest: {
      number: 99,
      url: "https://github.com/acme/flow/pull/99",
      state: "MERGED",
      title: "fix(tickets): 已合并 PR",
      headBranch: managedWt.branch,
      baseBranch: "main",
    },
  };
  const mergedDispatch = vi.fn().mockImplementation(async (cmd: { type: string }) => {
    if (cmd.type === "ticket.epic.delivery.inspect") return { delivery: blockedMergedDelivery };
    return {};
  });
  vi.spyOn(globalThis, "fetch").mockResolvedValue({
    json: async () => ({
      ok: true,
      diff: {
        worktreeId: managedWt.id,
        branch: managedWt.branch,
        baseCommit: "base1111",
        headCommit: "head2222",
        changedFiles: [{ path: "src/a.ts", status: "M", additions: 1, deletions: 0 }],
      },
    }),
  } as Response);
  useFlowStore.setState({
    dispatchCommand: mergedDispatch,
    snapshot: { ...useFlowStore.getState().snapshot, worktrees: [managedWt] },
  });
  render(createElement(EpicDeliveryControls, {
    epic,
    siblings: [makeTicket({ id: "E-26-T1", epicId: "E-26", worktreeId: managedWt.id, branch: managedWt.branch })],
    syncing: false,
  }));
  expect(await screen.findByRole("button", { name: /PR #99 · 已合并/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^合入主分支$/ })).toBeNull();
});

it("preserves base_dirty land failure when merge train exits instead of letting auto-inspect overwrite it back to ready", async () => {
  const epic = {
    ...dates,
    id: "E-10",
    projectId: "project",
    title: "修复双视口卡牌虚浮与3D场景视差不一致",
    summary: "验证合入列车返回 base_dirty 时不被自动预检吞掉报错",
    createdBy: "local",
  };
  const baseWt = makeWorktree({ id: "base", name: "CF02 (main)", branch: "main", path: "/repo", isMainCheckout: true });
  const epicWt = makeWorktree({ id: "isolated", name: "bug/E-10", branch: "flow/bug-e-10-3d-1a-cdf781", baseRef: "main" });
  const ticket = makeTicket({ id: "E-10-T1", epicId: "E-10", status: "done", worktreeId: epicWt.id, branch: epicWt.branch });

  const readyDelivery: EpicDeliveryState = {
    projectId: epic.projectId,
    epicId: epic.id,
    status: "ready",
    conflictFiles: [],
    policy: { autoLand: false, mode: "merge", cleanupWorktree: true, autoResolveConflicts: true },
    worktreeId: epicWt.id,
    branch: epicWt.branch,
    baseBranch: "main",
    baseWorktreeId: baseWt.id,
    baseCommit: "base1111",
    headCommit: "head2222",
    hasUncommittedChanges: false,
  };
  const dirtyDelivery: EpicDeliveryState = {
    ...readyDelivery,
    status: "base_dirty",
    reason: "基准工作区 main（/repo）有未提交的更改，请先提交、暂存或还原后再合入。",
  };

  let inspectCalls = 0;
  const selectWorktree = vi.fn();
  const dispatchCommand = vi.fn().mockImplementation(async (cmd: { type: string }) => {
    if (cmd.type === "ticket.epic.delivery.inspect") {
      inspectCalls += 1;
      return { delivery: readyDelivery };
    }
    if (cmd.type === "ticket.epic.land") {
      // Simulate server merge train entering preflight and immediately exiting with base_dirty
      useFlowStore.setState(state => ({
        snapshot: {
          ...state.snapshot,
          mergeTrains: [{
            projectId: epic.projectId,
            epicId: epic.id,
            worktreeId: epicWt.id,
            branch: epicWt.branch,
            baseBranch: "main",
            phase: "preflight",
            position: 1,
            autoResolveConflicts: true,
            enqueuedAt: dates.createdAt,
            updatedAt: dates.updatedAt,
          }],
        },
      }));
      await Promise.resolve();
      useFlowStore.setState(state => ({
        snapshot: {
          ...state.snapshot,
          mergeTrains: [],
        },
      }));
      return { delivery: dirtyDelivery };
    }
    throw new Error(`Unexpected command: ${cmd.type}`);
  });

  vi.spyOn(globalThis, "fetch").mockResolvedValue({
    json: async () => ({
      ok: true,
      diff: {
        worktreeId: epicWt.id,
        branch: epicWt.branch,
        baseCommit: "base1111",
        headCommit: "head2222",
        changedFiles: [{ path: "Godot/ModelView/Views/TabletopScene3D.cs", status: "M", additions: 10, deletions: 4 }],
      },
    }),
  } as Response);

  useFlowStore.setState({
    dispatchCommand,
    selectWorktree,
    snapshot: {
      ...useFlowStore.getState().snapshot,
      projects: [{ ...dates, id: "project", name: "CF02", repoPath: "/repo", defaultBranch: "main", isGitRepo: true }],
      worktrees: [baseWt, epicWt],
      ticketEpics: [epic],
      teamTickets: [ticket],
      mergeTrains: [],
    },
  });

  render(createElement(EpicDeliveryControls, {
    epic,
    siblings: [ticket],
    syncing: false,
  }));

  const openBtn = await screen.findByRole("button", { name: /^合入主分支$/ });
  fireEvent.click(openBtn);

  const confirmBtn = await screen.findByRole("button", { name: "确认合入" });
  await waitFor(() => expect(confirmBtn.hasAttribute("disabled")).toBe(false));
  const inspectCallsBeforeLand = inspectCalls;

  fireEvent.click(confirmBtn);

  // Dialog & board chip must both keep base_dirty error visible (not overwritten back to "预检通过")
  expect(await screen.findByText(/基准工作区 main（\/repo）有未提交的更改/)).toBeTruthy();
  expect(screen.getAllByText("主干有未提交改动")).toHaveLength(2);
  // Summary changed file list must remain visible alongside the error
  expect(screen.getByText("Godot/ModelView/Views/TabletopScene3D.cs")).toBeTruthy();
  // Only the pre-submit guard inspect inside submit() should have run — no extra train-exit auto-inspect
  expect(inspectCalls).toBe(inspectCallsBeforeLand + 1);

  // Quick action jumps to dirty base worktree
  const jumpBtn = screen.getByRole("button", { name: /切换到基准工作区查看改动/ });
  fireEvent.click(jumpBtn);
  expect(selectWorktree).toHaveBeenCalledWith(baseWt.id);
});
