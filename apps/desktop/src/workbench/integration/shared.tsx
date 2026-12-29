import { useEffect, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import type { MergeAction, WorktreeRecord } from "@flow/shared";
import { desk, flow, newTerminal, report, show } from "../actions";
import { useBuffers, useSending } from "../desk";
import { useDispatchDesk } from "../../components/teamwork/dispatchDesk";
import { useDraftStatus } from "../promptDrafts";
import { draftKey, readCommitDraft } from "../commitDraft";

export interface ChangeRequest {
  change: MergeAction;
  returnTo?: string;
  title: string;
  message?: string;
  accept?: string;
  danger?: boolean;
}
export type RequestChange = (request: ChangeRequest) => void;
export const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err);
export const short = (sha?: string) => sha?.slice(0, 8);

// A response for a previously selected branch/path is never displayed, even
// for one paint while the effect of a new selection is pending.
export function useRead<T>(key: string | undefined, request: () => Promise<T>): { data?: T; error?: string } {
  const latest = useRef(request);
  latest.current = request;
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>();
  useEffect(() => {
    if (!key) return;
    let active = true;
    setState({ key });
    latest.current().then(data => { if (active) setState({ key, data }); },
      error => { if (active) setState({ key, error: messageOf(error) }); });
    return () => { active = false; };
  }, [key]);
  return state?.key === key && state ? state : {};
}

export function Pending({ error, label = "正在读取 Git 状态…" }: { error?: string; label?: string }) {
  return <div className="mi-empty" role={error ? "alert" : "status"}>
    {error ? <p className="error-text">{error}</p> : <><LoaderCircle className="animate-spin" size={16}/>{label}</>}
  </div>;
}

export function openTree(wt: WorktreeRecord, terminal = false) {
  show(null);
  flow().setActiveNav("workspace");
  flow().selectWorktree(wt.id);
  if (terminal) report(newTerminal());
  else desk().showPanel("diff");
}

export function checkLocalDrafts(id: string) {
  const snapshot = flow().snapshot;
  const tree = snapshot.worktrees.find(w => w.id === id);
  if (!tree) throw new Error("来源工作树状态未知，请刷新。");
  if (readCommitDraft(draftKey(tree))) throw new Error("来源工作树还有提交说明草稿，请先提交或丢弃草稿。");
  const layout = desk().layouts[id];
  const sessions = snapshot.agentSessions.filter(s => s.worktreeId === id).map(s => s.id);
  const ids = [...sessions, ...(layout ? [...layout.groups.flatMap(g => g.tabs), ...layout.closed].map(t => t.id) : [])];
  const { prompts } = useBuffers.getState(), { ids: sending, reading } = useSending.getState();
  if (useDraftStatus.getState().readError || ids.some(key =>
    prompts[key]?.text || prompts[key]?.attachments.length || sending.has(key) || reading[key]) ||
    useDispatchDesk.getState().drafts.some(d => d.plan.worktreeId === id))
    throw new Error("请先检查来源工作树中未发送的聊天、附件和分派草稿。");
}
