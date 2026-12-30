import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bell, Check, CheckCheck, ChevronDown, CircleAlert, CircleDot, ListFilter, Mail, MailOpen, Search, Users, X,
} from "lucide-react";
import type {
  AgentApproval, AgentSessionRecord, DecisionGateRecord, TeamRoomRecord,
} from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, openChat, openRoom, report } from "./actions";
import { dismissActivity, markRead, markSessionsRead, markUnread, useActivity } from "./activity";
import { useDesk, type ActivityStatusFilter } from "./desk";
import { openNotice, useNoticeTarget } from "./notifications";
import { useDecisionDraft } from "./pendingDrafts";
import { worktreeName } from "./tabs";
import { Action, AgentIcon, Avatar, IconButton, Popup, relativeTime } from "./ui";
import "./activityInbox.css";

type ActivityEntry =
  | {
      kind: "approval";
      key: string;
      entityId: string;
      title: string;
      preview: string;
      context: string;
      updatedAt: string;
      todo: true;
      read: false;
      status: "attention";
      badge: string;
      approval: AgentApproval;
      session: AgentSessionRecord;
    }
  | {
      kind: "gate";
      key: string;
      entityId: string;
      title: string;
      preview: string;
      context: string;
      updatedAt: string;
      todo: true;
      read: false;
      status: "attention";
      badge: string;
      gate: DecisionGateRecord;
    }
  | {
      kind: "session";
      key: string;
      entityId: string;
      title: string;
      preview: string;
      context: string;
      updatedAt: string;
      todo: false;
      read: boolean;
      status: "done" | "failed" | "running";
      badge?: string;
      session: AgentSessionRecord;
    }
  | {
      kind: "room";
      key: string;
      entityId: string;
      title: string;
      preview: string;
      context: string;
      updatedAt: string;
      todo: false;
      read: boolean;
      status: "done" | "failed" | "running";
      badge?: string;
      room: TeamRoomRecord;
    };

const statusLabels: Record<ActivityStatusFilter, string> = {
  all: "全部状态",
  attention: "需要你",
  done: "已完成",
  failed: "失败",
};

