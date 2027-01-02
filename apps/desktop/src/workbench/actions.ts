import { create } from "zustand";
import { agentPermissions, agentPolicy, agentSurface, canLaunch, chooseAgent, permissionLabels, TerminalShellError } from "@flow/shared";
import type { AgentMutation, AgentProviderId, CliReturnWarning, ProjectFlowPreview, ProjectRecord, RoleBotRecord, TeamRoomRecord, TerminalShellId, TicketSplitProposal, WorktreeRecord } from "@flow/shared";
import { useFlowStore, useTicketScope } from "../store/useFlowStore";
import { agentPreferences, blankPrompt, botForWorktree, queueRequest, useBuffers, useDesk, useSending } from "./desk";
import { previewAddress } from "./browserPreview";
import { usePreviews } from "./previews";
import { originPane, tabOrigin, type TabOrigin } from "./tabSearch";
import type { CodeContext, ReviewNote } from "./review";
import type { OnboardingStep } from "./onboarding";
import type { HandoffSource } from "./handoff";
import {
  activeTab, getChat, mergeGroups, openTab, providerNames, removeTab, replaceDraft, replaceTab, splitTab, surfaceAction, tabName, worktreeName,
  type ChatConfig, type Direction, type DraftTab, type FileSelection, type Layout, type Tab,
} from "./tabs";
import { cyclePane, expandPane } from "./paneLayout";

export type PendingProjectConfig = { project: ProjectRecord; preview: ProjectFlowPreview };

export type Overlay =
  | { type: "import" | "orcaProjects" | "shortcuts" | "teamHub" | "workspaceBoard" }
  | { type: "onboarding"; step?: OnboardingStep; replay?: boolean }
  | { type: "settings"; agent?: AgentProviderId; page?: import("./settings/pages").Page }
  | { type: "search"; scope?: "bots" | "files" | "markdown" | "chats" | "workspace"; query?: string;
      range?: string; resume?: import("./useMessageMatches").SearchResume; center?: Extract<Overlay, { type: "sessionCenter" }> }
  | { type: "sessionCenter"; provider?: AgentProviderId; worktreeId?: string;
      saved?: { query: string; scope: string; agent: string; surface: string; filter: import("./sessionRows").SessionFilter;
        requestStatus?: import("./sessionRequests").RequestStatus } }
  | { type: "handoff"; source: HandoffSource }
  | { type: "newFile"; wt: WorktreeRecord; markdown?: boolean; parent?: string; initialPath?: string; origin?: TabOrigin }
  | { type: "newDirectory"; wt: WorktreeRecord; parent?: string }
  | { type: "renameEntry"; wt: WorktreeRecord; path: string; directory: boolean }
  | { type: "commit"; wt: WorktreeRecord }
  | { type: "integration"; worktreeId: string; source?: string; batch?: { title: string; branches: Record<string, string> } }
  | { type: "delivery"; worktreeId: string; targetId?: string; base?: string; tab?: "tests" | "pr" | "ci" | "accept";
      afterMerge?: { source: string; head: string };
      batch?: { title: string; branches: Record<string, string> } }
  | { type: "review"; scope: CodeContext; edit?: ReviewNote }
  | { type: "projectSetup" }
  | { type: "externalEditor"; target: import("../types/desktop").EditorTarget }
  | { type: "newWorktree"; project: ProjectRecord; global?: boolean; baseRef?: string }
  | { type: "editWorktree"; wt: WorktreeRecord }
  | { type: "bot"; bot?: RoleBotRecord }
  | { type: "room"; wt: WorktreeRecord }
  | { type: "projectMemory"; projectId?: string }
  | { type: "projectConfigImport"; pending: PendingProjectConfig[]; failures?: string[] }
  | {
      type: "ticketSplit";
      wt: WorktreeRecord;
      sessionId?: string;
      bufferId?: string;
      initialScope?: import("@flow/shared").TicketSplitScope;
      initialPrompt?: string;
      providerId?: AgentProviderId;
      model?: string;
      initialDraft?: TicketSplitProposal;
    }
  | { type: "history"; id: string; title: string }
  | { type: "rename"; wtId: string; tab: Tab }
  | {
      type: "mainPreviewDirty";
      projectId: string;
      action: "start" | "refresh" | "stop";
      title: string;
      message: string;
      dirtyFiles: string[];
      canForce: boolean;
      acceptLabel: string;
      runForce?: () => Promise<void>;
    }
  | {
      type: "closeSession";
      wtId: string;
      tab: Extract<Tab, { kind: "session" }>;
      title: string;
      pinned: boolean;
      running: boolean;
      isCli: boolean;
      onCloseTab: (dontAskAgain: boolean) => void;
      onDeleteSession: () => Promise<void>;
    }
  | { type: "confirm"; title: string; message: string; accept: string; run: () => void | Promise<void>; neutral?: boolean;
      alternate?: { label: string; run: () => void } };
