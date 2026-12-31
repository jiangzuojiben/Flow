import { describe, expect, it } from "vitest";
import type { AgentSessionRecord, AppStateSnapshot } from "@flow/shared";
import { filterSessions, sessionRows } from "./sessionRows";
import { emptyLayout, openTab, removeTab, type DraftTab } from "./tabs";

const chat = (id: string, partial: Partial<AgentSessionRecord> = {}): AgentSessionRecord => ({
  id, title: id, projectId: "p", worktreeId: "wt", surface: "chat", status: "idle", policy: "plan_readonly",
  createdAt: "2026-02-03", updatedAt: "2026-03-01", providerId: "mock", ...partial,
});
const snapshot = {
  projects: [{ id: "p", name: "同名" }, { id: "other", name: "同名" }],
  worktrees: [{ id: "wt", projectId: "p", path: "D:\\Work\\docs", name: "文档", branch: "dev" }],
  roleBots: [{ id: "qa", name: "QA Tester" }],
  agentSessions: [
    chat("writing", { status: "running" }), chat("ask", { status: "running" }), chat("paused", {
      queue: { paused: true, items: [{ id: "q", preview: "msg", imageCount: 0 }] },
    }), chat("failure", { status: "error", lastError: "failed" }),
    chat("linked", { surface: "cli", activeTerminalId: "live", providerSessionId: "native" }),
    chat("mismatched", { surface: "cli", activeTerminalId: "live" }),
    chat("new", { lastMessage: "继续分析" }), chat("other", { projectId: "other" }),
  ],
  teamRooms: [{ id: "group", projectId: "p", worktreeId: "wt", name: "讨论", topic: "topic", memberBotIds: ["qa"],
    status: "escalated_gate", currentRound: 1, maxRounds: 2 }],
  terminals: [{ id: "live", status: "running", linkedAgentSessionId: "linked", worktreeId: "wt" },
    { id: "ordinary", status: "running", worktreeId: "wt" }],
  agentApprovals: [{ id: "approval", sessionId: "ask", questions: [{}] }],
  decisionGates: [{ id: "gate", projectId: "p", sourceType: "teamwork", sourceId: "group", status: "needs_you" }],
} as unknown as AppStateSnapshot;
const draft: DraftTab = { id: "draft:1", providerId: "mock", kind: "draft", policy: "plan_readonly" };
const layouts = { wt: removeTab(openTab(openTab(emptyLayout(), { kind: "session", id: "new", pinned: true }), draft), draft.id) };
const rows = sessionRows(snapshot, layouts, ["new", "group"], { "draft:1": { text: "private" }, new: { text: "secret" } });
const ids = (items: typeof rows) => items.map(r => r.tab.id);

