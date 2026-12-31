import type { AgentProviderId, AgentSessionRecord, AppStateSnapshot, ProjectRecord, RoleBotRecord, TeamRoomRecord, WorktreeRecord } from "@flow/shared";
import type { ConversationNotice } from "../types/desktop";
import { matchesSessionPart, normalizeSessionText as normalize } from "./conversationSearch";
import { sessionRequests, type RequestStatus, type SessionRequest } from "./sessionRequests";
import { chatTitle, providerNames, worktreeName, type Layout, type Tab } from "./tabs";

export type SessionRow = {
  tab: Extract<Tab, { kind: "session" | "room" | "draft" }>;
  wt: WorktreeRecord;
  project: ProjectRecord;
  title: string;
  subtitle: string;
  parentId?: string;
  forks: number;
  preview: string;
  updatedAt?: string;
  providerId?: AgentProviderId;
  nativeId?: string;
  surface: "chat" | "cli" | "room";
  status: string;
  decision?: ConversationNotice;
  requests: SessionRequest[];
  attention: boolean;
  issue?: SessionIssue;
  running: boolean;
  unread: boolean;
  open: boolean;
  hasDraft: boolean;
  queue: number;
  index: string;
  identifiers: string[];
};

export type SessionIssue = "失败" | "队列暂停" | "CLI 离线" | "决策请求缺失";

// A status flag alone is never an actionable request. A CLI is online only
// while its own terminal on this checkout is still running.
export function sessionIssueLookup(snap: Partial<AppStateSnapshot>) {
  const terminals = new Map(snap.terminals?.map(t => [t.id, t]));
  return (session: AgentSessionRecord, hasRequest: boolean): SessionIssue | undefined => {
    if (session.status === "error") return "失败";
    if (session.queue?.paused && session.queue.items.length) return "队列暂停";
    if (session.surface === "cli") {
      const terminal = session.activeTerminalId && terminals.get(session.activeTerminalId);
      if (!terminal || terminal.worktreeId !== session.worktreeId || terminal.linkedAgentSessionId !== session.id ||
          terminal.status !== "running") return "CLI 离线";
    }
    if (session.status === "waiting_gate" && !hasRequest) return "决策请求缺失";
  };
}