export const useOverlay = create<{ overlay: Overlay | null }>(() => ({ overlay: null }));
export const useMessageTarget = create<{ target?: {
  conversationId: string; messageId: string; query: string; occurrence?: number; back?: Extract<Overlay, { type: "search" }>;
} }>(() => ({}));
export const useDiffTarget = create<{ target?: { wtId: string; path: string } }>(() => ({}));
export const show = (overlay: Overlay | null) => useOverlay.setState({ overlay });
// Activating a tab by right-click also opens its menu. An autofocus from the
// newly mounted surface would dismiss it before a tab action could be chosen.
export const overlayOpen = () => !!(useOverlay.getState().overlay || document.querySelector(".popup, dialog[open]"));
export const flow = useFlowStore.getState;
export const desk = useDesk.getState;

export function fail(error: unknown) {
  const lastError = error instanceof TerminalShellError ? error : error instanceof Error ? error.message : String(error);
  useFlowStore.setState(state => ({
    lastError,
    surfaceError: state.surfaceError?.cause === error ? state.surfaceError : null,
  }));
}
export function report(action: Promise<unknown>) {
  void action.catch(fail);
}
export const notice = (message: string) => flow().setSessionNotice(message);
export function copyText(text: string) {
  report(navigator.clipboard.writeText(text).then(() => notice("已复制")));
}
export function selected() {
  const wt = flow().snapshot.worktrees.find(w => w.id === flow().selectedWorktreeId);
  const layout = wt && desk().layouts[wt.id];
  const group = layout?.groups[layout.focused];
  return { wt, layout, group, tab: group && activeTab(group) };
}

export function keepFeatureNav() {
  const nav = flow().activeNav;
  return nav === "teamwork" || nav === "plans" || nav === "workflows";
}

export async function importProject(path: string, name?: string, onImported?: (id: string) => void): Promise<PendingProjectConfig | undefined> {
  const { mainWorktree, project, preview } = await flow().dispatchCommand({ type: "project.import", repoPath: path.trim(), name });
  const keep = keepFeatureNav();
  if (flow().activeNav === "teamwork") useTicketScope.getState().setScope("project");
  onImported?.(mainWorktree.id);
  flow().selectWorktree(mainWorktree.id, false, keep);
  desk().configure({
    leftOpen: true, collapsed: desk().prefs.collapsed.filter(id => id !== "projects" && id !== mainWorktree.projectId),
  });
  if (preview && (preview.files.length || preview.skipped.length || preview.truncated)) return { project, preview };
}

export async function addProject(path?: string) {
  if (!path && !window.flowDesktop) return show({ type: "import" });
  const directory = path ?? await window.flowDesktop?.pickDirectory();
  if (!directory) return;
  const item = await importProject(directory);
  if (item) show({ type: "projectConfigImport", pending: [item] });
}

export async function scanProjectConfig(project: ProjectRecord) {
  const { preview } = await flow().dispatchCommand({ type: "project.flow.scan", projectId: project.id });
  return { project, preview };
}

export function createWorktree(project?: ProjectRecord) {
  const { snapshot, selectedProjectId } = flow();
  const p = project ?? snapshot.projects.find(p => p.id === selectedProjectId && p.isGitRepo)
    ?? snapshot.projects.find(p => p.isGitRepo) ?? snapshot.projects[0];
  if (!p) return report(addProject());
  if (!p.isGitRepo) return notice("文件夹共享同一目录，可通过新标签页并行工作。");
  show({ type: "newWorktree", project: p, global: !project });
}

