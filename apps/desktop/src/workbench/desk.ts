import { create } from "zustand";
import { botsForProject, DEFAULT_AGENTS, isBotVisibleInProject, type AgentSettings, type MediaKind, type TerminalShellId, type TicketAgentSpec } from "@flow/shared";
import type { AgentProviderId, AppStateSnapshot, ChatImage, PermissionPolicy, ReviewRef, RoleBotRecord, WorkspaceFile } from "@flow/shared";
import type { DraftQuote } from "./messageOrigin";
import { draft, emptyLayout, openTab, reconcile, type DraftTab, type Layout, type Tab } from "./tabs";
import { defaultWorkspaceView, stageGroups, statusGroups, type WorkspaceView } from "./workspaceList";
import { tabAppearance } from "./tabAppearance";
import { liveBoardSelection, type BoardSelection } from "./boardFilters";
import type { RequestFilter } from "./sessionRequests";
import { keepWorkflowDrafts } from "./workflowDrafts";
import { restoreAppearance, type Appearance } from "./appearance";
import type { ShortcutOverrides } from "./keybindings";
import { assignQueueRequest, queueRequest, type PasteDraft } from "./pastedText";
import { draftsAtRisk, markDraftChanged, restoreCopies, saveDrafts, useDraftStatus } from "./promptDrafts";
import { draftOwnersMatch, readWorkbench, recoverEdits, splitLegacyAttachments, type Workbench } from "./workbenchStorage";
import { draftTargets, retainedTabs, separateConflicts, separateDrafts, withHeldDrafts, type DraftTargets, type HeldDrafts } from "./draftOwnership";

export type Panel = "files" | "search" | "diff" | "events" | "services";
export type SidebarBody = "workspaces" | "activity";
export type ActivityStatusFilter = "all" | "attention" | "done" | "failed" | RequestFilter;
export type Preferences = Appearance & {
  leftOpen: boolean;
  sidebarBody: SidebarBody;
  activityUnreadOnly: boolean;
  activityStatusFilter: ActivityStatusFilter;
  confirmSessionClose: boolean;
  leftWidth: number;
  rightWidth: number;
  rightOpen: boolean;
  panel: Panel;
  botsHeight?: number;
  collapsed: string[];
  pinned: string[];
  followUp: string[];
  hiddenProjectIds: string[];
  mutedUntil: Record<string, number>;
  savedBoard?: BoardSelection;
  workspaceView: WorkspaceView;
  roomModes: Record<string, "all" | "single" | "message">;
  avatars: Record<string, number>;
  preferred: AgentProviderId;
  policy: PermissionPolicy;
  zoom: number;
  terminalShell?: TerminalShellId;
  wrapLines: boolean;
  floatingHeight: number;
  sendWithMod: boolean;
  showPromptSuggestions: boolean;
  sampleCodexSuggestions: boolean;
  shortcuts: ShortcutOverrides;
  sideQuestion?: { providerId: AgentProviderId; model?: string };
  rail: boolean;
  rememberDrafts: boolean;
  rememberDraftAttachments: boolean;
  agentTitles: boolean;
  autoRefreshQuotas: boolean;
  quotaDisplay: "used" | "remaining";
  preventAgentSleep: boolean;
  keepScreenOn: boolean;
  notifyCompletion: boolean;
  notifyInput: boolean;
  muteFocused: boolean;
  cacheTimer: boolean;
  cacheMinutes: 5 | 60;
  onboardingDone: boolean;
};

export const defaults: Preferences = {
  leftOpen: true, sidebarBody: "workspaces", activityUnreadOnly: false, activityStatusFilter: "all", confirmSessionClose: true,
  leftWidth: 344, rightWidth: 344, rightOpen: false, panel: "diff",
  collapsed: [], pinned: [], workspaceView: defaultWorkspaceView, roomModes: {}, avatars: {}, preferred: "codex", policy: "worktree_write",
  followUp: [], hiddenProjectIds: [], mutedUntil: {},
  ...restoreAppearance(),
  zoom: 1, sendWithMod: false, showPromptSuggestions: true, sampleCodexSuggestions: false, rail: true, rememberDrafts: true,
  rememberDraftAttachments: false, wrapLines: false, floatingHeight: 350, shortcuts: {},
  agentTitles: false, autoRefreshQuotas: true, quotaDisplay: "used", preventAgentSleep: false, keepScreenOn: false, cacheTimer: false, cacheMinutes: 5,
  notifyCompletion: false, notifyInput: false, muteFocused: true, onboardingDone: false,
};

