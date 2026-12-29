import { describe, expect, test } from "vitest";
import type { AppStateSnapshot, DecisionGateRecord } from "@flow/shared";
import { isLiveNotice, noticeCollector } from "./notificationEvents";

const all = { notifyCompletion: true, notifyInput: true };
const event = (seq: number, type = "session.turn.completed", entityId = "chat") =>
  ({ seq, type, entityId, id: String(seq), payload: {}, createdAt: "" });
const approval = { id: "first", sessionId: "chat", title: "private", detail: "private", options: [] };
const question = { ...approval, id: "second", questions: [{ header: "", question: "private", multiple: false, options: [] }] };
const source = { worktreeId: "original", projectId: "project" };
const gate = (sourceType: DecisionGateRecord["sourceType"], sourceId: string): DecisionGateRecord => ({
  sourceType, sourceId, id: sourceId, projectId: "project", status: "needs_you",
  title: "private", question: "private", createdAt: "", options: [],
});
function snapshot() {
  return {
    worktrees: [{ id: "other" }, { id: "original" }],
    agentSessions: [{ ...source, id: "chat", surface: "chat" }],
    teamRooms: [{ ...source, id: "room" }], teamPipelines: [{ ...source, id: "pipe" }],
    workflowRuns: [{ ...source, id: "run" }], plans: [{ ...source, id: "plan", arenaGroupId: "race" }],
    decisionGates: [], recentEvents: [event(1)],
  } as unknown as AppStateSnapshot;
}