export function toggleWorkspacePin(id: string) {
  const { pinned } = desk().prefs;
  desk().configure({ pinned: pinned.includes(id) ? pinned.filter(key => key !== id) : [...pinned, id] });
}

export function assertSaved(wtIds: string[]) {
  const dirty = Object.entries(useBuffers.getState().files).find(([key]) =>
    wtIds.some(id => key.startsWith(id + ":")));
  if (dirty) throw new Error("请先保存或关闭未保存的文件 · " + dirty[1].path);
}

export function openIntegration(wt: WorktreeRecord, asTarget = false) {
  const trees = flow().snapshot.worktrees.filter(w => w.projectId === wt.projectId && w.status !== "archived");
  const pending = flow().activeDiff;
  const target = asTarget || wt.isMainCheckout || pending?.worktreeId === wt.id && pending.gitOperation ? wt :
    trees.find(w => w.id === wt.parentWorktreeId) ?? trees.find(w => w.isMainCheckout) ?? wt;
  show({ type: "integration", worktreeId: target.id, source: target.id === wt.id ? undefined : wt.branch });
}

export function removeWorktree(wt: WorktreeRecord) {
  if (wt.isMainCheckout) return;
  show({
    type: "confirm", title: "移除工作区？", accept: "移除工作区",
    message: `将关闭“${worktreeName(wt)}”的终端、移除工作树目录及其在 Flow 中的会话。Git 分支会保留。`,
    run: async () => {
      assertSaved([wt.id]);
      await flow().dispatchCommand({ type: "worktree.remove", worktreeId: wt.id });
    },
  });
}

export function openFile(wtId: string, path: string, line?: number, selection?: FileSelection, groupId?: string) {
  if (groupId) flow().selectWorktree(wtId, false, false, groupId);
  else flow().selectWorktree(wtId);
  desk().open(wtId, { kind: "file", id: "file:" + path, path, line, selection });
}

export function openDiff(wtId: string, path: string) {
  flow().selectWorktree(wtId);
  desk().open(wtId, { kind: "diff", id: "diff:" + path, path });
  if (innerWidth < 980) desk().configure({ rightOpen: false });
}

export function showChange(wtId: string, path: string) {
  useDiffTarget.setState({ target: { wtId, path } });
  flow().selectWorktree(wtId);
  desk().showPanel("diff", false);
}

export function openFileAt(wtId: string, path: string, line?: number, column?: number) {
  openFile(wtId, path, line, column ? { column, length: 0 } : undefined);
}

export function openFileInPane(origin: TabOrigin, path: string, line?: number, column?: number) {
  const { wt, layout } = selected();
  const pane = originPane(origin, wt, layout);
  if (pane < 0 || !layout) return false;
  // The source pane may have lost focus while a create request was in flight.
  // openFile still activates an existing tab in its original pane.
  if (layout.focused !== pane) desk().update(origin.wtId, l => ({ ...l, focused: pane }));
  openFileAt(origin.wtId, path, line, column);
  return true;
}

export function newFile(markdown = false, group?: number, initialPath?: string) {
  const { wt, layout } = selected();
  if (!wt) return report(addProject());
  if (group !== undefined && !layout?.groups[group]) return;
  const origin = group !== undefined && layout ? tabOrigin(wt, layout.groups, group) : undefined;
  show({ type: "newFile", wt, markdown, initialPath, origin });
}

export function openChat(wtId: string, id: string) {
  flow().selectWorktree(wtId);
  desk().open(wtId, { kind: "session", id });
}

export function splitFromChat(wt: WorktreeRecord, chat: ChatConfig & { id: string; kind?: "draft" }) {
  show({
    type: "ticketSplit", wt, sessionId: chat.kind === "draft" ? undefined : chat.id,
    bufferId: chat.id,
    providerId: chat.providerId, model: chat.model,
  });
}

export function createRoom() {
  const { wt } = selected();
  if (!wt) return report(addProject());
  show({ type: "room", wt });
}

export function openRoom(room: TeamRoomRecord) {
  flow().selectWorktree(room.worktreeId);
  desk().open(room.worktreeId, { kind: "room", id: room.id });
}

