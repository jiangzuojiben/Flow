import { useEffect, useState } from "react";
import { Check, Columns2, Copy, GitBranch, Link2, Plus, Trash2, X } from "lucide-react";
import type { TeamTicketRecord, TicketEpicRecord, TicketPriority, TicketStatus, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { copyText, flow, notice, report, show } from "../../workbench/actions";
import { IconButton } from "../../workbench/ui";
import { isAssignedTo } from "./TeamHubDialog";
import { TicketFiles } from "./TicketAttachments";
import { setTicketStatus, TicketChecks, TicketUiReviews } from "./TicketReview";
import {
  enterTicket, InlineAssigneeCell, PRIORITIES, ProjectBadge, startTicket, STATUS_KEYS, STATUS_LABELS, TicketAgentField,
} from "./ticketShared";

export function TicketDrawer({
  ticket,
  epic,
  siblings,
  wt,
  onClose,
}: {
  ticket: TeamTicketRecord;
  epic?: TicketEpicRecord;
  siblings: TeamTicketRecord[];
  wt: WorktreeRecord;
  onClose: () => void;
}) {
  const hub = useFlowStore(s => s.snapshot.teamHub);
  const localCheckout = useFlowStore(s =>
    s.snapshot.worktrees.some(w => w.id === ticket.worktreeId && w.status !== "archived")
  );
  const mine = isAssignedTo(ticket.assignee, hub.self);

  const [title, setTitle] = useState(ticket.title);
  const [useCase, setUseCase] = useState(ticket.useCase);
  const [verifyCommand, setVerifyCommand] = useState(ticket.verifyCommand ?? "");
  const [newCheck, setNewCheck] = useState("");
  const [busy, setBusy] = useState(false);

  // Sync draft fields when switching tickets or when external updates arrive cleanly
  useEffect(() => {
    setTitle(ticket.title);
    setUseCase(ticket.useCase);
    setVerifyCommand(ticket.verifyCommand ?? "");
    setNewCheck("");
  }, [ticket.projectId, ticket.id, ticket.updatedAt]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector(".popup, dialog[open]")) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
          (e.target as HTMLElement).blur();
          return;
        }
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const dirty =
    title.trim() !== ticket.title ||
    useCase.trim() !== ticket.useCase ||
    verifyCommand.trim() !== (ticket.verifyCommand ?? "");

  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try { await action(); }
    finally { setBusy(false); }
  };

  const saveFields = () => run(async () => {
    const cleanTitle = title.trim();
    const cleanUseCase = useCase.trim();
    if (!cleanTitle) throw new Error("标题不能为空");
    if (!cleanUseCase) throw new Error("用例描述不能为空");
    if (Array.from(cleanUseCase).length > 200) throw new Error("用例描述请控制在 200 字以内");
    await flow().dispatchCommand({
      type: "ticket.update",
      projectId: ticket.projectId,
      ticketId: ticket.id,
      title: cleanTitle,
      useCase: cleanUseCase,
      verifyCommand: verifyCommand.trim(),
    });
    notice(`${ticket.id} 已保存`);
  });

  const addCheckItem = () => {
    const text = newCheck.trim();
    if (!text) return;
    report(run(async () => {
      await flow().dispatchCommand({
        type: "ticket.update",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        acceptance: [...ticket.acceptance, { id: crypto.randomUUID(), text, checked: false }],
      });
      setNewCheck("");
    }));
  };

  const removeCheckItem = (checkId: string) => {
    if (ticket.acceptance.length <= 1) return notice("正式单至少需要保留 1 条验收标准");
    report(run(async () => {
      await flow().dispatchCommand({
        type: "ticket.update",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        acceptance: ticket.acceptance.filter(i => i.id !== checkId),
      });
    }));
  };

  const toggleDependency = (depId: string) => {
    const has = ticket.dependsOn.includes(depId);
    const nextDeps = has ? ticket.dependsOn.filter(d => d !== depId) : [...ticket.dependsOn, depId];
    report(run(async () => {
      await flow().dispatchCommand({
        type: "ticket.update",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        dependsOn: nextDeps,
      });
    }));
  };

  const otherSiblings = siblings.filter(s => s.id !== ticket.id);
  const waiting = ticket.dependsOn.filter(dep => !siblings.some(s => s.id === dep && s.status === "done"));
  const checkedCount = ticket.acceptance.filter(i => i.checked).length;
  const canStart = ticket.status === "open" || (ticket.status === "in_progress" && mine && !localCheckout);
  const otherOwner = hub.paired && !mine && !!ticket.assignee;
  const canReview = ticket.status === "in_review" || (ticket.uiVerify && ticket.uiVerify.mode !== "none");

  return <aside className="ticket-drawer" aria-label={`单子详情 ${ticket.id}`}>
    <header className="drawer-header">
      <div className="drawer-header-meta">
        <code className="drawer-ticket-id">{ticket.id}</code>
        <ProjectBadge projectId={ticket.projectId}/>
        <span className="truncate drawer-epic-tag" title={epic?.title}>
          {epic ? `${epic.id} · ${epic.title}` : ticket.epicId}
        </span>
      </div>
      <div className="drawer-header-tools">
        <IconButton label={`删除 ${ticket.id}`} onClick={() => show({
          type: "confirm",
          title: `删除 ${ticket.id}？`,
          accept: "删除单子",
          message: "同时解除其他子单对此单的依赖，保留工作区和聊天。",
          run: async () => {
            await flow().dispatchCommand({ type: "ticket.delete", projectId: ticket.projectId, ticketId: ticket.id });
            onClose();
          },
        })}><Trash2 size={14}/></IconButton>
        <IconButton label="关闭详情" onClick={onClose}><X size={15}/></IconButton>
      </div>
    </header>

    <div className="drawer-body">
      <div className="drawer-title-box">
        <input
          aria-label="单子标题"
          className="drawer-title-input"
          value={title}
          placeholder="单子标题"
          onChange={e => setTitle(e.target.value)}
          onKeyDown={e => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              if (dirty) report(saveFields());
            }
          }}
        />
      </div>

      <div className="drawer-props-grid">
        <div className="drawer-prop-row">
          <span className="drawer-prop-key">状态</span>
          <select
            aria-label="单子状态"
            className="bitable-status-select"
            data-status={ticket.status}
            disabled={busy}
            value={ticket.status}
            onChange={e => report(run(() => setTicketStatus(ticket, e.target.value as TicketStatus)))}
          >
            {STATUS_KEYS.map(k => <option key={k} value={k}>{STATUS_LABELS[k]}</option>)}
          </select>
        </div>

        <div className="drawer-prop-row">
          <span className="drawer-prop-key">优先级</span>
          <select
            aria-label="单子优先级"
            className="bitable-priority-select"
            data-priority={ticket.priority}
            disabled={busy}
            value={ticket.priority}
            onChange={e => report(run(() => flow().dispatchCommand({
              type: "ticket.update",
              projectId: ticket.projectId,
              ticketId: ticket.id,
              priority: e.target.value as TicketPriority,
            })))}
          >
            {PRIORITIES.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </div>

        <div className="drawer-prop-row">
          <span className="drawer-prop-key">负责人</span>
          <InlineAssigneeCell ticket={ticket} disabled={busy}/>
        </div>

        <div className="drawer-prop-row">
          <span className="drawer-prop-key">执行模型</span>
          <TicketAgentField
            compact
            value={ticket.agentSpec}
            disabled={busy}
            onChange={next => report(run(() => flow().dispatchCommand({
              type: "ticket.update",
              projectId: ticket.projectId,
              ticketId: ticket.id,
              agentSpec: next ?? null,
            })))}
          />
        </div>
      </div>

      <TicketUiReviews ticket={ticket} disabled={busy || dirty}/>

      <section className="drawer-section">
        <div className="drawer-section-head">
          <span>用例描述</span>
          <small>{Array.from(useCase).length}/200</small>
        </div>
        <textarea
          aria-label="用例描述"
          rows={3}
          maxLength={200}
          value={useCase}
          placeholder="描述触发条件与预期结果"
          onChange={e => setUseCase(e.target.value)}
        />
      </section>

      <section className="drawer-section">
        <div className="drawer-section-head">
          <span>验收命令</span>
        </div>
        <input
          aria-label="验收命令"
          className="drawer-mono-input"
          value={verifyCommand}
          placeholder="例如：npm test 或 vitest run（可选）"
          onChange={e => setVerifyCommand(e.target.value)}
        />
        {dirty && (
          <div className="drawer-save-bar">
            <span className="drawer-dirty-hint">有未保存的文本修改</span>
            <button type="button" className="secondary" disabled={busy} onClick={() => {
              setTitle(ticket.title);
              setUseCase(ticket.useCase);
              setVerifyCommand(ticket.verifyCommand ?? "");
            }}>还原</button>
            <button type="button" className="primary" disabled={busy} onClick={() => report(saveFields())}>
              <Check size={13}/>保存修改
            </button>
          </div>
        )}
      </section>

      <section className="drawer-section">
        <div className="drawer-section-head">
          <span>前置依赖</span>
          {waiting.length > 0 && <span className="ticket-block">等待 {waiting.join("、")}</span>}
        </div>
        {ticket.dependsOn.length > 0 ? (
          <div className="drawer-dep-list">
            {ticket.dependsOn.map(depId => {
              const dep = siblings.find(s => s.id === depId);
              const done = dep?.status === "done";
              return <div key={depId} className="drawer-dep-item" data-done={done}>
                <code>{depId}</code>
                <span className="truncate">{dep?.title ?? "同母单子单"}</span>
                <span className={done ? "ticket-status" : "ticket-block"} data-status={done ? "done" : undefined}>
                  {done ? "已完成" : dep ? STATUS_LABELS[dep.status] : "未完成"}
                </span>
                <IconButton label={`移除前置 ${depId}`} disabled={busy} onClick={() => toggleDependency(depId)}>
                  <X size={12}/>
                </IconButton>
              </div>;
            })}
          </div>
        ) : (
          <p className="drawer-muted">无前置依赖，可随时开工</p>
        )}
        {otherSiblings.some(s => !ticket.dependsOn.includes(s.id)) && (
          <details className="drawer-dep-picker">
            <summary>+ 添加同母单前置子单</summary>
            <div className="ticket-row ticket-deps">
              {otherSiblings.filter(s => !ticket.dependsOn.includes(s.id)).map(s => (
                <button type="button" key={s.id} disabled={busy} title={s.title}
                  onClick={() => toggleDependency(s.id)}>
                  + {s.id} · {s.title.slice(0, 12)}
                </button>
              ))}
            </div>
          </details>
        )}
      </section>

      <section className="drawer-section">
        <div className="drawer-section-head">
          <span>验收清单</span>
          <span className="bitable-check-pill" data-complete={checkedCount === ticket.acceptance.length && ticket.acceptance.length > 0}>
            {checkedCount}/{ticket.acceptance.length}
          </span>
        </div>
        <div className="drawer-checklist">
          <TicketChecks
            ticket={ticket}
            onRemove={ticket.acceptance.length > 1 ? removeCheckItem : undefined}
          />
        </div>
        <div className="drawer-check-add">
          <input
            aria-label="新增验收项"
            value={newCheck}
            disabled={busy}
            placeholder="新增验收项，按回车添加…"
            onChange={e => setNewCheck(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter") {
                e.preventDefault();
                addCheckItem();
              }
            }}
          />
          <button type="button" className="secondary" disabled={busy || !newCheck.trim()} onClick={addCheckItem}>
            <Plus size={13}/>添加
          </button>
        </div>
      </section>

      <section className="drawer-section">
        <div className="drawer-section-head">
          <span>附件 ({ticket.attachments?.length ?? 0})</span>
        </div>
        {ticket.attachments?.length ? <TicketFiles ticket={ticket}/> : <p className="drawer-muted">暂无截图或日志附件</p>}
      </section>

      {(ticket.branch || ticket.linkedTempRef || (ticket.uiVerify && ticket.uiVerify.mode !== "none") || !!ticket.targetPaths?.length) && (
        <section className="drawer-section">
          <div className="drawer-section-head"><span>研发上下文</span></div>
          <div className="drawer-context-list">
            {ticket.branch && (
              <div className="drawer-context-row">
                <GitBranch size={13}/>
                <code>{ticket.branch}</code>
                <IconButton label="复制分支名" onClick={() => copyText(ticket.branch!)}><Copy size={12}/></IconButton>
              </div>
            )}
            {ticket.linkedTempRef && (
              <div className="drawer-context-row">
                <Link2 size={13}/>
                <span>源自 {ticket.linkedTempRef.reporter} 本地临时单 <code>{ticket.linkedTempRef.tempId}</code></span>
              </div>
            )}
            {ticket.uiVerify?.baselineNote && (
              <p className="drawer-muted">对比重点：{ticket.uiVerify.baselineNote}</p>
            )}
            {!!ticket.targetPaths?.length && (
              <p className="drawer-muted">涉及路径：{ticket.targetPaths.join("、")}</p>
            )}
          </div>
        </section>
      )}
    </div>

    <footer className="drawer-footer">
      {canStart && (
        <button type="button" className="primary" disabled={busy || !!waiting.length || otherOwner}
          title={otherOwner ? "请由指定负责人开工，或先改派" : waiting.length ? "请先完成 " + waiting.join("、") : undefined}
          onClick={() => report(run(() => startTicket(ticket, wt)))}>
          {busy ? "认领中…" : "认领并开工"}
        </button>
      )}
      {ticket.status === "in_progress" && (
        <>
          {!canStart && (
            <button type="button" className="secondary" disabled={busy} onClick={() => enterTicket(ticket, wt)}>
              进入工作区
            </button>
          )}
          <button type="button" className="primary" disabled={busy}
            onClick={() => report(run(() => setTicketStatus(ticket, "in_review")))}>
            提交验收
          </button>
        </>
      )}
      {ticket.status === "in_review" && (
        <>
          <button type="button" className="secondary" disabled={busy}
            onClick={() => report(run(() => setTicketStatus(ticket, "in_progress")))}>
            打回修改
          </button>
          <button type="button" className="primary" disabled={busy}
            onClick={() => report(run(() => setTicketStatus(ticket, "done")))}>
            完成结单
          </button>
        </>
      )}
      {canReview && (
        <button type="button" className="secondary" disabled={busy}
          onClick={() => enterTicket(ticket, wt, true)}>
          <Columns2 size={13}/>面板对比验收
        </button>
      )}
      {ticket.status === "done" && (
        <>
          {localCheckout && (
            <button type="button" className="secondary" disabled={busy} onClick={() => enterTicket(ticket, wt)}>
              查看工作区
            </button>
          )}
          <button type="button" className="secondary" disabled={busy}
            onClick={() => report(run(() => setTicketStatus(ticket, "in_progress")))}>
            重新打开
          </button>
        </>
      )}
    </footer>
  </aside>;
}
