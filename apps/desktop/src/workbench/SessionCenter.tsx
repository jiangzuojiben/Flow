import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type KeyboardEvent } from "react";
import type { AgentProviderId } from "@flow/shared";
import {
  CheckCheck, Columns2, Copy, Ellipsis, FilePenLine, GitFork, History, MailOpen, MessageSquarePlus, MessagesSquare, Pencil, Pin, PinOff,
  Search, SquareTerminal, Users, X,
} from "lucide-react";
import { useFlowStore } from "../store/useFlowStore";
import { closeTab, desk, flow, focusActiveSurface, newChat, selected, show, useOverlay, type Overlay } from "./actions";
import { markRead, markSessionsRead, useActivity } from "./activity";
import { useBuffers, useDesk } from "./desk";
import { inputMethodActive } from "./inputMethod";
import { matchShortcut } from "./keybindings";
import { isLiveDestination, openFromList, useNoticeTarget } from "./notifications";
import { activityRows } from "./sessionActivity";
import { searchRanges } from "./searchRanges";
import { SessionHistory } from "./SessionHistory";
import { requestFilters, type RequestStatus } from "./sessionRequests";
import { filterSessions, sessionFilters, sessionRows, type SessionFilter, type SessionRow } from "./sessionRows";
import { setTabAppearance } from "./tabAppearance";
import { openBeside, providerNames, worktreeName } from "./tabs";
import { Action, AgentIcon, IconButton, Modal, Popup, relativeTime } from "./ui";
import "./sessionCenter.css";

const close = () => show(null);
const surfaceNames = { chat: "Chat", cli: "CLI", room: "群聊" };
type Detail = Extract<Overlay, { type: "rename" | "history" }>;

function resultCount(rows: SessionRow[], filter: SessionFilter) {
  if (filter === "activity") return rows.length + " 条动态 · 最近优先";
  const drafts = rows.filter(row => row.tab.kind === "draft").length;
  const requests = filter === "attention" ? rows.reduce((sum, row) => sum + row.requests.length, 0) : 0;
  return [
    (!drafts || drafts < rows.length) && (rows.length - drafts) + " 个会话",
    drafts > 0 && drafts + " 份独立草稿",
    filter === "attention" && requests + " 项请求",
  ].filter(Boolean).join(" · ");
}

function enter({ tab, wt, decision }: SessionRow, handle = false, beside?: string) {
  if (handle && decision) return openFromList(decision);
  const target = tab.kind === "draft" ? { kind: "draft" as const, id: tab.id, worktreeId: wt.id }
    : { kind: tab.kind, id: tab.id, worktreeId: wt.id, failed: false };
  if (beside) {
    const snapshot = flow().socketSnapshot;
    if (!snapshot || !isLiveDestination(snapshot, target)) return;
    if (selected().wt?.id !== wt.id || selected().tab?.id !== beside) return;
    close();
    desk().update(wt.id, l => openBeside(l, beside, tab));
    if (innerWidth < 980) desk().configure({ rightOpen: false });
  } else {
    openFromList(target);
  }
  requestAnimationFrame(() => {
    if (!useOverlay.getState().overlay && selected().tab?.id === tab.id && !document.querySelector("dialog[open], .popup")) {
      focusActiveSurface();
    }
  });
}

