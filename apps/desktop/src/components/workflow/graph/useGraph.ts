import { useEffect, useState } from "react";
import { type GraphAccess, type WorkflowBranch, type WorkflowDefinitionRecord, type WorkflowGraph,
  type WorkflowProposal, type WorkflowRunRecord } from "@flow/shared";
import { useFlowStore } from "../../../store/useFlowStore";
import { clearWorkflow, editWorkflow, useWorkflowDrafts } from "../../../workbench/workflowDrafts";

interface Metadata {
  version: number;
  access: GraphAccess[];
  branches: WorkflowBranch[];
  proposals: WorkflowProposal[];
}

export function useGraphRecords(wf: WorkflowDefinitionRecord, runId?: string) {
  const dispatch = useFlowStore(s => s.dispatchCommand);
  const event = useFlowStore(s => s.snapshot.recentEvents.find(e => e.entityId === wf.id &&
    (e.type.startsWith("workflow.graph.") || e.type === "workflow.branch.created"))?.seq);
  const [meta, setMeta] = useState<Metadata>();
  const [frozen, setFrozen] = useState<{ run: WorkflowRunRecord; graph: WorkflowGraph }>();
  const [metaError, setMetaError] = useState("");
  const [runError, setRunError] = useState("");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setMetaError("");
    void dispatch({ type: "workflow.graph.get", workflowId: wf.id }, controller.signal)
      .then(({ workflow, branches, proposals, access }) => {
        if (!controller.signal.aborted) setMeta({ version: workflow.version, branches, proposals, access });
      }).catch(e => { if (!controller.signal.aborted) setMetaError(String(e)); });
    return () => controller.abort();
  }, [wf.id, wf.version, dispatch, event, refresh]);
  useEffect(() => {
    setRunError("");
    if (!runId) return;
    const controller = new AbortController();
    void dispatch({ type: "workflow.graph.get", workflowId: wf.id, runId }, controller.signal)
      .then(({ workflow, run }) => {
        if (!controller.signal.aborted && workflow.graph && run) setFrozen({ run, graph: workflow.graph });
      }).catch(e => { if (!controller.signal.aborted) setRunError(String(e)); });
    return () => controller.abort();
  }, [wf.id, runId, dispatch]);
  const source = frozen?.run.id === runId ? frozen : undefined;
  return { branches: meta?.branches ?? [], proposals: meta?.version === wf.version ? meta.proposals : [],
    access: meta?.version === wf.version ? meta.access : [],
    frozen: source?.graph, run: source?.run, error: metaError || runError, reload: () => setRefresh(n => n + 1) };
}

export function useGraphDraft(workflow: WorkflowDefinitionRecord) {
  const draft = useWorkflowDrafts(s => s.drafts[workflow.id]);
  const [back, setBack] = useState<WorkflowGraph[]>([]);
  const [forward, setForward] = useState<WorkflowGraph[]>([]);
  const current = draft?.graph ?? workflow.graph!;
  const stale = !!draft && draft.version !== workflow.version;
  useEffect(() => { setBack([]); setForward([]); }, [workflow.version]);
  function change(next: WorkflowGraph) {
    if (next === current) return;
    setBack(prev => [...prev.slice(-49), current]);
    setForward([]);
    editWorkflow(workflow, { graph: next });
  }
  function discard() {
    clearWorkflow(workflow.id);
    setBack([]);
    setForward([]);
  }
  const undo = back.length ? () => {
    setForward(history => [...history, current]);
    editWorkflow(workflow, { graph: back.at(-1) });
    setBack(stack => stack.slice(0, -1));
  } : undefined;
  const redo = forward.length ? () => {
    setBack(history => [...history, current]);
    editWorkflow(workflow, { graph: forward.at(-1) });
    setForward(stack => stack.slice(0, -1));
  } : undefined;
  return { draft, current, stale, change, discard, undo, redo };
}
