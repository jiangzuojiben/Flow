import type { AppStateSnapshot, DecisionGateRecord } from "@flow/shared";
import type { ConversationNotice } from "../types/desktop";

export const completionKinds = new Map<string, "session" | "room">([
  ["session.turn.completed", "session"], ["session.turn.failed", "session"],
  ["team.room.round.completed", "room"], ["team.room.converged", "room"], ["team.room.failed", "room"],
]);

function sourceWorktree(snap: AppStateSnapshot, gate: DecisionGateRecord) {
  const { sourceId, projectId } = gate;
  const matches = (s: { id: string; projectId: string }) => s.id === sourceId && s.projectId === projectId;
  switch (gate.sourceType) {
    case "workflow": return snap.workflowRuns.find(matches)?.worktreeId;
    case "session": return snap.agentSessions.find(matches)?.worktreeId;
    case "teamwork": return snap.teamRooms.find(matches)?.worktreeId ?? snap.teamPipelines.find(matches)?.worktreeId;
    case "plan": return snap.plans.find(p => matches(p) ||
      p.projectId === projectId && p.arenaGroupId === sourceId)?.worktreeId;
  }
}

export function isLiveNotice(snap: AppStateSnapshot, target: ConversationNotice) {
  const { id, worktreeId } = target;
  if (!snap.worktrees.some(w => w.id === worktreeId)) return false;
  switch (target.kind) {
    case "dispatch": return !!snap.dispatches?.some(r => r.id === id && r.worktreeId === worktreeId);
    case "room": return snap.teamRooms.some(r => r.id === id && r.worktreeId === worktreeId);
    case "session": return snap.agentSessions.some(s => s.id === id && s.worktreeId === worktreeId);
    case "gate": return snap.decisionGates.some(g => g.id === id && g.status === "needs_you" &&
      sourceWorktree(snap, g) === worktreeId);
    case "approval":
    case "question":
      return snap.agentSessions.some(s => s.id === target.sessionId && s.worktreeId === worktreeId && s.surface === "chat") &&
        !!snap.agentApprovals?.some(a => a.id === id && a.sessionId === target.sessionId && !!a.questions === (target.kind === "question"));
  }
}

// Completion events have a durable sequence. Live permission requests only
// change the snapshot, sometimes several times without advancing that sequence.
export function noticeCollector() {
  let lastSeq: number | undefined;
  let seen = new Set<string>();
  return (snap: AppStateSnapshot, prefs: {
    notifyCompletion: boolean; notifyInput: boolean; mutedUntil?: Record<string, number>;
  }, now = Date.now()) => {
    const notices: ConversationNotice[] = [];
    const latest = snap.recentEvents[0]?.seq ?? 0;
    if (lastSeq !== undefined && latest < lastSeq) return notices;
    if (lastSeq !== undefined && latest > lastSeq && prefs.notifyCompletion) {
      for (const event of [...snap.recentEvents].reverse()) {
        if (event.seq <= lastSeq) continue;
        // A reconnect can deliver events that occurred during a mute after it ended.
        const muted = (id: string) => {
          const until = prefs.mutedUntil?.[id];
          return typeof until === "number" && (now < until || Date.parse(event.createdAt) < until);
        };
        if (event.type === "dispatch.settled" || event.type === "dispatch.stop") {
          // Many attempts can settle in the same snapshot. Only notify for the
          // final revision and skip stale completions after a user retry.
          const run = snap.dispatches?.find(r => r.id === event.entityId);
          if (run && !muted(run.worktreeId) && run.revision === event.payload.revision && (run.state === "completed" || run.state === "failed"))
            notices.push({ kind: "dispatch", id: run.id, worktreeId: run.worktreeId, failed: run.state === "failed" });
          continue;
        }
        const kind = completionKinds.get(event.type);
        if (!kind || kind === "session" && event.payload.dispatchId) continue;
        const id = event.entityId;
        const list = kind === "room" ? snap.teamRooms : snap.agentSessions;
        const worktreeId = list.find(s => s.id === id)?.worktreeId;
        if (worktreeId && !muted(worktreeId)) notices.push({ kind, id, worktreeId, failed: event.type.endsWith(".failed") });
      }
    }
    // Seed on first load and consume muted events too. Keep active requests
    // plus a bounded replay window in memory, never in persisted preferences.
    const pending = new Set<string>();
    const fresh = (key: string) => {
      pending.add(key);
      return lastSeq !== undefined && prefs.notifyInput && !seen.has(key);
    };
    for (const { id, sessionId, questions } of snap.agentApprovals ?? []) {
      if (!fresh("agent:" + id)) continue;
      const worktreeId = snap.agentSessions.find(s => s.id === sessionId)?.worktreeId;
      if (worktreeId) notices.push({ kind: questions ? "question" : "approval", id, sessionId, worktreeId });
    }
    for (const gate of snap.decisionGates) {
      if (gate.status !== "needs_you" || !fresh("gate:" + gate.id)) continue;
      const worktreeId = sourceWorktree(snap, gate);
      if (worktreeId) notices.push({ kind: "gate", id: gate.id, worktreeId });
    }
    seen = new Set([...Array.from(seen).slice(-256), ...pending]);
    lastSeq = latest;
    return notices.filter(target => isLiveNotice(snap, target));
  };
}
