import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AGENT_CATALOG, agentSurface, botsForProject, canLaunch, defaultWorkspaceStage, isBotVisibleInProject, type WorktreeRecord } from "@flow/shared";
import { ChevronDown, ChevronRight, CornerDownLeft, FilePenLine, FileText, FolderOpen, GitBranch, Globe, House, Kanban, MessageSquare, Plus, Search as SearchIcon, SquareTerminal, Users } from "lucide-react";
import { useFlowStore } from "../store/useFlowStore";
import { addProject, botChat, createRoom, createWorktree, desk, flow, newAgent, newBrowser, newChat, newTerminal, openChat, openFileAt, openRoom, report, show, useMessageTarget, type Overlay } from "./actions";
import { agentPreferences, botScopeLabel, botsForWorktree, useDesk } from "./desk";
import { shortcutLabel, shortcuts } from "./keybindings";
import { inputMethodActive } from "./inputMethod";
import { worktreeName } from "./tabs";
import { stageLabels } from "./workspaceList";
import { useFileMatches } from "./useFiles";
import { useFileOpen } from "./useFileOpen";
import { searchRanges } from "./searchRanges";
import { sessionRequests } from "./sessionRequests";
import { sessionIssueLookup } from "./sessionRows";
import { openSearchVisit, searchTabKey, useSearchRecents } from "./searchRecents";
import { searchCommands, sessionCenterCommand } from "./searchCommands";
import { useMessageMatches } from "./useMessageMatches";
import { useSymbolMatches } from "./useSymbolMatches";
import "./search.css";
import { fileLocation, symbolQuery } from "./fileSearch";
import { Action, AgentIcon, Avatar, Modal, Popup } from "./ui";

type SearchScope = Extract<Overlay, { type: "search" }>["scope"];
const scopes = [
  ["", "全部"], ["workspace", "工作区"], ["bots", "Bots"], ["chats", "会话"], ["files", "文件"], ["markdown", "Markdown"],
] as const;
const recentKinds = {
  session: [MessageSquare, "会话"], draft: [FilePenLine, "草稿"], room: [Users, "群聊"],
  cli: [SquareTerminal, "CLI"], terminal: [SquareTerminal, "终端"], file: [FileText, "文件"],
} as const;

type Row = {
  label: string; hint: string; icon: ReactNode; run: () => void; keywords?: string;
  match?: boolean; file?: string; recent?: boolean; key?: string; stay?: boolean;
  command?: boolean; exact?: boolean; section?: boolean; disabled?: string; expanded?: boolean;
};

function Highlight({ preview, query }: { preview: string; query: string }) {
  const at = preview.toLowerCase().indexOf(query);
  return at < 0 ? preview : <>{preview.slice(0, at)}<mark>{preview.slice(at, at + query.length)}</mark>{preview.slice(at + query.length)}</>;
}

type SearchProps = Omit<Extract<Overlay, { type: "search" }>, "type" | "query"> & { initialQuery?: string };

