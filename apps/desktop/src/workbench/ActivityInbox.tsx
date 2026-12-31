import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bell, Check, CheckCheck, ChevronDown, CircleAlert, CircleDot, ListFilter, Mail, MailOpen, Search, Users, X,
} from "lucide-react";
import type {
  AgentSessionRecord, DecisionGateRecord, TeamRoomRecord,
} from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, openChat, openRoom, report } from "./actions";
import { dismissActivity, markRead, markSessionsRead, markUnread, useActivity } from "./activity";
import { useDesk, type ActivityStatusFilter } from "./desk";
import { openNotice, useNoticeTarget } from "./notifications";
import { useDecisionDraft } from "./pendingDrafts";
import { isRequestFilter, requestLabels, sessionRequests, type SessionRequest } from "./sessionRequests";
import { requestTitle, sessionIssueLookup, type SessionIssue } from "./sessionRows";
import { chatTitle, worktreeName } from "./tabs";
import { Action, AgentIcon, Avatar, IconButton, Popup, relativeTime } from "./ui";
import "./activityInbox.css";

type ActivityEntry = {
  key: string;
  entityId: string;
  title: string;
  preview: string;
  context: string;
  updatedAt: string;
  todo: boolean;
  read: boolean;
  status: "attention" | "done" | "failed" | "running" | "idle";
  issue?: SessionIssue;
  badge?: string;
  requests: SessionRequest[];
} & (
  | { kind: "gate"; gate: DecisionGateRecord }
  | { kind: "session"; session: AgentSessionRecord }
  | { kind: "room"; room: TeamRoomRecord }
);

const statusLabels: Record<ActivityStatusFilter, string> = {
  all: "全部状态",
  attention: "待回应",
  ...requestLabels,
  failed: "异常",
  done: "已完成",
};

function InlineGateDecision({ gate, source }: {
  gate: DecisionGateRecord; source?: Extract<ActivityEntry, { kind: "room" | "session" }>;
}) {
  const [note, setNote] = useDecisionDraft(gate);
  const [busy, setBusy] = useState(false);
  const live = useFlowStore(s => s.socketSnapshot?.decisionGates.some(g => g.id === gate.id &&
    g.projectId === gate.projectId && g.sourceType === gate.sourceType && g.sourceId === gate.sourceId && g.status === "needs_you"));
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView({ block: "nearest" });
  }, []);
  const resolve = async (optionId: string) => {
    if (busy || !live) return;
    setBusy(true);
    try {
      await flow().dispatchCommand({
        type: "gate.resolve",
        gateId: gate.id,
        optionId,
        note: note.trim() || undefined,
      });
    } finally {
      setBusy(false);
    }
  };
  return <div className="decision activity-gate-panel" ref={panel} role="region" tabIndex={-1} aria-label={gate.title}
    onClick={e => e.stopPropagation()}>
    <strong>{gate.title}</strong>
    {source && <button type="button" className="secondary" disabled={!live} onClick={() => openNotice({
      kind: source.kind, id: source.entityId, failed: false,
      worktreeId: source.kind === "room" ? source.room.worktreeId : source.session.worktreeId,
    })}>{source.kind === "room" ? "打开群聊" : "打开会话"}</button>}
    {gate.question && <p className="activity-gate-question">{gate.question}</p>}
    {gate.evidenceSummary && <pre className="activity-gate-evidence">{gate.evidenceSummary}</pre>}
    <textarea
      value={note}
      rows={2}
      aria-label="决定说明（可选）"
      placeholder="添加决定说明（可选）"
      onChange={e => setNote(e.target.value)}
    />
    <div className="activity-gate-options">
      {gate.options.map(option => <button
        key={option.id}
        type="button"
        disabled={busy || !live}
        className="activity-gate-option"
        onClick={() => report(resolve(option.id))}
      >
        <strong>{option.label}{option.recommended ? " · 推荐" : ""}</strong>
        {option.description && <span>{option.description}</span>}
      </button>)}
    </div>
  </div>;
}

