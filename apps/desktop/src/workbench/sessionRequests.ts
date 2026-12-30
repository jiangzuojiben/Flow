import type { AgentSessionRecord, AppStateSnapshot, DecisionGateRecord } from "@flow/shared";
import type { ConversationNotice } from "../types/desktop";

export type SessionRequest = {
  target: ConversationNotice;
  status: "待回答" | "待审批" | "待决策";
  text: string;
  gate?: DecisionGateRecord;
};

function group<T>(items: T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const list = groups.get(id);
    if (list) list.push(item);
    else groups.set(id, [item]);
  }
  return groups;
}

type Source = Pick<AgentSessionRecord, "projectId" | "worktreeId" | "id">;

export function currentApproval(snap: AppStateSnapshot, sessionId: string, target?: ConversationNotice) {
  const selected = target && "sessionId" in target && target.sessionId === sessionId
    ? snap.agentApprovals?.find(a => a.sessionId === sessionId && a.id === target.id) : undefined;
  return selected ?? snap.agentApprovals?.find(a => a.sessionId === sessionId);
}

// The runtime lists live requests in arrival order. Keep that order in every
// list and in the chat, even when a second question has exactly the same text.
export function sessionRequests(snap: Partial<AppStateSnapshot>) {
  const approvals = group(snap.agentApprovals ?? [], a => a.sessionId);
  const key = (project: string, type: string, id: string) => JSON.stringify([project, type, id]);
  const gates = group((snap.decisionGates ?? []).filter(g => g.status === "needs_you"),
    g => key(g.projectId, g.sourceType, g.sourceId));
  return (item: Source, type: DecisionGateRecord["sourceType"] = "topic" in item ? "teamwork" : "session",
    arenaGroupId?: string) => {
    const { projectId, worktreeId, id } = item;
    const requests: SessionRequest[] = [];
    if (type === "session" && "surface" in item && item.surface === "chat") {
      for (const a of approvals.get(id) ?? []) {
        requests.push({
          target: { kind: a.questions ? "question" : "approval", id: a.id, sessionId: id, worktreeId },
          status: a.questions ? "待回答" : "待审批",
          text: a.questions?.[0]?.question || a.title || "等待处理",
        });
      }
    }
    const linked = gates.get(key(projectId, type, id)) ?? [];
    const shared = arenaGroupId && arenaGroupId !== id ? gates.get(key(projectId, type, arenaGroupId)) : undefined;
    for (const gate of shared ? [...linked, ...shared] : linked) {
      requests.push({ target: { kind: "gate", id: gate.id, worktreeId }, status: "待决策",
        text: [gate.title, gate.question].filter(Boolean).join(" · ") || "等待你的决策", gate });
    }
    return requests;
  };
}
