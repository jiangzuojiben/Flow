import { defaultWorkspaceStage, workspaceStages } from "@flow/shared";
import type {
  AgentSessionRecord, AppStateSnapshot, DecisionGateRecord, ProjectRecord, TeamRoomRecord, TerminalSessionRecord,
  WorkspaceStage, WorktreeRecord,
} from "@flow/shared";
import type { ConversationNotice } from "../types/desktop";

export const stageLabels: Record<WorkspaceStage, string> = {
  todo: "待办", "in-progress": "进行中", "in-review": "评审中", completed: "已完成",
};
export const stageGroups = workspaceStages.map(stage => ({ id: "stage:" + stage, label: stageLabels[stage], stage }));

export type WorkspaceView = {
  projectIds: string[];
  hideDefaultBranch: boolean;
  status: "all" | "unread" | "pending" | "running" | "followUp";
  groupBy: "project" | "status" | "stage" | "none";
  sortBy: "default" | "recent";
};

export const defaultWorkspaceView: WorkspaceView = {
  projectIds: [], hideDefaultBranch: false, status: "all", groupBy: "project", sortBy: "default",
};

export function readWorkspaceView(saved?: Partial<WorkspaceView>): WorkspaceView {
  return {
    projectIds: Array.isArray(saved?.projectIds) ? [...new Set(saved.projectIds.filter(id => typeof id === "string"))] : [],
    hideDefaultBranch: saved?.hideDefaultBranch === true,
    status: saved?.status === "unread" || saved?.status === "pending" || saved?.status === "running" ||
      saved?.status === "followUp" ? saved.status : "all",
    groupBy: saved?.groupBy === "status" || saved?.groupBy === "stage" || saved?.groupBy === "none" ? saved.groupBy : "project",
    sortBy: saved?.sortBy === "recent" ? "recent" : "default",
  };
}

export const statusGroups = [
  { id: "status:pending", label: "待审批" },
  { id: "status:unread", label: "未读" },
  { id: "status:other", label: "其他" },
];

export type RunningBreakdown = {
  sessions: number;
  rooms: number;
  pipelines: number;
  epics: number;
};

export type WorkspaceItem = {
  wt: WorktreeRecord;
  project: ProjectRecord;
  sessions: AgentSessionRecord[];
  rooms: TeamRoomRecord[];
  terminals: TerminalSessionRecord[];
  readonly running: boolean;
  runningCount: number;
  runningBreakdown: RunningBreakdown;
  failed: boolean;
  decision?: ConversationNotice;
  unread: boolean;
  pending: boolean;
  pinned: boolean;
  followUp: boolean;
  activity: number;
};

export function formatRunningSummary(count: number, breakdown: RunningBreakdown) {
  const parts = [
    breakdown.sessions && `${breakdown.sessions} 个会话`,
    breakdown.rooms && `${breakdown.rooms} 个群聊`,
    breakdown.pipelines && `${breakdown.pipelines} 条流水线`,
    breakdown.epics && `${breakdown.epics} 个母单连跑`,
  ].filter(Boolean);
  const head = `${count} 个 AI 任务运行中`;
  return parts.length ? `${head}（${parts.join(" · ")}）` : head;
}

export type WorkspaceGroup = {
  id: string;
  label: string;
  project?: ProjectRecord;
  expanded: boolean;
  rows: WorkspaceItem[];
};

type ListSnapshot = Pick<AppStateSnapshot, "projects" | "worktrees"> & Partial<AppStateSnapshot>;
type ListPrefs = { pinned: string[]; collapsed: string[]; workspaceView?: WorkspaceView;
  hiddenProjectIds?: string[]; followUp?: string[] };