type DesktopState = {
  prefs: Preferences;
  layouts: Record<string, Layout>;
  configure: (prefs: Partial<Preferences>) => void;
  toggleCollapsed: (id: string) => void;
  showPanel: (panel?: Panel, toggle?: boolean) => void;
  update: (wtId: string, change: (current: Layout) => Layout) => void;
  sync: (wtId: string, snapshot: AppStateSnapshot) => void;
  open: (wtId: string, tab: Tab, group?: number) => void;
  createDraft: (snapshot: AppStateSnapshot, bot?: RoleBotRecord, chosen?: AgentProviderId) => DraftTab;
};

const initial = readWorkbench(defaults);
let checkingOwners = !!initial && Object.keys(initial.prompts).length > 0;
export const useDesk = create<DesktopState>((set, get) => ({
  prefs: initial?.prefs ?? defaults, layouts: initial?.layouts ?? {},
  configure: (partial) => set(state => ({ prefs: { ...state.prefs, ...partial } })),
  toggleCollapsed: (id) => {
    const { collapsed } = get().prefs;
    get().configure({ collapsed: collapsed.includes(id) ? collapsed.filter(i => i !== id) : [...collapsed, id] });
  },
  showPanel: (panel, toggle = true) => {
    const prefs = get().prefs;
    get().configure({
      panel: panel ?? prefs.panel,
      rightOpen: toggle && (!panel || prefs.panel === panel) ? !prefs.rightOpen : true,
    });
  },
  update: (wtId, change) => set(state => ({
    layouts: { ...state.layouts, [wtId]: change(state.layouts[wtId] ?? emptyLayout()) },
  })),
  sync: (wtId, snapshot) => {
    const current = get().layouts[wtId];
    const next = reconcile(current, wtId, snapshot, () => ({ ...get().createDraft(snapshot), placeholder: true }));
    // An untouched welcome tab follows settings. Never retarget typed input,
    // attachments, a user-selected model or a saved session to a new provider.
    for (const group of next.groups) {
      group.tabs = group.tabs.map(tab => {
        if (tab.kind !== "draft" || !tab.placeholder || tab.botId || tab.title || useBuffers.getState().prompts[tab.id]) return tab;
        return { ...draft(snapshot.installedAgents, agentPreferences(snapshot), undefined, undefined, tab.id),
          ...tabAppearance(tab), placeholder: true };
      });
    }
    if (JSON.stringify(next) !== JSON.stringify(current)) get().update(wtId, () => next);
  },
  open: (wtId, tab, group) => get().update(wtId, layout => openTab(layout, tab, group)),
  createDraft: (snap, bot, chosen) => draft(snap.installedAgents, agentPreferences(snap), bot, chosen),
}));

export function agentPreferences(snap: AppStateSnapshot): AgentSettings {
  const settings = snap.agentSettings ?? DEFAULT_AGENTS;
  if (settings.revision) return settings;
  const { preferred, policy } = useDesk.getState().prefs;
  return { ...settings, preferred, permission: policy };
}

export function botsForWorktree(snap: AppStateSnapshot, wtId?: string | null) {
  return botsForProject(snap.roleBots, snap.worktrees.find(w => w.id === wtId)?.projectId);
}

export function botForWorktree(snap: AppStateSnapshot, wtId: string, botId?: string) {
  if (botId) return botsForWorktree(snap, wtId).find(b => b.id === botId);
}

export function botScopeLabel(bot: RoleBotRecord) {
  const count = bot.projectIds?.length;
  const scope = count ? (count === 1 ? "项目专属" : `${count} 个项目`) : "全部项目";
  return scope + (count && bot.shareState === "shared" ? " · 团队共享" : " · 私人");
}

export function agentForProject(snap: AppStateSnapshot, projectId: string, spec?: TicketAgentSpec) {
  if (!spec?.botId || snap.roleBots.some(b => b.id === spec.botId && isBotVisibleInProject(b, projectId))) return spec;
}

// Keep file contents and attachment data out of persistent preferences.
export type AttachmentDelivery = "inline" | "compressed" | "workspace_ref" | "staged_ref";
export type Attachment = {
  name: string; text: string; image?: ChatImage;
  /** Media references carry a relative workspace path in text. File-only previews stay in memory. */
  media?: boolean;
  delivery?: AttachmentDelivery;
  sizeBytes?: number;
  originalSizeBytes?: number;
  stagedPath?: string;
  mediaKind?: MediaKind;
  unavailable?: "loading" | "missing";
};
export type PromptDraft = PasteDraft & { attachments: Attachment[]; reviewRefs?: ReviewRef[] };
export const blankPrompt: PromptDraft = { text: "", attachments: [] };
// An in-flight submit may outlive the pane. A handoff or a surface change
// must not duplicate the text while the receipt is still outstanding.
export const useSending = create<{ ids: Set<string>; reading: Record<string, number> }>(() => ({ ids: new Set(), reading: {} }));
export function markReading(id: string, reading: boolean) {
  useSending.setState(state => {
    const next = { ...state.reading, [id]: (state.reading[id] ?? 0) + (reading ? 1 : -1) };
    if (!next[id]) delete next[id];
    return { reading: next };
  });
}
export function markSending(id: string, sending: boolean) {
  useSending.setState(state => {
    const ids = new Set(state.ids);
    if (sending) ids.add(id);
    else ids.delete(id);
    return { ids };
  });
}
interface Buffers {
  prompts: Record<string, PromptDraft>;
  files: Record<string, WorkspaceFile>;
  setPrompt: (key: string, value: PromptDraft) => void;
  setFile: (key: string, value: WorkspaceFile | undefined) => void;
}