export function deleteRoom(room: TeamRoomRecord) {
  show({
    type: "confirm", title: "删除群聊？", message: `将删除“${room.name}”及所有群聊消息。`, accept: "删除群聊",
    run: async () => {
      await flow().dispatchCommand({ type: "team.room.delete", roomId: room.id });
      useBuffers.getState().setPrompt(room.id, blankPrompt);
    },
  });
}

// A user can dismiss Settings and launch a tab before the WebSocket snapshot
// arrives. Order edits and consume the acknowledged revision before picking.
let savingAgents: Promise<void> | undefined;
export function persistAgentSettings(change: AgentMutation, confirmFullAccess = false) {
  const pending = (savingAgents ?? Promise.resolve()).catch(() => {}).then(async () => {
    const snap = flow().snapshot;
    if (!snap.agentSettings) throw new Error("请先连接最新版本的 Flow 本地运行时");
    const { preferred, policy } = desk().prefs;
    if (!snap.agentSettings.revision && (preferred !== "codex" || policy !== "worktree_write")) {
      await flow().dispatchCommand({ type: "agents.update", change: { kind: "defaults", patch: {
        permission: policy, ...(snap.installedAgents.some(a => a.providerId === preferred && canLaunch(a)) ? { preferred } : {}),
      } } });
    }
    const { settings, agents } = await flow().dispatchCommand({ type: "agents.update", change, confirmFullAccess });
    const current = flow().snapshot;
    if ((current.agentSettings?.revision ?? -1) < settings.revision) {
      const snapshot = { ...current, agentSettings: settings, installedAgents: agents };
      const selected = flow().selectedWorktreeId;
      if (selected) desk().sync(selected, snapshot);
      useFlowStore.setState({ snapshot });
    }
  }).finally(() => { if (savingAgents === pending) savingAgents = undefined; });
  savingAgents = pending;
  return pending;
}

export function newAgent(providerId?: AgentProviderId, group?: number): void {
  if (savingAgents) return report(savingAgents.then(() => newAgent(providerId, group)));
  const snap = flow().snapshot;
  const settings = agentPreferences(snap);
  if (!providerId && settings.preferred === "blank") return report(newTerminal(undefined, group));
  const agent = providerId ? snap.installedAgents.find(a => a.providerId === providerId)
    : chooseAgent(snap.installedAgents, settings.preferred);
  if (!agent || !canLaunch(agent)) return show({ type: "settings", agent: providerId });
  if (agentSurface(settings, agent) === "cli") return report(newTerminal(agent.providerId, group));
  newChat(agent.providerId, undefined, group);
}

export function newChat(providerId?: AgentProviderId, bot?: RoleBotRecord, group?: number): void {
  if (savingAgents) return report(savingAgents.then(() => newChat(providerId, bot, group)));
  const { wt } = selected();
  if (!wt) return report(addProject());
  const snap = flow().snapshot;
  const current = botForWorktree(snap, wt.id, bot?.id);
  if (bot && !current) return notice("当前项目不可使用这个 Bot");
  const tab = desk().createDraft(snap, current, providerId);
  flow().setActiveNav("workspace");
  desk().open(wt.id, tab, group);
}

export function newBrowser(group?: number, value?: string) {
  const { wt } = selected();
  if (!wt) return report(addProject());
  const id = "browser:" + crypto.randomUUID();
  if (value) {
    const url = previewAddress(value, flow().serverUrl, location.href);
    usePreviews.setState({ [id]: { url, title: new URL(url).host } });
  }
  flow().setActiveNav("workspace");
  desk().open(wt.id, { kind: "browser", id }, group);
}

export function botChat(bot: RoleBotRecord) {
  const { wt } = selected();
  if (!wt) return report(addProject());
  if (!botForWorktree(flow().snapshot, wt.id, bot.id)) return notice("当前项目不可使用这个 Bot");
  if (desk().prefs.collapsed.includes(bot.id)) desk().toggleCollapsed(bot.id);
  const session = flow().snapshot.agentSessions.filter(s => s.worktreeId === wt.id && s.botId === bot.id)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  if (session) return openChat(wt.id, session.id);
  const pending = desk().layouts[wt.id]?.groups.flatMap(g => g.tabs)
    .find(t => t.kind === "draft" && t.botId === bot.id);
  if (!pending) return newChat(undefined, bot);
  flow().setActiveNav("workspace");
  desk().open(wt.id, pending);
}