export function ActivityInbox() {
  const snap = useFlowStore(s => s.snapshot);
  const connected = useFlowStore(s => !!s.socketSnapshot);
  const selectedWtId = useFlowStore(s => s.selectedWorktreeId);
  const activeTabId = useDesk(s => {
    const layout = selectedWtId ? s.layouts[selectedWtId] : undefined;
    return layout ? layout.groups[layout.focused]?.active : undefined;
  });
  const unread = useActivity(s => s.unread);
  const dismissed = useActivity(s => s.dismissed);
  const unreadOnly = useDesk(s => s.prefs.activityUnreadOnly);
  const statusFilter = useDesk(s => s.prefs.activityStatusFilter);
  const gateTarget = useNoticeTarget(s => s.target?.kind === "gate" ? s.target : undefined);

  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [openedKey, setOpenedKey] = useState<string | null>(null);
  const [expandedGateId, setExpandedGateId] = useState<string | null>(null);
  // Rows read while Unreads-only is active stay visible (styled as read) until leaving or toggling the filter.
  const [keptWhileUnreadOnly, setKeptWhileUnreadOnly] = useState<Set<string>>(() => new Set());
  const searchInputRef = useRef<HTMLInputElement>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);

  const entries = useMemo<ActivityEntry[]>(() => {
    const projects = new Map(snap.projects.map(p => [p.id, p]));
    const worktrees = new Map(snap.worktrees.map(w => [w.id, w]));
    const unreadSet = new Set(unread);
    const list: ActivityEntry[] = [];

    const pending = sessionRequests(snap);
    const issueFor = sessionIssueLookup(snap);
    const linkedGates = new Set<string>();
    for (const item of [...snap.agentSessions, ...snap.teamRooms]) {
      const room = "topic" in item;
      const requests = pending(item);
      for (const request of requests) if (request.gate) linkedGates.add(request.gate.id);
      const first = requests[0];
      const isUnread = unreadSet.has(item.id);
      const dismissedAt = dismissed[item.id];
      if (!first && !isUnread && dismissedAt && item.updatedAt <= dismissedAt && item.status !== "running") continue;
      const project = projects.get(item.projectId);
      const wt = worktrees.get(item.worktreeId);
      const bot = !room && item.botId ? snap.roleBots.find(b => b.id === item.botId) : undefined;
      const issue = !room ? issueFor(item, !!first) : undefined;
      const done = room ? item.status === "converged" :
        item.lastMessageStatus ? item.lastMessageStatus === "completed" : !!item.lastTurnCompletedAt;
      const status = first ? "attention" : issue ? "failed" : item.status === "running" ? "running" : done ? "done" : "idle";
      list.push({
        ...room ? { kind: "room" as const, room: item } : { kind: "session" as const, session: item },
        key: (room ? "room:" : "session:") + item.id,
        entityId: item.id,
        title: room ? item.name : first ? requestTitle(snap, item, bot) : chatTitle(item, bot),
        preview: first?.text ?? (room ? item.deliverableSummary || item.topic || "群聊讨论"
          : item.lastError || item.lastMessage || "暂无消息"),
        context: [wt ? worktreeName(wt) : undefined, project?.name].filter(Boolean).join(" · "),
        updatedAt: item.updatedAt,
        todo: !!first,
        read: !isUnread,
        status,
        issue,
        requests,
        badge: first?.status ?? issue ?? (status === "running" ? room ? "讨论中" : "运行中" : status === "done" ? "已完成" : undefined),
      });
    }

    for (const gate of snap.decisionGates) {
      if (gate.status !== "needs_you" || linkedGates.has(gate.id)) continue;
      const project = projects.get(gate.projectId);
      list.push({
        kind: "gate",
        key: "gate:" + gate.id,
        entityId: gate.id,
        title: gate.title,
        preview: gate.question || gate.evidenceSummary || "等待你的决策",
        context: [project?.name, gate.sourceType].filter(Boolean).join(" · "),
        updatedAt: gate.createdAt,
        todo: true,
        read: false,
        status: "attention",
        badge: requestLabels.decision,
        gate,
        requests: [],
      });
    }

    // Order: to-dos first, then unread, then read; newest first inside each group.
    const rank = (entry: ActivityEntry) => entry.todo ? 0 : !entry.read ? 1 : 2;
    list.sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt));
    return list;
  }, [snap, unread, dismissed]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const subtype = isRequestFilter(statusFilter) ? requestLabels[statusFilter] : undefined;
    const matches = !subtype ? entries : entries.flatMap((entry): ActivityEntry[] => {
      if (entry.kind === "gate") return subtype === requestLabels.decision ? [entry] : [];
      const requests = entry.requests.filter(r => r.status === subtype);
      return requests.length ? [{ ...entry, requests, preview: requests[0].text, badge: subtype }] : [];
    });
    return matches.filter(entry => {
      if (unreadOnly && !entry.todo && entry.read && !keptWhileUnreadOnly.has(entry.key)) return false;
      if (statusFilter === "attention" && !entry.todo) return false;
      if (statusFilter === "done" && entry.status !== "done") return false;
      if (statusFilter === "failed" && !entry.issue) return false;
      if (q) {
        const hay = [entry.title, entry.preview, entry.context, entry.badge, entry.issue, entry.todo ? "待回应" : "",
          ...entry.requests.map(r => r.status + " " + r.text)].join("\n").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [entries, unreadOnly, keptWhileUnreadOnly, statusFilter, query]);

  useEffect(() => {
    if (gateTarget?.kind !== "gate") return;
    const hasTarget = (e: ActivityEntry) => e.kind === "gate" ? e.gate.id === gateTarget.id :
      e.requests.some(r => r.gate?.id === gateTarget.id);
    const entry = entries.find(hasTarget);
    if (!entry) return;
    if (!shown.some(hasTarget)) {
      setQuery("");
      if (statusFilter !== "all" && statusFilter !== "attention" && statusFilter !== "decision") {
        desk().configure({ activityStatusFilter: "attention" });
      }
    }
    setExpandedGateId(gateTarget.id);
    setOpenedKey(entry.key);
    useNoticeTarget.setState({ target: undefined });
  }, [gateTarget, entries, shown, statusFilter]);

  const pickable = useMemo(() => shown.filter(e => !e.todo), [shown]);
  const pickableKeys = useMemo(() => new Set(pickable.map(e => e.key)), [pickable]);
  const activePicked = useMemo(() => [...picked].filter(k => pickableKeys.has(k)), [picked, pickableKeys]);
  const pickedEntries = useMemo(() => {
    const set = new Set(activePicked);
    return pickable.filter(e => set.has(e.key));
  }, [activePicked, pickable]);

  const allPicked = pickable.length > 0 && activePicked.length === pickable.length;
  const somePicked = activePicked.length > 0 && activePicked.length < pickable.length;

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = somePicked;
  }, [somePicked]);

  const hasUnreadNews = entries.some(e => e.kind !== "gate" && !e.read);
  // Keep just-read rows in place without counting them as unread or pending.
  const count = unreadOnly ? shown.filter(e => e.todo || !e.read).length : shown.length;
  const todoCount = shown.reduce((count, e) => count + (e.kind === "gate" ? 1 : e.requests.length), 0);
  const pickedHasUnread = pickedEntries.some(e => !e.read);
  const pickedHasRead = pickedEntries.some(e => e.read);
  const readCount = pickable.filter(e => e.read).length;

  const setUnreadOnly = (next: boolean) => {
    setKeptWhileUnreadOnly(new Set());
    desk().configure({ activityUnreadOnly: next });
  };
  const setStatusFilter = (next: ActivityStatusFilter) => {
    desk().configure({ activityStatusFilter: next });
  };
  const clearFilters = () => {
    setQuery("");
    setSearchOpen(false);
    setUnreadOnly(false);
    setStatusFilter("all");
  };

  const togglePickAll = () => {
    if (allPicked) setPicked(new Set());
    else setPicked(new Set(pickable.map(e => e.key)));
  };
  const pickPreset = (preset: "all" | "none" | "read" | "unread") => {
    if (preset === "none") return setPicked(new Set());
    if (preset === "all") return setPicked(new Set(pickable.map(e => e.key)));
    setPicked(new Set(pickable.filter(e => preset === "read" ? e.read : !e.read).map(e => e.key)));
  };
  const toggleRowPick = (key: string) => {
    setPicked(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const runBulk = (action: "read" | "unread" | "clear") => {
    if (!pickedEntries.length) return;
    if (action === "read") {
      if (unreadOnly) setKeptWhileUnreadOnly(prev => new Set([...prev, ...pickedEntries.map(e => e.key)]));
      markSessionsRead(pickedEntries.map(e => e.entityId));
    } else if (action === "unread") {
      markUnread(pickedEntries.map(e => e.entityId));
    } else {
      dismissActivity(pickedEntries.map(e => ({ id: e.entityId, updatedAt: e.updatedAt })));
    }
    setPicked(new Set());
  };

  const handleOpen = (entry: ActivityEntry, request = entry.requests[0]) => {
    setOpenedKey(entry.key);
    const gate = entry.kind === "gate" ? entry.gate : request?.gate;
    if (gate) {
      setExpandedGateId(curr => curr === gate.id ? null : gate.id);
      return;
    }
    if (entry.kind === "gate") return;
    if (unreadOnly && !entry.read) {
      setKeptWhileUnreadOnly(prev => new Set([...prev, entry.key]));
    }
    if (request) return openNotice(request.target);
    markRead(entry.entityId);
    if (entry.kind === "room") openRoom(entry.room);
    else openChat(entry.session.worktreeId, entry.session.id);
  };

  const isFiltered = unreadOnly || statusFilter !== "all" || query.trim().length > 0;
  const focusedKey = activeTabId
    ? (snap.teamRooms.some(r => r.id === activeTabId) ? "room:" : "session:") + activeTabId
    : null;
  const selectedKey = openedKey && shown.some(e => e.key === openedKey) ? openedKey : focusedKey;

  return <div className="activity-inbox" aria-label="活动收件箱">
    <div className="activity-header">
      <strong className="activity-title">活动</strong>
      <div className="activity-counts" role="status">
        <span className="activity-count" aria-label={`共 ${count} 条活动`}>{count} 条</span>
        {todoCount > 0 && <span className="activity-badge is-attention">
          待回应 · {todoCount} 项请求{!connected && " · 重连中"}
        </span>}
      </div>
      <div className="spacer"/>
      <IconButton
        label="全部标为已读"
        disabled={!hasUnreadNews}
        onClick={() => {
          if (unreadOnly) {
            setKeptWhileUnreadOnly(prev => new Set([...prev, ...entries.filter(e => !e.todo && !e.read).map(e => e.key)]));
          }
          markRead();
        }}
      >
        <CheckCheck/>
      </IconButton>
    </div>

    <div className="activity-toolbar">
      <div className="activity-select-group">
        <label className="activity-select-check" title="选择活动条目">
          <input
            ref={selectAllRef}
            type="checkbox"
            checked={allPicked}
            disabled={pickable.length === 0}
            aria-label="选择活动条目"
            onChange={togglePickAll}
          />
        </label>
        <Popup
          label="按条件选择"
          className="activity-select-caret"
          trigger={<ChevronDown size={12}/>}
          width={156}
          disabled={pickable.length === 0}
        >
          <Action hint={String(pickable.length)} onClick={() => pickPreset("all")}>全选</Action>
          <Action disabled={activePicked.length === 0} onClick={() => pickPreset("none")}>取消选择</Action>
          <hr/>
          <Action hint={String(readCount)} disabled={readCount === 0} onClick={() => pickPreset("read")}>选择已读</Action>
          <Action hint={String(pickable.length - readCount)} disabled={pickable.length - readCount === 0} onClick={() => pickPreset("unread")}>选择未读</Action>
        </Popup>
      </div>

      {activePicked.length > 0 ? <>
        <span className="activity-picked-label truncate">已选 {activePicked.length} 项</span>
        <IconButton label="标为已读" disabled={!pickedHasUnread} onClick={() => runBulk("read")}><Check/></IconButton>
        <IconButton label="标为未读" disabled={!pickedHasRead} onClick={() => runBulk("unread")}><Mail/></IconButton>
        <button type="button" className="activity-bulk-clear" onClick={() => runBulk("clear")}>
          <X size={12}/>清除
        </button>
      </> : <>
        <button
          type="button"
          className="activity-chip"
          aria-pressed={unreadOnly}
          title={unreadOnly ? "包含已读活动" : "显示未读活动和所有待回应请求"}
          onClick={() => setUnreadOnly(!unreadOnly)}
        >
          未读与待办
        </button>
        <Popup
          label="按状态筛选"
          className={"activity-chip" + (statusFilter !== "all" ? " is-active" : "")}
          trigger={<><ListFilter size={12}/><span>{statusFilter === "all" ? "筛选" : statusLabels[statusFilter]}</span></>}
          width={156}
        >
          {(Object.keys(statusLabels) as ActivityStatusFilter[]).map(id => (
            <Action key={id} checked={statusFilter === id} onClick={() => setStatusFilter(id)}>{statusLabels[id]}</Action>
          ))}
        </Popup>
        <div className="spacer"/>
        <IconButton
          label={searchOpen || query ? "关闭搜索" : "搜索活动"}
          aria-pressed={searchOpen || query.length > 0}
          onClick={() => {
            if (searchOpen || query) {
              setSearchOpen(false);
              setQuery("");
            } else {
              setSearchOpen(true);
              requestAnimationFrame(() => searchInputRef.current?.focus());
            }
          }}
        >
          <Search/>
        </IconButton>
      </>}
    </div>

    {(searchOpen || query.length > 0) && <div className="filter-input activity-search">
      <Search size={13}/>
      <input
        ref={searchInputRef}
        aria-label="搜索活动"
        placeholder="搜索标题、内容或项目"
        value={query}
        onChange={e => setQuery(e.target.value)}
        onKeyDown={e => {
          if (e.key === "Escape") {
            setQuery("");
            setSearchOpen(false);
          }
        }}
      />
      {query && <IconButton label="清空搜索" onClick={() => setQuery("")}><X/></IconButton>}
    </div>}

    <div className="side-scroll activity-list" role="list" aria-label="活动列表">
      {shown.map(entry => {
        const isPicked = !entry.todo && picked.has(entry.key);
        const firstGate = entry.kind === "gate" ? entry.gate : entry.requests[0]?.gate;
        const expanded = entry.kind === "gate" ? entry.gate : entry.requests.find(r => r.gate?.id === expandedGateId)?.gate;
        const isSelected = selectedKey === entry.key;
        const bot = entry.kind === "session" ? snap.roleBots.find(b => b.id === entry.session.botId) : undefined;
        const isRead = !entry.todo && entry.read;
        return <div
          key={entry.key}
          role="listitem"
          data-activity-key={entry.key}
          className={"activity-item hover-row" + (isSelected ? " selected" : "") + (isRead ? " is-read" : " is-unread") + (isPicked ? " is-picked" : "")}
        >
          {!entry.todo && <label
            className="activity-row-check"
            onClick={e => e.stopPropagation()}
            title={isPicked ? "取消选择" : "选择此条目"}
          >
            <input
              type="checkbox"
              checked={isPicked}
              aria-label={`选择 ${entry.title}`}
              onChange={() => toggleRowPick(entry.key)}
            />
          </label>}
          <button
            type="button"
            className="activity-item-btn"
            disabled={!connected && entry.todo && !firstGate}
            aria-current={isSelected || undefined}
            aria-expanded={firstGate && firstGate.id === expandedGateId}
            title={entry.title + "\n" + entry.preview + "\n" + entry.context}
            onClick={() => handleOpen(entry)}
          >
            <span className="activity-avatar" aria-hidden="true">
              {entry.kind === "gate" ? <Bell size={16}/>
                : entry.kind === "room" ? <Users size={16}/>
                : bot ? <Avatar bot={bot} size={22}/>
                : <AgentIcon id={entry.session.providerId} size={18}/>}
            </span>
            <span className="activity-item-body">
              <span className="activity-item-head">
                <strong className="truncate">{entry.title}</strong>
                {entry.badge && <span className={"activity-badge is-" + entry.status}>{entry.badge}</span>}
                <time>{relativeTime(entry.updatedAt)}</time>
              </span>
              <span className="activity-item-preview truncate">
                {entry.requests.length > 1 && "1 · "}{entry.preview}
              </span>
              <span className="activity-item-context">
                {unreadOnly && isRead && <span className="activity-kept">已读暂留</span>}
                {entry.issue && <CircleAlert size={11} className="is-failed"/>}
                {entry.issue && entry.todo && <span className="is-failed">{entry.issue}</span>}
                {entry.status === "running" && <span className="ai-spinner" aria-hidden="true"/>}
                {!entry.read && entry.kind !== "gate" ? <span className="message-dot" title="未读" aria-label="未读"/>
                  : !entry.issue && entry.status !== "running" && <CircleDot size={10} className="is-muted"/>}
                <span className="truncate">{entry.context || "工作区"}</span>
              </span>
            </span>
          </button>
          {entry.requests.slice(1).map((request, index) => <button type="button"
            key={request.target.kind + request.target.id} className="activity-extra-request"
            disabled={!connected && !request.gate}
            aria-label={entry.title + " · " + (index + 2) + " · " + request.status + " · " + request.text}
            aria-expanded={request.gate && request.gate.id === expandedGateId}
            title={request.text} onClick={() => handleOpen(entry, request)}>
            <span className="activity-badge is-attention">{request.status}</span>
            <span className="truncate">{index + 2} · {request.text}</span>
          </button>)}
          {entry.kind !== "gate" && <div className="activity-row-actions" onClick={e => e.stopPropagation()}>
            <IconButton
              label={entry.read ? "标为未读" : "标为已读"}
              onClick={() => {
                if (entry.read) {
                  markUnread(entry.entityId);
                } else {
                  if (unreadOnly) setKeptWhileUnreadOnly(prev => new Set([...prev, entry.key]));
                  markRead(entry.entityId);
                }
              }}
            >
              {entry.read ? <Mail/> : <MailOpen/>}
            </IconButton>
            {!entry.todo && <IconButton
              label="从活动列表清除"
              onClick={() => dismissActivity([{ id: entry.entityId, updatedAt: entry.updatedAt }])}
            >
              <X/>
            </IconButton>}
          </div>}
          {expanded && expandedGateId === expanded.id && <InlineGateDecision key={expanded.id} gate={expanded}
            source={entry.kind === "gate" ? undefined : entry}/>}
        </div>;
      })}

      {shown.length === 0 && <div className="activity-empty">
        <div className="activity-empty-icon"><Check size={16}/></div>
        <p>{query.trim() ? "没有匹配的活动" : statusFilter !== "all" ? "当前筛选下暂无活动" : unreadOnly ? "没有未读活动或待办" : "暂无活动"}</p>
        {isFiltered && <button type="button" className="secondary" onClick={clearFilters}>清除筛选</button>}
      </div>}
    </div>
  </div>;
}
