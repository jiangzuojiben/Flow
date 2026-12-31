import { agentNames, isAgentId, permissionLabels, type AppStateSnapshot } from "@flow/shared";
import { restoreAppearance, type Appearance } from "./appearance";
import type { Preferences, PromptDraft } from "./desk";
import { ownersOf, readDraftSnapshot, sameOwners } from "./draftCommit";
import { draftTargets } from "./draftOwnership";
import { readShortcuts } from "./keybindings";
import { loadDrafts, useDraftStatus } from "./promptDrafts";
import { getChat, openTab, restoreLayout, type DraftTab, type Layout, type Tab } from "./tabs";
import { readWorkspaceView, type WorkspaceView } from "./workspaceList";
import { readBoardSelection } from "./boardFilters";
import { isRequestFilter } from "./sessionRequests";

export type Workbench = { prefs: Preferences; layouts: Record<string, Layout> };
type Buffers = Record<string, PromptDraft>;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readIds(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter(id => typeof id === "string" && id.length > 0))] : [];
}

function isActivityFilter(value: unknown): value is Preferences["activityStatusFilter"] {
  return value === "all" || value === "attention" || value === "done" || value === "failed" || isRequestFilter(value);
}

function validPreferences(prefs: Preferences, defaults: Preferences) {
  const strings = (list: unknown) => Array.isArray(list) && list.every(v => typeof v === "string");
  return Object.entries(defaults).every(([name, value]) => typeof prefs[name as keyof Preferences] === typeof value) &&
    (!prefs.rememberDraftAttachments || prefs.rememberDrafts) &&
    strings(prefs.collapsed) && strings(prefs.pinned) && record(prefs.avatars) && Object.values(prefs.avatars).every(Number.isFinite) &&
    Object.hasOwn(agentNames, prefs.preferred) && ["plan_readonly", "worktree_write"].includes(prefs.policy) &&
    ["used", "remaining"].includes(prefs.quotaDisplay) &&
    ["workspaces", "activity"].includes(prefs.sidebarBody) &&
    isActivityFilter(prefs.activityStatusFilter) &&
    ["diff", "files", "search", "events", "services"].includes(prefs.panel);
}

function validTab(tab: Tab) {
  if (!tab || typeof tab.id !== "string" || !tab.id) return false;
  switch (tab.kind) {
    case "draft": return typeof tab.providerId === "string" && Object.hasOwn(agentNames, tab.providerId) &&
      typeof tab.policy === "string" && Object.hasOwn(permissionLabels, tab.policy);
    case "file": case "diff": return typeof tab.path === "string";
    case "session": case "room": case "browser": case "terminal": return true;
    default: return false;
  }
}

function validLayout(layout: Layout) {
  return layout && Array.isArray(layout.groups) && Array.isArray(layout.closed) && layout.closed.every(validTab) &&
    Number.isInteger(layout.focused) && layout.focused >= 0 && layout.focused < Math.max(1, layout.groups.length) &&
    (layout.direction === "right" || layout.direction === "down") && Number.isFinite(layout.ratio) &&
    layout.groups.every(g => g && Array.isArray(g.tabs) && g.tabs.every(validTab) && g.tabs.some(t => t.id === g.active));
}

function tabs(layout: Layout) {
  return [...layout.closed, ...layout.groups.flatMap(g => g.tabs)];
}

// A structurally valid layout can still point at the wrong workspace.
// Check before the first reconciliation removes tabs absent from that workspace.
export function draftOwnersMatch(layouts: Workbench["layouts"], prompts: Buffers, snapshot: AppStateSnapshot) {
  const unmatched = new Set(Object.keys(prompts));
  const targets = draftTargets(snapshot);
  for (const [id, layout] of Object.entries(layouts)) {
    for (const tab of tabs(layout)) {
      if (!Object.hasOwn(prompts, tab.id)) continue;
      if (!unmatched.delete(tab.id) || layout.floating?.id === tab.id || !targets.available(id, tab)) return false;
    }
  }
  return !unmatched.size;
}

