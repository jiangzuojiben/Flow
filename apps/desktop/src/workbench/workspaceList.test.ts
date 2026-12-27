import { describe, expect, test } from "vitest";
import type {
  AgentSessionRecord, AppStateSnapshot, DecisionGateRecord, ProjectRecord, TeamRoomRecord, WorktreeRecord,
} from "@flow/shared";
import {
  defaultWorkspaceView, readWorkspaceView, revealWorkspace, workspaceGroups, workspaceShortcuts, type WorkspaceView,
} from "./workspaceList";

const time = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
const project = (id: string, defaultBranch: string): ProjectRecord => ({
  id, name: "同名项目", repoPath: id, isGitRepo: defaultBranch !== "folder", defaultBranch,
  createdAt: time(1), updatedAt: time(1),
});
const tree = (projectId: string, branch: string, day: number, isMainCheckout = false): WorktreeRecord => ({
  id: branch, branch, projectId, name: branch, path: branch, isMainCheckout, status: "ready",
  baseRef: "main", baseCommit: "initial", createdAt: time(1), updatedAt: time(day),
});
const session = (id: string, worktreeId: string, day: number): AgentSessionRecord => ({
  id, worktreeId, projectId: "a", title: id, providerId: "mock", surface: "chat", status: "idle",
  policy: "plan_readonly", createdAt: time(1), updatedAt: time(day),
});
const room: TeamRoomRecord = {
  id: "room", projectId: "b", worktreeId: "topic", name: "群聊", topic: "", moderatorBotId: "bot",
  memberBotIds: [], maxRounds: 1, currentRound: 0, deliverableKind: "report", status: "idle",
  createdAt: time(1), updatedAt: time(9),
};
const gate = (sourceType: DecisionGateRecord["sourceType"], sourceId: string, projectId = "a"): DecisionGateRecord => ({
  id: "gate-" + sourceId, projectId, sourceId, sourceType, title: "", question: "", options: [],
  status: "needs_you", createdAt: time(1),
});
const snapshot = {
  projects: [project("a", "main"), project("b", "trunk"), project("c", "folder")],
  worktrees: [tree("a", "main", 3, true), tree("b", "trunk", 4, true), tree("c", "folder", 2, true),
    tree("a", "alpha", 1), tree("b", "topic", 2), tree("a", "beta", 3)],
  agentSessions: [session("chat", "alpha", 2), session("other", "alpha", 8), session("current", "main", 1)],
  teamRooms: [room],
  agentApprovals: [{ id: "request", sessionId: "chat", title: "", options: [] }],
  decisionGates: [gate("teamwork", "room", "b")],
};
const prefs = (view: Partial<WorkspaceView> = {}, collapsed: string[] = [], pinned: string[] = []) =>
  ({ workspaceView: { ...defaultWorkspaceView, ...view }, collapsed, pinned });
const ids = (settings: ReturnType<typeof prefs>, unread: string[] = []) =>
  workspaceShortcuts(snapshot, settings, unread).map(w => w.id);

