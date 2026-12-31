import { create } from "zustand";
import type { AppStateSnapshot } from "@flow/shared";
import { desk, flow } from "./actions";
import { useBuffers, useSending } from "./desk";
import { retainedTabs } from "./draftOwnership";
import { useDraftStatus } from "./promptDrafts";
import { openTab, replaceTab, type DraftTab, type Layout } from "./tabs";

// Imports can select multiple workspaces before the picker returns. Keep the
// text in this window, outside the persisted prompts that require an owner.
type StartTaskState = { text: string; open: boolean; importing?: "welcome" | "review" };
export const useStartTask = create<StartTaskState>(() => ({ text: "", open: false }));
export const openStartTask = () => useStartTask.setState({ open: true });

export function taskDestinations(snapshot: AppStateSnapshot) {
  const projects = new Map(snapshot.projects.map(p => [p.id, p]));
  return snapshot.worktrees.flatMap(wt => {
    const project = projects.get(wt.projectId);
    if (!project || wt.status === "archived") return [];
    const key = JSON.stringify([project.id, project.repoPath, wt.id, wt.path, wt.branch]);
    return [{ key, project, wt }];
  });
}

function openDraft(layout: Layout, tab: DraftTab) {
  // Retire only the initial empty placeholder. A pending file read can
  // still populate an apparently blank tab after the user changes focus.
  const group = layout.groups[0];
  const only = layout.groups.length === 1 && group.tabs.length === 1 && group.tabs[0];
  const { reading, ids } = useSending.getState();
  if (only && only.kind === "draft" && only.placeholder && !only.botId && !only.title && !only.pinned &&
      !only.color && !layout.floating?.visible && !useBuffers.getState().prompts[only.id] &&
      !reading[only.id] && !ids.has(only.id)) return replaceTab(layout, only.id, tab);
  return openTab(layout, tab);
}

export function createTaskDraft(key: string, text: string, preview: DraftTab) {
  const current = flow();
  const target = taskDestinations(current.snapshot).find(item => item.key === key);
  const status = useDraftStatus.getState();
  if (!current.connected || !current.socketSnapshot || status.readError || !target) {
    throw new Error("无法核对目标，请重新选择。");
  }
  const task = useStartTask.getState();
  if (!task.open || task.importing || !text.trim() || text !== task.text) throw new Error("任务已变化，请重新核对。");
  const tab = desk().createDraft(current.snapshot);
  if (tab.providerId !== preview.providerId || tab.policy !== preview.policy) {
    throw new Error("智能体或权限已变化，请重新核对。");
  }
  if (status.isolated.has(tab.id) || retainedTabs(desk().layouts).has(tab.id) || useBuffers.getState().prompts[tab.id]) {
    throw new Error("草稿已存在，请重试。");
  }
  const id = target.wt.id;
  current.selectWorktree(id);
  desk().update(id, layout => openDraft(layout, tab));
  useBuffers.getState().setPrompt(tab.id, { text, attachments: [] });
  useStartTask.setState({ text: "", open: false });
}
