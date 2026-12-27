import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { FlowCommandResultMap, WorktreeRecord } from "@flow/shared";
import { desk, flow, useDiffTarget } from "./actions";
import { useBuffers } from "./desk";
import { canDraft, useReviews } from "./review";
import { moveEdits } from "./searchPosition";
import type { Layout, Tab } from "./tabs";

type Rename = FlowCommandResultMap["files.rename"];
export type EditorSnapshot = { state: ReturnType<EditorState["toJSON"]>; scroll: ReturnType<EditorView["scrollSnapshot"]> };

// File contents, including undo history, stay in memory and out of the layout.
export const recentEditors = new Map<string, EditorSnapshot>();
export const activeEditors = new Map<string, () => EditorSnapshot>();
export const savingFiles = new Map<string, Promise<void>>();

function containsPath(base: string, path: string, directory: boolean, ignoreCase: boolean) {
  const before = ignoreCase ? base.toLowerCase() : base;
  const candidate = ignoreCase ? path.toLowerCase() : path;
  return candidate === before || directory && candidate.startsWith(before + "/");
}

export function renamedPath(path: string, change: Rename, ignoreCase = false) {
  return containsPath(change.from, path, change.directory, ignoreCase) ? change.path + path.slice(change.from.length) : path;
}

export function renameLayout(layout: Layout, replace: (path: string) => string): Layout {
  const rename = (tab: Tab): Tab => {
    if (tab.kind !== "file" && tab.kind !== "diff") return tab;
    const path = replace(tab.path);
    if (path === tab.path) return tab;
    const next = { ...tab, id: tab.kind + ":" + path, path };
    return next.kind === "file" && next.selection?.search
      ? { ...next, line: undefined, selection: undefined } : next;
  };
  const id = (key: string) => key.replace(/^(file:|diff:)(.*)$/s, (_, kind, path) => kind + replace(path));
  const groups = layout.groups.map(group => ({
    ...group, tabs: group.tabs.map(rename), active: id(group.active),
    previous: group.previous && id(group.previous),
    ...(group.recent ? { recent: [...new Set(group.recent.map(id))] } : {}),
  }));
  const seen = new Set(groups.flatMap(group => group.tabs.map(tab => tab.id)));
  const closed = layout.closed.map(rename).filter(tab => {
    if (seen.has(tab.id)) return false;
    seen.add(tab.id);
    return true;
  });
  return { ...layout, groups, closed };
}

export async function renameFileEntry(wt: WorktreeRecord, from: string, name: string, directory: boolean) {
  if (!name.trim() || name !== name.trim() || /[\\/]/.test(name)) throw new Error("请只输入新名称，不能包含路径。");
  const path = from.slice(0, from.lastIndexOf("/") + 1) + name;
  const ignoreCase = /^(?:[a-z]:|\\\\)/i.test(wt.path);
  const prefix = wt.id + ":file:";
  const replace = (p: string) => renamedPath(p, { from, path, directory }, ignoreCase);
  const tabs = desk().layouts[wt.id]?.groups.flatMap(g => g.tabs) ?? [];
  // A destination may have vanished on disk while its tab still owns a draft.
  const target = (p: string) => containsPath(path, p, directory, ignoreCase);
  const buffers = Object.keys(useBuffers.getState().files).filter(key => key.startsWith(prefix));
  if (tabs.some(t => (t.kind === "file" || t.kind === "diff") && target(t.path)) ||
      buffers.some(key => target(key.slice(prefix.length)))) {
    throw new Error("同名文件或目录仍有打开的标签页，请先处理未保存的内容并关闭对应标签页。");
  }
  const moved = new Map<string, string>();
  for (const key of [...tabs.filter(t => t.kind === "file").map(t => wt.id + ":" + t.id), ...buffers]) {
    const oldPath = key.slice(prefix.length);
    const next = replace(oldPath);
    if (next === oldPath) continue;
    if (savingFiles.has(key)) throw new Error("文件正在保存，请稍后再试。");
    moved.set(key, prefix + next);
  }
  if (new Set(moved.values()).size !== moved.size) throw new Error("同一个文件有多个打开的标签页，请先关闭重复的标签页。");

  const result = await flow().dispatchCommand({ type: "files.rename", worktreeId: wt.id, path: from, name, directory });
  const files = { ...useBuffers.getState().files };
  for (const [key, next] of moved) {
    const snapshot = activeEditors.get(key)?.() ?? recentEditors.get(key);
    if (snapshot) recentEditors.set(next, snapshot);
    recentEditors.delete(key);
    if (files[key]) {
      const movedFile = { ...files[key], path: next.slice(prefix.length) };
      moveEdits(files[key], movedFile);
      files[next] = movedFile;
      delete files[key];
    }
  }
  useBuffers.setState({ files });
  desk().update(wt.id, layout => renameLayout(layout, replace));
  useReviews.setState(s => ({ notes: s.notes.map(note =>
    note.wtId === wt.id && canDraft(note) ? { ...note, path: replace(note.path) } : note) }));
  const pending = useDiffTarget.getState().target;
  if (pending?.wtId === wt.id) useDiffTarget.setState({ target: { ...pending, path: replace(pending.path) } });
  return result;
}