describe("desktop notifications", () => {
  test("a worktree mute consumes ordinary alerts, including delayed events, without silencing input", () => {
    const collect = noticeCollector();
    const snap = snapshot();
    snap.teamRooms[0].worktreeId = "other";
    const muted = { ...all, mutedUntil: { original: 5000 } };
    collect(snap, muted, 1000);
    snap.dispatches = [{ ...source, id: "run", title: "", updatedAt: "", revision: 1, state: "failed", tasks: [] }];
    snap.recentEvents.unshift({ ...event(4, "dispatch.settled", "run"), payload: { revision: 1 } },
      event(3, "team.room.converged", "room"), event(2));
    snap.agentApprovals = [approval, question];
    snap.decisionGates = [gate("session", "chat")];
    expect(collect(snap, muted, 2000).map(n => n.kind)).toEqual(["room", "approval", "question", "gate"]);
    expect(collect(snap, muted, 5000)).toEqual([]);
    snap.recentEvents.unshift({ ...event(6), createdAt: new Date(5000).toISOString() },
      { ...event(5), createdAt: new Date(4999).toISOString() });
    expect(collect(snap, muted, 6000)).toEqual([{ kind: "session", id: "chat", worktreeId: "original", failed: false }]);
    expect(collect(snap, all, 7000)).toEqual([]);
  });

  test("reports only the current batch result, without hiding questions or subsequent chat replies", () => {
    const collect = noticeCollector();
    const snap = snapshot();
    collect(snap, all);
    const run = { ...source, id: "dispatch", title: "private", updatedAt: "", revision: 3, state: "running" as const, tasks: [] };
    const settled = (seq: number, revision: number) =>
      ({ ...event(seq, "dispatch.settled", run.id), payload: { revision } });
    snap.dispatches = [run];
    snap.agentApprovals = [question];
    snap.recentEvents.unshift(settled(3, 3), { ...event(2), payload: { dispatchId: run.id } });
    expect(collect(snap, all).map(t => t.kind)).toEqual(["question"]);
    snap.dispatches = [{ ...run, state: "failed", revision: 5 }];
    snap.recentEvents.unshift(settled(5, 5), { ...event(4, "session.turn.failed"), payload: { dispatchId: run.id } });
    const target = { kind: "dispatch" as const, id: run.id, worktreeId: "original", failed: true };
    expect(collect(snap, all)).toEqual([target]);
    expect(collect(snap, all)).toEqual([]);
    snap.dispatches = [{ ...run, state: "completed", revision: 9 }];
    snap.recentEvents.unshift(event(9), settled(8, 9), settled(7, 7), settled(6, 6));
    expect(collect(snap, all)).toEqual([
      { ...target, failed: false }, { kind: "session", id: "chat", worktreeId: "original", failed: false },
    ]);
    expect(isLiveNotice(snap, { ...target, worktreeId: "other" })).toBe(false);
    snap.dispatches = [];
    expect(isLiveNotice(snap, target)).toBe(false);
  });

  test("one targeted or manually limited discussion round is a single unread event", () => {
    const collect = noticeCollector();
    const snap = snapshot();
    collect(snap, all);
    snap.recentEvents.unshift(event(2, "team.room.round.completed", "room"));
    expect(collect(snap, all)).toEqual([{ kind: "room", worktreeId: "original", id: "room", failed: false }]);
    expect(collect(snap, all)).toEqual([]);
  });

  test("seeds history silently, consumes muted events and does not rewind on stale reconnects", () => {
    const collect = noticeCollector();
    const snap = snapshot();
    snap.agentApprovals = [approval];
    snap.decisionGates = [gate("workflow", "run")];
    expect(collect(snap, all)).toEqual([]);
    const newer = { ...snap, recentEvents: [event(2), event(1)] };
    expect(collect(newer, { ...all, notifyCompletion: false })).toEqual([]);
    expect(collect(newer, all)).toEqual([]);
    expect(collect(snap, all)).toEqual([]);
    expect(collect(newer, all)).toEqual([]);
    newer.recentEvents.unshift(event(3, "team.room.failed", "room"));
    expect(collect(newer, all)).toEqual([{ kind: "room", worktreeId: "original", id: "room", failed: true }]);
    expect(collect(newer, all)).toEqual([]);
  });

  test("separates subscription types and preserves distinct same-session requests with no new event", () => {
    const collect = noticeCollector();
    const snap = snapshot();
    collect(snap, all);
    snap.agentApprovals = [approval];
    expect(collect(snap, { ...all, notifyInput: false })).toEqual([]);
    snap.agentApprovals.push(question);
    const [target] = collect(snap, { ...all, notifyCompletion: false });
    expect(target).toEqual({ kind: "question", id: "second", sessionId: "chat", worktreeId: "original" });
    expect(collect(snap, all)).toEqual([]);
    expect(isLiveNotice(snap, target)).toBe(true);
    expect(isLiveNotice(snap, { ...target, worktreeId: "other" })).toBe(false);
    snap.agentApprovals = [approval];
    expect(isLiveNotice(snap, target)).toBe(false);
    expect(collect(snap, all)).toEqual([]);
    snap.agentApprovals.push(question);
    expect(collect(snap, all)).toEqual([]);
  });

  test("uses the exact event source, skips aborts and rejects missing or moved conversations", () => {
    const collect = noticeCollector();
    const snap = snapshot();
    collect(snap, all);
    snap.recentEvents = [
      event(7, "session.turn.aborted"), event(6, "session.turn.completed", "removed"),
      event(5, "team.room.converged", "room"), event(4, "session.turn.failed"), event(3), event(2, "session.created"),
    ];
    const items = collect(snap, all);
    expect(items).toEqual([
      { kind: "session", id: "chat", worktreeId: "original", failed: false },
      { kind: "session", id: "chat", worktreeId: "original", failed: true },
      { kind: "room", id: "room", worktreeId: "original", failed: false },
    ]);
    snap.agentSessions[0].worktreeId = "other";
    expect(isLiveNotice(snap, items[0])).toBe(false);
    snap.worktrees.pop();
    expect(isLiveNotice(snap, items[2])).toBe(false);
  });

  test("routes live gates to their source worktree and rejects withdrawn or cross-project requests", () => {
    const collect = noticeCollector();
    const snap = snapshot();
    collect(snap, all);
    snap.decisionGates = [gate("workflow", "run"), gate("plan", "race"), gate("teamwork", "pipe"),
      gate("teamwork", "room"), gate("session", "chat"), { ...gate("plan", "plan"), projectId: "unrelated" }];
    const targets = collect(snap, all);
    expect(targets).toEqual(["run", "race", "pipe", "room", "chat"].map(id =>
      ({ kind: "gate", id, worktreeId: "original" })));
    snap.decisionGates[0].status = "canceled";
    snap.decisionGates[1].status = "resolved";
    expect(isLiveNotice(snap, targets[0])).toBe(false);
    expect(isLiveNotice(snap, targets[1])).toBe(false);
    expect(collect(snap, all)).toEqual([]);
  });
});
