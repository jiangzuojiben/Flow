import type {
  AgentCliHealth, AgentProviderId, AgentSessionRecord, AppStateSnapshot,
  AgentPermission, AgentSettings, RoleBotRecord, WorktreeRecord,
} from "@flow/shared";

import { agentNames, agentPermissions, agentPolicy, chooseAgent, isBotVisibleInProject, permissionLabels } from "@flow/shared";
import { insertPane, normalizePanes, type PaneSplit } from "./paneLayout";
import { pinnedFirst, tabAppearance, type TabAppearance } from "./tabAppearance";
export const providerNames = agentNames;
export const effortNames: Record<string, string> = {
  none: "无",
  minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最高", ultra: "极高", persistent: "持续",
};

export type ChatConfig = {
  providerId: AgentProviderId;
  policy: AgentPermission;
  model?: string;
  effort?: string;
  fast?: boolean;
  botId?: string;
};

export type DraftTab = ChatConfig & {
  id: string; kind: "draft"; title?: string; placeholder?: boolean; confirmFullAccess?: boolean; recoveryOnly?: boolean;
};
export type FileSelection = { column: number; length: number; search?: true };
export type Tab = TabAppearance & (DraftTab
  | { id: string; kind: "browser" }
  | { id: string; kind: "room" }
  | { id: string; kind: "session" }
  | { id: string; kind: "terminal"; title?: string; detached?: boolean }
  | { id: string; kind: "diff"; path: string }
  | { id: string; kind: "file"; path: string; line?: number; selection?: FileSelection });
export type Direction = "right" | "down";
export type Group = { paneId?: string; tabs: Tab[]; active: string; previous?: string; recent?: string[] };
export type Layout = {
  groups: Group[];
  tree?: PaneSplit;
  focused: number;
  expanded?: boolean;
  floating?: { id: string; visible: boolean };
  direction: Direction;
  ratio: number;
  closed: Tab[];
};

export function draft(agents: AgentCliHealth[], settings: AgentSettings, bot?: RoleBotRecord, chosen?: AgentProviderId,
  id = "draft:" + crypto.randomUUID()): DraftTab {
  const providerId = bot?.providerId ?? chosen ?? chooseAgent(agents, settings.preferred, "chat")?.providerId ?? "codex";
  const profile = settings.profiles[providerId];
  const agent = agents.find(a => a.providerId === providerId);
  return {
    kind: "draft", id, providerId,
    policy: bot?.policy ?? agentPolicy(settings, providerId, "chat"),
    model: bot?.model ?? profile?.model, effort: bot?.effort ?? profile?.effort,
    ...(providerId === "codex" && agent?.defaultFast ? { fast: true } : {}),
    botId: bot?.id,
  };
}

export function worktreeName(wt: WorktreeRecord) {
  if (!wt.isMainCheckout || !wt.name.endsWith(" (main)")) return wt.name;
  // The synthetic "folder" branch is identical for all non-Git projects.
  return wt.baseCommit === "NONE" ? wt.name.slice(0, -" (main)".length) : wt.branch;
}

export { workspaceShortcuts } from "./workspaceList";

export function tabName(tab: Tab, snap: AppStateSnapshot) {
  if (tab.kind === "browser") return "浏览器";
  if (tab.kind === "diff") return "变更 · " + tab.path.split("/").pop();
  if (tab.kind === "room") return snap.teamRooms.find(room => room.id === tab.id)?.name || "群聊";
  if (tab.kind === "file") return tab.path.split("/").pop()!;
  if (tab.kind === "terminal") {
    return tab.title || snap.terminals.find(t => t.id === tab.id)?.title || "终端";
  }
  const chat = tab.kind === "draft" ? tab : snap.agentSessions.find(s => s.id === tab.id);
  if (!chat) return "聊天";
  return chatTitle(chat, snap.roleBots.find(b => b.id === chat.botId));
}

export function chatTitle(chat: DraftTab | AgentSessionRecord, bot?: RoleBotRecord) {
  const cli = "surface" in chat && chat.surface === "cli";
  const provider = providerNames[chat.providerId];
  if (chat.title && chat.title !== provider + " CLI" && chat.title !== provider + " Chat") return chat.title;
  return bot?.name || provider + (cli ? " CLI" : " Chat");
}

export function getChat(tab: Tab, snap: AppStateSnapshot): DraftTab | AgentSessionRecord | undefined {
  if (tab.kind === "draft") return tab.recoveryOnly ? undefined : tab;
  return tab.kind === "session" ? snap.agentSessions.find(s => s.id === tab.id) : undefined;
}

