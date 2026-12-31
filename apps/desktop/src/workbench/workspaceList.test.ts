import { describe, expect, test } from "vitest";
import { boardColumns, filterBoard } from "./boardColumns";
import type {
  AgentSessionRecord, AppStateSnapshot, DecisionGateRecord, EpicAutoRunRecord, ProjectRecord,
  TeamReviewPipelineRecord, TeamRoomRecord, WorktreeRecord,
} from "@flow/shared";
import {
  defaultWorkspaceView, formatRunningSummary, readWorkspaceView, revealWorkspace, workspaceGroups, workspaceShortcuts,
  type WorkspaceView,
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
const pipeline: TeamReviewPipelineRecord = {
  id: "pipe", projectId: "a", worktreeId: "alpha", title: "", objective: "", verifyCommand: "",
  coordinatorBotId: "a", writerBotId: "b", reviewerBotId: "c", maxReworkRounds: 1, currentRound: 0,
  status: "running", rounds: [], createdAt: time(1), updatedAt: time(3),
};
const epic: EpicAutoRunRecord = {
  epicId: "epic", projectId: "a", worktreeId: "alpha", status: "running", completedTicketIds: [], updatedAt: time(10),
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
  test("manual follow-up survives reading, is filterable and doesn't increase unread counts", () => {
    const settings = { ...prefs({ status: "followUp" }), followUp: ["main"] };
    expect(readWorkspaceView(settings.workspaceView).status).toBe("followUp");
    expect(workspaceShortcuts(snapshot, settings, ["current"]).map(w => w.id)).toEqual(["main"]);
    expect(workspaceGroups(snapshot, settings)[0].rows[0]).toMatchObject({ followUp: true, unread: false });
    expect(workspaceGroups(snapshot, { ...settings, followUp: [] }, ["current"])).toEqual([]);
    const board = boardColumns(snapshot, [], [], settings.followUp);
    expect(filterBoard(board, "", "", "followUp").flatMap(c => c.rows.map(r => r.wt.id))).toEqual(["main"]);
  });

  test.each(["project", "status", "stage", "none"] as const)("hidden projects are sidebar-only in %s grouping", groupBy => {
    const initial = { ...snapshot, projects: snapshot.projects.slice(0, 2) };
    const settings = { ...prefs({ groupBy }), hiddenProjectIds: ["a"] };
    const visible = (snap: typeof initial) => new Set(workspaceShortcuts(snap, settings).map(w => w.projectId));
    expect(visible(initial)).toEqual(new Set(["b"]));
    expect(visible(snapshot)).toEqual(new Set(["b", "c"]));
    expect(workspaceGroups(snapshot, { ...settings, hiddenProjectIds: [] }).flatMap(g => g.rows)
      .find(r => r.wt.id === "alpha")?.pending).toBe(true);
    expect(boardColumns(snapshot, [], []).flatMap(c => c.rows).find(r => r.wt.id === "alpha")?.decision?.id).toBe("request");
  });

  test("progress grouping, collapsed rows and shortcuts stay independent from attention and running filters", () => {
    const snap = {
      ...snapshot,
      worktrees: snapshot.worktrees.map(w => w.id === "alpha" ? { ...w, stage: "completed" as const } : w),
      agentSessions: ["chat", "other"].map(id => ({ ...session(id, "alpha", 10), status: "running" as const })),
      teamRooms: [{ ...room, status: "running" as const }],
    };
    const view = readWorkspaceView({ groupBy: "stage", status: "running" });
    const settings = prefs(view, ["stage:completed"]);
    expect(workspaceShortcuts(snap, settings).map(w => w.id)).toEqual(["topic"]);
    const groups = workspaceGroups(snap, settings, ["chat"]);
    expect(groups.map(g => g.label)).toEqual(["进行中", "已完成"]);
    expect(groups[0].rows[0].decision).toMatchObject({ kind: "gate", id: "gate-room", worktreeId: "topic" });
    expect(groups[1].rows[0]).toMatchObject({
      unread: true, pending: true, running: true, runningCount: 1,
      decision: { kind: "approval", sessionId: "chat", worktreeId: "alpha" },
    });
    expect(revealWorkspace(snap, settings, [], "alpha")).toMatchObject({ collapsed: [], workspaceView: view });
  });

  test("counts concurrent AI tasks only in their own project and workspace, then drops finished tasks", () => {
    const live = { ...session("live", "alpha", 4), status: "running" as const };
    const discussion = { ...room, projectId: "a", worktreeId: "alpha", status: "running" as const };
    const snap = {
      ...snapshot, agentSessions: [live], teamRooms: [discussion], teamPipelines: [pipeline],
      epicAutoRuns: [epic, { ...epic, projectId: "b" }, { ...epic, epicId: "unassigned", worktreeId: undefined }],
    };
    const running = prefs({ status: "running" });
    const rows = workspaceGroups(snap, running).flatMap(g => g.rows);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      wt: { id: "alpha" }, running: true, runningCount: 4, failed: false,
      runningBreakdown: { sessions: 1, rooms: 1, pipelines: 1, epics: 1 },
    });
    expect(formatRunningSummary(rows[0].runningCount, rows[0].runningBreakdown))
      .toBe("4 个 AI 任务运行中（1 个会话 · 1 个群聊 · 1 条流水线 · 1 个母单连跑）");
    const settling = {
      ...snap, agentSessions: [{ ...live, status: "idle", lastMessageStatus: "aborted" }],
      teamRooms: [{ ...discussion, status: "converged" }], teamPipelines: [{ ...pipeline, status: "canceled" }],
    } satisfies Partial<AppStateSnapshot>;
    expect(workspaceGroups(settling, running)[0].rows[0].runningCount).toBe(1);
    const done = { ...settling, epicAutoRuns: [{ ...epic, status: "completed" as const }] };
    expect(workspaceGroups(done, running)).toEqual([]);
    expect(workspaceGroups(done, prefs())[0].rows.find(r => r.wt.id === "alpha"))
      .toMatchObject({ running: false, runningCount: 0, failed: false });
    const errored = { ...done, agentSessions: [{ ...live, status: "error" as const }] };
    expect(workspaceGroups(errored, prefs())[0].rows.find(r => r.wt.id === "alpha"))
      .toMatchObject({ running: false, runningCount: 0, failed: true });
  });

  test("a turn waiting for approval stays pending without keeping its workspace or parent run busy", () => {
    const snap = { ...snapshot, agentSessions: [{ ...session("chat", "alpha", 2), status: "running" as const }] };
    const running = prefs({ status: "running" });
    expect(workspaceGroups(snap, running)).toEqual([]);
    expect(workspaceGroups(snap, prefs({ status: "pending" }))[0].rows[0])
      .toMatchObject({ pending: true, running: false, runningCount: 0, decision: { id: "request" } });
    const linked = { ...snap, epicAutoRuns: [{ ...epic, activeSessionId: "chat" }] };
    expect(workspaceGroups(linked, running)).toEqual([]);
    const resumed = { ...linked, agentApprovals: [] };
    expect(workspaceGroups(resumed, running)[0].rows[0]).toMatchObject({ pending: false, runningCount: 1 });
    expect(workspaceGroups({ ...resumed, agentSessions: [{ ...snap.agentSessions[0], status: "waiting_gate" }] }, running))
      .toEqual([]);
  });

  test("board searches across fields, preserves empty drop targets, lane totals, pin order and project identity", () => {
    const snap = {
      ...snapshot,
      worktrees: snapshot.worktrees.map(w => w.id === "alpha"
        ? { ...w, path: "D:\\work\\alpha", stage: "in-review" as const, comment: "核对 ＵＩ" } : w),
    };
    const before = structuredClone(snap);
    const columns = boardColumns(snap, ["beta"], ["room"]);
    const search = (q = "", projectId = "", filter: Parameters<typeof filterBoard>[3] = "all") =>
      filterBoard(columns, q, projectId, filter).map(col => col.rows.map(row => row.wt.id));
    expect(columns.map(c => c.rows.length)).toEqual([0, 5, 1, 0]);
    expect(search()[1][0]).toBe("beta");
    expect(search("D:/work UI 同名 核对 ALP")).toEqual([[], [], ["alpha"], []]);
    expect(search("同名", "b", "pending")).toEqual([[], ["topic"], [], []]);
    expect(search("topic", "a").flat()).toEqual([]);
    expect(search(" ", "", "unread").flat()).toEqual(["topic"]);
    expect(filterBoard(columns, "不存在", "", "all").map(c => c.total)).toEqual([0, 5, 1, 0]);
    expect(snap).toEqual(before);
  });

  test("opens the matched conversation, including running sessions behind an unread one", () => {
    const snap = { ...snapshot, agentSessions: [
      { ...session("draft", "alpha", 5), title: "整理文档", providerId: "claude" as const },
      { ...session("live", "alpha", 3), title: "构建检查", status: "running" as const, providerId: "codex" as const },
    ] };
    const columns = boardColumns(snap, [], ["draft"]);
    const match = (q: string, filter: Parameters<typeof filterBoard>[3] = "all") =>
      filterBoard(columns, q, "", filter).flatMap(col => col.rows)[0]?.conversation?.item.id;
    expect(match("alpha")).toBe("draft");
    expect(match("alpha", "running")).toBe("live");
    expect(match("alpha codex 检查")).toBe("live");
    expect(match("文档 检查")).toBeUndefined();
    expect(match("codex", "unread")).toBeUndefined();
    expect(match("群聊")).toBe("room");
  });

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
      .toEqual([["待回应", true, 2], ["未读", true, 1], ["其他", false, 3]]);
    expect(ids(prefs({ status: "pending", projectIds: ["c"] }), unread)).toEqual([]);
  });

  test("matches all live request types to their own conversation, even behind another unread chat", () => {
    const question = { ...snapshot.agentApprovals[0], id: "second",
      questions: [{ header: "", question: "继续吗？", multiple: false, options: [] }] };
    const snap = { ...snapshot, agentApprovals: [...snapshot.agentApprovals, question] };
    const columns = boardColumns(snap, [], ["other"]);
    const matching = (filter: "pending" | "approval" | "decision" | "question", query = "") =>
      filterBoard(columns, query, "", filter).flatMap(c => c.rows);
    for (const status of ["pending", "approval", "decision", "question"] as const) {
      const view = readWorkspaceView({ status });
      expect(view.status).toBe(status);
      expect(workspaceShortcuts(snap, prefs(view)).map(w => w.id).sort())
        .toEqual(matching(status).map(r => r.wt.id).sort());
    }
    expect(matching("question")).toMatchObject([{ wt: { id: "alpha" }, conversation: { item: { id: "chat" } },
      decision: { id: "second", kind: "question" } }]);
    expect(matching("question", "other")).toEqual([]);
    expect(matching("approval")[0].decision?.id).toBe("request");
    expect(matching("decision")[0].conversation?.item.id).toBe("room");
    expect(matching("pending", "alpha")[0].requests.map(r => r.target.id)).toEqual(["request", "second"]);
  });

  test("filters exceptions independently and groups each workspace only once", () => {
    const snap = { ...snapshot, agentSessions: [
      { ...session("chat", "alpha", 1), queue: { paused: true, items: [{ id: "q", preview: "", imageCount: 0 }] } },
      { ...session("cli", "main", 2), surface: "cli" as const }, session("other", "main", 3),
      { ...session("error", "beta", 4), status: "error" as const },
    ] };
    const status = readWorkspaceView({ status: "exception" });
    expect(workspaceShortcuts(snap, prefs(status)).map(w => w.id)).toEqual(["main", "alpha", "beta"]);
    const groups = workspaceGroups(snap, prefs({ groupBy: "status" }), ["other", "chat"]);
    expect(groups.map(g => [g.label, g.rows.map(r => r.wt.id)])).toEqual([
      ["待回应", ["alpha", "topic"]], ["异常", ["main", "beta"]], ["其他", ["trunk", "folder"]],
    ]);
    const columns = boardColumns(snap, [], ["other"]);
    const issues = filterBoard(columns, "", "", "exception").flatMap(c => c.rows);
    expect(issues.map(r => r.conversation?.issue).sort()).toEqual(["失败", "队列暂停", "CLI 离线"].sort());
    expect(filterBoard(columns, "other", "", "exception").flatMap(c => c.rows)).toEqual([]);
    expect(filterBoard(columns, "", "", "pending").flatMap(c => c.rows)).toHaveLength(2);
  });

  test("keeps interleaved requests in runtime order when several chats share a card", () => {
    const first = { ...snapshot.agentApprovals[0], id: "first", sessionId: "other" };
    const second = { ...first, sessionId: "chat", id: "second" };
    const snap = { ...snapshot, agentApprovals: [first, second, { ...first, id: "third" }] };
    const [card] = filterBoard(boardColumns(snap, [], []), "alpha", "", "pending").flatMap(c => c.rows);
    expect(card.requests.map(r => r.target.id)).toEqual(["first", "second", "third"]);
    expect(card.decision).toMatchObject({ id: "first", sessionId: "other" });
  });

  test("resolves live decisions by project, source type and ID, including plan races", () => {
    const snap = {
      ...snapshot, agentApprovals: undefined,
      plans: [{ id: "candidate", projectId: "a", arenaGroupId: "race", worktreeId: "beta", version: 1,
        title: "", prompt: "", providerId: "mock", baseCommit: "", summary: "", steps: [], risks: [],
        status: "reviewing", createdAt: time(1), updatedAt: time(1) }],
      workflowRuns: [{ id: "run", projectId: "b", worktreeId: "topic", workflowId: "workflow", workflowName: "",
        workflowKind: "json_dag", title: "", status: "paused", input: {}, nodes: [], createdAt: time(1), updatedAt: time(2) }],
      teamPipelines: [{ ...pipeline, projectId: "b", worktreeId: "trunk", status: "escalated_gate" }],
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