function timestamp(value?: string) {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

// Join by the actual source of a decision. A project can have several unrelated worktrees.
function workspaceItems(snap: ListSnapshot, pinned: string[], unread: string[]) {
  const pins = new Set(pinned);
  const messages = new Set(unread);
  const approvals = new Map(snap.agentApprovals?.map(a => [a.sessionId, a]));
  const gates = new Map(snap.decisionGates?.filter(g => g.status === "needs_you")
    .map(g => [[g.projectId, g.sourceType, g.sourceId].join("/"), g.id]));
  const projects = new Map(snap.projects.map(project => [project.id, project]));
  const items = new Map<string, WorkspaceItem>();
  for (const wt of snap.worktrees) {
    const project = projects.get(wt.projectId);
    if (!project) continue;
    items.set(wt.id, {
      wt, project, sessions: [], rooms: [], terminals: [], pinned: pins.has(wt.id), unread: false, pending: false,
      runningCount: 0, followUp: false,
      runningBreakdown: { sessions: 0, rooms: 0, pipelines: 0, epics: 0 },
      failed: false,
      get running() { return this.runningCount > 0; },
      activity: timestamp(wt.updatedAt) || timestamp(wt.createdAt),
    });
  }
  function addActivity(type: DecisionGateRecord["sourceType"],
    source: { id: string; projectId: string; worktreeId: string; updatedAt: string }, arenaGroupId?: string) {
    const row = items.get(source.worktreeId);
    if (!row || source.projectId !== row.project.id) return;
    row.activity = Math.max(row.activity, timestamp(source.updatedAt));
    const gate = (id: string) => gates.get([row.project.id, type, id].join("/"));
    const id = gate(source.id) ?? (arenaGroupId && gate(arenaGroupId));
    if (id) {
      row.pending = true;
      row.decision ??= { kind: "gate", id, worktreeId: row.wt.id };
    }
    return row;
  }
  for (const session of snap.agentSessions ?? []) {
    const row = addActivity("session", session);
    if (!row) continue;
    row.sessions.push(session);
    row.unread ||= messages.has(session.id);
    const approval = approvals.get(session.id);
    if (approval) {
      row.pending = true;
      row.decision = { kind: approval.questions ? "question" : "approval", id: approval.id,
        sessionId: session.id, worktreeId: row.wt.id };
    } else if (session.status === "running") {
      row.runningCount++;
      row.runningBreakdown.sessions++;
    } else if (session.status === "error") {
      row.failed = true;
    }
  }
  for (const room of snap.teamRooms ?? []) {
    const row = addActivity("teamwork", room);
    if (!row) continue;
    row.rooms.push(room);
    if (room.status === "running") {
      row.runningCount++;
      row.runningBreakdown.rooms++;
    }
    row.unread ||= messages.has(room.id);
  }
  for (const pipeline of snap.teamPipelines ?? []) {
    const row = addActivity("teamwork", pipeline);
    if (row && pipeline.status === "running") {
      row.runningCount++;
      row.runningBreakdown.pipelines++;
    }
  }
  for (const run of snap.epicAutoRuns ?? []) {
    const row = run.worktreeId && items.get(run.worktreeId);
    if (!row || run.projectId !== row.project.id) continue;
    row.activity = Math.max(row.activity, timestamp(run.updatedAt));
    if (run.status === "failed") row.failed = true;
    if (run.status !== "running") continue;
    // While the runner waits for a turn, the session already accounts for its activity or approval.
    const active = run.activeSessionId && row.sessions.find(s => s.id === run.activeSessionId);
    if (active && (active.status === "running" || active.status === "waiting_gate" || approvals.has(active.id))) continue;
    row.runningCount++;
    row.runningBreakdown.epics++;
  }
  for (const plan of snap.plans ?? []) addActivity("plan", plan, plan.arenaGroupId);
  for (const run of snap.workflowRuns ?? []) addActivity("workflow", run);
  for (const terminal of snap.terminals ?? []) {
    const row = items.get(terminal.worktreeId);
    if (!row) continue;
    row.activity = Math.max(row.activity, timestamp(terminal.createdAt));
    if (!terminal.linkedAgentSessionId) row.terminals.push(terminal);
  }
  return items;
}

/** One projection for the sidebar and keyboard navigation. Never reorder the runtime snapshot. */
export function workspaceGroups(snap: ListSnapshot, prefs: ListPrefs, unread: string[] = []): WorkspaceGroup[] {
  const view = prefs.workspaceView ?? defaultWorkspaceView;
  const projectIds = new Set(view.projectIds);
  const hidden = new Set(prefs.hiddenProjectIds);
  const followUp = new Set(prefs.followUp);
  const restrictProjects = snap.projects.some(p => !hidden.has(p.id) && projectIds.has(p.id));
  const collapsed = new Set(prefs.collapsed);
  const groups = new Map<string, WorkspaceGroup>();
  function group(id: string, label: string, project?: ProjectRecord) {
    groups.set(id, { id, label, project, rows: [], expanded: !collapsed.has("projects") && !collapsed.has(id) });
  }
  if (view.groupBy === "project") {
    for (const project of snap.projects) group(project.id, project.name, project);
  } else if (view.groupBy === "status" || view.groupBy === "stage") {
    for (const status of view.groupBy === "stage" ? stageGroups : statusGroups) group(status.id, status.label);
  } else group("projects", "工作区");

  for (const row of workspaceItems(snap, prefs.pinned, unread).values()) {
    const { wt, project } = row;
    if (hidden.has(project.id)) continue;
    row.followUp = followUp.has(wt.id);
    if (restrictProjects && !projectIds.has(project.id)) continue;
    if (view.hideDefaultBranch && project.isGitRepo && project.defaultBranch && wt.branch === project.defaultBranch) continue;
    if (view.status !== "all" && !row[view.status]) continue;
    const id = view.groupBy === "project" ? project.id : view.groupBy === "none" ? "projects" :
      view.groupBy === "stage" ? "stage:" + (wt.stage ?? defaultWorkspaceStage) :
      row.pending ? "status:pending" : row.unread ? "status:unread" : "status:other";
    groups.get(id)!.rows.push(row);
  }
  const result = [...groups.values()].filter(g => g.rows.length);
  const recent = view.sortBy === "recent";
  for (const g of result) {
    g.rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || (recent ? b.activity - a.activity : 0));
  }
  if (recent && view.groupBy === "project") {
    const latest = new Map(result.map(g => [g, g.rows.reduce((max, row) => Math.max(max, row.activity), 0)]));
    result.sort((a, b) => latest.get(b)! - latest.get(a)!);
  }
  return result;
}

export function workspaceShortcuts(snap: ListSnapshot, prefs: ListPrefs, unread: string[] = []) {
  return workspaceGroups(snap, prefs, unread).flatMap(group => group.expanded ? group.rows.map(row => row.wt) : []);
}

export function revealWorkspace(snap: ListSnapshot, prefs: ListPrefs, unread: string[], wtId: string | null, clear = false) {
  let workspaceView = prefs.workspaceView ?? defaultWorkspaceView;
  const findGroup = () => workspaceGroups(snap, { ...prefs, workspaceView }, unread)
    .find(group => group.rows.some(row => row.wt.id === wtId));
  let group = clear ? undefined : findGroup();
  if (!group) {
    workspaceView = { ...workspaceView, projectIds: [], hideDefaultBranch: false, status: "all" };
    group = findGroup();
  }
  return { leftOpen: true, workspaceView, collapsed: prefs.collapsed.filter(id => id !== "projects" && id !== group?.id) };
}