// Never infer a local draft's ownership solely from a mutable layout. A
// pre-checkpoint installation needs explicit review for those drafts.
export function readWorkbench(defaults: Preferences, reviewLegacy = false) {
  if (typeof window === "undefined") return;
  try {
    const { snapshot, interrupted } = readDraftSnapshot();
    const raw = snapshot.workbench;
    const saved: unknown = raw === null ? { state: { prefs: {}, layouts: {} } } : JSON.parse(raw);
    if (!record(saved) || (saved.version !== undefined && saved.version !== 0)) throw new Error("工作台版本无效");
    const state = saved.state;
    if (!record(state) || !record(state.prefs) || !record(state.layouts) ||
        (raw !== null && typeof state.prefs.rememberDrafts !== "boolean")) throw new Error("工作台数据无效");
    if (state.prefs.workspaceView !== undefined && !record(state.prefs.workspaceView)) throw new Error("偏好设置无效");
    if (state.prefs.shortcuts !== undefined && !record(state.prefs.shortcuts)) throw new Error("偏好设置无效");
    const side = state.prefs.sideQuestion;
    const prefs = {
      ...defaults, ...state.prefs,
      sideQuestion: record(side) && isAgentId(side.providerId) ?
        { providerId: side.providerId, model: typeof side.model === "string" ? side.model : undefined } : undefined,
      ...restoreAppearance(state.prefs as Partial<Appearance>),
      quotaDisplay: (state.prefs.quotaDisplay === "remaining" ? "remaining" : "used") as Preferences["quotaDisplay"],
      sidebarBody: (state.prefs.sidebarBody === "activity" ? "activity" : "workspaces") as Preferences["sidebarBody"],
      activityUnreadOnly: state.prefs.activityUnreadOnly === true,
      activityStatusFilter: isActivityFilter(state.prefs.activityStatusFilter) ? state.prefs.activityStatusFilter : "all",
      confirmSessionClose: typeof state.prefs.confirmSessionClose === "boolean"
        ? state.prefs.confirmSessionClose : defaults.confirmSessionClose,
      workspaceView: readWorkspaceView(state.prefs.workspaceView as Partial<WorkspaceView> | undefined),
      followUp: readIds(state.prefs.followUp),
      savedBoard: readBoardSelection(state.prefs.savedBoard),
      hiddenProjectIds: readIds(state.prefs.hiddenProjectIds),
      mutedUntil: Object.fromEntries(Object.entries(record(state.prefs.mutedUntil) ? state.prefs.mutedUntil : {})
        .filter((entry): entry is [string, number] => Number.isSafeInteger(entry[1]) && Number(entry[1]) > 0 &&
          Number(entry[1]) <= Date.now() + 86_400_000)),
      roomModes: (record(state.prefs.roomModes) ? Object.fromEntries(Object.entries(state.prefs.roomModes)
        .filter(([, mode]) => mode === "single" || mode === "message" || mode === "all")) : {}) as Preferences["roomModes"],
      shortcuts: readShortcuts(state.prefs.shortcuts),
    };
    if (!validPreferences(prefs, defaults)) throw new Error("偏好设置无效");
    const layouts = state.layouts as Workbench["layouts"];
    if (!Object.values(layouts).every(validLayout)) throw new Error("工作区布局无效");
    const prompts = loadDrafts(state.prefs, snapshot);
    const ids = new Set<string>();
    for (const tab of Object.values(layouts).flatMap(tabs)) {
      if (tab.kind !== "session" && tab.kind !== "draft" && tab.kind !== "room") continue;
      if (ids.has(tab.id)) throw new Error("草稿标签页重复");
      ids.add(tab.id);
    }
    const owners = ownersOf(layouts, new Set(Object.keys(prompts)));
    const restore = () => Object.fromEntries(Object.entries(layouts).map(([id, layout]) => [id, restoreLayout(layout)]));
    if (snapshot.owners) {
      if (!sameOwners(owners, snapshot.owners)) throw new Error("草稿工作区不匹配");
    } else if (Object.values(owners).some(owner => owner.kind === "draft") ||
        Object.values(prompts).some(prompt => prompt.attachments.length)) {
      if (reviewLegacy) return { prefs, layouts: restore(), prompts, legacy: JSON.stringify(snapshot) };
      useDraftStatus.setState({ readError: true, legacy: true });
      return;
    }
    if (interrupted) useDraftStatus.setState({ recovered: true });
    return { prefs, layouts: restore(), prompts };
  } catch {
    useDraftStatus.setState({ readError: true, legacy: false });
  }
}