describe("workspace list", () => {
  test("old preferences retain the original project, fold and pin order, ignoring removed project IDs", () => {
    expect(readWorkspaceView()).toEqual(defaultWorkspaceView);
    expect(readWorkspaceView(JSON.parse('{"projectIds":[1,"a","a"],"status":"old","groupBy":null,"hideDefaultBranch":"false"}')))
      .toEqual({ ...defaultWorkspaceView, projectIds: ["a"] });
    expect(ids(prefs({ projectIds: ["removed"] }, ["b"], ["beta"]))).toEqual(["beta", "main", "alpha", "folder"]);
    expect(ids(prefs({}, ["projects"]))).toEqual([]);
  });

  test("filters multiple projects by ID and compares each Git branch to its project's default", () => {
    const view = { projectIds: ["c", "a", "removed"], hideDefaultBranch: true };
    expect(ids(prefs(view, [], ["main"]))).toEqual(["alpha", "beta", "folder"]);
    expect(ids(prefs({ hideDefaultBranch: true }))).toEqual(["alpha", "beta", "topic", "folder"]);
    const switched = { ...snapshot, worktrees: [tree("a", "feature", 2, true), tree("a", "main", 1)] };
    expect(workspaceShortcuts(switched, prefs(view)).map(w => w.id)).toEqual(["feature"]);
  });

  test("recent activity moves projects and rows, keeps pins first and breaks ties in snapshot order", () => {
    const before = structuredClone(snapshot);
    expect(ids(prefs({ sortBy: "recent" }, [], ["trunk", "beta"])))
      .toEqual(["trunk", "topic", "beta", "alpha", "main", "folder"]);
    expect(ids(prefs({ sortBy: "recent", groupBy: "none" }, ["b"], ["folder"])))
      .toEqual(["folder", "topic", "alpha", "trunk", "main", "beta"]);
    const filtered = prefs({ sortBy: "recent", status: "unread" });
    expect(ids(filtered, ["current", "room"])).toEqual(["topic", "main"]);
    expect(ids(filtered, ["current", "other"])).toEqual(["alpha", "main"]);
    expect(snapshot).toEqual(before);
  });

  test("uses the newest valid time, including terminal creation, with a stable fallback for missing dates", () => {
    const snap = {
      ...snapshot, worktrees: [...snapshot.worktrees, { ...tree("b", "legacy", 1), updatedAt: "invalid" }],
      terminals: [{ id: "shell", worktreeId: "folder", title: "终端", shell: "sh", cwd: ".",
        status: "running", cols: 80, rows: 24, createdAt: time(10) }],
    } satisfies Partial<AppStateSnapshot>;
    const [group] = workspaceGroups(snap, prefs({ sortBy: "recent", groupBy: "none" }));
    expect(group.rows.map(row => row.wt.id)).toEqual(["folder", "topic", "alpha", "trunk", "main", "beta", "legacy"]);
    expect(group.rows.at(-1)?.activity).toBe(Date.parse(time(1)));
  });

  test("pending and unread are independently filterable, with one row for overlapping statuses", () => {
    const unread = ["chat", "current", "room", "stale"];
    expect(ids(prefs({ status: "unread" }), unread)).toEqual(["main", "alpha", "topic"]);
    expect(ids(prefs({ status: "pending" }), unread)).toEqual(["alpha", "topic"]);
    expect(ids(prefs({ status: "unread" }))).toEqual([]);
    const ordered = prefs({ groupBy: "status", sortBy: "recent" }, ["status:other", "b"]);
    expect(ids(ordered, unread)).toEqual(["topic", "alpha", "main"]);
    expect(workspaceGroups(snapshot, ordered, unread).map(g => [g.label, g.expanded, g.rows.length]))
      .toEqual([["待审批", true, 2], ["未读", true, 1], ["其他", false, 3]]);
    expect(ids(prefs({ status: "pending", projectIds: ["c"] }), unread)).toEqual([]);
  });

  test("resolves live decisions by project, source type and ID, including plan races", () => {
    const snap = {
      ...snapshot, agentApprovals: undefined,
      plans: [{ id: "candidate", projectId: "a", arenaGroupId: "race", worktreeId: "beta", version: 1,
        title: "", prompt: "", providerId: "mock", baseCommit: "", summary: "", steps: [], risks: [],
        status: "reviewing", createdAt: time(1), updatedAt: time(1) }],
      workflowRuns: [{ id: "run", projectId: "b", worktreeId: "topic", workflowId: "workflow", workflowName: "",
        workflowKind: "json_dag", title: "", status: "paused", input: {}, nodes: [], createdAt: time(1), updatedAt: time(2) }],
      teamPipelines: [{ id: "pipe", projectId: "b", worktreeId: "trunk", title: "", objective: "", verifyCommand: "",
        coordinatorBotId: "a", writerBotId: "b", reviewerBotId: "c", maxReworkRounds: 1, currentRound: 0,
        status: "escalated_gate", rounds: [], createdAt: time(1), updatedAt: time(3) }],
      decisionGates: [gate("plan", "race"), gate("workflow", "run", "b"), gate("teamwork", "pipe", "b"),
        gate("session", "chat", "b"), gate("workflow", "current"),
        { ...gate("session", "chat"), status: "resolved" }, { ...gate("session", "current"), status: "canceled" }],
    } satisfies Partial<AppStateSnapshot>;
    expect(workspaceShortcuts(snap, prefs({ status: "pending" })).map(w => w.id)).toEqual(["beta", "trunk", "topic"]);
    expect(workspaceShortcuts({ ...snap, decisionGates: [] }, prefs({ status: "pending" }))).toEqual([]);
    const mismatched = { ...snap, agentSessions: [session("wrong", "trunk", 12)], decisionGates: [gate("session", "wrong", "b")] };
    expect(workspaceShortcuts(mismatched, prefs({ status: "pending" }))).toEqual([]);
    expect(workspaceShortcuts(mismatched, prefs({ status: "unread" }), ["wrong"])).toEqual([]);
  });

  test("clearing filters reveals the current row without changing sort, grouping, pins or unrelated folds", () => {
    const settings = prefs({ projectIds: ["c"], hideDefaultBranch: true, status: "unread", sortBy: "recent",
      groupBy: "status" }, ["projects", "bots", "a", "status:pending", "status:other"], ["main"]);
    const next = revealWorkspace(snapshot, settings, [], "main", true);
    expect(next).toEqual({ leftOpen: true, workspaceView: { ...defaultWorkspaceView, groupBy: "status", sortBy: "recent" },
      collapsed: ["bots", "a", "status:pending"] });
    expect(ids({ ...settings, ...next })[0]).toBe("main");
    expect(revealWorkspace(snapshot, settings, [], "main")).toEqual(next);
    const scoped = prefs({ projectIds: ["a"] }, ["a", "b"]);
    expect(revealWorkspace(snapshot, scoped, [], "alpha")).toMatchObject({
      collapsed: ["b"], workspaceView: { projectIds: ["a"] },
    });
  });
});
