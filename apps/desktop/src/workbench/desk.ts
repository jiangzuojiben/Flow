import { create } from "zustand";
import { DEFAULT_AGENTS, type AgentSettings } from "@flow/shared";
import type { AgentProviderId, AppStateSnapshot, ChatImage, PermissionPolicy, RoleBotRecord, WorkspaceFile } from "@flow/shared";
import { draft, emptyLayout, openTab, reconcile, type DraftTab, type Layout, type Tab } from "./tabs";
import { keepWorkflowDrafts } from "./workflowDrafts";
import { draftsAtRisk, restoreCopies, saveDrafts, useDraftStatus } from "./promptDrafts";
import { draftOwnersMatch, readWorkbench, recoverEdits, retainedTabs, splitLegacyAttachments } from "./workbenchStorage";

export type Panel = "files" | "search" | "diff" | "events";
export type Preferences = {
  leftOpen: boolean;
  leftWidth: number;
  rightWidth: number;
  rightOpen: boolean;
  panel: Panel;
  botsHeight?: number;
  collapsed: string[];
  pinned: string[];
  avatars: Record<string, number>;
  preferred: AgentProviderId;
  policy: PermissionPolicy;
  zoom: number;
  chatFont: number;
  terminalFont: number;
  wrapLines: boolean;
  floatingHeight: number;
  sendWithMod: boolean;
  rail: boolean;
  rememberDrafts: boolean;
  rememberDraftAttachments: boolean;
  agentTitles: boolean;
  preventAgentSleep: boolean;
  keepScreenOn: boolean;
  cacheTimer: boolean;
  cacheMinutes: 5 | 60;
};

export const defaults: Preferences = {
  leftOpen: true, leftWidth: 344, rightWidth: 344, rightOpen: false, panel: "diff",
  collapsed: [], pinned: [], avatars: {}, preferred: "codex", policy: "worktree_write",
  zoom: 1, chatFont: 14, terminalFont: 13, sendWithMod: false, rail: true, rememberDrafts: true,
  rememberDraftAttachments: false, wrapLines: false, floatingHeight: 350,
  agentTitles: false, preventAgentSleep: false, keepScreenOn: false, cacheTimer: false, cacheMinutes: 5,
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
        return { ...draft(snapshot.installedAgents, agentPreferences(snapshot), undefined, undefined, tab.id), placeholder: true };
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

// Keep file contents and attachment data out of persistent preferences.
export type Attachment = { name: string; text: string; image?: ChatImage; unavailable?: "loading" | "missing" };
export type PromptDraft = { text: string; attachments: Attachment[] };
export const blankPrompt: PromptDraft = { text: "", attachments: [] };
interface Buffers {
  prompts: Record<string, PromptDraft>;
  files: Record<string, WorkspaceFile>;
  setPrompt: (key: string, value: PromptDraft) => void;
  setFile: (key: string, value: WorkspaceFile | undefined) => void;
}

export const useBuffers = create<Buffers>((set) => ({
  prompts: initial?.prompts ?? {},
  files: {},
  setPrompt: (key, value) => set(s => {
    const prompts = { ...s.prompts };
    delete prompts[key];
    if (value.text || value.attachments.length) prompts[key] = value;
    return { prompts };
  }),
  setFile: (key, value) => set(s => {
    const files = { ...s.files };
    if (value) files[key] = value;
    else delete files[key];
    return { files };
  }),
}));

export function reconcileRemoved(snapshot: AppStateSnapshot) {
  keepWorkflowDrafts(snapshot.workflows);
  const { layouts, prefs } = useDesk.getState();
  if (checkingOwners) {
    checkingOwners = false;
    const { prompts } = useBuffers.getState();
    if (!draftOwnersMatch(layouts, prompts, snapshot)) {
      // The first snapshot precedes selection of a workspace and user edits.
      useDraftStatus.setState({ readError: true });
      useBuffers.setState({ prompts: {} });
      useDesk.setState({ prefs: defaults, layouts: {} });
      return;
    }
    restoreAttachments(prompts);
    flushDrafts();
  }
  const worktrees = new Set(snapshot.worktrees.map(w => w.id));
  const bots = new Set(snapshot.roleBots.map(b => b.id));
  const collapsible = new Set(["projects", "bots", ...bots, ...snapshot.projects.map(p => p.id)]);
  const next = Object.fromEntries(Object.entries(layouts).filter(([id]) => worktrees.has(id)));
  const pinned = prefs.pinned.filter(id => worktrees.has(id));
  const collapsed = prefs.collapsed.filter(id => collapsible.has(id));
  const avatars = Object.fromEntries(Object.entries(prefs.avatars).filter(([id]) => bots.has(id)));
  if (Object.keys(next).length !== Object.keys(layouts).length ||
      pinned.length !== prefs.pinned.length || collapsed.length !== prefs.collapsed.length ||
      Object.keys(avatars).length !== Object.keys(prefs.avatars).length) {
    useDesk.setState({ layouts: next, prefs: { ...prefs, pinned, collapsed, avatars } });
  }
  for (const id of Object.keys(next)) useDesk.getState().sync(id, snapshot);
}

function restoreAttachments(prompts: Buffers["prompts"]) {
  if (Object.values(prompts).some(p => p.attachments.length)) {
    void restoreCopies(prompts).then(merge => useBuffers.setState(s => ({ prompts: merge(s.prompts) })));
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
  const restored = recoverEdits(saved, useDesk.getState().layouts, useBuffers.getState().prompts, snapshot);
  if (!restored || !draftOwnersMatch(restored.layouts, restored.prompts, snapshot)) return;
  // Keep subscriptions suspended until the entire restored state is installed.
  useBuffers.setState({ prompts: restored.prompts });
  useDesk.setState({ prefs: restored.prefs, layouts: restored.layouts });
  reconcileRemoved(snapshot);
  useDraftStatus.setState({ readError: false, legacy: false });
  if (!confirmedLegacy) restoreAttachments(restored.prompts);
  flushDrafts(true);
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
export function flushDrafts(retry = false) {
  clearTimeout(saveTimer);
  const { layouts, prefs } = useDesk.getState();
  if (useDraftStatus.getState().readError || checkingOwners) return true;
  void saveDrafts(useBuffers.getState().prompts, retainedTabs(layouts), { prefs, layouts }, retry);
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
    else saveTimer = setTimeout(() => flushDrafts(), 250);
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
