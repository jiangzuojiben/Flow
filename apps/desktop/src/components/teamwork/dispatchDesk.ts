import { create } from "zustand";
import {
  dispatchReport, type DispatchSummary, type TaskDispatch, type WorktreeRecord,
} from "@flow/shared";
import { useTicketScope } from "../../store/useFlowStore";
import { desk, flow, notice, show } from "../../workbench/actions";
import { useBuffers } from "../../workbench/desk";
import { useNoticeTarget } from "../../workbench/notifications";
import { draftTextLimit } from "../../workbench/pastedText";
import { useDraftStatus } from "../../workbench/promptDrafts";
import { dispatchProblem, type DispatchDraft } from "./dispatchPlan";

// Unsent briefs stay in window memory, including when a task chat or another
// project is opened. Never write unpublished prompts into the browser profile.
export const useDispatchDesk = create<{
  drafts: DispatchDraft[];
  selected: Record<string, string>;
  targetProject?: string;
}>(() => ({ drafts: [], selected: {} }));

export function selectDispatch(projectId: string, id: string) {
  useDispatchDesk.setState(s => ({ selected: { ...s.selected, [projectId]: id } }));
}

export function addDispatchDraft(draft: DispatchDraft) {
  useDispatchDesk.setState(s => ({
    drafts: [draft, ...s.drafts], selected: { ...s.selected, [draft.projectId]: draft.id },
  }));
}

export function updateDispatchDraft(draft: DispatchDraft) {
  useDispatchDesk.setState(s => ({ drafts: s.drafts.map(d => d.id === draft.id && !d.starting
    ? { ...draft, error: undefined, plan: { ...draft.plan, requestId: crypto.randomUUID() } } : d) }));
}

export function removeDispatchDraft(draft: DispatchDraft, runId?: string) {
  useDispatchDesk.setState(s => {
    const selected = { ...s.selected };
    if (selected[draft.projectId] === draft.id) {
      if (runId) selected[draft.projectId] = runId;
      else delete selected[draft.projectId];
    }
    return { drafts: s.drafts.filter(d => d.id !== draft.id), selected };
  });
}

export async function launchDispatch(id: string) {
  const draft = useDispatchDesk.getState().drafts.find(d => d.id === id);
  if (!draft || draft.starting) return;
  const patch = (update: Partial<DispatchDraft>) => useDispatchDesk.setState(s => ({
    drafts: s.drafts.map(d => d.id === id ? { ...d, ...update } : d),
  }));
  const problem = dispatchProblem(draft, flow().snapshot);
  if (problem) return patch({ error: problem });
  patch({ starting: true, error: undefined });
  try {
    const { run } = await flow().dispatchCommand({ type: "team.tasks.start", plan: draft.plan });
    removeDispatchDraft(draft, run.id);
  } catch (err) {
    // An uncertain response retains the original request id until the brief is edited.
    patch({ starting: false, error: err instanceof Error ? err.message : String(err) });
  }
}

function navigate(wt: WorktreeRecord) {
  useTicketScope.getState().setScope("project");
  useDispatchDesk.setState({ targetProject: wt.projectId });
  flow().selectWorktree(wt.id, false, true);
  flow().setActiveNav("teamwork");
}

export function openDispatchDraft(wt: WorktreeRecord, draft: DispatchDraft) {
  show(null);
  addDispatchDraft(draft);
  navigate(wt);
}

export function openDispatch(run?: DispatchSummary) {
  const go = () => {
    const { snapshot, selectedWorktreeId } = flow();
    const wt = snapshot.worktrees.find(w => w.id === (run?.worktreeId ?? selectedWorktreeId)) ??
      snapshot.worktrees.find(w => w.projectId === run?.projectId && w.isMainCheckout);
    if (!wt) return notice("请先打开项目工作区");
    if (run) selectDispatch(run.projectId, run.id);
    navigate(wt);
  };
  const editors = useNoticeTarget.getState().editors;
  if (editors.some(e => e.busy)) return notice("当前操作尚未完成，请稍后再试。");
  if (!editors.length) return go();
  show({ type: "confirm", title: "前往任务分派？", accept: "继续前往",
    message: editors.map(e => e.title).join("、") + " 还有未保存的编辑，离开可能会丢失这些内容。", run: go });
}

export function reportDraft(run: TaskDispatch) {
  const { snapshot } = flow();
  if (!snapshot.worktrees.some(w => w.id === run.worktreeId && w.projectId === run.projectId))
    return notice("来源工作区已移除，可以复制汇总");
  if (useDraftStatus.getState().readError) return notice("请先恢复本地聊天草稿");
  const text = dispatchReport(run);
  if (text.length > draftTextLimit) return notice("汇总过长，请复制后按需取用");
  const tab = desk().createDraft(snapshot, undefined, run.tasks.at(-1)?.providerId);
  tab.policy = "plan_readonly";
  tab.title = "汇总 · " + run.title;
  flow().selectWorktree(run.worktreeId);
  desk().open(run.worktreeId, tab);
  useBuffers.getState().setPrompt(tab.id, { text, attachments: [] });
  notice("汇总已放入新聊天草稿，尚未发送");
}