export function surfaceAction(chat: DraftTab | AgentSessionRecord, agent?: AgentCliHealth, state: {
  sending?: boolean; reading?: boolean; approval?: boolean; pendingReceipt?: boolean;
} = {}) {
  const fromCli = "surface" in chat && chat.surface === "cli";
  const target = fromCli ? "chat" : "cli";
  const compatible = agentPermissions(chat.providerId, target).includes(chat.policy);
  const session = "surface" in chat ? chat : undefined;
  const native = !!session?.providerSessionId;
  const noResume = !fromCli && native && !agent?.supportsSessionResume;
  const missingId = !fromCli && !native && !!(session?.lastMessage || session?.lastMessageStatus || session?.lastTurnCompletedAt);
  const reason = !compatible ? `目标模式不支持“${permissionLabels[chat.policy]}”。` :
    noResume ? "该智能体不支持从聊天续接终端。" : missingId ? "聊天已有记录，但没有可续接的原生会话 ID。" : "";
  const separate = !!reason;
  const blocked = state.sending ? "正在发送，请稍后切换。" : state.reading ? "请等待附件读取完成。" :
    state.approval ? "请先处理智能体的提问或审批。" :
    fromCli ? "" : state.pendingReceipt && !separate ? "有未确认的发送，请先在聊天中核对草稿和待发队列。" :
    session?.status === "running" || session?.turn ? "请等本轮完成或停止后再切换。" :
    session?.status === "waiting_gate" ? "请先处理当前会话的待决事项。" :
    session?.queue?.items.length && !session.queue.paused ? "队列正在发送，请先暂停队列或等待发送完成。" : "";
  const detail = separate ? reason + "将保留当前标签页，另开独立会话。" : fromCli ?
    native ? "同步本地记录，结束关联的 CLI 并返回同一聊天。" : "先查找可续接的记录。无法确认时保留终端并打开新聊天。" :
    (native ? "使用原生会话 ID 续接当前对话。" : "在当前标签页启动 CLI。") +
    (chat.botId ? "Bot 角色设置仅用于聊天。" : "");
  return {
    target, separate, compatible, reason, blocked, detail,
    label: fromCli ? separate ? "新建聊天" : "返回聊天" : separate ? "新建 CLI 标签页" : "切换至 CLI",
  } as const;
}

export function activeTab(group: Group) {
  return group.tabs.find(tab => tab.id === group.active) ?? group.tabs[0];
}

// Older saved groups only know their previous tab. Keep actual visits separate
// from unvisited tabs, which follow the strip order at the end of the switcher.
function visited(group: Group, id = group.active) {
  const open = new Set(group.tabs.map(tab => tab.id));
  const recent = Array.isArray(group.recent) ? group.recent : [];
  return [id, group.active, ...recent, group.previous]
    .filter((key): key is string => typeof key === "string" && open.delete(key));
}

export function recentTabs(group: Group) {
  const tabs = new Map(group.tabs.map(tab => [tab.id, tab]));
  const ordered = visited(group).map(id => {
    const tab = tabs.get(id)!;
    tabs.delete(id);
    return tab;
  });
  return [...ordered, ...tabs.values()];
}

function activate(group: Group, id = group.active): Group {
  const recent = visited(group, id);
  if (!recent.length) recent.push(group.tabs.at(-1)!.id);
  return { ...group, tabs: pinnedFirst(group.tabs), active: recent[0], previous: recent[1], recent };
}

function makeGroup(tab: Tab): Group {
  return { paneId: crypto.randomUUID(), tabs: [tab], active: tab.id, recent: [tab.id] };
}

export function emptyLayout(): Layout {
  return { groups: [], focused: 0, expanded: false, direction: "right", ratio: 0.5, closed: [] };
}

function normalize(layout: Layout): Layout {
  const groups = layout.groups.map(g => g.tabs.length ? activate(g) : g);
  return normalizePanes({ ...layout, groups });
}

/** Recover geometry independently of tab data. A saved shell may have outlived
 * its runtime. Keep its slot until a live snapshot can match the original id. */