export function Search({ scope: start, initialQuery = "", range: initialRange = "", center, resume }: SearchProps) {
  const [range, setRange] = useState(initialRange);
  const [expanded, setExpanded] = useState<boolean>();
  const [content, setContent] = useState(false);
  const rangeSelect = useRef<HTMLDivElement>(null);
  const [scope, setScope] = useState<SearchScope>(start);
  const [query, setQuery] = useState(initialQuery);
  const [index, setIndex] = useState(0);
  const [chosenKey, setChosenKey] = useState(resume?.key);
  const snap = useFlowStore(s => s.snapshot);
  const overrides = useDesk(s => s.prefs.shortcuts);
  const selected = useFlowStore(s => s.selectedWorktreeId);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const q = query.trim().toLowerCase();
  const fileScope = scope === "files" || scope === "markdown";
  const active = snap.worktrees.find(w => w.id === selected);
  const { projects: projectNames, trees } = useMemo(() => searchRanges(snap), [snap.projects, snap.worktrees]);
  const location = (w: WorktreeRecord) => trees.get(w.id) ?? worktreeName(w);
  const treeId = range.startsWith("wt:") ? range.slice(3) : undefined;
  const projectId = treeId ? snap.worktrees.find(w => w.id === treeId)?.projectId : range || undefined;
  const expired = !!range && (!projectId || !projectNames.has(projectId));
  const ranges = new Map([["", "全部项目"], ...projectNames,
    ...[...trees].map(([id, name]) => ["wt:" + id, name] as const)]);
  const rangeName = ranges.get(range) ?? "筛选范围已移除";
  const inRange = new Map(snap.worktrees.filter(w => !expired && (!projectId || w.projectId === projectId) &&
    (!treeId || w.id === treeId)).map(w => [w.id, w]));
  const owns = (source: { worktreeId: string; projectId: string }) =>
    projectNames.has(source.projectId) && inRange.get(source.worktreeId)?.projectId === source.projectId;
  const local = selected ? inRange.get(selected) : undefined;
  const fileId = (fileScope || !scope && q) ? local?.id : undefined;
  const symbol = (!scope || scope === "files") ? symbolQuery(query) : undefined;
  const symbols = useSymbolMatches(local, symbol, content);
  const files = useFileMatches(fileId, query, scope === "markdown" ? "markdown" : undefined);
  const showConversations = !scope || scope === "chats";
  const history = useMessageMatches(!symbol && !expired && showConversations ? q : "", projectId, treeId, resume);
  const statusHints = useMemo(() => {
    const hints = new Map<string, string>();
    if (!showConversations) return hints;
    const requests = sessionRequests(snap);
    const issue = sessionIssueLookup(snap);
    for (const item of [...snap.agentSessions, ...snap.teamRooms]) {
      const pending = requests(item);
      const status = pending.length > 1 ? pending.length + " 项待回应" :
        pending[0]?.status ?? ("surface" in item ? issue(item, false) : undefined);
      if (status) hints.set(searchTabKey(item.worktreeId, "surface" in item ? "session" : "room", item.id), status);
    }
    return hints;
  }, [showConversations, snap]);
  const checking = useFileOpen(fileId, query, JSON.stringify([scope, range, content, selected, history.server]));
  const { rows: recents, excluded } = useSearchRecents(!scope && !q ? inRange : undefined);
  const recentRows: Row[] = recents.map(({ key, visit, label, tab, wt, cli }) => {
    const [Icon, type] = recentKinds[cli ? "cli" : tab.kind];
    const hint = [statusHints.get(key), type, location(wt), tab.kind === "file" && tab.path].filter(Boolean).join(" · ");
    const open = () => {
      checking.reset();
      if (openSearchVisit(visit)) show(null);
    };
    return {
      key: "recent:" + key, label, hint, icon: <Icon/>, stay: true,
      run: () => tab.kind === "file" ? void checking.open(tab.path, open, wt) : open(),
    };
  });
  const needsTree = local ? undefined : "请先选择范围内的工作区";
  const bots = expired ? [] : local ? botsForWorktree(snap, local.id) : botsForProject(snap.roleBots, projectId);
  const botAllowedInSession = (botId: string | undefined, sessionProjectId: string) => {
    if (!botId) return true;
    const bot = snap.roleBots.find(b => b.id === botId);
    return Boolean(bot && isBotVisibleInProject(bot, sessionProjectId));
  };
  const rows: Row[] = [];
  if (!scope || scope === "workspace") {
    for (const wt of inRange.values()) {
      const project = snap.projects.find(p => p.id === wt.projectId);
      rows.push({
        key: "wt:" + wt.id, label: location(wt), icon: wt.isMainCheckout ? <House/> : <GitBranch/>,
        hint: [project?.isGitRepo && wt.branch, stageLabels[wt.stage ?? defaultWorkspaceStage]].filter(Boolean).join(" · "),
        keywords: wt.path + " " + (wt.comment || ""), run: () => flow().selectWorktree(wt.id),
      });
    }
  }
  if (!scope || scope === "bots") {
    for (const bot of bots) rows.push({
      key: "bot:" + bot.id, label: bot.name, disabled: needsTree, icon: <Avatar bot={bot} size={21}/>,
      hint: `Bot · ${bot.providerId} · ${botScopeLabel(bot)}`, run: () => botChat(bot),
    });
  }
  if (showConversations) {
    for (const room of snap.teamRooms) if (owns(room)) rows.push({
      key: searchTabKey(room.worktreeId, "room", room.id),
      label: room.name, hint: (projectNames.get(room.projectId) ?? "") + " · 群聊 · " + room.topic, icon: <Users/>, run: () => openRoom(room),
    });
    for (const session of snap.agentSessions) {
      if (!owns(session) || !botAllowedInSession(session.botId, session.projectId)) continue;
      const wt = inRange.get(session.worktreeId)!;
      rows.push({
        key: searchTabKey(session.worktreeId, "session", session.id),
        label: session.title, hint: location(wt) + " · " + session.surface.toUpperCase(),
        icon: <AgentIcon id={session.providerId}/>, keywords: session.providerId,
        run: () => openChat(session.worktreeId, session.id),
      });
    }
    for (const terminal of snap.terminals.filter(t => !t.linkedAgentSessionId && inRange.has(t.worktreeId) &&
      (scope || q || t.status !== "exited"))) rows.push({
      key: searchTabKey(terminal.worktreeId, "terminal", terminal.id),
      label: terminal.title, hint: terminal.cwd, icon: <SquareTerminal/>,
      run: () => {
        flow().selectWorktree(terminal.worktreeId);
        desk().open(terminal.worktreeId, { kind: "terminal", id: terminal.id });
      },
    });
  }
  const providers: Row[] = [];
  if (!scope) rows.push(
    { label: "添加本地项目", hint: "项目", icon: <FolderOpen/>, run: () => report(addProject()) },
    { label: "新建工作区", disabled: needsTree ?? (local?.baseCommit === "NONE" ? "需要 Git 工作区" : undefined), hint: shortcutLabel("newWorkspace", overrides, true), icon: <GitBranch/>, run: () => createWorktree() },
    { command: true, label: shortcuts.workspaceBoard.label.replace("切换", ""), hint: shortcutLabel("workspaceBoard", overrides, true), icon: <Kanban/>,
      keywords: "进度 workspace board kanban", run: () => show({ type: "workspaceBoard" }) },
    sessionCenterCommand(q, range, rangeName, overrides),
    { label: "新建智能体", disabled: needsTree, hint: shortcutLabel("newAgent", overrides, true), icon: <Plus/>, run: () => newAgent() },
    { label: "新建聊天", disabled: needsTree, hint: "智能体", icon: <Plus/>, run: () => newChat() },
    { label: "新建群聊", disabled: needsTree, hint: "Bots", icon: <Users/>, run: createRoom },
    { label: "新建浏览器标签", disabled: needsTree, hint: shortcutLabel("newBrowser", overrides, true), icon: <Globe/>, run: () => newBrowser() },
    { label: "新建终端", disabled: needsTree, hint: shortcutLabel("newTerminal", overrides, true), icon: <SquareTerminal/>, run: () => report(newTerminal()) },
    ...searchCommands(local, overrides),
  );
  if (!scope && q && !symbol) {
    const settings = agentPreferences(snap);
    for (const agent of snap.installedAgents) {
      const id = agent.providerId;
      const spec = AGENT_CATALOG[id];
      const keywords = [id, spec.command, ...spec.aliases ?? []].join(" ");
      if (canLaunch(agent)) rows.push({
        disabled: needsTree, label: "新建 " + spec.label, icon: <AgentIcon id={id}/>, keywords,
        hint: agentSurface(settings, agent) === "cli" ? "终端" : "聊天", run: () => newAgent(id),
      });
      if (agent.installed || q.length >= 2) providers.push({
        label: spec.label + " 设置", icon: <AgentIcon id={id}/>, keywords: keywords + " " + spec.label + "设置",
        hint: !agent.installed ? "可安装" : agent.enabled === false ? "已停用" : "智能体",
        run: () => show({ type: "settings", agent: id }),
      });
    }
  }
  const words = q.split(/\s+/);
  const matches = (item: Row) => {
    const text = (item.label + " " + item.hint + " " + (item.keywords || "")).toLowerCase();
    return words.every(word => text.includes(word));
  };
  const rank = (item: Row) => !q || item.exact || item.command && item.label.toLowerCase() === q ? 0 :
    item.section && q.includes("设置") ? 1 : item.label.toLowerCase() === q ? 2 : item.command ? 3 : 4;
  for (const row of rows) {
    const status = row.key && statusHints.get(row.key);
    if (status) row.hint = status + " · " + row.hint;
  }
  const filtered: Row[] = symbol ? [] : rows.filter(row => (!row.key || !excluded.has(row.key)) && matches(row))
    .sort((a, b) => rank(a) - rank(b));
  filtered.unshift(...recentRows);
  const agentName = q.replace(/设置$/, "").trim();
  const agents = providers.filter(matches).sort((a, b) =>
    Number(b.label.toLowerCase().startsWith(agentName)) - Number(a.label.toLowerCase().startsWith(agentName)));
  if (agents.length) {
    const named = !!agentName && agentName !== "智能体";
    const open = expanded ?? named;
    const group: Row = { label: "智能体提供方设置", hint: agents.length + " 项", icon: open ? <ChevronDown/> : <ChevronRight/>,
      stay: true, expanded: open, run: () => setExpanded(!open) };
    if (named) {
      const at = filtered.findIndex(row => rank(row) !== 0);
      filtered.splice(at < 0 ? filtered.length : at, 0, ...(open ? agents : []), group);
    }
    else filtered.push(group, ...(open ? agents : []));
  }
  for (const { kind, conversationId, messageId, preview } of history.page.matches) {
    const session = kind === "session" ? snap.agentSessions.find(s => s.id === conversationId) : undefined;
    const room = kind === "room" ? snap.teamRooms.find(r => r.id === conversationId) : undefined;
    const source = session ?? room;
    if (!source || !owns(source)) continue;
    if (session && !botAllowedInSession(session.botId, session.projectId)) continue;
    const key = kind + ":" + messageId;
    const project = projectNames.get(source.projectId);
    filtered.push({
      key, label: preview, match: true, icon: room ? <Users/> : <MessageSquare/>,
      hint: [project, session ? session.title : room && room.name].filter(Boolean).join(" · "),
      run: () => {
        const back: Extract<Overlay, { type: "search" }> = { type: "search", scope, query, range, center,
          resume: { key, conversationId, page: history.page, server: history.server, scroll: list.current?.scrollTop ?? 0 } };
        useMessageTarget.setState({ target: { conversationId, messageId, query: query.trim(), back } });
        if (room) openRoom(room);
        if (session) {
          openChat(session.worktreeId, session.id);
          if (session.surface === "cli") show({ type: "history", id: session.id, title: session.title });
        }
      },
    });
  }
  if (history.page.nextCursor || history.error) filtered.push({
    label: history.error ? "重试历史消息" : history.loading ? "正在加载…" : "加载更早的历史消息",
    hint: history.error || "已显示 " + history.page.matches.length + " 条", icon: <ChevronDown/>,
    stay: true, run: history.more, disabled: history.loading ? "正在加载…" : undefined,
  });
  if (local && fileId) {
    const { line, column } = files.target ?? {};
    const fileRows = files.paths.filter(path => !symbol || path.toLowerCase() === q).map(path => ({
      label: path.split("/").pop()!, hint: fileLocation(path, line, column), icon: <FileText/>,
      file: path, recent: !q && files.recent.includes(path), run: () => openFileAt(fileId, path, line, column),
    }));
    if (line || files.target?.absolute) filtered.unshift(...fileRows);
    else filtered.push(...fileRows);
    if (symbol) {
      for (const { path, line, column, label } of symbols.matches) {
        const key = fileLocation(path, line, column);
        filtered.push({ key, label, hint: key, icon: <FileText/>, file: path,
          run: () => openFileAt(fileId, path, line, column) });
      }
      if (!symbols.loading) filtered.push({ label: content ? "改搜定义" : "改搜正文", icon: <SearchIcon/>,
        hint: symbols.error || (symbols.matches.length ? symbol : content ? "没有匹配的正文" : "没有匹配的定义"),
        stay: true, run: () => { setContent(!content); resetSelection(); } });
    }
  }
  // New sessions and delayed message results can insert rows above a keyboard selection.
  const resultKey = (row: Row) => row.key ?? row.file ?? (row.command || !scope && !q ? "command:" + row.label : undefined);
  const current = chosenKey ? filtered.findIndex(row => resultKey(row) === chosenKey) : Math.min(index, filtered.length - 1);
  const select = (i: number) => {
    setIndex(i);
    setChosenKey(resultKey(filtered[i]));
  };
  const resetSelection = () => { setIndex(0); setChosenKey(undefined); };
  const choose = (row: Row | undefined) => {
    if (!row || row.disabled) return;
    if (row.stay) {
      checking.reset();
      select(filtered.indexOf(row));
      input.current?.focus();
      return row.run();
    }
    const finish = () => { show(null); row.run(); };
    if (!row.file) {
      checking.reset();
      return finish();
    }
    setChosenKey(resultKey(row));
    input.current?.focus();
    void checking.open(row.file, finish);
  };
  useLayoutEffect(() => {
    if (!resume || history.server !== resume.server) return resetSelection();
    if (!filtered.some(row => row.key === resume.key)) resetSelection();
    if (list.current) list.current.scrollTop = resume.scroll;
  }, []);
  // If a recent tab disappears, Enter must not jump to its neighbour or reopen it from history.
  const firstRecent = recentRows[0]?.key;
  useLayoutEffect(() => {
    if (firstRecent && !chosenKey && index === 0) setChosenKey(firstRecent);
    if (current < 0 && chosenKey?.startsWith("recent:")) checking.reset();
  }, [firstRecent, chosenKey, index, current]);
  const previous = useRef({ selected, server: history.server });
  useEffect(() => {
    if (previous.current.selected !== selected || previous.current.server !== history.server) resetSelection();
    previous.current = { selected, server: history.server };
  }, [selected, history.server]);
  const switchScope = (next: SearchScope) => { setScope(next); setContent(false); resetSelection(); input.current?.focus(); };
  useEffect(() => {
    list.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  }, [current, scope, query, range]);
  const refresh = () => {
    checking.reset();
    resetSelection();
    input.current?.focus();
    files.refresh();
  };
  const close = () => { checking.reset(); show(center ?? null); };
  const options = filtered.map((item, i) => <button type="button" key={resultKey(item) ?? i} id={"result-" + i} role="option" aria-selected={i === current}
    aria-disabled={!!item.disabled} aria-expanded={item.expanded}
    className="menu-row" title={item.disabled || (item.file || item.exact || i < recentRows.length ? item.hint : undefined)}
    onMouseMove={e => { if (e.movementX || e.movementY) select(i); }} onClick={() => choose(item)}>
    {item.icon}<span className="truncate">{item.match ? <Highlight preview={item.label} query={q}/> : item.label}</span>
    {item.file && local && <small className="truncate search-tree">{location(local)}</small>}
    {item.recent && <small>最近</small>}
    <small className="truncate" dir={item.file || item.exact ? "rtl" : undefined}><bdi>{item.disabled || item.hint}</bdi></small>
    {i === current && <CornerDownLeft size={13}/>}
  </button>);
  return <Modal title="搜索" close={close} width={660} search>
    <div className="search-field">
      <SearchIcon size={18}/><input ref={input} data-autofocus role="combobox" aria-controls="search-list" aria-expanded
        aria-activedescendant={current >= 0 ? "result-" + current : undefined} aria-label="搜索内容"
        value={query} maxLength={fileScope ? 2048 : 256} placeholder={fileScope ? "搜索文件或粘贴路径，如 src/app.ts:12:5" : "搜索命令、工作区、消息或 #定义…"}
        onChange={e => { setQuery(e.target.value); setExpanded(undefined); setContent(false); resetSelection(); }}
        onKeyDown={e => {
          if (inputMethodActive(e.nativeEvent)) return;
          if (e.key === "Escape") { e.preventDefault(); close(); return; }
          if (e.key === "F6") { e.preventDefault(); rangeSelect.current?.querySelector("button")?.click(); return; }
          if (e.key === "Tab") {
            e.preventDefault();
            const at = scopes.findIndex(([key]) => key === (scope ?? ""));
            switchScope(scopes[(at + (e.shiftKey ? -1 : 1) + scopes.length) % scopes.length][0] || undefined);
          }
          if (!filtered.length) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const down = e.key === "ArrowDown";
            checking.reset();
            select(current < 0 ? (down ? 0 : filtered.length - 1) : (current + (down ? 1 : -1) + filtered.length) % filtered.length);
          }
          if (e.key === "Enter") { e.preventDefault(); if (!e.repeat) choose(filtered[current]); }
        }}/>
      <kbd>Esc</kbd>
    </div>
    <div className="scope-tabs">{scopes.map(([key, name]) =>
      <button key={key} aria-pressed={(scope ?? "") === key} onClick={() => switchScope(key || undefined)}>{name}</button>)}
      <div className="search-range" ref={rangeSelect}>
        <Popup label={"搜索范围 · " + rangeName} align="end" width={300} className="search-range-button"
          trigger={<><span className="truncate">{rangeName}</span><ChevronDown size={13}/></>}>
          {[...ranges].map(([id, name]) => <Action key={id} checked={id === range} title={name} onClick={() => {
            setRange(id); resetSelection(); input.current?.focus();
          }}>{name}</Action>)}
        </Popup>
      </div>
    </div>
    <div className="search-results" role="listbox" id="search-list" ref={list}>
      {!!recentRows.length && <div role="group" className="search-recents" aria-labelledby="search-recents-title">
        <div id="search-recents-title">最近访问</div>
        {options.slice(0, recentRows.length)}
      </div>}
      {options.slice(recentRows.length)}
      {!filtered.length && <div className="empty-note">{expired ? "筛选范围已移除" : symbols.loading ? (content ? "正在搜索正文…" : "正在查找定义…") :
        history.loading ? "正在查找历史消息…" :
        fileId && files.loading ? "正在读取文件…" :
        history.error || files.error || (fileScope && !selected ? "请先添加项目" :
          fileScope && q && !files.target ? "请输入当前工作区内的文件路径" : "没有匹配的结果")}</div>}
    </div>
    {current < 0 && !!filtered.length && <div className="search-foot" role="status">结果已更新，请重新选择</div>}
    {checking.status && <div className="search-foot" role="status">
      {checking.status.error ? <>
        <bdi>{checking.status.path}</bdi>　{checking.status.error}　<button className="underline" onClick={() => {
          input.current?.focus();
          checking.status?.retry?.();
        }}>重试</button>　{fileId && <button className="underline" onClick={refresh}>刷新文件清单</button>}
      </> : "正在打开文件…"}
    </div>}
    {(fileScope || symbol) && active && !local && <div className="search-foot" role="status">文件仅搜索当前工作区，请切换到所选范围内的工作区。</div>}
    {!fileScope && !!filtered.length && files.loading && <div className="search-foot" role="status">正在查找文件…</div>}
    {files.error && <div className="search-foot" role="alert">无法查找文件　<button className="underline" onClick={refresh}>刷新文件清单</button></div>}
    <div className="search-foot">↑ ↓ 选择　 Enter 打开　 Tab 切换类型　 F6 选择项目
      {center && <button className="underline" onClick={close}>　返回会话中心</button>}
      {history.page.nextCursor && <span role="status">　还有更早结果，可在列表中继续加载</span>}
      {symbols.truncated && <span role="status">　仅显示部分结果，已达扫描上限或有文件无法读取</span>}
      {files.truncated && <span role="status">　仅显示部分匹配，请细化文件路径</span>}
    </div>
  </Modal>;
}