// Legacy text and file lists had no shared commit. Even after ownership is
// confirmed, keep them in separate composers instead of guessing a pairing.
export function splitLegacyAttachments(saved: Workbench & { prompts: Buffers }, snapshot: AppStateSnapshot) {
  for (const [worktreeId, layout] of Object.entries(saved.layouts)) {
    for (const tab of tabs(layout)) {
      const prompt = saved.prompts[tab.id];
      if (!prompt?.attachments.length) continue;
      const chat = getChat(tab, snapshot);
      if (!chat) throw new Error("无法核验旧版附件归属");
      if (!prompt.text) continue;
      const fileTab: DraftTab = {
        kind: "draft", id: "draft:" + crypto.randomUUID(), title: "旧版草稿附件",
        providerId: chat.providerId, policy: "plan_readonly",
      };
      saved.layouts[worktreeId] = openTab(openTab(saved.layouts[worktreeId], fileTab), tab);
      saved.prompts[fileTab.id] = { text: "", attachments: prompt.attachments };
      saved.prompts[tab.id] = { ...prompt, attachments: [] };
    }
  }
}

// A failed read leaves a usable temporary desk. On retry, keep edits made
// there in their own workspace, even when the same session has an older draft.
export function recoverEdits(saved: Workbench & { prompts: Buffers }, live: Workbench["layouts"],
  edits: Buffers, snapshot: AppStateSnapshot) {
  const layouts = { ...live, ...saved.layouts };
  const prompts = { ...saved.prompts, ...edits };
  for (const [wtId, layout] of Object.entries(live)) {
    const active = layout.groups[layout.focused]?.active;
    for (const tab of tabs(layout)) {
      const edit = edits[tab.id];
      if (!edit) continue;
      const old = saved.prompts[tab.id];
      if (old && (!saved.layouts[wtId] || !tabs(saved.layouts[wtId]).some(t => t.id === tab.id && t.kind === tab.kind))) return;
      if (old && tab.kind === "room") {
        // Rooms accept only text. Keep both messages in the original room.
        const shift = edit.text.length + 2;
        const pastes = [...(edit.pastes ?? []), ...(old.pastes?.map(r => ({ ...r, from: r.from + shift, to: r.to + shift })) ?? [])];
        const pasteMissing = edit.pasteMissing || old.pasteMissing;
        prompts[tab.id] = {
          ...edit, text: edit.text + "\n\n" + old.text,
          ...(old.quotes ? { quotes: [...edit.quotes ?? [], ...old.quotes] } : {}),
          ...(old.handoffs ? { handoffs: [...edit.handoffs ?? [], ...old.handoffs] } : {}),
          ...(pastes.length ? { pastes } : {}),
          ...(pasteMissing ? { pasteMissing } : {}),
        };
      } else if (old) {
        const chat = getChat(tab, snapshot);
        if (!chat) return;
        const recovered: DraftTab = {
          kind: "draft", id: "draft:" + crypto.randomUUID(), title: "已恢复的草稿",
          providerId: chat.providerId, policy: chat.policy === "full-access" ? "plan_readonly" : chat.policy,
          model: chat.model, effort: chat.effort, botId: chat.botId,
        };
        layouts[wtId] = openTab(layouts[wtId], recovered);
        prompts[recovered.id] = old;
      }
      layouts[wtId] = openTab(layouts[wtId], tab);
    }
    const focus = layout.groups[layout.focused]?.tabs.find(tab => tab.id === active && edits[tab.id]);
    if (focus) layouts[wtId] = openTab(layouts[wtId], focus);
  }
  return { prefs: saved.prefs, layouts, prompts };
}
