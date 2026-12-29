import { useFlowStore } from "../store/useFlowStore";

export type SearchFields = {
  query: string; caseSensitive: boolean; wholeWord: boolean; useRegex: boolean;
  includePattern: string; excludePattern: string; includeDirectory?: string;
};
export type ActiveHit = { path: string; line: number; column?: number; index: number };

export function emptySearch(): SearchFields {
  return { query: "", caseSensitive: false, wholeWord: false, useRegex: false, includePattern: "", excludePattern: "" };
}

function initial() {
  return {
    fields: emptySearch(),
    filtersOpen: false,
    active: undefined as ActiveHit | undefined,
    expanded: new Set<string>(),
    follow: true,
  };
}
export type InspectorMemory = ReturnType<typeof initial>;

// Keep private queries out of persisted layouts, and never retain file contents.
const memory = new Map<string, InspectorMemory>();
const identity = (server: string, id: string, project?: string, path?: string) =>
  JSON.stringify([server, id, project, path]);

export function useInspectorMemory(id: string) {
  const key = useFlowStore(s => {
    const wt = s.snapshot.worktrees.find(w => w.id === id);
    return identity(s.serverUrl, id, wt?.projectId, wt?.path);
  });
  let saved = memory.get(key);
  if (!saved) memory.set(key, saved = initial());
  return { key, saved };
}

useFlowStore.subscribe((state, previous) => {
  if (!memory.size || state.snapshot.worktrees === previous.snapshot.worktrees && state.serverUrl === previous.serverUrl) return;
  const live = new Set(state.snapshot.worktrees.map(w => identity(state.serverUrl, w.id, w.projectId, w.path)));
  for (const key of memory.keys()) if (!live.has(key)) memory.delete(key);
});

export function scopeToDirectory(saved: InspectorMemory, path: string) {
  saved.fields = { ...saved.fields, includePattern: path + "/**", includeDirectory: path };
  saved.filtersOpen = true;
  saved.active = undefined;
}
