import { useState } from "react";
import type { TreeStatus, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { assertSaved, flow } from "../actions";
import { useBuffers, useSending } from "../desk";
import { useCommitDrafts } from "../commitDraft";
import { useDispatchDesk } from "../../components/teamwork/dispatchDesk";
import { Modal } from "../ui";
import { checkLocalDrafts, messageOf, Pending, short, useRead } from "./shared";
import "./cleanup.css";

function problem(wt: WorktreeRecord, status?: TreeStatus) {
  if (!status?.head || status.error || status.branch !== wt.branch) return status?.error || "状态未知或分支已变化";
  if (status.busy || wt.status === "busy") return status.busy || "任务执行中";
  if (status.operation || status.conflicts) return "有 Git 操作或冲突待处理";
  if (status.dirty) return status.dirty + " 个未提交文件（含未跟踪文件）";
}

export function retentionReason(wt: WorktreeRecord, target: WorktreeRecord, status?: TreeStatus, targetStatus?: TreeStatus) {
  if (wt.isMainCheckout) return "主工作树";
  if (wt.id === target.id) return "当前合入目标";
  const issue = problem(wt, status);
  if (issue) return issue;
  const blocked = problem(target, targetStatus);
  if (blocked) return "目标工作树 · " + blocked;
  if (status?.ahead === undefined) return "合入状态未知";
  if (status.ahead) return "还有 " + status.ahead + " 个提交未合入目标";
  if (status.cleanup?.blocker) return status.cleanup.blocker;
  if (!status.cleanup?.remote) return "无法确认推送和移除条件";
}

function localReason(wt: WorktreeRecord, target: WorktreeRecord) {
  try {
    assertSaved([wt.id, target.id]);
    checkLocalDrafts(wt.id);
  } catch (err) { return messageOf(err); }
}

export function CleanupPreview({ target, trees, close }: {
  target: WorktreeRecord; trees: WorktreeRecord[]; close: () => void;
}) {
  const [generation, refresh] = useState(0);
  const { data, error } = useRead(JSON.stringify([target.id, generation]), () =>
    flow().dispatchCommand({ type: "worktree.catalog", worktreeId: target.id, cleanup: true }));
  useBuffers(s => s.files);
  useBuffers(s => s.prompts);
  useSending();
  useCommitDrafts();
  useDispatchDesk(s => s.drafts);
  const sessions = useFlowStore(s => s.snapshot.agentSessions);
  const rows = trees.map(wt => {
    const status = data?.trees.find(t => t.worktreeId === wt.id);
    const reason = retentionReason(wt, target, status, data?.target) ||
      localReason(wt, target) || (sessions.some(s => s.worktreeId === wt.id && s.status === "running") ? "会话执行中" : "");
    return { wt, status, reason };
  });
  return <Modal title="工作树清理预览" width={780} close={close}>
    <div className="form-body cleanup-preview">
      <p>合入目标 · {target.branch}　仅查看本地状态，远程跟踪引用可能过期。移除需返回分支评审逐棵确认，分支会保留。</p>
      {!data ? <Pending error={error}/> : <>
        <strong role="status">共 {rows.length} 棵 · 可复核移除 {rows.filter(r => !r.reason).length} 棵</strong>
        <ul tabIndex={0} aria-label="工作树保留原因">{rows.map(({ wt, status, reason }) =>
          <li key={wt.id}>
            <b className={reason ? "mi-muted" : "mi-good"}>{reason ? "保留" : "可复核"}</b>
            <div><strong>{wt.branch} · {short(status?.head)}</strong><small>{wt.path}</small>
              {reason || "已合入目标，工作区干净，本地远程跟踪引用已包含该提交 · " + status?.cleanup?.remote}
            </div>
          </li>)}</ul>
      </>}
      <footer><button className="secondary" disabled={!data && !error} onClick={() => refresh(n => n + 1)}>重新核对</button>
        <button className="primary" data-autofocus onClick={close}>返回评审</button></footer>
    </div>
  </Modal>;
}