export function restoreLayout(layout: Layout): Layout {
  const seen = new Set<string>();
  function valid(tab: Tab) {
    if (!tab || !tab.id || typeof tab.id !== "string" || seen.has(tab.id)) return false;
    switch (tab.kind) {
      case "draft":
        if (typeof tab.providerId !== "string" || !Object.hasOwn(agentNames, tab.providerId) ||
            typeof tab.policy !== "string" || !Object.hasOwn(permissionLabels, tab.policy)) return false;
        break;
      case "file": case "diff": if (typeof tab.path !== "string") return false; break;
      case "terminal": case "room": case "session": case "browser": break;
      default: return false;
    }
    seen.add(tab.id);
    return true;
  }
  const groups = (Array.isArray(layout?.groups) ? layout.groups : []).map(g => ({
    ...g, tabs: Array.isArray(g?.tabs) ? g.tabs.filter(valid).map(t =>
      t.kind === "terminal" ? { ...t, detached: true } : t) : [],
  }));
  const closed = Array.isArray(layout?.closed) ? layout.closed.filter(valid) : [];
  const floating = typeof layout?.floating?.id === "string" && typeof layout.floating.visible === "boolean"
    ? layout.floating : undefined;
  return normalize({ ...layout, groups, closed, floating });
}

/** Keep local order, drafts and focus independent of server updates sorted by last activity. */
export function reconcile(layout: Layout | undefined, wtId: string, snap: AppStateSnapshot, fallback: () => DraftTab): Layout {
  const available = new Map<string, Tab>();
  const terminalIds = new Set<string>();
  for (const s of snap.agentSessions) {
    if (s.worktreeId === wtId) available.set(s.id, { kind: "session", id: s.id });
  }
  for (const t of snap.terminals) {
    terminalIds.add(t.id);
    if (t.worktreeId === wtId && !t.linkedAgentSessionId) available.set(t.id, { kind: "terminal", id: t.id });
  }
  const keep = (tab: Tab) => {
    if (tab.kind === "room") return snap.teamRooms.some(room => room.worktreeId === wtId && room.id === tab.id);
    if (tab.kind === "draft") return !tab.botId || snap.roleBots.some(bot =>
      bot.id === tab.botId && isBotVisibleInProject(bot, snap.worktrees.find(w => w.id === wtId)?.projectId));
    if (tab.kind === "terminal" && tab.detached && !terminalIds.has(tab.id)) return !available.has(tab.id);
    return tab.kind === "file" || tab.kind === "diff" || tab.kind === "browser" ||
      (available.get(tab.id)?.kind === tab.kind && available.delete(tab.id));
  };
  const current = layout ?? emptyLayout();
  const floating = current.floating && available.get(current.floating.id)?.kind === "terminal" &&
    available.delete(current.floating.id) ? current.floating : undefined;
  const groups = current.groups.map(g => ({ ...g, tabs: g.tabs.filter(keep).map(t =>
    t.kind === "terminal" && t.detached && terminalIds.has(t.id) ? { ...t, detached: undefined } : t) }));
  const closed = current.closed.filter(keep);
  const target = normalize({ ...current, groups, closed, floating });
  for (const tab of available.values()) {
    if (target.groups.length) target.groups[target.focused].tabs.push(tab);
    else target.groups.push(makeGroup(tab));
  }
  if (!target.groups.length) target.groups.push(makeGroup(fallback()));
  return target;
}

// Editing metadata from a session list must not reopen a closed draft,
// activate a background tab or bring its old configuration back.
export function renameLocalTab(layout: Layout, id: string, title: string): Layout {
  const rename = (tab: Tab) => tab.id === id && (tab.kind === "draft" || tab.kind === "terminal")
    ? { ...tab, title: title.trim() } : tab;
  return { ...layout, groups: layout.groups.map(g => ({ ...g, tabs: g.tabs.map(rename) })), closed: layout.closed.map(rename) };
}

export function openTab(layout: Layout, tab: Tab, groupIndex = layout.focused): Layout {
  if (layout.floating) {
    const visible = tab.id === layout.floating.id;
    layout = { ...layout, floating: { ...layout.floating, visible } };
    if (visible) return layout;
  }
  const found = layout.groups.findIndex(g => g.tabs.some(t => t.id === tab.id));
  const closed = layout.closed.find(t => t.id === tab.id);
  if (found < 0 && closed) tab = { ...tab, ...tabAppearance(closed) };
  const focused = found >= 0 ? found : layout.groups[groupIndex] ? groupIndex : layout.focused;
  const groups = layout.groups.slice();
  const group = groups[focused];
  if (!group) groups[focused] = makeGroup(tab);
  else {
    const tabs = found < 0 ? [...group.tabs, tab] : group.tabs.map(t => t.id === tab.id ? { ...t, ...tab } as Tab : t);
    groups[focused] = activate({ ...group, tabs }, tab.id);
  }
  return { ...layout, groups, focused, closed: layout.closed.filter(t => t.id !== tab.id) };
}

