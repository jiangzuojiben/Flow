import { useState } from "react";
import { Columns2, GitBranch, Plus, RefreshCw, Tickets, Trash2 } from "lucide-react";
import type { LocalTempTicketRecord, TeamTicketRecord, TicketEpicRecord, TicketStatus, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { AssigneeField, HubBadge, isAssignedTo } from "./TeamHubDialog";
import { TempCard, TempTicketDialog } from "./TempTickets";
import { textLogs, TicketFiles } from "./TicketAttachments";
import { desk, flow, notice, openChat, report, show } from "../../workbench/actions";
import { preparePreview } from "../../workbench/BrowserTab";
import { useBuffers } from "../../workbench/desk";
import { splitTab } from "../../workbench/tabs";
import { IconButton } from "../../workbench/ui";
import { setTicketStatus, TicketChecks, useTicketReview } from "./TicketReview";

const statuses: Record<TicketStatus, string> = {
  open: "待认领", in_progress: "开发中", in_review: "待验收", done: "已完成",
};

function brief(ticket: TeamTicketRecord) {
  return [
    `[${ticket.id} · ${ticket.priority}] ${ticket.title}`, ticket.useCase,
    ticket.targetPaths?.length && "涉及文件：" + ticket.targetPaths.join("、"),
    ...ticket.acceptance.map(i => `- [${i.checked ? "x" : " "}] ${i.text}`),
    ticket.verifyCommand && "验收命令：" + ticket.verifyCommand,
    ticket.uiVerify?.baselineNote && "对比重点：" + ticket.uiVerify.baselineNote,
  ].filter(Boolean).join("\n");
}

async function start(ticket: TeamTicketRecord, wt: WorktreeRecord) {
  const { session, worktree, ticket: claimed } = await flow().dispatchCommand({
    type: "ticket.claim", projectId: ticket.projectId, ticketId: ticket.id, baseWorktreeId: wt.id,
    providerId: desk().createDraft(flow().snapshot).providerId,
  });
  if (!session || !worktree) throw new Error("未能打开单子会话");
  const text = brief(claimed) + await textLogs(claimed);
  openChat(worktree.id, session.id);
  const buffers = useBuffers.getState();
  if (!buffers.prompts[session.id]) buffers.setPrompt(session.id, { text, attachments: [] });
}

function enter(ticket: TeamTicketRecord, fallback: WorktreeRecord, review = false) {
  const { snapshot } = flow();
  const worktrees = snapshot.worktrees.filter(w => w.projectId === ticket.projectId && w.status !== "archived");
  const matched = worktrees.find(w => w.id === ticket.worktreeId && (!ticket.branch || w.branch === ticket.branch))
    ?? worktrees.find(w => Boolean(ticket.branch) && w.branch === ticket.branch);
  const project = snapshot.projects.find(p => p.id === ticket.projectId);
  const folderFallback = project?.isGitRepo === false && !ticket.branch;
  if (!matched && !folderFallback) {
    if (!review) return notice(ticket.branch
      ? `本机未检出分支 ${ticket.branch}，请先基于该分支新建工作区` : "本机没有此单的关联工作区");
    if (ticket.uiVerify?.mode !== "split_preview") {
      if (!ticket.branch) return notice("本机没有此单的关联工作区");
      if (project?.isGitRepo) show({ type: "newWorktree", project, baseRef: ticket.branch });
      return notice(`请先检出单子分支 ${ticket.branch} 后再对比代码差异`);
    }
  }
  const wt = matched ?? fallback;
  const session = snapshot.agentSessions.find(s => s.worktreeId === wt.id && s.id === ticket.sessionId);
  if (session) openChat(wt.id, session.id);
  else flow().selectWorktree(wt.id);
  if (!review) return;

  useTicketReview.setState({ target: { wtId: wt.id, ticketId: ticket.id } });
  if (ticket.uiVerify?.mode === "split_preview") {
    const id = `browser:ticket:${wt.id}:${ticket.id}`;
    if (ticket.uiVerify.targetUrl) {
      try { preparePreview(id, ticket.uiVerify.targetUrl); }
      catch (err) { notice((err as Error).message); }
    }
    desk().configure({ rightOpen: false });
    desk().update(wt.id, layout => splitTab(layout, { kind: "browser", id }, "right"));
  } else {
    desk().showPanel("diff", false);
    void flow().refreshDiff(wt.id);
  }
}

function TicketCard({ ticket, siblings, wt }: {
  ticket: TeamTicketRecord; siblings: TeamTicketRecord[]; wt: WorktreeRecord;
}) {
  const [busy, setBusy] = useState(false);
  const [owner, setOwner] = useState<string>();
  const hub = useFlowStore(s => s.snapshot.teamHub);
  const mine = isAssignedTo(ticket.assignee, hub.self);
  const local = useFlowStore(s => s.snapshot.worktrees.some(w => w.id === ticket.worktreeId && w.status !== "archived"));
  const { id, projectId, priority, status, acceptance } = ticket;
  const waiting = ticket.dependsOn.filter(dep => !siblings.some(t => t.id === dep && t.status === "done"));
  const review = status === "in_review" || (ticket.uiVerify && ticket.uiVerify.mode !== "none");
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try { await action(); } finally { setBusy(false); }
  };
  const canStart = status === "open" || (status === "in_progress" && mine && !local);
  const otherOwner = hub.paired && !mine && !!ticket.assignee;
  return <article className="ticket-card" id={"formal-" + id} tabIndex={-1}>
    <div className="ticket-row">
      <span className="ticket-priority" data-priority={priority}>{priority}</span>
      <code>{id}</code>
      <strong>{ticket.title}</strong>
      <span className="ticket-status" data-status={status}>{statuses[status]}</span>
      {ticket.dependsOn.map(dep => <span key={dep} className={waiting.includes(dep) ? "ticket-block" : "ticket-status"}>
        {waiting.includes(dep) ? "等待 " : "前置 "}{dep}
      </span>)}
      <span className="spacer"/>
      <IconButton label={`删除 ${id}`} onClick={() => show({
        type: "confirm", title: `删除 ${id}？`, accept: "删除单子",
        message: "同时解除其他子单对此单的依赖，保留工作区和聊天。",
        run: async () => { await flow().dispatchCommand({ type: "ticket.delete", projectId, ticketId: id }); },
      })}><Trash2/></IconButton>
    </div>
    <p>{ticket.useCase}</p>
    <div className="ticket-row ticket-owner">
      <span className="ticket-person" data-mine={mine}>负责人 · {ticket.assignee || "未指派"}</span>
      {owner === undefined ? <button onClick={() => setOwner(ticket.assignee ?? "")}>改派</button> :
        <form className="ticket-row" onSubmit={e => {
          e.preventDefault();
          report(run(async () => {
            await flow().dispatchCommand({ type: "ticket.update", projectId, ticketId: id, assignee: owner });
            setOwner(undefined);
          }));
        }}>
          <AssigneeField value={owner} onChange={setOwner}/>
          <button className="secondary" disabled={busy || !owner.trim()}>保存</button>
          <button type="button" onClick={() => setOwner(undefined)}>取消</button>
        </form>}
      {ticket.linkedTempRef && <span>源自 {ticket.linkedTempRef.reporter} 本地临时单 {ticket.linkedTempRef.tempId}</span>}
      {ticket.branch && <><GitBranch size={12}/><code>{ticket.branch}</code></>}
    </div>
    {!!ticket.attachments?.length && <TicketFiles ticket={ticket}/>}
    <div className="ticket-row ticket-actions">
      <details>
        <summary>验收 {acceptance.filter(i => i.checked).length}/{acceptance.length}</summary>
        <TicketChecks ticket={ticket}/>
        {ticket.verifyCommand && <code>{ticket.verifyCommand}</code>}
        {ticket.uiVerify?.baselineNote && <p>{ticket.uiVerify.baselineNote}</p>}
      </details>
      <div className="ticket-row">
        {canStart && <button className="primary" disabled={busy || !!waiting.length || otherOwner}
          title={otherOwner ? "请由指定负责人开工，或先改派" : waiting.length ? "请先完成 " + waiting.join("、") : undefined}
          onClick={() => report(run(() => start(ticket, wt)))}>{busy ? "认领中…" : "认领并开工"}</button>}
        {status === "in_progress" && <>
          {!canStart && <button className="secondary" disabled={busy} onClick={() => enter(ticket, wt)}>进入工作区</button>}
          <button className="primary" disabled={busy}
            onClick={() => report(run(() => setTicketStatus(ticket, "in_review")))}>提交验收</button>
        </>}
        {status === "in_review" && <button className="secondary" disabled={busy}
          onClick={() => report(run(() => setTicketStatus(ticket, "in_progress")))}>打回修改</button>}
        {review && <button className={status === "in_review" ? "primary" : "secondary"} disabled={busy}
          onClick={() => enter(ticket, wt, true)}><Columns2 size={13}/>面板对比验收</button>}
      </div>
    </div>
  </article>;
}

