import { create } from "zustand";
import type { WorkflowDefinitionRecord, WorkflowGraph, WorkflowNodeDef } from "@flow/shared";

type Draft = { projectId: string; version: number; name: string; source: string; nodes: WorkflowNodeDef[]; graph?: WorkflowGraph };

// Unsaved workflow code lives only in this window. Keep the version from
// the first edit so a background snapshot can't silently replace a draft.
export const useWorkflowDrafts = create<{ drafts: Record<string, Draft> }>(() => ({ drafts: {} }));

export function editWorkflow(wf: WorkflowDefinitionRecord, changes: Partial<Pick<Draft, "name" | "nodes" | "source" | "graph">>) {
  useWorkflowDrafts.setState(({ drafts }) => {
    const current = drafts[wf.id] ?? {
      version: wf.version, projectId: wf.projectId, name: wf.name, source: wf.tsSource ?? "", nodes: wf.nodes ?? [], graph: wf.graph,
    };
    const draft = { ...current, ...changes };
    const next = { ...drafts, [wf.id]: draft };
    if (draft.version === wf.version && draft.name === wf.name && draft.source === (wf.tsSource ?? "") &&
      JSON.stringify(draft.nodes) === JSON.stringify(wf.nodes ?? []) && JSON.stringify(draft.graph) === JSON.stringify(wf.graph)) delete next[wf.id];
    return { drafts: next };
  });
}

export function clearWorkflow(id: string, saved?: { draft: Draft; version: number }) {
  useWorkflowDrafts.setState(({ drafts }) => {
    const next = { ...drafts };
    // A save may finish after the next keystroke. Advance its base version,
    // but keep edits typed since that save started.
    if (saved && next[id] && next[id] !== saved.draft) next[id] = { ...next[id], version: saved.version };
    else delete next[id];
    return { drafts: next };
  });
}

export function keepWorkflowDrafts(workflows: WorkflowDefinitionRecord[]) {
  const { drafts } = useWorkflowDrafts.getState();
  for (const id of Object.keys(drafts)) if (!workflows.some(w => w.id === id)) clearWorkflow(id);
}