const SessionItem = memo(function SessionItem({ row, current, connected, beside, inspect, parent, onForks, copyId }: {
  row: SessionRow; current: boolean; connected: boolean; beside?: string;
  parent?: SessionRow; onForks: (id: string) => void;
  inspect: (detail: Detail) => void;
  copyId: (id: string, native?: boolean) => void;
}) {
  const { tab, title, status, project, wt, surface, decision, open, unread, hasDraft, queue } = row;
  const name = worktreeName(wt);
  const location = !project.isGitRepo && name === project.name ? name : project.name + " / " + name;
  const rename = () => inspect({ type: "rename", tab, wtId: wt.id });
  return <article className="session-item" data-session={tab.id} data-current={current}>
    <button type="button" className="session-open" aria-label={"打开会话 " + title}
      aria-description={[location, unread && "未读", status, row.issue !== status && row.issue].filter(Boolean).join(" · ")}
      aria-current={current ? "page" : undefined} onClick={() => enter(row)} disabled={!connected}
      title={title + "\n" + wt.path + "\n" + tab.id}
      onKeyDown={e => {
        if (inputMethodActive(e.nativeEvent)) return;
        if (e.key === "F2" && tab.kind !== "room") { e.preventDefault(); rename(); }
        if (e.key === "Enter" && e.altKey) {
          e.preventDefault();
          if (beside) enter(row, false, beside);
        }
      }}>
      <span className="session-icon">
        {surface === "cli" ? <SquareTerminal size={17}/> : row.providerId ? <AgentIcon id={row.providerId} size={17}/> : <Users size={17}/>}
        {unread && <span className="message-dot" aria-label="未读"/>}
      </span>
      <span className="session-title">
        <span className="session-line">
          {tab.pinned && <Pin size={12} aria-label="已置顶"/>}
          <strong className="truncate">{title}</strong>
          <small>{surfaceNames[surface]}</small>
          {row.forks > 0 && <small title={row.forks + " 个直接分叉"}><GitFork size={11}/>{row.forks}</small>}
          {hasDraft && tab.kind !== "draft" && <FilePenLine size={13} aria-label="有草稿"/>}
          {decision && row.issue && <small className="session-issue">{row.issue}</small>}
          {!!queue && <small>{queue} 条待发</small>}
          {!open && <small>未打开</small>}
        </span>
        <span className="truncate">{row.preview || (hasDraft ? "有未发送的草稿" : "暂无消息")}</span>
      </span>
      <span className="session-location">
        <span className="truncate">{location}</span>
        <span className="truncate" title={row.subtitle}>{row.subtitle}</span>
      </span>
      <span className="session-time">
        {!decision && <span data-tone={row.issue === status || status === "失败" ? "warning" : row.running ? "running" : ""}>{status}</span>}
        <time dateTime={row.updatedAt}>{relativeTime(row.updatedAt)}</time>
      </span>
    </button>
    {row.requests.length > 1 ? <Popup label={row.requests.length + " 项请求 · " + title} className="session-handle"
      disabled={!connected} align="end" width={300} trigger={row.requests.length + " 项请求"}>
      {row.requests.map(({ target, text, status }, index) =>
        <Action key={target.kind + target.id} disabled={!connected} onClick={() => openFromList(target)} title={text}>
          {index + 1} · {status} · {text}
        </Action>)}
    </Popup> : decision && <button type="button" className="session-handle" disabled={!connected}
      aria-label={status + " · " + title} onClick={() => enter(row, true)}>{status}</button>}
    <Popup label={title + " 的会话操作"} trigger={<Ellipsis/>} align="end" width={204}>
      <Action icon={<MessagesSquare/>} disabled={!connected} onClick={() => enter(row)}>{open ? "打开会话" : "重新打开会话"}</Action>
      {beside && <Action icon={<Columns2/>} hint="Alt Enter" disabled={!connected}
        onClick={() => enter(row, false, beside)}>并排查看</Action>}
      {parent && <Action icon={<GitFork/>} title={parent.title} disabled={!connected} onClick={() => enter(parent)}>打开原会话</Action>}
      {row.forks > 0 && <Action icon={<GitFork/>} onClick={() => onForks(tab.id)}>查看分叉 ({row.forks})</Action>}
      {tab.kind === "session" && <Action icon={<History/>}
        onClick={() => inspect({ type: "history", id: tab.id, title })}>查看聊天记录</Action>}
      <Action icon={<Copy/>} title={tab.id} onClick={() => copyId(tab.id)}>复制 Flow ID</Action>
      {row.nativeId && <Action icon={<Copy/>} title={row.nativeId}
        onClick={() => copyId(row.nativeId!, true)}>复制原生会话 ID</Action>}
      {unread && <Action icon={<MailOpen/>} onClick={() => markRead(tab.id)}>标为已读</Action>}
      {tab.kind !== "room" && <Action icon={<Pencil/>} hint="F2" disabled={!connected} onClick={rename}>重命名标签页</Action>}
      {open && <>
        <Action icon={tab.pinned ? <PinOff/> : <Pin/>}
          onClick={() => desk().update(wt.id, l => setTabAppearance(l, tab.id, { pinned: !tab.pinned }))}>
          {tab.pinned ? "取消置顶标签页" : "置顶标签页"}
        </Action>
        <Action icon={<X/>} onClick={() => closeTab(wt.id, tab)}>关闭标签页</Action>
      </>}
    </Popup>
  </article>;
});

