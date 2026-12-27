import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import type { TeamTicketRecord, TicketStatus, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { flow, notice, openDiff, report } from "../../workbench/actions";

export const useTicketReview = create<{ target?: { wtId: string; ticketId: string } }>(() => ({}));

export function setTicketStatus(ticket: TeamTicketRecord, status: TicketStatus) {
  return flow().dispatchCommand({
    type: "ticket.update", projectId: ticket.projectId, ticketId: ticket.id, status, expectedStatus: ticket.status,
  });
}

export function TicketChecks({ ticket, onRemove }: { ticket: TeamTicketRecord; onRemove?: (id: string) => void }) {
  const [pending, setPending] = useState<{ id: string; checked: boolean }>();
  const toggle = async (id: string, checked: boolean) => {
    const toggleAcceptance = { id, checked };
    setPending(toggleAcceptance);
    try {
      await flow().dispatchCommand({
        type: "ticket.update", projectId: ticket.projectId, ticketId: ticket.id, toggleAcceptance,
      });
    } finally { setPending(undefined); }
  };
  return <div className="ticket-checks">
    {ticket.acceptance.map(i => <div key={i.id} className="ticket-check-item">
      <label>
        <input type="checkbox" checked={pending?.id === i.id ? pending.checked : i.checked}
          disabled={!!pending} onChange={() => report(toggle(i.id, !i.checked))}/>
        <span>{i.text}</span>
      </label>
      {onRemove && <button type="button" className="ticket-check-remove" title="删除此验收项"
        aria-label={`删除验收项 ${i.text}`} onClick={() => onRemove(i.id)}>×</button>}
    </div>)}
  </div>;
}

export function TicketReview({ wt }: { wt: WorktreeRecord }) {
  const target = useTicketReview(s => s.target);
  const ticket = useFlowStore(s => target?.wtId === wt.id ? s.snapshot.teamTickets.find(t =>
    t.projectId === wt.projectId && t.id === target.ticketId) : undefined);
  const missingWt = useFlowStore(s => s.activeDiff?.worktreeId === wt.id && s.activeDiff.headCommit === "MISSING");
  const wrongBranch = Boolean(ticket?.branch && ticket.branch !== wt.branch && ticket.uiVerify?.mode !== "split_preview");
  const firstChange = useFlowStore(s => ticket && !missingWt && !wrongBranch && !s.diffLoading && s.activeDiff?.worktreeId === wt.id
    ? s.activeDiff.changedFiles[0]?.path : undefined);
  const opened = useRef<typeof target>(undefined);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!ticket || ticket.uiVerify?.mode === "split_preview" || !firstChange || opened.current === target) return;
    opened.current = target;
    openDiff(wt.id, firstChange);
  }, [ticket, target, firstChange, wt.id]);
  if (!ticket) return null;
  const close = () => useTicketReview.setState({ target: undefined });
  const finish = async (status: "done" | "in_progress") => {
    setBusy(true);
    try {
      await setTicketStatus(ticket, status);
      close();
      notice(ticket.id + (status === "done" ? " 已结单" : " 已打回修改"));
    } finally { setBusy(false); }
  };
  return <section aria-label="单子对比验收栏" className="ticket-review native-inset">
    <div className="ticket-row">
      <span className="ticket-priority" data-priority={ticket.priority}>{ticket.priority}</span>
      <code>{ticket.id}</code>
      <strong>{ticket.title}</strong>
      <span className="spacer"/>
      {ticket.status !== "done" && <>
        <button disabled={busy || missingWt || wrongBranch} className="primary" onClick={() => report(finish("done"))}>对比通过 · 结单</button>
        <button disabled={busy} className="secondary" onClick={() => report(finish("in_progress"))}>打回修改</button>
      </>}
      <button className="secondary" onClick={close}>收起</button>
    </div>
    {(missingWt || wrongBranch) && <p className="danger" role="alert">
      {missingWt ? "当前工作树目录不存在，无法通过验收" : `当前分支 ${wt.branch} 与单子分支 ${ticket.branch} 不一致，无法通过验收`}
    </p>}
    {ticket.uiVerify?.baselineNote && <p>{ticket.uiVerify.baselineNote}</p>}
    <TicketChecks ticket={ticket}/>
  </section>;
}
