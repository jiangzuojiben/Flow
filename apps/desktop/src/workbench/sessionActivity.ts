import type { AppStateSnapshot } from "@flow/shared";
import { completionKinds } from "./notificationEvents";
import { requestKey } from "./pendingDrafts";
import type { SessionRow } from "./sessionRows";

export type ReplyState = "正在核对" | "已处理" | "已失效" | "结果未核实";
type Update = { label: "失败" | "已完成" | "待回应" | "已撤回" | "已处理或撤回" | ReplyState; time: number };
type History = {
  result?: Update;
  request?: Update;
  pending?: string[];
  checking?: string;
};
export type SessionActivity = { seq: number; items: Map<string, History> };

// Only retain the last result and request per live conversation. In particular,
// no titles, request payloads or actionable targets survive a snapshot change.
const key = (kind: string, project: string, tree: string, id: string) => JSON.stringify([kind, project, tree, id]);
const timeOf = (date?: string) => date && Date.parse(date) || 0;

export function collectSessionActivity(previous: SessionActivity | undefined, snap: AppStateSnapshot,
  now = Date.now(), replies: ReadonlyMap<string, ReplyState> = new Map()): SessionActivity {
  const seq = snap.recentEvents[0]?.seq ?? 0;
  if (previous && seq < previous.seq) return previous;
  const items = new Map<string, History>();
  const sources = new Map<string, { id: string; projectId: string }>();
  const requests = new Map<string, { ids: string[]; time: number }>();
  const pendingRequest = (id: string, token: string, time: number) => {
    const pending = requests.get(id);
    if (pending) {
      pending.ids.push(token);
      pending.time = Math.max(pending.time, time);
    } else requests.set(id, { ids: [token], time });
  };
  for (const source of [...snap.agentSessions, ...snap.teamRooms]) {
    const room = "topic" in source;
    const kind = room ? "room" : "session";
    const id = key(kind, source.projectId, source.worktreeId, source.id);
    sources.set(kind + ":" + source.id, { id, projectId: source.projectId });
    const history = { ...previous?.items.get(id) };
    if (!room && source.status === "error") {
      if (history.result?.label !== "失败") history.result = { label: "失败", time: timeOf(source.updatedAt) };
    } else {
      const completed = room ? source.status === "converged" && source.updatedAt : source.lastTurnCompletedAt;
      if (completed && timeOf(completed) > (history.result?.time ?? 0)) {
        history.result = { label: "已完成", time: timeOf(completed) };
      }
    }
    items.set(id, history);
  }
  // Snapshots list events newest first. Do not re-apply old results when
  // a permission change arrives with the same sequence number.
  for (const event of [...snap.recentEvents].reverse()) {
    if (previous && event.seq <= previous.seq) continue;
    const kind = completionKinds.get(event.type);
    const source = kind && sources.get(kind + ":" + event.entityId);
    const history = source && items.get(source.id);
    if (!history) continue;
    const time = timeOf(event.createdAt) || now;
    if (time >= (history.result?.time ?? 0)) {
      history.result = { label: event.type.endsWith(".failed") ? "失败" : "已完成", time };
    }
  }
  // A dispatch can outlive the recent event window. Use the attempt's own
  // session (which may be on a child checkout), never the parent checkout.
  for (const run of snap.dispatches ?? []) {
    for (const task of run.tasks) {
      if (!task.sessionId || task.state !== "succeeded" && task.state !== "failed") continue;
      const source = sources.get("session:" + task.sessionId);
      if (!source || source.projectId !== run.projectId) continue;
      const history = items.get(source.id)!;
      history.result ??= { label: task.state === "failed" ? "失败" : "已完成", time: timeOf(run.updatedAt) };
    }
  }
  for (const gate of snap.decisionGates) {
    const kind = gate.sourceType === "session" ? "session" : gate.sourceType === "teamwork" ? "room" : undefined;
    const source = kind && sources.get(kind + ":" + gate.sourceId);
    if (!source || source.projectId !== gate.projectId) continue;
    const { id } = source;
    const history = items.get(id)!;
    const token = "gate:" + gate.id;
    if (gate.status === "needs_you") {
      pendingRequest(id, token, timeOf(gate.createdAt));
    } else {
      const time = timeOf(gate.resolution?.resolvedAt) || (history.pending?.includes(token) ? now : timeOf(gate.createdAt));
      if (time >= (history.request?.time ?? 0)) {
        history.request = { label: gate.status === "canceled" ? "已撤回" : "已处理", time };
      }
    }
  }
  for (const approval of snap.agentApprovals ?? []) {
    const source = sources.get("session:" + approval.sessionId);
    if (source) pendingRequest(source.id, requestKey(approval), now);
  }
  for (const [id, history] of items) {
    const pending = requests.get(id);
    if (pending && (pending.ids.length !== history.pending?.length ||
        pending.ids.some((token, i) => token !== history.pending?.[i]) || history.request?.label !== "待回应")) {
      history.request = { label: "待回应", time: pending.time || now };
      history.checking = undefined;
    } else if (!pending && history.pending && history.request?.label === "待回应") {
      // A socket update can precede the reply to our own HTTP command.
      const local = history.pending.find(token => replies.has(token));
      const label = local && replies.get(local);
      const finished = history.result !== previous?.items.get(id)?.result ? history.result : undefined;
      history.request = { label: label || "已处理或撤回", time: finished?.time ?? now };
      history.checking = label === "正在核对" ? local : undefined;
    } else if (history.checking && history.request?.label === "正在核对") {
      const label = replies.get(history.checking) ?? "结果未核实";
      history.request = { ...history.request, label };
      if (label !== "正在核对") history.checking = undefined;
    }
    history.pending = pending?.ids;
    if (!history.result && !history.request) items.delete(id);
  }
  return { seq, items };
}

export function activityRows(rows: SessionRow[], activity?: SessionActivity) {
  const result: SessionRow[] = [];
  for (const row of rows) {
    const { tab, project, wt, decision } = row;
    const history = activity?.items.get(key(tab.kind, project.id, wt.id, tab.id));
    const outcome = history?.result;
    const request = history?.pending && !decision ? undefined : history?.request;
    if (!outcome && !request && !decision) continue;
    const latest = Math.max(request?.time ?? 0, outcome?.time ?? 0);
    const status = decision ? row.status : outcome && outcome.time >= (request?.time ?? 0)
      ? outcome.label : request?.label ?? row.status;
    const labels = [request?.label, outcome?.label].filter(label => label && label !== status && label !== "待回应");
    result.push({ ...row, status, running: false,
      preview: [...labels, row.preview].filter(Boolean).join(" · "),
      updatedAt: latest ? new Date(latest).toISOString() : row.updatedAt });
  }
  return result.sort((a, b) => timeOf(b.updatedAt) - timeOf(a.updatedAt) || a.tab.id.localeCompare(b.tab.id));
}