describe("session center", () => {
  it("uses the tab's current surface and Bot for automatic titles and keeps custom titles", () => {
    const snap = { ...snapshot, teamRooms: [], agentSessions: [
      chat("native", { title: "Flow Mock Chat", surface: "cli" }),
      chat("qa", { title: "Flow Mock CLI", botId: "qa" }),
      chat("custom", { title: "发版复查", botId: "qa" }),
    ] };
    const result = sessionRows(snap, {}, [], {});
    expect(Object.fromEntries(result.map(r => [r.tab.id, r.title]))).toEqual({
      native: "Flow Mock CLI", qa: "QA Tester", custom: "发版复查",
    });
  });

  it("puts decisions ahead of read state and separates waiting from active work", () => {
    const filtered = filterSessions(rows, "", "", "", "");
    expect(ids(rows.slice(0, 2)).sort()).toEqual(["ask", "group"]);
    expect(ids(filtered.attention).sort()).toEqual(["ask", "group"]);
    expect(ids(filtered.exception).sort()).toEqual(["failure", "mismatched", "paused"]);
    expect(ids(filtered.running)).toEqual(["writing"]);
    expect(ids(filtered.unread)).toEqual(["group", "new"]);
    expect(rows.find(r => r.tab.id === "ask")?.decision).toEqual({
      kind: "question", id: "approval", sessionId: "ask", worktreeId: "wt",
    });
    expect(rows.find(r => r.tab.id === "group")?.decision).toEqual({ kind: "gate", id: "gate", worktreeId: "wt" });
  });

  it("reports linked PTY liveness only under its owning session", () => {
    const terminals = filterSessions(rows, "", "", "", "cli");
    expect(ids(terminals.all).sort()).toEqual(["linked", "mismatched"]);
    expect(terminals.running).toHaveLength(0);
    expect(terminals.all.find(r => r.tab.id === "linked")?.status).toBe("终端在线");
    expect(terminals.attention).toHaveLength(0);
    expect(ids(terminals.exception)).toEqual(["mismatched"]);
    expect(terminals.exception[0].status).toBe("CLI 离线");
  });

  it("keeps missing and withdrawn gates out of requests, without hiding a concurrent queue issue", () => {
    const snap = { ...snapshot, teamRooms: [], agentSessions: [
      chat("stale", { status: "waiting_gate" }), chat("empty", { queue: { paused: true, items: [] } }),
      chat("ask", { queue: { paused: true, items: [{ id: "q", preview: "待发", imageCount: 0 }] } }),
      chat("done", { lastTurnCompletedAt: "2026-03-02" }),
    ], decisionGates: [{ ...snapshot.decisionGates[0], sourceType: "session" as const, sourceId: "stale", status: "canceled" as const }] };
    const result = filterSessions(sessionRows(snap, {}, ["ask", "done"], {}), "", "", "", "");
    expect(ids(result.attention)).toEqual(["ask"]);
    expect(ids(result.exception)).toEqual(["ask", "stale"]);
    expect(result.exception[0]).toMatchObject({ issue: "队列暂停", status: "待回答" });
    expect(result.exception[1]).toMatchObject({ status: "决策请求缺失", attention: false, requests: [] });
    expect(ids(result.unread)).toEqual(["ask", "done"]);
  });

  it("narrows by actual request type and keeps pending gates in arrival order, without changing the source", () => {
    const gate = { ...snapshot.decisionGates[0], sourceType: "session" as const, sourceId: "ask" };
    const snap = { ...snapshot, teamRooms: [], agentSessions: [chat("ask"), chat("named", { title: "待决策" })],
      decisionGates: [{ ...gate, id: "late", createdAt: "2026-03-02" }, { ...gate, id: "early", createdAt: "2026-03-01" }] };
    const current = sessionRows(snap, {}, [], {});
    const result = filterSessions(current, "", "p", "", "", "wt", "待决策");
    expect(ids(result.attention)).toEqual(["ask"]);
    expect(result.attention[0].requests.map(r => r.target.id)).toEqual(["early", "late"]);
    expect(result.attention[0].decision?.id).toBe("early");
    expect(current[0].requests.map(r => r.target.id)).toEqual(["approval", "early", "late"]);
    expect(snap.decisionGates.map(g => g.id)).toEqual(["late", "early"]);
  });

  it("preserves same-session requests, named work, privacy and the primary request order", () => {
    const session = chat("s-123456", { title: "Flow Mock Chat", status: "running", lastMessage: "token=private",
      providerSessionId: "native-sensitive" });
    const a = { id: "first", sessionId: session.id, title: "允许执行？", options: [], detail: "secret CLI arguments" };
    const b = { ...a, id: "second", questions: [{ header: "", question: "检查登录？", options: [], multiple: false }] };
    const snap = { ...snapshot, teamRooms: [], agentSessions: [session], agentApprovals: [a, b] };
    const [row] = sessionRows(snap, {}, [], {});
    expect(row.requests.map(r => r.target.id)).toEqual(["first", "second"]);
    const byType = (status: "待审批" | "待回答" | "待决策") => filterSessions([row], "", "", "", "", "", status).attention;
    expect(byType("待审批")[0].decision?.id).toBe("first");
    expect(byType("待回答")[0]).toMatchObject({ decision: { id: "second" }, status: "待回答", preview: "检查登录？" });
    expect(byType("待决策")).toEqual([]);
    expect(row).toMatchObject({ title: "#123456 · Flow Mock Chat", status: "待审批", preview: a.title, running: false });
    expect(row.title + row.preview + row.index).not.toMatch(/secret CLI arguments|token=private|native-sensitive/);
    expect(filterSessions([row], "123", "", "", "").all).toEqual([]);
    expect(filterSessions([row], "#123456", "", "", "").all).toEqual([row]);
    expect(filterSessions([row], "检查登录", "", "", "").all).toEqual([row]);
    expect(sessionRows({ ...snap, agentApprovals: [b], agentSessions: [{ ...session, title: "支付重试" }] }, {}, [], {})[0])
      .toMatchObject({ title: "支付重试", status: "待回答", preview: "检查登录？" });
  });

  it("prefers an explicitly linked task over local hints and ignores other tasks on the same checkout", () => {
    const task = { projectId: "p", sessionId: "ask", worktreeId: "wt", title: "检查支付" };
    const session = chat("ask", { title: "mock · 文档", lastMessage: "检查登录" });
    const snap = { ...snapshot, teamRooms: [], agentSessions: [session],
      teamTickets: [{ ...task, sessionId: "other" }, task] as AppStateSnapshot["teamTickets"] };
    expect(sessionRows(snap, {}, [], {})[0].title).toBe("检查支付");
    expect(sessionRows({ ...snap, teamTickets: [] }, {}, [], {})[0].title).toBe("检查登录 · #ask");
  });

  it("scopes a workspace by ID even when two branches have the same display name", () => {
    const snap = { ...snapshot, teamRooms: [], worktrees: [...snapshot.worktrees, { ...snapshot.worktrees[0], id: "two" }],
      agentSessions: [chat("one"), chat("other", { worktreeId: "two" })] };
    const result = sessionRows(snap, {}, [], {});
    expect(ids(filterSessions(result, "", "p", "mock", "", "two").all)).toEqual(["other"]);
    expect(ids(filterSessions(result, "", "p", "mock", "").all)).toEqual(["one", "other"]);
  });

  it("uses local parent IDs for forks regardless of title and ignores missing and cross-worktree links", () => {
    const from = (sessionId: string) => ({ sessionId, messageId: "m", inheritedMessageId: "copy" });
    const snap = { ...snapshot, teamRooms: [], worktrees: [...snapshot.worktrees, { ...snapshot.worktrees[0], id: "two" }],
      agentSessions: [chat("first", { title: "来源" }), chat("renamed", { forkedFrom: from("first") }),
        chat("nested", { forkedFrom: from("renamed") }), chat("orphan", { forkedFrom: from("deleted") }),
        chat("self", { forkedFrom: from("self") }), chat("other", { worktreeId: "two", forkedFrom: from("first") })] };
    const result = sessionRows(snap, {}, [], {});
    expect(result.find(r => r.tab.id === "first")?.forks).toBe(1);
    expect(result.find(r => r.tab.id === "renamed")).toMatchObject({ parentId: "first", forks: 1 });
    expect(ids(filterSessions(result, "来源", "", "", "").all)).toEqual(["first", "renamed"]);
    expect(ids(result.filter(r => r.parentId))).toEqual(["renamed", "nested"]);
  });

  it("does not match a short task number to an unrelated UUID or a temporary path", () => {
    const snap = { ...snapshot, teamRooms: [], worktrees: [{ ...snapshot.worktrees[0], path: "D:\\tmp-005\\docs" }],
      agentSessions: [chat("target", { title: "文档链接 005" }),
        chat("bb005-321fff", { title: "文档链接 235" }), chat("third", { title: "文档链接 440", providerSessionId: "native-005" })] };
    const result = sessionRows(snap, {}, [], {});
    const lookup = (query: string) => ids(filterSessions(result, query, "", "", "").all);
    expect(lookup("文档链接 ００５")).toEqual(["target"]);
    expect(lookup("文档链接 ID:005")).toEqual(["bb005-321fff", "third"]);
    expect(lookup("id:")).toEqual([]);
    expect(lookup("321FFF")).toEqual(["bb005-321fff"]);
    expect(lookup("third")).toEqual(["third"]);
    expect(lookup("D:/tmp-005")).toHaveLength(3);
  });

  it("combines normalized per-row searches with identity filters, including closed drafts but no draft text", () => {
    const filter = (query: string, project = "", provider = "") => filterSessions(rows, query, project, provider, "");
    expect(ids(filter("D:/work ＱＡ").all)).toEqual(["group"]);
    expect(ids(filter("继续 DEV", "p", "mock").all)).toEqual(["new"]);
    expect(filter("继续", "other").all).toHaveLength(0);
    expect(filter("继续 QA").all).toHaveLength(0);
    expect(filter("private").all).toHaveLength(0);
    expect(filter("secret").all).toHaveLength(0);
    expect(ids(filter("").hasDraft)).toEqual(["new", draft.id]);
    expect(filter("").closed.map(r => r.tab.id)).not.toContain("new");
    expect(rows.find(r => r.tab.id === "new")?.tab.pinned).toBe(true);
    expect(ids(filter("native").all)).toEqual(["linked"]);
    expect(ids(rows)).not.toContain("other");
  });
});