// A display hint only. Never rename the tab or consult unsent text, queued
// prompts, tool arguments, native session IDs or an approval's detail.
export function requestTitle(snap: AppStateSnapshot, session: AgentSessionRecord, bot: RoleBotRecord | undefined) {
  const title = chatTitle(session, bot);
  const provider = providerNames[session.providerId];
  const defaultTitle = session.providerId + " · " + snap.worktrees.find(w => w.id === session.worktreeId)?.name;
  if (session.title && session.title !== provider + " Chat" && session.title !== provider + " CLI" &&
      session.title !== bot?.name && session.title !== defaultTitle) return title;
  const owner = (t: { sessionId?: string; projectId: string }) => t.sessionId === session.id && t.projectId === session.projectId;
  const task = snap.teamTickets?.find(owner) ?? snap.localTempTickets?.find(owner);
  if (task?.title) return task.title;
  // The tab naming preference only controls the stored title. Keep the local preview visible.
  const line = session.lastMessage?.trim().split(/\r?\n/, 1)[0];
  const preview = line && !/https?:|[\\/]|[=`@]|token|secret|password|api[-_ ]?key|\bsk-|\d{6}|密码|密钥|令牌|附件|^\[/i.test(line)
    ? line.slice(0, 48) : "";
  const id = "#" + session.id.slice(-6);
  return preview ? preview + " · " + id : id + " · " + title;
}

// Join by identity, including closed tabs. Never derive "working" from a PTY
// being alive, and never index the contents of an unsent draft.
export function sessionRows(snap: AppStateSnapshot, layouts: Record<string, Layout>, unread: string[],
  prompts: Record<string, unknown>) {
  const projects = new Map(snap.projects.map(p => [p.id, p]));
  const worktrees = new Map(snap.worktrees.map(w => [w.id, w]));
  const issueFor = sessionIssueLookup(snap);
  const pending = sessionRequests(snap);
  const bots = new Map(snap.roleBots.map(bot => [bot.id, bot]));
  const sessions = new Map(snap.agentSessions.map(s => [s.id, s]));
  const parents = new Map<string, AgentSessionRecord>();
  const forks = new Map<string, number>();
  for (const s of sessions.values()) {
    const parent = s.forkedFrom && sessions.get(s.forkedFrom.sessionId);
    if (!parent || parent.id === s.id || parent.worktreeId !== s.worktreeId || parent.projectId !== s.projectId) continue;
    parents.set(s.id, parent);
    forks.set(parent.id, 1 + (forks.get(parent.id) ?? 0));
  }
  const messages = new Set(unread);
  const rows: SessionRow[] = [];
  const open = new Map<string, Tab>();
  for (const [wtId, layout] of Object.entries(layouts)) {
    for (const group of layout.groups) {
      for (const tab of group.tabs) open.set(wtId + ":" + tab.id, tab);
    }
  }
  const add = (item: AgentSessionRecord | TeamRoomRecord | Extract<Tab, { kind: "draft" }>, wtId: string) => {
    const wt = worktrees.get(wtId);
    const project = wt && projects.get(wt.projectId);
    if (!wt || !project || "projectId" in item && item.projectId !== project.id) return;
    const id = item.id;
    const current = open.get(wtId + ":" + id);
    const draft = "kind" in item;
    const room = "topic" in item;
    const session = !draft && !room ? item : undefined;
    const surface = room ? "room" : session?.surface ?? "chat";
    const tab = draft ? item : room ? current?.kind === "room" ? current : { kind: "room" as const, id }
      : current?.kind === "session" ? current : { kind: "session" as const, id };
    const providerId = !room ? item.providerId : undefined;
    const bot = !room && item.botId ? bots.get(item.botId) : undefined;
    const provider = providerId && providerNames[providerId];
    const requests = draft ? [] : pending(item);
    const decision = requests[0]?.target;
    const title = room ? item.name : session && decision ? requestTitle(snap, session, bot) : chatTitle(item, bot);
    const parent = session && parents.get(id);
    const parentName = parent && chatTitle(parent, parent.botId ? bots.get(parent.botId) : undefined);
    const children = forks.get(id) ?? 0;
    const members = room ? item.memberBotIds.map(id => bots.get(id)?.name).filter(Boolean).join("、") : "";
    const subtitle = room ? item.memberBotIds.length + " 人 · " + item.currentRound + "/" + item.maxRounds + " 轮"
      : [parent && "分叉自 " + parentName, bot?.name !== title && bot?.name, provider, item.model].filter(Boolean).join(" · ");
    const recent = room ? item.deliverableSummary || item.topic : session?.lastError || session?.lastMessage || "";
    const preview = requests[0]?.text ?? recent;
    const running = !draft && !decision && item.status === "running" && surface !== "cli";
    const queue = session?.queue?.items.length ?? 0;
    const attention = requests.length > 0;
    const issue = session && issueFor(session, attention);
    const status = requests[0]?.status ?? issue ?? (running ? room ? "讨论中" : "运行中"
      : surface === "cli" ? "终端在线"
      : draft ? "草稿" : room && item.status === "converged" ? "已完成"
      : session?.lastMessageStatus === "aborted" ? "已停止" : queue ? "待发送" : "空闲");
    // Keep short issue numbers out of the display-only ID hint. Match the
    // complete hint or deliberate ID fragments through identifiers instead.
    const hint = "#" + id.slice(-6);
    const indexedTitle = decision && title.startsWith(hint + " · ") ? title.slice(hint.length + 3)
      : decision && title.endsWith(" · " + hint) ? title.slice(0, -hint.length - 3) : title;
    const index = normalize([indexedTitle, subtitle, children ? "分叉" : "",
      providerId, members, surface, room ? "群聊" : "", status, issue, decision ? "待回应" : recent,
      ...requests.map(r => r.status + " " + r.text), room ? item.topic : "", project.name, worktreeName(wt), wt.branch].join(" "));
    const identifiers = [normalize(id)];
    if (indexedTitle !== title) identifiers.push(normalize(hint));
    if (session?.providerSessionId) identifiers.push(normalize(session.providerSessionId));
    rows.push({ tab, wt, project, title, subtitle, preview, providerId, surface, status, decision, requests, running, attention, issue,
      parentId: parent?.id, forks: children, nativeId: session?.providerSessionId,
      unread: messages.has(id), open: !!current, hasDraft: !!prompts[id], queue, index, identifiers,
      updatedAt: draft ? undefined : item.updatedAt });
  };
  for (const session of snap.agentSessions) add(session, session.worktreeId);
  for (const room of snap.teamRooms) add(room, room.worktreeId);
  for (const [wtId, layout] of Object.entries(layouts)) {
    for (const tab of [...layout.groups.flatMap(g => g.tabs), ...layout.closed]) {
      if (tab.kind === "draft" && !tab.recoveryOnly && prompts[tab.id]) add(tab, wtId);
    }
  }
  return rows.sort((a, b) => Number(b.attention) - Number(a.attention) ||
    Number(!!b.issue) - Number(!!a.issue) || Number(b.unread) - Number(a.unread) ||
    Number(b.running) - Number(a.running) || Number(!!b.tab.pinned) - Number(!!a.tab.pinned) ||
    (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

export const sessionFilters = {
  all: "全部", attention: "待回应", exception: "异常", activity: "近期动态",
  running: "运行中", unread: "未读", hasDraft: "有草稿", closed: "未打开",
};
export type SessionFilter = keyof typeof sessionFilters;

export function filterSessions(rows: SessionRow[], query: string, project: string, provider: string, surface: string,
  wtId?: string, requestStatus?: RequestStatus) {
  const parts = normalize(query).trim().split(/\s+/).filter(Boolean);
  const filtered = rows.filter(row => (!project || row.project.id === project) && (!wtId || row.wt.id === wtId) &&
    (!provider || row.providerId === provider) && (!surface || row.surface === surface) &&
    parts.every(part => matchesSessionPart(part, row.index, row.identifiers, row.wt.path)));
  // Narrow only this bucket. Preserve arrival order and point the preview and
  // action at the same matching request, even when it was not the first one.
  const attention = filtered.filter(r => r.attention);
  return {
    all: filtered,
    attention: !requestStatus ? attention : attention.flatMap(row => {
      const requests = row.requests.filter(r => r.status === requestStatus);
      const first = requests[0];
      return first ? [{ ...row, requests, status: first.status, decision: first.target, preview: first.text }] : [];
    }),
    exception: filtered.filter(r => r.issue), running: filtered.filter(r => r.running),
    unread: filtered.filter(r => r.unread), hasDraft: filtered.filter(r => r.hasDraft), closed: filtered.filter(r => !r.open),
  };
}