export function createOrdinaryTerminal(worktreeId: string, shell = desk().prefs.terminalShell, title?: string,
  signal?: AbortSignal, cwd?: string) {
  if (flow().lastError instanceof TerminalShellError) flow().clearError();
  const windows = !window.flowDesktop || window.flowDesktop.platform === "win32";
  return flow().dispatchCommand({
    type: "terminal.create", worktreeId, shell: windows ? shell : undefined, title: title ?? (windows ? undefined : "终端"),
    ...(cwd !== undefined && { cwd }),
  }, signal);
}

export function split(direction: Direction) {
  const { wt, tab, layout } = selected();
  if (!wt || !layout || !tab) return;
  const config = getChat(tab, flow().snapshot);
  if (tab.kind === "terminal" || config && "surface" in config && config.surface === "cli") {
    const paneId = layout.groups[layout.focused].paneId;
    report(createOrdinaryTerminal(wt.id)
      .then(({ terminal }) => desk().update(wt.id, current =>
        splitTab(current, { kind: "terminal", id: terminal.id }, direction, paneId))));
    return;
  }
  if (tab.kind === "browser") {
    desk().update(wt.id, current => splitTab(current, { kind: "browser", id: "browser:" + crypto.randomUUID() }, direction));
    return;
  }
  const next = desk().createDraft(flow().snapshot);
  if (config) Object.assign(next, {
    providerId: config.providerId, model: config.model, effort: config.effort, fast: config.fast, policy: config.policy,
  });
  desk().update(wt.id, current => splitTab(current, next, direction));
}
export function focusActiveSurface() {
  const pane = document.querySelector(".pane.focused");
  const fields = pane?.querySelectorAll<HTMLElement>('.timeline-wrap .inline-find input,.composer-wrap[data-compact] .agent-approval,.composer textarea,.cm-content,.xterm-helper-textarea,input[aria-label="网址"]');
  const field = Array.from(fields ?? []).find(field => field.getClientRects().length);
  (field ?? pane?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'))?.focus();
}

function updatePanes(change: (layout: Layout) => Layout) {
  const { wt } = selected();
  if (!wt) return;
  desk().update(wt.id, change);
  // A menu item or the restore button disappears on activation. Restore the
  // surface after the popup has closed, without stealing focus from a dialog.
  requestAnimationFrame(() => {
    if (flow().selectedWorktreeId !== wt.id || document.querySelector("dialog[open], .popup, .floating-terminal")) return;
    const active = document.activeElement;
    if (active === document.body || active?.closest(".pane:not(.focused)")) focusActiveSurface();
  });
}

export function toggleExpanded() {
  updatePanes(expandPane);
}
export function switchPane(step: -1 | 1) {
  updatePanes(l => cyclePane(l, step));
}
export function merge() {
  updatePanes(mergeGroups);
}

const startingFloating = new Set<string>();
export async function toggleFloating() {
  const { wt, layout } = selected();
  if (!wt) return addProject();
  if (startingFloating.has(wt.id)) return;
  if (layout?.floating) {
    const { id, visible } = layout.floating;
    desk().update(wt.id, l => ({ ...l, floating: { id, visible: !visible } }));
    return;
  }
  startingFloating.add(wt.id);
  try {
    const { terminal } = await createOrdinaryTerminal(wt.id, undefined, "浮动终端");
    desk().update(wt.id, l => ({
      ...removeTab(l, terminal.id, false), floating: { id: terminal.id, visible: true },
    }));
  } finally { startingFloating.delete(wt.id); }
}

export function dockFloating() {
  const { wt, layout } = selected();
  if (!wt || !layout?.floating) return;
  const id = layout.floating.id;
  flow().setActiveNav("workspace");
  desk().update(wt.id, l => openTab({ ...l, floating: undefined }, { kind: "terminal", id, title: "终端" }));
}

export async function restartTerminal(wtId: string, tab: Extract<Tab, { kind: "terminal" }>) {
  if (!tab.detached || flow().snapshot.terminals.some(t => t.id === tab.id)) return;
  const { terminal } = await createOrdinaryTerminal(wtId);
  desk().update(wtId, l => {
    const next = { ...tab, id: terminal.id, detached: undefined };
    return l.groups.some(g => g.tabs.some(t => t.id === tab.id)) ? replaceTab(l, tab.id, next) : openTab(l, next);
  });
}

export async function newTerminal(providerId?: AgentProviderId, group?: number, shell?: TerminalShellId) {
  if (providerId && savingAgents) await savingAgents;
  const { wt } = selected();
  if (!wt) return addProject();
  flow().setActiveNav("workspace");
  if (providerId) {
    const { session } = await flow().dispatchCommand({
      type: "session.create", worktreeId: wt.id, providerId, surface: "cli",
      title: providerNames[providerId] + " CLI",
    });
    desk().open(wt.id, { kind: "session", id: session.id }, group);
  } else {
    const { terminal } = await createOrdinaryTerminal(wt.id, shell);
    desk().open(wt.id, { kind: "terminal", id: terminal.id }, group);
  }
}

const starting = new Set<string>();
export async function materialize(wtId: string, tab: DraftTab, surface: "chat" | "cli") {
  if (starting.has(tab.id)) throw new Error("聊天正在启动");
  starting.add(tab.id);
  try {
    const bot = botForWorktree(flow().snapshot, wtId, tab.botId);
    if (tab.botId && !bot) throw new Error("当前项目不可使用这个 Bot");
    const { session, warning } = await flow().dispatchCommand({
      type: "session.create", worktreeId: wtId, surface,
      title: tab.title || bot?.name ||
        (surface === "chat" && desk().prefs.agentTitles && useBuffers.getState().prompts[tab.id]?.text.trim().split(/\r?\n/)[0].slice(0, 48)) ||
        providerNames[tab.providerId] + (surface === "chat" ? " Chat" : " CLI"),
      providerId: tab.providerId, model: tab.model, policy: tab.policy, effort: tab.effort,
      ...(tab.providerId === "codex" && tab.fast !== undefined ? { fast: tab.fast } : {}),
      botId: tab.botId,
      confirmFullAccess: tab.policy === "full-access" && tab.confirmFullAccess === true,
    });
    const buffers = useBuffers.getState();
    const prompt = buffers.prompts[tab.id];
    if (prompt) {
      buffers.setPrompt(session.id, prompt);
      buffers.setPrompt(tab.id, blankPrompt);
    }
    desk().update(wtId, layout => replaceDraft(layout, tab.id, session.id));
    if (warning) notice(warning);
    return session.id;
  } finally {
    starting.delete(tab.id);
  }
}

function confirmCliReturn(reason: CliReturnWarning["reason"]) {
  return new Promise<boolean | "retry">(resolve => {
    if (useOverlay.getState().overlay) return resolve(false);
    const dialog: Overlay = reason === "unknown" ? {
      type: "confirm", title: "无法确认终端任务状态", neutral: true,
      message: "终端或子进程可能仍在启动或写入。稍后重新检查，确认可以安全关闭终端后会返回原聊天。新建聊天不会带入原对话。取消后会保留终端并停留在 CLI。",
      accept: "重新检查并返回", run: () => resolve("retry"),
      alternate: { label: "保留终端并新建聊天", run: () => resolve(true) },
    } : {
      type: "confirm", title: "终端中有其他任务正在运行",
      message: "返回聊天将关闭当前终端，可能会同时终止其中的任务和子进程，未保存的进度可能丢失。取消后会保留终端并停留在 CLI。",
      accept: "关闭终端并返回聊天", run: () => resolve(true),
    };
    show(dialog);
    // Escape, the backdrop and the close button all dismiss the overlay.
    const unsubscribe = useOverlay.subscribe(({ overlay }) => {
      if (overlay !== dialog) {
        unsubscribe();
        resolve(false);
      }
    });
  });
}

export async function switchSurface(wtId: string, tab: Tab) {
  if (flow().switchingSurface) return;
  if (savingAgents) await savingAgents;
  if (flow().switchingSurface) return;
  const snap = flow().snapshot;
  const chat = getChat(tab, snap);
  if (!chat) return;
  if ("worktreeId" in chat && chat.worktreeId !== wtId) return notice("会话所在的工作区已变更，请重新打开。");
  if (chat.botId && !botForWorktree(snap, wtId, chat.botId)) return notice("当前项目不可使用这个 Bot");
  const agent = snap.installedAgents.find(a => a.providerId === chat.providerId);
  const { ids, reading } = useSending.getState();
  const prompt = useBuffers.getState().prompts[tab.id];
  const { target, compatible, separate, label, reason, blocked } = surfaceAction(chat, agent, {
    sending: starting.has(tab.id) || ids.has(tab.id), reading: !!reading[tab.id],
    approval: snap.agentApprovals?.some(a => a.sessionId === tab.id), pendingReceipt: !!prompt && !!queueRequest(prompt),
  });
  if (blocked) return notice(blocked);
  if (!agent || !canLaunch(agent, target)) {
    notice("当前打开方式不可用，请检查安装状态和智能体设置。");
    return show({ type: "settings", agent: chat.providerId });
  }
  if (separate) {
    if (chat.botId && !compatible) return notice("目标模式不支持当前 Bot 的权限，请保留当前会话。");
    const policy = compatible ? chat.policy : agentPolicy(agentPreferences(snap), chat.providerId, target);
    if (!agentPermissions(chat.providerId, target).includes(policy)) {
      notice("当前打开方式不支持所选权限，请先修改智能体设置。");
      return show({ type: "settings", agent: chat.providerId });
    }
    return show({
      type: "confirm", title: label + "？", accept: label, neutral: policy !== "full-access",
      message: `${reason}保留当前标签页，并以“${permissionLabels[policy]}”开始独立会话。原有对话不会带入。` +
        (policy === "full-access" ? "智能体可以不经询问访问工作区外的文件或执行命令。" : ""),
      run: async () => {
        const latest = getChat(tab, flow().snapshot);
        if (!latest || latest.policy !== chat.policy || latest.providerId !== chat.providerId ||
            "surface" in latest && (latest.surface === target || latest.worktreeId !== wtId))
          throw new Error("会话状态已变更，请重新切换。");
        const { session, warning } = await flow().dispatchCommand({
          type: "session.create", worktreeId: wtId, providerId: chat.providerId, botId: chat.botId, surface: target, policy,
          model: chat.model, effort: chat.effort,
          ...(chat.providerId === "codex" && chat.fast !== undefined ? { fast: chat.fast } : {}),
          confirmFullAccess: policy === "full-access",
          title: providerNames[chat.providerId] + (target === "cli" ? " CLI" : " Chat"),
        });
        if (selected().tab?.id === tab.id) desk().open(wtId, { kind: "session", id: session.id });
        notice(warning || "已创建独立会话，原对话和草稿保留在原标签页。");
      },
    });
  }
  if (tab.kind === "draft") {
    useFlowStore.setState({ switchingSurface: true, switchingSessionId: tab.id });
    try {
      const id = await materialize(wtId, tab, "cli");
      if (selected().tab?.id === id) notice(useBuffers.getState().prompts[id]
        ? "已切换至 CLI，聊天草稿已保留，未发送到终端。" : "已切换至 CLI");
    } finally {
      useFlowStore.setState({ switchingSurface: false, switchingSessionId: undefined });
    }
  } else if (tab.kind === "session") {
    await flow().switchSessionSurface(tab.id, target, confirmCliReturn);
  }
}

export function changeChat(wtId: string, tab: Tab, config: Partial<ChatConfig>) {
  if (tab.kind === "draft") {
    desk().open(wtId, { ...tab, ...config, placeholder: false,
      confirmFullAccess: config.policy === undefined ? tab.confirmFullAccess : config.policy === "full-access" });
  } else if (tab.kind === "session") {
    report(flow().dispatchCommand({
      type: "session.update", sessionId: tab.id, policy: config.policy,
      confirmFullAccess: config.policy === "full-access",
      model: config.model, effort: config.effort, fast: config.fast,
    }));
  }
}

function untouchedPlaceholder(tab: Tab) {
  return tab.kind === "draft" && tab.placeholder && !tab.title && !tab.pinned && !tab.color &&
    !useBuffers.getState().prompts[tab.id];
}

async function deleteSessionRecord(sessionId: string) {
  const current = flow().snapshot.agentSessions.find(s => s.id === sessionId);
  if (current?.status === "running") {
    await flow().dispatchCommand({ type: "session.abort", sessionId });
  }
  const deadline = Date.now() + 3_000;
  for (;;) {
    try {
      await flow().dispatchCommand({ type: "session.delete", sessionId });
      useBuffers.getState().setPrompt(sessionId, blankPrompt);
      return;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (Date.now() < deadline && /请先停止运行|正在返回聊天/.test(msg)) {
        await new Promise(resolve => setTimeout(resolve, 120));
        continue;
      }
      throw error;
    }
  }
}

export function closeTab(wtId: string, tab: Tab, options?: { skipConfirm?: boolean }) {
  const buffers = useBuffers.getState();
  const fileKey = wtId + ":" + tab.id;
  const hide = () => {
    desk().update(wtId, l => {
      const next = removeTab(l, tab.id, !untouchedPlaceholder(tab));
      return next.groups.length ? next : openTab(next, { ...desk().createDraft(flow().snapshot), placeholder: true });
    });
  };
  if (tab.kind === "terminal") {
    if (tab.detached) return hide();
    const close = async () => {
      await flow().dispatchCommand({ type: "terminal.close", terminalId: tab.id });
      hide();
      if (flow().selectedWorktreeId === wtId) void flow().refreshDiff();
    };
    if (options?.skipConfirm || flow().snapshot.terminals.find(t => t.id === tab.id)?.status !== "running") return report(close());
    return show({
      type: "confirm", title: "关闭终端？", message: "终端和其中运行的进程将停止。", accept: "关闭终端", run: close,
    });
  }
  if (tab.kind === "file" && buffers.files[fileKey]) {
    if (options?.skipConfirm) {
      buffers.setFile(fileKey, undefined);
      return hide();
    }
    return show({
      type: "confirm", title: "放弃未保存的更改？", message: tab.path, accept: "放弃更改",
      run: () => { buffers.setFile(fileKey, undefined); hide(); },
    });
  }
  if (tab.kind === "session") {
    const s = flow().snapshot.agentSessions.find(item => item.id === tab.id);
    const finishHide = (dontAskAgain = false) => {
      if (dontAskAgain) desk().configure({ confirmSessionClose: false });
      hide();
      if (s?.surface === "cli" || s?.status === "running") notice("会话仍在后台运行，可在搜索或会话历史中重新打开。");
    };
    const shouldConfirm = !options?.skipConfirm && !!s &&
      (desk().prefs.confirmSessionClose || Boolean(tab.pinned) || s.status === "running" || s.surface === "cli");
    if (shouldConfirm && s) {
      return show({
        type: "closeSession",
        wtId,
        tab,
        title: tabName(tab, flow().snapshot),
        pinned: Boolean(tab.pinned),
        running: s.status === "running",
        isCli: s.surface === "cli",
        onCloseTab: finishHide,
        onDeleteSession: async () => {
          await deleteSessionRecord(tab.id);
          hide();
        },
      });
    }
    finishHide(false);
    return;
  }
  if (tab.pinned && !options?.skipConfirm && !untouchedPlaceholder(tab)) {
    return show({
      type: "confirm",
      title: "关闭已置顶标签页？",
      message: `“${tabName(tab, flow().snapshot)}”已置顶，确定要关闭它吗？`,
      accept: "关闭标签页",
      neutral: true,
      run: hide,
    });
  }
  hide();
}

export function deleteChat(tab: Tab) {
  if (tab.kind !== "session") return;
  show({
    type: "confirm", title: "删除会话？", message: `“${tabName(tab, flow().snapshot)}”的 Flow 聊天记录将被删除，关联终端也会关闭。`,
    accept: "删除会话", run: async () => {
      await deleteSessionRecord(tab.id);
    },
  });
}

export function reopen() {
  const { wt, layout } = selected();
  const tab = layout?.closed[0];
  if (!wt || !tab) return;
  desk().update(wt.id, current => {
    const active = activeTab(current.groups[current.focused]);
    return openTab(untouchedPlaceholder(active) ? removeTab(current, active.id, false) : current, tab);
  });
}
