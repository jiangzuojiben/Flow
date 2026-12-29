import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Check, ChevronLeft, ChevronRight, Circle, CircleCheck, CircleX, Download, GalleryHorizontal,
  Keyboard, ListChecks, MessageSquareText, PanelLeftClose, PanelLeftOpen, Pencil, Plus,
  Search, Sparkles, Trash2, Undo2, X,
} from "lucide-react";
import {
  UI_REVIEW_DECISIONS, type ChatImage, type LocalTempTicketRecord, type TeamTicketRecord,
  type UiReviewDecision, type UiReviewItemRecord,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { IconButton, Modal } from "../../workbench/ui";
import { PRIORITIES } from "../teamwork/ticketShared";
import { setTicketStatus } from "../teamwork/TicketReview";
import { UiCompareCanvas } from "./UiCompareCanvas";
import { UiReviewFormDialog } from "./UiReviewFormDialog";

type Review = UiReviewItemRecord;
type Ticket = TeamTicketRecord | LocalTempTicketRecord;
type Dialog = "create" | "help" | "decisions" | "reset" | { type: "edit" | "delete"; item: Review };
const decisions = {
  pending: { label: "待评审", icon: Circle, color: "text-neutral-400" },
  approved: { label: "通过", icon: CircleCheck, color: "text-emerald-300" },
  changes_requested: { label: "需修改", icon: MessageSquareText, color: "text-amber-300" },
  rejected: { label: "拒绝", icon: CircleX, color: "text-rose-300" },
};
const shortcuts = [
  ["搜索标题或 ID", "/"], ["上一项 / 下一项", "← / →　或　K / J"], ["撤销最近决策", "Ctrl / ⌘ + Z"],
  ["画布内切换并排 / 滑杆 / 翻转", "1 / 2 / 3"], ["滑杆微调", "← / →"], ["翻转模式切换或长按预览", "Space"],
  ["快捷键说明", "?"], ["关闭浮层", "Esc"],
];

function DecisionIcon({ value }: { value: UiReviewDecision }) {
  const { icon: Icon, color } = decisions[value];
  return <Icon className={color} size={15} aria-hidden="true"/>;
}

// Snapshots contain metadata only. Keep just the current pair, even when reads resolve out of order.
function useReviewImages(item?: Review) {
  const dispatch = useFlowStore(s => s.dispatchCommand);
  const [images, setImages] = useState<{ before: ChatImage; after: ChatImage }>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { id: itemId, ticketId, projectId } = item ?? {};
  const beforeId = item?.before?.id;
  const afterId = item?.after?.id;
  useLayoutEffect(() => {
    setImages(undefined);
    setFailed(false);
    if (!projectId || !itemId || !beforeId || !afterId) return;
    let active = true;
    const read = (imageId: string) => dispatch({ type: "uiReview.image.read", projectId, itemId, ticketId, imageId });
    Promise.all([read(beforeId), read(afterId)]).then(([before, after]) => {
      if (active) setImages({ before: before.image, after: after.image });
    }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [projectId, itemId, ticketId, beforeId, afterId, attempt, dispatch]);
  return { images, failed, retry: () => setAttempt(n => n + 1) };
}

function exportMarkdown(project: string, decided: Review[]) {
  const escape = (s: string) => s.replace(/[\\`*_\[\]<>#|]/g, "\\$&");
  const lines = ["# UI Review · " + escape(project), "", "已决策 " + decided.length + " 项", ""];
  for (const item of decided) {
    lines.push("## " + decisions[item.decision].label + " · " + escape(item.title), "",
      "- ID · " + item.id);
    if (item.decidedAt) lines.push("- 决策时间 · " + item.decidedAt);
    if (item.ticketId) lines.push("- 关联单子 · " + escape(item.ticketId));
    if (item.decisionNote) lines.push("", ...item.decisionNote.split(/\r?\n/).map(line => "> " + escape(line)));
    lines.push("");
  }
  const url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "ui-review-decisions.md";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function TicketBadge({ ticket, open }: { ticket: Ticket; open: (id: string) => void }) {
  return <button type="button" className="temp-link shrink-0 font-mono" title={ticket.title}
    aria-label={"查看单子 " + ticket.id} onClick={() => open(ticket.id)}>{ticket.id}</button>;
}

function DecisionsPanel({ project, items, close, select, byTicket, openTicket }: {
  project: string; items: Review[]; close: () => void; select: (item: Review) => void;
  byTicket: Map<string, Ticket>; openTicket: (id: string) => void;
}) {
  const { dispatchCommand, connected } = useFlowStore();
  const [syncing, setSyncing] = useState<string>();
  const [error, setError] = useState("");
  async function sync(item: Review, ticket: Ticket) {
    if (syncing || item.decision === "pending") return;
    setSyncing(item.id);
    setError("");
    const approved = item.decision === "approved";
    try {
      if ("epicId" in ticket) {
        await setTicketStatus(ticket, approved ? "done" : "in_progress");
      } else {
        await dispatchCommand({ type: "ticket.temp.update", projectId: ticket.projectId, tempTicketId: ticket.id,
          status: approved ? "done" : "local_fixing" });
      }
    } catch (err) {
      setError(ticket.id + " 同步失败 · " + (err instanceof Error ? err.message : String(err)));
    } finally {
      setSyncing(undefined);
    }
  }
  const sorted = items.toSorted((a, b) => (b.decidedAt ?? "").localeCompare(a.decidedAt ?? ""));
  return <Modal title={"Decisions · " + project} width={580} close={close}>
    <div className="form-body">
      <div className="flex flex-wrap items-center gap-4">
        {UI_REVIEW_DECISIONS.slice(1).map(value =>
          <span key={value} className="flex items-center gap-1.5 text-xs">
            <DecisionIcon value={value}/>{decisions[value].label} {items.filter(i => i.decision === value).length}
          </span>)}
        <button className="secondary ml-auto" disabled={!items.length} onClick={() => exportMarkdown(project, sorted)}>
          <Download size={14}/>导出 Markdown
        </button>
      </div>
      {items.some(item => item.ticketId) && <p className="modal-sub">同步会更新关联单子的状态。撤销评审决策不会撤销已同步的单子状态。</p>}
      {error && <p role="alert" className="error-text">{error}</p>}
      <div className="max-h-[55vh] overflow-auto">
        {!items.length && <p className="empty-note">暂无决策。在对比画布下方选择评审结果后，会在这里汇总。</p>}
        {sorted.map(item => {
          const ticket = byTicket.get(item.ticketId ?? "");
          const approved = item.decision === "approved";
          const matched = approved ? ticket?.status === "done" :
            ticket?.status === "in_progress" || ticket?.status === "local_fixing";
          return <div key={item.id} className="border-b border-white/10 last:border-0">
            <button onClick={() => select(item)}
              className="flex w-full items-start gap-2.5 rounded-lg p-2.5 text-left hover:bg-white/5">
              <span className="mt-0.5"><DecisionIcon value={item.decision}/></span>
              <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <strong>{item.title}</strong>
                <div className="mt-1 text-xs text-neutral-400">{item.id.slice(0, 8)} · {decisions[item.decision].label}
                  {item.decidedAt && " · " + new Date(item.decidedAt).toLocaleString()}</div>
                {item.decisionNote && <p className="mt-1.5 whitespace-pre-wrap text-neutral-300">{item.decisionNote}</p>}
              </div>
              <ChevronRight size={15} className="mt-0.5 text-neutral-400"/>
            </button>
            {ticket && <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2 pl-9">
              <TicketBadge ticket={ticket} open={openTicket}/>
              <button className="secondary" disabled={!connected || !!syncing || matched}
                onClick={() => void sync(item, ticket)}>
                {syncing === item.id ? "同步中…" : matched ? (approved ? "单子已完成" : "单子修改中") :
                  approved ? "同步通过 · 结单" : "同步打回 · 修改"}
              </button>
            </div>}
          </div>;
        })}
      </div>
    </div>
  </Modal>;
}

function DecisionBar({ item, disabled, decide }: {
  item: Review; disabled: boolean; decide: (value: UiReviewDecision, note?: string) => void;
}) {
  const [note, setNote] = useState(item.decisionNote ?? "");
  const dirty = note.trim() !== (item.decisionNote ?? "");
  return <footer className="flex flex-wrap items-center gap-2 border-t border-white/10 bg-[#1c1c1c] px-3.5 py-3">
    <input aria-label="决策意见" maxLength={8000} disabled={disabled} value={note} onChange={e => setNote(e.target.value)}
      className="h-8 min-w-32 flex-1 rounded-md border border-white/10 bg-neutral-900 px-2.5 outline-none focus:border-white/40"
      placeholder="意见随决策保存（可选）"/>
    <div className="ml-auto flex flex-wrap items-center gap-1.5">
      {item.decision !== "pending" &&
        <button className="mr-1 text-neutral-400 hover:text-white" disabled={disabled}
          onClick={() => decide("pending")}>重置为待评审</button>}
      {UI_REVIEW_DECISIONS.slice(1).map(value => <button key={value} aria-pressed={item.decision === value}
        disabled={disabled || (item.decision === value && !dirty)} onClick={() => decide(value, note.trim())}
        className="flex h-8 items-center gap-1.5 rounded-md border border-white/10 bg-white/5 px-2.5 hover:bg-white/10 aria-pressed:border-white/25 aria-pressed:bg-white/15 aria-pressed:opacity-100">
        <DecisionIcon value={value}/>{decisions[value].label}
      </button>)}
    </div>
  </footer>;
}

export function UiReviewHub({ projectId, items, initialTarget, openTicket }: {
  projectId: string; items: Review[]; initialTarget?: { ticketId: string; create: boolean };
  openTicket: (id: string) => void;
}) {
  const { snapshot, dispatchCommand, connected } = useFlowStore();
  const project = snapshot.projects.find(p => p.id === projectId)?.name ?? projectId;
  const tickets = [...snapshot.teamTickets, ...snapshot.localTempTickets].filter(t => t.projectId === projectId);
  const byTicket = new Map(tickets.map(t => [t.id, t]));
  const hub = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [compact, setCompact] = useState(false);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [priority, setPriority] = useState("");
  const [ticketFilter, setTicketFilter] = useState(initialTarget?.ticketId);
  const filteredTicket = byTicket.get(ticketFilter ?? "");
  const [selected, setSelected] = useState<string>();
  const [dialog, setDialog] = useState<Dialog | undefined>(initialTarget?.create ? "create" : undefined);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [last, setLast] = useState<{ previous: Review; saved: Review }>();
  const busy = saving || !connected;
  const decided = items.filter(item => item.decision !== "pending");
  const hasDemo = items.some(item => item.isDemo);
  const groups = new Map<string, Review[]>();
  const term = query.trim().toLowerCase();
  function matches(item: Review) {
    if (ticketFilter && item.ticketId !== ticketFilter) return false;
    const ticket = byTicket.get(item.ticketId ?? "");
    return (!status || status === item.decision) && (!priority || priority === (ticket?.priority ?? "none")) &&
      (!term || [item.title, item.id, item.ticketId].some(s => s?.toLowerCase().includes(term)));
  }
  for (const item of items) {
    if (!matches(item)) continue;
    const key = item.ticketId ?? (item.isDemo ? "内置示例" : "独立评审");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(item);
  }
  const visible = Array.from(groups.values()).flat();
  const index = Math.max(0, visible.findIndex(item => item.id === selected));
  const current = visible[index];
  const currentTicket = byTicket.get(current?.ticketId ?? "");
  const { images, failed, retry } = useReviewImages(current);
  const undoTarget = last && items.find(i => i.id === last.saved.id && i.before?.id === last.saved.before?.id &&
    i.after?.id === last.saved.after?.id && i.frames.map(f => f.id).join(",") === last.saved.frames.map(f => f.id).join(",") &&
    i.decision === last.saved.decision && i.decidedAt === last.saved.decidedAt);

  function clearFilters() {
    setTicketFilter(undefined);
    setQuery("");
    setPriority("");
    setStatus("");
  }

  function reveal(item: Review) {
    if (!matches(item)) clearFilters();
    if (compact) setCollapsed(true);
    setSelected(item.id);
    setDialog(undefined);
  }

  async function save(action: () => Promise<void>) {
    if (busy) return;
    setSaving(true);
    setSaveFailed(false);
    try {
      await action();
    } catch {
      // dispatchCommand also surfaces the server error in the workbench toast.
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  }

  async function loadDemo() {
    const result = await dispatchCommand({ type: "uiReview.seedDemo", projectId });
    return result.items[0];
  }

  const seed = () => void save(async () => reveal(await loadDemo()));

  function decide(decision: UiReviewDecision, note?: string) {
    void save(async () => {
      const { item } = await dispatchCommand({ type: "uiReview.decide", projectId, itemId: current.id, decision, note });
      setLast({ previous: current, saved: item });
      if (status && status !== decision) setSelected((visible[index + 1] ?? visible[index - 1])?.id);
    });
  }

  function undo() {
    if (!last || !undoTarget) return;
    void save(async () => {
      const { id, decision, decisionNote } = last.previous;
      const { item } = await dispatchCommand({ type: "uiReview.decide", projectId, itemId: id, decision, note: decisionNote });
      setLast(undefined);
      reveal(item);
    });
  }

  function remove(item: Review) {
    void save(async () => {
      await dispatchCommand({ type: "uiReview.delete", projectId, itemId: item.id });
      setSelected((visible[index + 1] ?? visible[index - 1])?.id);
      setDialog(undefined);
    });
  }

  useLayoutEffect(() => {
    const root = hub.current!;
    const observer = new ResizeObserver(([entry]) => {
      const narrow = entry.contentRect.width < 680;
      if (narrow !== compact) {
        setCompact(narrow);
        setCollapsed(narrow);
      }
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [compact]);

  useEffect(() => {
    hub.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [current?.id, collapsed]);

  useEffect(() => {
    function key(e: KeyboardEvent) {
      const root = hub.current;
      if (!root || e.defaultPrevented || e.isComposing || e.altKey || dialog || root.closest("[inert]") ||
        document.querySelector('dialog[open], .popup, .ui-compare[data-expanded="true"]')) return;
      const target = e.target;
      if (target instanceof HTMLElement && (target.closest("input, textarea, [contenteditable=true]") ||
        (target !== document.body && !root.contains(target) && !target.closest(".team-navigation")))) return;
      if (e.ctrlKey || e.metaKey) {
        if (e.key !== "z" || e.shiftKey || !undoTarget) return;
        if (!e.repeat) undo();
      } else if (e.key === "/") {
        setCollapsed(false);
        requestAnimationFrame(() => search.current?.select());
      } else if (e.key === "?") {
        setDialog("help");
      } else if (e.key === "Escape" && compact && !collapsed) {
        setCollapsed(true);
      } else {
        if (target instanceof HTMLSelectElement || e.shiftKey) return;
        const step = e.key === "ArrowLeft" || e.key === "k" ? -1 : e.key === "ArrowRight" || e.key === "j" ? 1 : 0;
        if (!step || !visible[index + step]) return;
        setSelected(visible[index + step].id);
      }
      e.preventDefault();
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  const close = () => { if (!saving) setDialog(undefined); };
  const toggle = () => setCollapsed(v => !v);
  const saveLabel = saving ? "Saving…" : !connected ? "本地连接已断开" : saveFailed ? "保存失败" : "Saved locally";
  return <div ref={hub} role="region" className="flex min-h-0 flex-1 flex-col text-xs" aria-label="UI Review">
    <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-white/10 bg-[#1d1d1d] px-3 py-2">
      <IconButton label={collapsed ? "展开评审侧栏" : "折叠评审侧栏"} aria-expanded={!collapsed} onClick={toggle}>
        {collapsed ? <PanelLeftOpen/> : <PanelLeftClose/>}
      </IconButton>
      <strong className="text-sm @max-[620px]:hidden" title={project}>UI Review</strong>
      {ticketFilter && <button className="secondary" title={"清除单子筛选 · " + ticketFilter} aria-label="清除单子筛选"
        onClick={() => setTicketFilter(undefined)}>仅看本单<X size={13}/></button>}
      <span className="min-w-0 flex-1 truncate text-neutral-400" title={project}>
        <span className="@max-[520px]:hidden">{project}</span>
      </span>
      <span role="status" className="flex items-center gap-1 text-[11px] text-neutral-400">
        {!busy && !saveFailed && <Check size={13} className="text-emerald-300"/>}{saveLabel}
      </span>
      <button className="flex items-center gap-1 rounded-md p-1.5 text-neutral-300 enabled:hover:bg-white/10"
        aria-label="Undo" title="撤销最近决策 (Ctrl + Z)" disabled={!undoTarget || busy} onClick={undo}>
        <Undo2 size={14}/><span className="@max-[520px]:hidden">Undo</span>
      </button>
      <IconButton label="快捷键说明 (?)" onClick={() => setDialog("help")}><Keyboard/></IconButton>
      <button className="secondary" onClick={() => setDialog("decisions")}>
        <ListChecks size={15}/>Decisions <span className="text-neutral-500">|</span> {decided.length}
      </button>
      <button className="primary" aria-label="新建评审项" title="新建评审项" disabled={busy} onClick={() => setDialog("create")}>
        <Plus size={15}/><span className="@max-[520px]:hidden">新建评审项</span>
      </button>
    </header>
    <div className="relative flex min-h-0 flex-1">
      {compact && !collapsed && <button aria-label="收起评审列表" onClick={toggle} className="absolute inset-0 z-10 bg-black/40"/>}
      {!collapsed && <aside aria-label="评审条目" className="flex w-[236px] shrink-0 flex-col border-r border-white/10 bg-[#1a1a1a] pt-2 @max-[680px]:absolute @max-[680px]:inset-y-0 @max-[680px]:z-10 @max-[680px]:shadow-2xl">
        <div className="filter-input">
          <Search size={14}/>
          <input type="search" ref={search} placeholder="搜索标题或 ID" aria-label="搜索标题或 ID" aria-keyshortcuts="/"
            value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => {
              if (!e.nativeEvent.isComposing && (e.key === "Escape" || e.key === "Enter")) {
                if (e.key === "Escape") setQuery("");
                if (compact) setCollapsed(true);
                e.currentTarget.blur();
              }
            }}/>
          <kbd>/</kbd>
        </div>
        <div className="mx-2.5 mb-2 flex gap-1.5 [&_select]:h-7 [&_select]:min-w-0 [&_select]:flex-1 [&_select]:rounded-md [&_select]:border [&_select]:border-white/10 [&_select]:bg-neutral-800 [&_select]:px-1">
          <select aria-label="评审状态" value={status} onChange={e => setStatus(e.target.value)}>
            <option value="">全部状态</option>
            {UI_REVIEW_DECISIONS.map(d => <option key={d} value={d}>{decisions[d].label}</option>)}
          </select>
          <select aria-label="优先级" value={priority} onChange={e => setPriority(e.target.value)}>
            <option value="">全部优先级</option>
            {PRIORITIES.map(p => <option key={p}>{p}</option>)}
            <option value="none">无优先级</option>
          </select>
        </div>
        <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" aria-label="分组评审列表">
          {Array.from(groups, ([name, group]) => {
            const ticket = byTicket.get(name);
            return <section key={name}>
              <h3 className="mt-2 flex items-center gap-1.5 px-2 py-1.5 text-[11px] font-medium text-neutral-400">
                {ticket && <span className="font-mono text-neutral-300">{ticket.priority}</span>}
                {ticket ? <button className="truncate text-left hover:underline" title={ticket.title}
                  onClick={() => openTicket(ticket.id)}>{name} · {ticket.title}</button> : <span>{name}</span>}
                <span className="ml-auto">{group.length}</span>
              </h3>
              {group.map(item => <button key={item.id} aria-current={item.id === current?.id}
                className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left hover:bg-white/5 aria-current:bg-white/10"
                title={item.title + " · " + decisions[item.decision].label + "\n" + item.id}
                onClick={() => reveal(item)}>
                <DecisionIcon value={item.decision}/>
                <span className="sr-only">{decisions[item.decision].label}</span>
                <span className="min-w-0">
                  <span className="block truncate font-medium">{item.title}</span>
                  <span className="mt-0.5 block font-mono text-[10px] text-neutral-400">{item.id.slice(0, 8)}</span>
                </span>
              </button>)}
            </section>;
          })}
          {!visible.length && <p className="empty-note">{items.length ? "未找到匹配项" : "暂无评审项"}</p>}
        </nav>
        <div className="border-t border-white/10 p-2.5">
          <button className="secondary w-full" disabled={busy} onClick={() => hasDemo ? setDialog("reset") : seed()}>
            <Sparkles size={14}/>{hasDemo ? "重置内置示例" : "载入内置示例"}
          </button>
        </div>
      </aside>}
      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto">
        {current ? <>
          <div className="shrink-0 border-b border-white/10 bg-[#1c1c1c] px-3.5 py-3">
            <div className="flex flex-wrap items-center gap-1">
              <span className="mr-1 flex items-center gap-1.5" title={decisions[current.decision].label}>
                <DecisionIcon value={current.decision}/>
                <span className={decisions[current.decision].color}>{decisions[current.decision].label}</span>
              </span>
              <h2 className="min-w-24 flex-1 truncate text-sm font-semibold" title={current.title}>{current.title}</h2>
              <IconButton label="编辑评审项" disabled={busy} onClick={() => setDialog({ type: "edit", item: current })}><Pencil/></IconButton>
              <IconButton label="删除评审项" disabled={busy} onClick={() => setDialog({ type: "delete", item: current })}><Trash2/></IconButton>
              <div className="ml-1 flex items-center gap-1.5 border-l border-white/10 pl-2">
                <IconButton label="上一项" disabled={!index} onClick={() => setSelected(visible[index - 1].id)}><ChevronLeft/></IconButton>
                <span className="tabular-nums" aria-live="polite">{index + 1} / {visible.length}</span>
                <IconButton label="下一项" disabled={index + 1 === visible.length}
                  onClick={() => setSelected(visible[index + 1].id)}><ChevronRight/></IconButton>
              </div>
            </div>
            <div className="mt-1.5 flex items-start gap-2 text-neutral-400">
              {currentTicket ? <TicketBadge ticket={currentTicket} open={openTicket}/> :
                <span title={current.id} className="shrink-0 select-text font-mono">{current.id.slice(0, 8)}</span>}
              <p className="max-h-16 select-text overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{current.description}</p>
            </div>
          </div>
          <div className="relative flex min-h-[260px] flex-1">
            <UiCompareCanvas before={images?.before} after={images?.after}/>
            {!images && <div className="absolute inset-0 flex items-center justify-center gap-2 bg-neutral-900 text-neutral-400">
              {failed ? <>截图加载失败<button className="secondary" onClick={retry}>重试</button></> : "正在读取截图…"}
            </div>}
          </div>
          <DecisionBar key={current.id + current.updatedAt} item={current} disabled={busy || !images} decide={decide}/>
        </> : <div className="m-auto flex flex-col items-center gap-3 p-5 text-center">
          <GalleryHorizontal className="text-neutral-400" size={30}/>
          {filteredTicket && <TicketBadge ticket={filteredTicket} open={openTicket}/>}
          <h2 className="text-base font-semibold">{items.length || ticketFilter ? "没有匹配的评审项" : "对比 UI 变更"}</h2>
          {items.length || ticketFilter ? <button className="secondary" onClick={clearFilters}>清除筛选</button> :
            <>
              <p className="text-neutral-400">上传 Before 与 After 截图，或载入示例体验三种对比模式。</p>
              <button className="secondary" disabled={busy} onClick={seed}><Sparkles size={14}/>体验内置示例</button>
            </>}
        </div>}
      </div>
    </div>
    {(dialog === "create" || typeof dialog === "object" && dialog.type === "edit") &&
      <UiReviewFormDialog projectId={projectId} tickets={tickets} close={close}
        initialTicket={dialog === "create" && filteredTicket && "epicId" in filteredTicket ? filteredTicket : undefined}
        item={dialog === "create" ? undefined : dialog.item} images={dialog === "create" ? undefined : images}
        loadDemo={hasDemo ? undefined : loadDemo}
        onSaved={item => { setSaveFailed(false); reveal(item); }}/>}
    {(dialog === "reset" || typeof dialog === "object" && dialog.type === "delete") &&
      <Modal title={dialog === "reset" ? "重置内置示例" : "删除评审项"} close={close}>
        <div className="form-body">
          <p className="confirm-copy">{dialog === "reset" ? "重新载入将清除本项目示例上的修改和决策。自行创建的评审项会保留。" :
            "确定删除「" + dialog.item.title + "」及其截图和决策？删除后无法撤销。"}</p>
          {saveFailed && <p role="alert" className="error-text">操作失败，请重试。</p>}
          <footer>
            <button className="secondary" disabled={saving} onClick={close}>取消</button>
            <button className="destructive" disabled={busy} onClick={() => dialog === "reset" ? seed() : remove(dialog.item)}>
              {dialog === "reset" ? "重置示例" : "确认删除"}
            </button>
          </footer>
        </div>
      </Modal>}
    {dialog === "decisions" && <DecisionsPanel project={project} items={decided} close={close} select={reveal}
      byTicket={byTicket} openTicket={openTicket}/>}
    {dialog === "help" && <Modal title="UI 评审快捷键" close={close}>
      <div className="form-body">
        {shortcuts.map(([label, keys]) => <div key={label} className="flex items-center">{label}<kbd>{keys}</kbd></div>)}
      </div>
    </Modal>}
  </div>;
}