// Editing creates a new draft object. Only an unchanged retry reuses the ID,
// including after a reload when the user has opted to retain draft text.
export { queueRequest };

export function reserveQueueRequest(draft: PromptDraft) {
  const existing = queueRequest(draft);
  if (existing) return existing;
  const id = assignQueueRequest(draft);
  flushDrafts();
  return id;
}
export const useBuffers = create<Buffers>((set) => ({
  prompts: {},
  files: {},
  setPrompt: (key, value) => set(s => {
    const prompts = { ...s.prompts };
    delete prompts[key];
    if (value.text || value.attachments.length || value.quotes?.length || value.pasteMissing) prompts[key] = value;
    return { prompts };
  }),
  setFile: (key, value) => set(s => {
    const files = { ...s.files };
    if (value) files[key] = value;
    else delete files[key];
    return { files };
  }),
}));

export function updatePrompt(id: string, patch: Partial<PromptDraft>) {
  const buffers = useBuffers.getState();
  const prompt = { ...(buffers.prompts[id] ?? blankPrompt), ...patch };
  if (!prompt.text) delete prompt.handoffs;
  buffers.setPrompt(id, prompt);
}

export function appendQuote(id: string, quote: DraftQuote) {
  updatePrompt(id, { quotes: [...useBuffers.getState().prompts[id]?.quotes ?? [], quote] });
}

export function removeQuote(id: string, index: number) {
  const quotes = useBuffers.getState().prompts[id]?.quotes?.filter((_, i) => i !== index);
  updatePrompt(id, { quotes: quotes?.length ? quotes : undefined });
}

let held: HeldDrafts = new Map();
let targets: DraftTargets | undefined;

export function reconcileRemoved(snapshot: AppStateSnapshot, cleanup = true,
  restored?: Workbench & { prompts: Buffers["prompts"] }) {
  if (cleanup) keepWorkflowDrafts(snapshot.workflows);
  const { layouts, prefs } = restored ?? useDesk.getState();
  const prompts = restored?.prompts ?? (checkingOwners && initial ? initial.prompts : useBuffers.getState().prompts);
  if (!cleanup && !checkingOwners && (!Object.keys(prompts).length || draftOwnersMatch(layouts, prompts, snapshot))) {
    // Ordinary domain events should not reinstall every buffer, restart
    // attachment reads or interrupt a pending write for an offline owner.
    if (!held.size) return;
    const latest = draftTargets(snapshot);
    if (![...held.values()].some(({ worktreeId, tab }) =>
      latest.available(worktreeId, tab) || latest.removedWorktrees.has(worktreeId) || latest.removedTab(tab))) return;
  }
  const all = restored ?? withHeldDrafts(layouts, prompts, held);
  targets = draftTargets(snapshot);
  const verified = separateDrafts(all.layouts, all.prompts, targets);
  const worktrees = new Set(snapshot.worktrees.map(w => w.id));
  const bots = new Set(snapshot.roleBots.map(b => b.id));
  const projects = new Set(snapshot.projects.map(p => p.id));
  const projectIds = prefs.workspaceView.projectIds.filter(id => projects.has(id));
  const collapsible = new Set(["projects", "bots", ...bots, ...projects, ...[...statusGroups, ...stageGroups].map(g => g.id)]);
  const next = Object.fromEntries(Object.entries(verified.layouts).filter(([id]) => worktrees.has(id)));
  const pinned = prefs.pinned.filter(id => worktrees.has(id));
  const followUp = prefs.followUp.filter(id => worktrees.has(id));
  const hiddenProjectIds = prefs.hiddenProjectIds.filter(id => projects.has(id));
  const mutedUntil = Object.fromEntries(Object.entries(prefs.mutedUntil).filter(([id]) => worktrees.has(id)));
  const collapsed = prefs.collapsed.filter(id => collapsible.has(id));
  const avatars = Object.fromEntries(Object.entries(prefs.avatars).filter(([id]) => bots.has(id)));
  const rooms = new Set(snapshot.teamRooms.map(room => room.id));
  const roomModes = Object.fromEntries(Object.entries(prefs.roomModes).filter(([id]) => rooms.has(id)));
  const workspaceView = projectIds.length === prefs.workspaceView.projectIds.length
    ? prefs.workspaceView : { ...prefs.workspaceView, projectIds };
  // No subscription may publish a half-installed layout, prune a held file,
  // or expose a buffer to a session under a different worktree.
  checkingOwners = true;
  try {
    held = verified.held;
    useDraftStatus.setState({ isolated: new Set(held.keys()) });
    useBuffers.setState({ prompts: verified.prompts });
    useDesk.setState({ layouts: next, prefs: { ...prefs, pinned, collapsed, avatars, workspaceView, roomModes,
      followUp, hiddenProjectIds, mutedUntil, savedBoard: prefs.savedBoard && liveBoardSelection(prefs.savedBoard, snapshot.projects) } });
    for (const id of Object.keys(next)) useDesk.getState().sync(id, snapshot);
  } finally { checkingOwners = false; }
  restoreAttachments(verified.prompts);
  flushDrafts();
}