export default function SessionCenter({ provider, worktreeId, saved, Editor }: {
  saved?: Extract<Overlay, { type: "sessionCenter" }>["saved"];
  provider?: AgentProviderId;
  worktreeId?: string;
  Editor: ComponentType<Extract<Detail, { type: "rename" }> & { dismiss: () => void }>;
}) {
  const snapshot = useFlowStore(s => s.snapshot);
  const connected = useFlowStore(s => !!s.socketSnapshot);
  const wtId = useFlowStore(s => s.selectedWorktreeId);
  const workspace = useFlowStore(s => s.activeNav === "workspace");
  const layouts = useDesk(s => s.layouts);
  const shortcuts = useDesk(s => s.prefs.shortcuts);
  const layout = wtId && layouts[wtId];
  const current = layout && layout.groups[layout.focused]?.active;
  const beside = (row: SessionRow) => workspace && current && row.wt.id === wtId && row.tab.id !== current ? current : undefined;
  const unread = useActivity(s => s.unread);
  const prompts = useBuffers(s => s.prompts);
  const [query, setQuery] = useState(saved?.query ?? "");
  const [scope, setScope] = useState(saved?.scope ?? (worktreeId ? "wt:" + worktreeId : ""));
  const [agent, setAgent] = useState<string>(saved?.agent ?? provider ?? "");
  const [surface, setSurface] = useState(saved?.surface ?? "");
  const [filter, setFilter] = useState<SessionFilter>(saved?.filter ?? "all");
  const [requestStatus, setRequestStatus] = useState<RequestStatus | undefined>(
    saved?.filter === "attention" ? saved.requestStatus : undefined);
  const [detail, inspect] = useState<Detail>();
  const [copyStatus, setCopyStatus] = useState("");
  useEffect(() => {
    if (!copyStatus) return;
    const timer = setTimeout(() => setCopyStatus(""), 2000);
    return () => clearTimeout(timer);
  }, [copyStatus]);
  const copyId = useCallback(async (id: string, native = false) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopyStatus(native ? "已复制原生会话 ID" : "已复制 Flow ID");
    } catch { setCopyStatus("无法写入剪贴板"); }
  }, []);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const backToList = () => {
    const id = detail?.type === "rename" ? detail.tab.id : detail?.id;
    inspect(undefined);
    requestAnimationFrame(() => {
      const row = [...list.current?.querySelectorAll<HTMLElement>(".session-item") ?? []].find(e => e.dataset.session === id);
      (row?.querySelector<HTMLButtonElement>(".session-open:not(:disabled)") ?? input.current)?.focus();
    });
  };
  const [minute, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick(n => n + 1), 60_000);
    return () => clearInterval(timer);
  }, []);
  // Preserve row identities when typing so large lists only render changed matches.
  // Refresh relative timestamps once a minute even without new events.
  const rows = useMemo(() => sessionRows(snapshot, layouts, unread, prompts), [snapshot, layouts, unread, prompts, minute]);
  const byId = useMemo(() => new Map(rows.map(r => [r.tab.id, r])), [rows]);
  const scopeOptions = useMemo(() => searchRanges(snapshot), [snapshot.projects, snapshot.worktrees]);
  const projectId = scopeOptions.projects.has(scope) ? scope : "";
  const tree = scope.startsWith("wt:") && scopeOptions.trees.has(scope.slice(3)) ? scope.slice(3) : "";
  const family = scope.startsWith("fork:") ? byId.get(scope.slice(5)) : undefined;
  // An expired filter must never turn "mark results read" into "mark all read".
  const expired = !!scope && !family && !projectId && !tree;
  const scoped = useMemo(() => expired ? [] : family ? [family, ...rows.filter(r => r.parentId === family.tab.id)] : rows,
    [rows, family, expired]);
  const providers = new Set(rows.map(r => r.providerId).filter(id => !!id));
  if (provider) providers.add(provider);
  if (agent) providers.add(agent as AgentProviderId);
  const buckets = useMemo(() => filterSessions(scoped, query, projectId, agent, surface, tree, requestStatus),
    [scoped, query, projectId, tree, agent, surface, requestStatus]);
  const activity = useNoticeTarget(s => s.activity);
  const timeline = useMemo(() => activityRows(buckets.all, activity), [buckets.all, activity]);
  const results = filter === "activity" ? timeline : buckets[filter];
  const visibleUnread = results.filter(r => r.unread);
  const reset = useCallback(() => {
    setQuery(""); setAgent(""); setSurface(""); setScope(""); setFilter("all"); setRequestStatus(undefined);
    input.current?.focus();
  }, []);
  const openForks = useCallback((id: string) => {
    reset();
    setScope("fork:" + id);
  }, [reset]);
  useEffect(() => { list.current?.scrollTo(0, 0); }, [query, agent, scope, surface, filter, requestStatus]);
  const searchHistory = (all: boolean) => {
    if (!all && expired) return;
    const range = family ? "wt:" + family.wt.id : scope;
    show({ type: "search", scope: "chats", query, range: all ? "" : range,
      center: { type: "sessionCenter", provider, worktreeId, saved: { query, scope, agent, surface, filter, requestStatus } } });
  };
  const onKey = (e: KeyboardEvent) => {
    if (inputMethodActive(e.nativeEvent) || e.defaultPrevented || (e.target as Element).closest(".popup")) return;
    const action = matchShortcut(e.nativeEvent, "global", shortcuts);
    if (action === "search") {
      e.preventDefault();
      return searchHistory(false);
    }
    if (action === "sessionCenter" || action === "find") {
      e.preventDefault();
      if (action === "sessionCenter") close();
      else { input.current?.focus(); input.current?.select(); }
      return;
    }
    const search = e.target === input.current;
    if (search && e.key === "Enter" && results[0] && connected) {
      e.preventDefault();
      if (e.altKey && !beside(results[0])) return;
      return enter(results[0], false, e.altKey ? beside(results[0]) : undefined);
    }
    if (!["ArrowDown", "ArrowUp"].includes(e.key) || !search && !(e.target as Element).matches(".session-open")) return;
    e.preventDefault();
    const buttons = [...list.current?.querySelectorAll<HTMLButtonElement>(".session-open") ?? []];
    const i = buttons.indexOf(e.target as HTMLButtonElement);
    const next = e.key === "ArrowDown" ? i + 1 : search ? buttons.length - 1 : i - 1;
    (buttons[next] ?? input.current)?.focus();
  };
  return <><Modal title="会话中心" width={924} close={close}>
    <div className="session-center" onKeyDown={onKey}>
      <div className="session-tools">
        <div className="session-query">
          <Search size={15}/>
          <input ref={input} data-autofocus aria-label="搜索会话" maxLength={256}
            placeholder="搜索会话、Bot、工作区或最近消息" value={query} onChange={e => setQuery(e.target.value)}/>
          {query && <IconButton label="清空会话搜索" onClick={() => { setQuery(""); input.current?.focus(); }}><X/></IconButton>}
        </div>
        <select value={scope} aria-label="按项目筛选会话"
          title={family ? family.title + " 及其直接分叉" : scopeOptions.trees.get(tree) ?? scopeOptions.projects.get(projectId) ?? "按项目或工作区筛选"}
          onChange={e => setScope(e.target.value)}>
          <option value="">全部项目</option>
          <optgroup label="项目">{[...scopeOptions.projects].map(([id, name]) =>
            <option value={id} key={id}>{name}</option>)}</optgroup>
          <optgroup label="工作区">{[...scopeOptions.trees].map(([id, name]) =>
            <option value={"wt:" + id} key={id}>{name}</option>)}</optgroup>
          {family && <option value={scope}>分叉 · {family.title}</option>}
          {expired && <option value={scope} disabled>筛选范围已移除</option>}
        </select>
        <select value={agent} aria-label="按智能体筛选" onChange={e => setAgent(e.target.value)}>
          <option value="">全部智能体</option>
          {[...providers].map(id => <option value={id} key={id}>{providerNames[id]}</option>)}
        </select>
        <select value={surface} aria-label="按会话类型筛选" onChange={e => setSurface(e.target.value)}>
          <option value="">全部类型</option>
          {Object.entries(surfaceNames).map(([key, name]) => <option value={key} key={key}>{name}</option>)}
        </select>
      </div>
      <div className="session-filters" role="group" aria-label="按状态筛选会话">
        {(Object.keys(sessionFilters) as SessionFilter[]).map(key => {
          const items = key === "activity" ? timeline : buckets[key];
          return <button type="button" key={key} aria-pressed={filter === key}
            title={resultCount(items, key)} onClick={() => { setFilter(key); setRequestStatus(undefined); }}>
            {sessionFilters[key]} <span>{items.length}{key === "attention" && " 个会话"}</span>
          </button>;
        })}
        {filter === "attention" && <div className="session-request-filter">
          <select aria-label="按请求类型筛选" value={requestStatus ?? ""}
            onChange={e => setRequestStatus(requestFilters.find(([, label]) => label === e.target.value)?.[1])}>
            <option value="">全部请求</option>
            {requestFilters.map(([key, label]) => <option key={key} value={label}>{label}</option>)}
          </select>
          {requestStatus && <IconButton label="清除请求类型筛选" onClick={() => {
            setRequestStatus(undefined);
            input.current?.focus();
          }}><X/></IconButton>}
        </div>}
        <div className="spacer"/>
        {visibleUnread.length > 0 && <button type="button" onClick={() => markSessionsRead(visibleUnread.map(r => r.tab.id))}>
          <CheckCheck size={14}/>结果标为已读
        </button>}
      </div>
      <div className="session-results" ref={list}>
        {results.map(row => <SessionItem key={row.tab.id} row={row} current={current === row.tab.id} inspect={inspect}
          connected={connected} beside={beside(row)} parent={row.parentId ? byId.get(row.parentId) : undefined} onForks={openForks} copyId={copyId}/>)}
        {!results.length && <div className="session-empty">
          <MessagesSquare size={26}/>
          {expired || rows.length || filter !== "all" ? <>{expired ? "筛选范围已移除" : "没有符合条件的会话"}
            {scope && <button type="button" className="secondary" onClick={() => {
              setScope(""); input.current?.focus();
            }}>查看全部项目</button>}
            <button type="button" className="secondary" onClick={reset}>清除筛选</button></> :
            <>暂无会话<button className="secondary" disabled={!connected} onClick={() => {
              close();
              if (tree) flow().selectWorktree(tree);
              newChat();
            }}><MessageSquarePlus size={14}/>新建聊天</button></>}
        </div>}
      </div>
      <footer>
        <span role="status">{copyStatus || (connected ? resultCount(results, filter) : "正在重连…")}</span>
        <span>↑ ↓ 选择　Enter 打开{results.some(r => r.tab.kind !== "room") && "　F2 重命名"}{results.some(beside) && "　Alt Enter 并排"}</span>
        <div className="spacer"/>
        <button type="button" disabled={expired} title="按项目或工作区搜索" onClick={() => searchHistory(false)}>
          <History size={13}/>在当前范围搜历史
        </button>
        <button type="button" aria-label="搜索全部历史消息" onClick={() => searchHistory(true)}>搜全部</button>
      </footer>
    </div>
  </Modal>
  {detail?.type === "history" && <SessionHistory id={detail.id} title={detail.title} onDismiss={backToList}/>}
  {detail?.type === "rename" && <Editor {...detail} dismiss={backToList}/>}
  </>;
}
