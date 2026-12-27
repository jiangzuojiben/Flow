import type {
  AgentCliHealth, AgentProviderId, AgentSessionRecord, AppStateSnapshot,
  AgentPermission, AgentSettings, RoleBotRecord, WorktreeRecord,
} from "@flow/shared";

import { agentNames, agentPermissions, agentPolicy, chooseAgent, permissionLabels } from "@flow/shared";
import { insertPane, normalizePanes, type PaneSplit } from "./paneLayout";
export const providerNames = agentNames;
export const effortNames: Record<string, string> = {
  minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最高", ultra: "极高", persistent: "持续",
};

export type ChatConfig = {
  providerId: AgentProviderId;
  policy: AgentPermission;
  model?: string;
  effort?: string;
  botId?: string;
};

export type DraftTab = ChatConfig & { id: string; kind: "draft"; title?: string; placeholder?: boolean; confirmFullAccess?: boolean };
export type Tab = DraftTab
  | { id: string; kind: "browser" }
  | { id: string; kind: "room" }
  | { id: string; kind: "session" }
  | { id: string; kind: "terminal"; title?: string; detached?: boolean }
  | { id: string; kind: "diff"; path: string }
  | { id: string; kind: "file"; path: string; line?: number };
export type Direction = "right" | "down";
export type Group = { paneId?: string; tabs: Tab[]; active: string; previous?: string };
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
  return {
    kind: "draft", id, providerId,
    policy: bot?.policy ?? agentPolicy(settings, providerId, "chat"),
    model: bot?.model ?? profile?.model, effort: profile?.effort, botId: bot?.id,
  };
}

export function worktreeName(wt: WorktreeRecord) {
  return wt.isMainCheckout && wt.name.endsWith(" (main)") ? wt.branch : wt.name;
}

export function projectWorktrees(worktrees: WorktreeRecord[], projectId: string, pinned: string[]) {
  return worktrees.filter(w => w.projectId === projectId)
    .sort((a, b) => Number(pinned.includes(b.id)) - Number(pinned.includes(a.id)));
}

export function workspaceShortcuts(snapshot: Pick<AppStateSnapshot, "projects" | "worktrees">,
  { pinned, collapsed }: { pinned: string[]; collapsed: string[] }) {
  return snapshot.projects.filter(project => !collapsed.includes(project.id))
    .flatMap(project => projectWorktrees(snapshot.worktrees, project.id, pinned));
}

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
  const bot = snap.roleBots.find(b => b.id === chat.botId);
  const cli = "surface" in chat && chat.surface === "cli";
  const provider = providerNames[chat.providerId];
  if (chat.title && chat.title !== provider + " CLI" && chat.title !== provider + " Chat") return chat.title;
  return bot?.name || provider + (cli ? " CLI" : " Chat");
}

export function getChat(tab: Tab, snap: AppStateSnapshot): DraftTab | AgentSessionRecord | undefined {
  if (tab.kind === "draft") return tab;
  return tab.kind === "session" ? snap.agentSessions.find(s => s.id === tab.id) : undefined;
}

export function surfaceAction(chat: DraftTab | AgentSessionRecord, agent?: AgentCliHealth) {
  const fromCli = "surface" in chat && chat.surface === "cli";
  const target = fromCli ? "chat" : "cli";
  const compatible = agentPermissions(chat.providerId, target).includes(chat.policy);
  const noResume = !fromCli && "providerSessionId" in chat && !!chat.providerSessionId && !agent?.supportsSessionResume;
  const separate = !compatible || noResume;
  return {
    target, separate, compatible,
    label: fromCli ? separate ? "新建聊天" : "返回聊天" : separate ? "新建 CLI 标签页" : "切换至 CLI",
  } as const;
}

export function activeTab(group: Group) {
  return group.tabs.find(tab => tab.id === group.active) ?? group.tabs[0];
}

function activate(group: Group, id: string): Group {
  return group.active === id ? group : { ...group, previous: group.active, active: id };
}

function makeGroup(tab: Tab): Group {
  return { paneId: crypto.randomUUID(), tabs: [tab], active: tab.id };
}

export function emptyLayout(): Layout {
  return { groups: [], focused: 0, expanded: false, direction: "right", ratio: 0.5, closed: [] };
}

function normalize(layout: Layout): Layout {
  const groups = layout.groups.map(g => {
    if (!g.tabs.length || g.tabs.some(t => t.id === g.active)) return g;
    return { ...g, active: g.tabs.find(t => t.id === g.previous)?.id ?? g.tabs.at(-1)!.id };
  });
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
    if (tab.kind === "draft") return !tab.botId || snap.roleBots.some(bot => bot.id === tab.botId);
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

export function openTab(layout: Layout, tab: Tab, groupIndex = layout.focused): Layout {
  if (layout.floating) {
    const visible = tab.id === layout.floating.id;
    layout = { ...layout, floating: { ...layout.floating, visible } };
    if (visible) return layout;
  }
  const found = layout.groups.findIndex(g => g.tabs.some(t => t.id === tab.id));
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

export function moveToSplit(layout: Layout, id: string, to: number, direction: Direction): Layout {
  const target = layout.groups[to];
  const source = layout.groups.find(g => g.tabs.some(t => t.id === id));
  if (!source || !target || (source === target && source.tabs.length === 1)) return layout;
  return splitTab(layout, source.tabs.find(t => t.id === id)!, direction, target.paneId);
}

export function mergeGroups(layout: Layout): Layout {
  if (layout.groups.length < 2) return layout;
  const group = layout.groups[layout.focused];
  return { ...layout, tree: undefined, focused: 0, expanded: false, groups: [{ ...group, tabs: layout.groups.flatMap(g => g.tabs) }] };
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
  const cleaned = removeTab(layout, tab.id, false);
  const groups = cleaned.groups.map(g => ({
    ...g,
    tabs: g.tabs.map(t => t.id === id ? tab : t),
    active: g.active === id ? tab.id : g.active,
    previous: g.previous === id ? tab.id : g.previous,
  }));
  // The announced session may already have been closed in a different pane.
  const closed = cleaned.closed.filter(t => t.id !== tab.id).map(t => t.id === id ? tab : t);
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