function restoreAttachments(prompts: Buffers["prompts"]) {
  if (Object.values(prompts).some(p => p.attachments.some(a => a.unavailable === "loading"))) {
    void restoreCopies(prompts).then(merge => {
      // The owner can disappear while decoding. Keep the result private to
      // its original slot until the next successful ownership check.
      for (const [id, item] of held) item.prompt = merge({ [id]: item.prompt })[id];
      useBuffers.setState(s => ({ prompts: merge(s.prompts) }));
    });
  }
}

export async function retryDraftRead(snapshot: AppStateSnapshot, confirmedLegacy?: string) {
  if (!useDraftStatus.getState().readError) return;
  const saved = readWorkbench(defaults, !!confirmedLegacy);
  if (!saved) return;
  if (confirmedLegacy) {
    if (saved.legacy !== confirmedLegacy || !draftOwnersMatch(saved.layouts, saved.prompts, snapshot)) {
      throw new Error("旧版草稿或工作区已变化，请重新核对。");
    }
    saved.prompts = (await restoreCopies(saved.prompts))(saved.prompts);
    if (readWorkbench(defaults, true)?.legacy !== confirmedLegacy) throw new Error("草稿已变化，请重新核对。");
    splitLegacyAttachments(saved, snapshot);
  }
  const reserved = separateDrafts(saved.layouts, saved.prompts, draftTargets(snapshot)).held;
  const live = withHeldDrafts(useDesk.getState().layouts, useBuffers.getState().prompts, held);
  const edits = separateConflicts(live.layouts, live.prompts, reserved, saved.prefs.preferred);
  const restored = recoverEdits(saved, edits.layouts, edits.prompts, snapshot);
  if (!restored) return;
  // Partition before installing buffers, including when a read retry and an
  // unavailable project happen on the same launch.
  reconcileRemoved(snapshot, true, restored);
  useDraftStatus.setState({ readError: false, legacy: false });
  flushDrafts(true);
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
export function flushDrafts(retry = false) {
  clearTimeout(saveTimer);
  if (useDraftStatus.getState().readError || checkingOwners) return true;
  const desk = useDesk.getState();
  const { layouts, prompts } = withHeldDrafts(desk.layouts, useBuffers.getState().prompts, held);
  void saveDrafts(prompts, retainedTabs(layouts), { prefs: desk.prefs, layouts }, retry, targets);
  return draftsAtRisk();
}

if (typeof window !== "undefined") {
  if (!checkingOwners) flushDrafts();
  useBuffers.subscribe((s, prev) => {
    if (s.prompts === prev.prompts || checkingOwners || useDraftStatus.getState().readError) return;
    clearTimeout(saveTimer);
    const changed = Object.keys({ ...prev.prompts, ...s.prompts }).some(id =>
      s.prompts[id]?.attachments !== prev.prompts[id]?.attachments &&
      (s.prompts[id]?.attachments.length || prev.prompts[id]?.attachments.length));
    // Let synchronous draft-to-session transfers finish before pruning.
    if (changed) queueMicrotask(() => flushDrafts());
    else {
      markDraftChanged();
      saveTimer = setTimeout(() => flushDrafts(), 250);
    }
  });
  useDesk.subscribe((s, prev) => {
    if (checkingOwners || useDraftStatus.getState().readError) return;
    if (s.layouts !== prev.layouts) {
      const prompts = useBuffers.getState().prompts;
      const keys = Object.keys(prompts);
      if (keys.length) {
        const ids = retainedTabs(s.layouts);
        if (keys.some(id => !ids.has(id))) {
          useBuffers.setState({ prompts: Object.fromEntries(Object.entries(prompts).filter(([id]) => ids.has(id))) });
        }
      }
    }
    flushDrafts();
  });
  window.addEventListener("pagehide", () => flushDrafts());
}