export function splitTab(layout: Layout, tab: Tab, direction: Direction, paneId?: string): Layout {
  // The WebSocket can announce a new terminal before terminal.create returns.
  const cleaned = normalizePanes(removeTab(layout, tab.id, false));
  if (!cleaned.groups.length) return openTab(cleaned, tab);
  const index = paneId ? cleaned.groups.findIndex(g => g.paneId === paneId) : cleaned.focused;
  if (index < 0) return openTab(cleaned, tab);
  const next = insertPane(cleaned, makeGroup(tab), direction, index);
  return { ...next, closed: next.closed.filter(t => t.id !== tab.id) };
}

/** Reveal both conversations without cloning a tab or disturbing an existing split. */
export function openBeside(layout: Layout, sourceId: string, tab: Tab): Layout {
  const source = layout.groups.find(g => g.tabs.some(t => t.id === sourceId));
  if (!source || sourceId === tab.id) return openTab(layout, tab);
  const original = source.tabs.find(t => t.id === sourceId)!;
  const next = openTab({ ...layout, expanded: false }, original);
  const existing = layout.groups.find(g => g.tabs.some(t => t.id === tab.id));
  if (existing && source !== existing) return openTab(next, tab);
  const target = [...source.tabs, ...layout.closed].find(t => t.id === tab.id) ?? tab;
  return splitTab(next, target, "right");
}

export function moveToSplit(layout: Layout, id: string, to: number, direction: Direction): Layout {
  const target = layout.groups[to];
  const source = layout.groups.find(g => g.tabs.some(t => t.id === id));
  if (!source || !target || (source === target && source.tabs.length === 1)) return layout;
  return splitTab(layout, source.tabs.find(t => t.id === id)!, direction, target.paneId);
}

export function mergeGroups(layout: Layout): Layout {
  if (layout.groups.length < 2) return layout;
  const group = layout.groups[layout.focused];
  const recent = [...visited(group), ...layout.groups.flatMap((g, i) => i === layout.focused ? [] : visited(g))];
  const merged = activate({ ...group, tabs: layout.groups.flatMap(g => g.tabs), recent });
  return { ...layout, tree: undefined, focused: 0, expanded: false, groups: [merged] };
}

export function removeTab(layout: Layout, id: string, remember = true): Layout {
  if (layout.floating?.id === id) return { ...layout, floating: undefined };
  const tab = layout.groups.flatMap(g => g.tabs).find(t => t.id === id);
  if (!tab) return layout;
  const groups = layout.groups.map(g => ({ ...g, tabs: g.tabs.filter(t => t.id !== id) }));
  // Hidden server sessions still need to stay hidden on the next snapshot.
  // Bound the local file and draft history separately.
  let recent = 0;
  const closed = remember && tab.kind !== "terminal"
    ? [tab, ...layout.closed].filter(t => t.kind === "session" || ++recent <= 30) : layout.closed;
  return normalize({ ...layout, groups, closed });
}

/** The session snapshot can arrive before the create request returns. Replace the
 * draft exactly in place without introducing a duplicate or stealing focus. */
export function replaceDraft(layout: Layout, id: string, sessionId: string): Layout {
  return replaceTab(layout, id, { kind: "session", id: sessionId });
}

export function replaceTab(layout: Layout, id: string, tab: Tab): Layout {
  if (id === tab.id || (!layout.groups.some(g => g.tabs.some(t => t.id === id)) &&
      !layout.closed.some(t => t.id === id))) return layout;
  const swap = (t: Tab): Tab => t.id === id ? { ...tabAppearance(t), ...tab } : t;
  const cleaned = removeTab(layout, tab.id, false);
  const groups = cleaned.groups.map(g => ({
    ...g,
    tabs: g.tabs.map(swap),
    active: g.active === id ? tab.id : g.active,
    previous: g.previous === id ? tab.id : g.previous,
    recent: g.recent?.map(key => key === id ? tab.id : key),
  }));
  // The announced session may already have been closed in a different pane.
  const closed = cleaned.closed.filter(t => t.id !== tab.id).map(swap);
  return { ...cleaned, groups, closed };
}

export function moveTab(layout: Layout, id: string, to: number, before?: string): Layout {
  if (id === before || !layout.groups[to]) return layout;
  const tab = layout.groups.flatMap(g => g.tabs).find(t => t.id === id);
  if (!tab) return layout;
  const groups = layout.groups.map(g => ({ ...g, tabs: g.tabs.filter(t => t.id !== id) }));
  const group = groups[to];
  const index = group.tabs.findIndex(t => t.id === before);
  group.tabs.splice(index < 0 ? group.tabs.length : index, 0, tab);
  groups[to] = activate(group, tab.id);
  return normalize({ ...layout, groups, focused: to });
}