export function TicketBoard({ wt, epics, tickets, temps }: {
  wt: WorktreeRecord; epics: TicketEpicRecord[]; tickets: TeamTicketRecord[]; temps: LocalTempTicketRecord[];
}) {
  const hub = useFlowStore(s => s.snapshot.teamHub);
  const [mine, setMine] = useState(false);
  const [creating, setCreating] = useState(false);
  const [priority, setPriority] = useState("");
  const [status, setStatus] = useState("");
  const [syncing, setSyncing] = useState(false);
  const reset = () => { setPriority(""); setStatus(""); setMine(false); };
  const sync = async () => {
    setSyncing(true);
    try {
      const { note, syncedTickets } = await flow().dispatchCommand({ type: "ticket.sync", projectId: wt.projectId });
      notice(`${note} · ${syncedTickets} 张子单`);
    } finally { setSyncing(false); }
  };
  const matches = (t: TeamTicketRecord) => (!priority || priority === t.priority) && (!status || status === t.status)
    && (!mine || isAssignedTo(t.assignee, hub.self));
  const local = mine ? [] : temps.filter(t => (!priority || t.priority === priority) &&
    (status ? status === t.status : t.status !== "done"));
  const pending = temps.filter(t => t.status === "pending_handoff").length;
  return <div className="ticket-board">
    <div className="ticket-row ticket-tools">
      <HubBadge hub={hub}/>
      <select aria-label="优先级筛选" value={priority} onChange={e => setPriority(e.target.value)}>
        <option value="">全部优先级</option>
        {["P0", "P1", "P2", "P3"].map(p => <option key={p}>{p}</option>)}
      </select>
      <select aria-label="状态筛选" value={status} onChange={e => {
        setStatus(e.target.value);
        if (["pending_handoff", "local_fixing"].includes(e.target.value)) setMine(false);
      }}>
        <option value="">全部状态</option>
        <option value="pending_handoff">待流转</option>
        <option value="local_fixing">本地修复中</option>
        {Object.entries(statuses).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      {(pending > 0 || status === "pending_handoff") && <button className="ticket-mine ticket-pending"
        aria-pressed={status === "pending_handoff"} onClick={() => {
          setMine(false);
          setStatus(status === "pending_handoff" ? "" : "pending_handoff");
        }}>待流转 · {pending}</button>}
      <button className="ticket-mine" aria-pressed={mine} onClick={() => {
        setMine(!mine);
        if (["pending_handoff", "local_fixing"].includes(status)) setStatus("");
      }}>仅看指派给我</button>
      <span className="spacer"/>
      <button className="secondary" onClick={() => { reset(); setCreating(true); }}><Plus size={14}/>新建临时单</button>
      <button className="primary" onClick={() => { reset(); show({ type: "ticketSplit", wt }); }}><Tickets size={14}/>AI 拆单</button>
      <button className="secondary" disabled={syncing} onClick={() => report(sync())}>
        <RefreshCw size={13} className={syncing ? "animate-spin" : ""}/>{hub.paired ? "同步" : "Git 同步"}
      </button>
    </div>
    {creating && <TempTicketDialog wt={wt} close={() => setCreating(false)}/>}
    {!!local.length && <section className="ticket-epic">
      <div className="ticket-row">
        <h3>本地临时单（平行开发 · 待流转）</h3>
        <span className="spacer"/>仅本机 · {local.length} 张
      </div>
      {local.map(temp => {
        const formal = tickets.find(t => t.id === temp.linkedFormalTicketId && t.linkedTempRef?.tempId === temp.id &&
          (!temp.linkedFormalCreatedAt || temp.linkedFormalCreatedAt === t.createdAt));
        return <TempCard key={temp.id} temp={temp} wt={wt} epics={epics} formal={formal}
          formalStatus={formal && statuses[formal.status]} reveal={() => {
            reset();
            requestAnimationFrame(() => document.getElementById("formal-" + formal?.id)?.focus());
          }}/>;
      })}
    </section>}
    {!local.length && !tickets.some(matches) && <div className="chat-empty">
      <div className="empty-icon"><Tickets/></div>
      <h2>{tickets.length || temps.length ? "没有符合条件的单子" : "暂无单子"}</h2>
      <p>新建本地临时单，或从聊天与「AI 拆单」发布正式单。</p>
      {temps.some(t => t.status === "done") && <button onClick={() => { reset(); setStatus("done"); }}>查看已处理的临时单</button>}
    </div>}
    {epics.toSorted((a, b) => b.id.localeCompare(a.id, "en", { numeric: true })).map(epic => {
      const siblings = tickets.filter(t => t.epicId === epic.id).sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
      const shown = siblings.filter(matches);
      if (!shown.length) return null;
      return <section className="ticket-epic" key={epic.id}>
        <div className="ticket-row">
          <h3>{epic.id} · {epic.title}</h3>
          <span className="spacer"/>
          <span>已完成 {siblings.filter(t => t.status === "done").length}/{siblings.length}</span>
        </div>
        <p>{epic.summary}</p>
        {shown.map(t => <TicketCard key={t.id} ticket={t} siblings={siblings} wt={wt}/>)}
      </section>;
    })}
  </div>;
}
