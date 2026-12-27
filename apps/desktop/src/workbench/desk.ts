import { create } from "zustand";
import { DEFAULT_AGENTS, type AgentSettings } from "@flow/shared";
import { persist } from "zustand/middleware";
import type { AgentProviderId, AppStateSnapshot, ChatImage, PermissionPolicy, RoleBotRecord, WorkspaceFile } from "@flow/shared";
import { draft, emptyLayout, openTab, reconcile, type DraftTab, type Layout, type Tab } from "./tabs";
import { keepWorkflowDrafts } from "./workflowDrafts";

export type Panel = "files" | "search" | "diff" | "events";
type Preferences = {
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
  wrapLines: false, floatingHeight: 350,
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

export const useDesk = create<DesktopState>()(persist((set, get) => ({
  prefs: defaults, layouts: {},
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
}), {
  name: "flow.workbench.v1",
  partialize: ({ prefs, layouts }) => ({ prefs, layouts }),
  merge: (saved, current) => {
    const old = saved as Partial<DesktopState> | undefined;
    return { ...current, layouts: old?.layouts ?? {}, prefs: { ...defaults, ...old?.prefs } };
  },
}));

export function agentPreferences(snap: AppStateSnapshot): AgentSettings {
  const settings = snap.agentSettings ?? DEFAULT_AGENTS;
  if (settings.revision) return settings;
  const { preferred, policy } = useDesk.getState().prefs;
  return { ...settings, preferred, permission: policy };
}

// Keep file contents and attachment data out of persistent preferences.
export type Attachment = { name: string; text: string; image?: ChatImage };
export type PromptDraft = { text: string; attachments: Attachment[] };
export const blankPrompt: PromptDraft = { text: "", attachments: [] };
interface Buffers {
  prompts: Record<string, PromptDraft>;
  files: Record<string, WorkspaceFile>;
  setPrompt: (key: string, value: PromptDraft) => void;
  setFile: (key: string, value: WorkspaceFile | undefined) => void;
}

const storageKey = "flow.prompt-text.v1";
// Editing creates a new draft object. Only an unchanged retry reuses the ID,
// including after a reload when the user has opted to retain draft text.
const queueRequests = new WeakMap<PromptDraft, string>();
const queueKey = "$queueRequests";
export const queueRequest = (draft: PromptDraft) => queueRequests.get(draft);

export function reserveQueueRequest(draft: PromptDraft) {
  const existing = queueRequest(draft);
  if (existing) return existing;
  const id = crypto.randomUUID();
  queueRequests.set(draft, id);
  saveDrafts();
  return id;
}

function loadDrafts(): Buffers["prompts"] {
  if (!useDesk.getState().prefs.rememberDrafts) return {};
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || "{}");
    return Object.fromEntries(Object.entries(saved).flatMap(([id, text]) => {
      if (typeof text !== "string" || !text) return [];
      const draft = { text, attachments: [] };
      const request = saved[queueKey]?.[id];
      if (typeof request === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(request))
        queueRequests.set(draft, request);
      return [[id, draft]];
    }));
  } catch {
    return {};
  }
}

export const useBuffers = create<Buffers>((set) => ({
  prompts: loadDrafts(),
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

function retainedTabs(layouts: Record<string, Layout>) {
  return new Set(Object.values(layouts).flatMap(l =>
    [...l.closed, ...l.groups.flatMap(g => g.tabs)].map(t => t.id)));
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
function saveDrafts() {
  clearTimeout(saveTimer);
  const { layouts, prefs } = useDesk.getState();
  try {
    if (!prefs.rememberDrafts) return localStorage.removeItem(storageKey);
    const ids = retainedTabs(layouts);
    const recent = Object.entries(useBuffers.getState().prompts).reverse();
    let remaining = 512 * 1024;
    const saved: [string, string][] = [];
    const requests: Record<string, string> = {};
    for (const [id, draft] of recent) {
      const { text } = draft;
      if (!ids.has(id) || !text || text.length > remaining) continue;
      remaining -= text.length;
      saved.push([id, text]);
      const request = queueRequest(draft);
      if (request) requests[id] = request;
    }
    // Write both together. Old readers still get the original strings and
    // ignore the optional non-string metadata. No attachments are persisted.
    const data: Record<string, unknown> = Object.fromEntries(saved.reverse());
    if (Object.keys(requests).length) data[queueKey] = requests;
    localStorage.setItem(storageKey, JSON.stringify(data));
  } catch {
    // The in-memory drafts remain usable in a read-only or full profile.
  }
}

if (typeof window !== "undefined") {
  useBuffers.subscribe((s, prev) => {
    if (s.prompts === prev.prompts) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveDrafts, 250);
  });
  useDesk.subscribe((s, prev) => {
    if (s.layouts !== prev.layouts) {
      const prompts = useBuffers.getState().prompts;
      const keys = Object.keys(prompts);
      if (keys.length) {
        const ids = retainedTabs(s.layouts);
        if (keys.some(id => !ids.has(id))) {
          useBuffers.setState({ prompts: Object.fromEntries(Object.entries(prompts).filter(([id]) => ids.has(id))) });
          saveDrafts();
        }
      }
    }
    if (s.prefs.rememberDrafts !== prev.prefs.rememberDrafts) saveDrafts();
  });
  window.addEventListener("pagehide", saveDrafts);
}