function InlineGateDecision({ gate }: { gate: DecisionGateRecord }) {
  const [note, setNote] = useDecisionDraft(gate);
  const [busy, setBusy] = useState(false);
  const resolve = async (optionId: string) => {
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
  return <div className="activity-gate-panel" onClick={e => e.stopPropagation()}>
    {gate.question && <p className="activity-gate-question">{gate.question}</p>}
    {gate.evidenceSummary && <pre className="activity-gate-evidence">{gate.evidenceSummary}</pre>}
    <textarea
      value={note}
      rows={2}
      placeholder="添加决定说明（可选）"
      onChange={e => setNote(e.target.value)}
    />
    <div className="activity-gate-options">
      {gate.options.map(option => <button
        key={option.id}
        type="button"
        disabled={busy}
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

  useEffect(() => {
    if (gateTarget?.kind === "gate") {
      setExpandedGateId(gateTarget.id);
      setOpenedKey("gate:" + gateTarget.id);
      useNoticeTarget.setState({ target: undefined });
    }
  }, [gateTarget]);

  const entries = useMemo<ActivityEntry[]>(() => {
    const projects = new Map(snap.projects.map(p => [p.id, p]));
    const worktrees = new Map(snap.worktrees.map(w => [w.id, w]));
    const unreadSet = new Set(unread);
    const list: ActivityEntry[] = [];

    for (const approval of snap.agentApprovals ?? []) {
      const session = snap.agentSessions.find(s => s.id === approval.sessionId);
      if (!session) continue;
      const project = projects.get(session.projectId);
      const wt = worktrees.get(session.worktreeId);
      list.push({
        kind: "approval",
        key: "approval:" + approval.id,
        entityId: approval.id,
        title: approval.title,
        preview: session.title,
        context: [project?.name, wt ? worktreeName(wt) : undefined].filter(Boolean).join(" · "),
        updatedAt: session.updatedAt,
        todo: true,
        read: false,
        status: "attention",
        badge: approval.questions ? "待回答" : "待审批",
        approval,
        session,
      });
    }

    for (const gate of snap.decisionGates) {
      if (gate.status !== "needs_you") continue;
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
        badge: "待决策",
        gate,
      });
    }

    for (const session of snap.agentSessions) {
      const isUnread = unreadSet.has(session.id);
      const dismissedAt = dismissed[session.id];
      if (!isUnread && dismissedAt && session.updatedAt <= dismissedAt && session.status !== "running") continue;
      const project = projects.get(session.projectId);
      const wt = worktrees.get(session.worktreeId);
      const status = session.status === "error" ? "failed" : session.status === "running" ? "running" : "done";
      list.push({
        kind: "session",
        key: "session:" + session.id,
        entityId: session.id,
        title: session.title,
        preview: session.lastError || session.lastMessage || "暂无消息",
        context: [project?.name, wt ? worktreeName(wt) : undefined].filter(Boolean).join(" · "),
        updatedAt: session.updatedAt,
        todo: false,
        read: !isUnread,
        status,
        badge: status === "running" ? "运行中" : status === "failed" ? "失败" : undefined,
        session,
      });
    }

    for (const room of snap.teamRooms) {
      const isUnread = unreadSet.has(room.id);
      const dismissedAt = dismissed[room.id];
      if (!isUnread && dismissedAt && room.updatedAt <= dismissedAt && room.status !== "running") continue;
      const project = projects.get(room.projectId);
      const wt = worktrees.get(room.worktreeId);
      const status = room.status === "running" ? "running" : "done";
      list.push({
        kind: "room",
        key: "room:" + room.id,
        entityId: room.id,
        title: room.name,
        preview: room.deliverableSummary || room.topic || "群聊讨论",
        context: [project?.name, wt ? worktreeName(wt) : undefined].filter(Boolean).join(" · "),
        updatedAt: room.updatedAt,
        todo: false,
        read: !isUnread,
        status,
        badge: status === "running" ? "讨论中" : undefined,
        room,
      });
    }

    // Order: to-dos first, then unread, then read; newest first inside each group.
    const rank = (entry: ActivityEntry) => entry.todo ? 0 : !entry.read ? 1 : 2;
    list.sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt));
    return list;
  }, [snap, unread, dismissed]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter(entry => {
      if (unreadOnly && !entry.todo && entry.read && !keptWhileUnreadOnly.has(entry.key)) return false;
      if (statusFilter === "attention" && !entry.todo) return false;
      if (statusFilter === "done" && entry.status !== "done") return false;
      if (statusFilter === "failed" && entry.status !== "failed") return false;
      if (q) {
        const hay = `${entry.title}\n${entry.preview}\n${entry.context}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [entries, unreadOnly, keptWhileUnreadOnly, statusFilter, query]);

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

  const hasUnreadNews = entries.some(e => !e.todo && !e.read);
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

  const handleOpen = (entry: ActivityEntry) => {
    setOpenedKey(entry.key);
    if (entry.kind === "gate") {
      setExpandedGateId(curr => curr === entry.gate.id ? null : entry.gate.id);
      return;
    }
    if (entry.kind === "approval") {
      openNotice({
        kind: entry.approval.questions ? "question" : "approval",
        id: entry.approval.id,
        sessionId: entry.session.id,
        worktreeId: entry.session.worktreeId,
      });
      return;
    }
    if (unreadOnly && !entry.read) {
      setKeptWhileUnreadOnly(prev => new Set([...prev, entry.key]));
    }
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
      <span className="activity-count" aria-label={`共 ${shown.length} 项活动`}>{shown.length}</span>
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
          title={unreadOnly ? "显示全部活动" : "仅显示未读与待处理"}
          onClick={() => setUnreadOnly(!unreadOnly)}
        >
          仅看未读
        </button>
        <Popup
          label="按状态筛选"
          className={"activity-chip" + (statusFilter !== "all" ? " is-active" : "")}
          trigger={<><ListFilter size={12}/><span>{statusFilter === "all" ? "筛选" : statusLabels[statusFilter]}</span></>}
          width={156}
        >
          {(["all", "attention", "done", "failed"] as const).map(id => (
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
        const isPicked = picked.has(entry.key);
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
            onClick={() => handleOpen(entry)}
          >
            <span className="activity-avatar" aria-hidden="true">
              {entry.kind === "approval" ? <AgentIcon id={entry.session.providerId} size={18}/>
                : entry.kind === "gate" ? <Bell size={16}/>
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
              <span className="activity-item-preview truncate">{entry.preview}</span>
              <span className="activity-item-context">
                {entry.status === "failed" ? <CircleAlert size={11} className="is-failed"/>
                  : entry.status === "running" ? <span className="ai-spinner" aria-hidden="true"/>
                  : !isRead && !entry.todo ? <span className="message-dot" title="未读"/>
                  : <CircleDot size={10} className="is-muted"/>}
                <span className="truncate">{entry.context || "工作区"}</span>
              </span>
            </span>
          </button>
          {!entry.todo && <div className="activity-row-actions" onClick={e => e.stopPropagation()}>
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
            <IconButton
              label="从活动列表清除"
              onClick={() => dismissActivity([{ id: entry.entityId, updatedAt: entry.updatedAt }])}
            >
              <X/>
            </IconButton>
          </div>}
          {entry.kind === "gate" && expandedGateId === entry.gate.id && <InlineGateDecision gate={entry.gate}/>}
        </div>;
      })}

      {shown.length === 0 && <div className="activity-empty">
        <div className="activity-empty-icon"><Check size={16}/></div>
        <p>{query.trim() ? "没有匹配的活动" : unreadOnly ? "没有未读活动" : statusFilter !== "all" ? "当前筛选下暂无活动" : "暂无活动"}</p>
        {isFiltered && <button type="button" className="secondary" onClick={clearFilters}>清除筛选</button>}
      </div>}
    </div>
  </div>;
}
