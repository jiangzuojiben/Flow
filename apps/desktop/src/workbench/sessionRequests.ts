import type { AgentSessionRecord, AppStateSnapshot, DecisionGateRecord } from "@flow/shared";
import type { ConversationNotice } from "../types/desktop";

export const requestLabels = { decision: "待决策", approval: "待审批", question: "待回答" } as const;
export type RequestFilter = keyof typeof requestLabels;
export type RequestStatus = typeof requestLabels[RequestFilter];
export const requestFilters = Object.entries(requestLabels) as [RequestFilter, RequestStatus][];

export function isRequestFilter(value: unknown): value is RequestFilter {
  return typeof value === "string" && Object.hasOwn(requestLabels, value);
}

export type SessionRequest = {
  target: ConversationNotice;
  order: number;
  status: RequestStatus;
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

// Use the runtime's arrival order for approvals/questions (which have no
// timestamps), then oldest gate first. Keep that order across conversations.
export function sessionRequests(snap: Partial<AppStateSnapshot>) {
  const live = snap.agentApprovals ?? [];
  const approvals = group(live.map((approval, order) => ({ approval, order })), r => r.approval.sessionId);
  const key = (project: string, type: string, id: string) => JSON.stringify([project, type, id]);
  const gates = group((snap.decisionGates ?? []).filter(g => g.status === "needs_you")
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map((gate, i) => ({ gate, order: live.length + i })),
    ({ gate }) => key(gate.projectId, gate.sourceType, gate.sourceId));
  return (item: Source, type: DecisionGateRecord["sourceType"] = "topic" in item ? "teamwork" : "session",
    arenaGroupId?: string) => {
    const { projectId, worktreeId, id } = item;
    const requests: SessionRequest[] = [];
    if (type === "session" && "surface" in item && item.surface === "chat") {
      for (const { approval: a, order } of approvals.get(id) ?? []) {
        requests.push({
          target: { kind: a.questions ? "question" : "approval", id: a.id, sessionId: id, worktreeId },
          order,
          status: a.questions ? requestLabels.question : requestLabels.approval,
          text: a.questions?.[0]?.question || a.title || "等待回应",
        });
      }
    }
    const linked = gates.get(key(projectId, type, id)) ?? [];
    const shared = arenaGroupId && arenaGroupId !== id ? gates.get(key(projectId, type, arenaGroupId)) : undefined;
    const decisions = shared ? [...linked, ...shared].sort((a, b) => a.order - b.order) : linked;
    for (const { gate, order } of decisions) {
      requests.push({ target: { kind: "gate", id: gate.id, worktreeId }, status: requestLabels.decision, order,
        text: [gate.title, gate.question].filter(Boolean).join(" · ") || "等待你的决策", gate });
    }
    return requests;
  };
}
