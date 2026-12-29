import { useEffect, useRef, useState, type ReactNode } from "react";
import { AGENT_CATALOG, agentSurface, canLaunch, defaultWorkspaceStage, type MessageMatch } from "@flow/shared";
import { CornerDownLeft, FileText, FolderOpen, GitBranch, Globe, House, Kanban, MessageSquare, MessagesSquare, Plus, Search as SearchIcon, Settings, SquareTerminal, Users } from "lucide-react";
import { useFlowStore } from "../store/useFlowStore";
import { addProject, botChat, createRoom, createWorktree, desk, flow, newAgent, newBrowser, newChat, newTerminal, openChat, openFileAt, openRoom, report, show, useMessageTarget, type Overlay } from "./actions";
import { agentPreferences, useDesk } from "./desk";
import { shortcutLabel } from "./keybindings";
import { inputMethodActive } from "./inputMethod";
import { worktreeName } from "./tabs";
import { stageLabels } from "./workspaceList";
import { useFileMatches } from "./useFiles";
import { useFileOpen } from "./useFileOpen";
import { fileLocation } from "./fileSearch";
import { AgentIcon, Avatar, Modal } from "./ui";

type SearchScope = Extract<Overlay, { type: "search" }>["scope"];
const scopes = [
  ["", "全部"], ["workspace", "工作区"], ["bots", "Bots"], ["chats", "会话"], ["files", "文件"], ["markdown", "Markdown"],
] as const;

type Row = { label: string; hint: string; icon: ReactNode; run: () => void; keywords?: string; match?: boolean; file?: string; recent?: boolean };

function useMessageMatches(query: string) {
  const [state, set] = useState({ query: "", matches: [] as MessageMatch[], error: "" });
  useEffect(() => {
    if (!query) return;
    let active = true;
    const timer = setTimeout(() => {
      flow().dispatchCommand({ type: "messages.search", query }).then(({ matches }) => {
        if (active) set({ query, matches, error: "" });
      }).catch(() => {
        if (active) set({ query, matches: [], error: "暂时无法查询历史消息" });
      });
    }, 160);
    return () => { active = false; clearTimeout(timer); };
  }, [query]);
  return query && state.query === query ? { ...state, loading: false } : { matches: [], error: "", loading: !!query };
}

function Highlight({ preview, query }: { preview: string; query: string }) {
  const at = preview.toLowerCase().indexOf(query);
  return at < 0 ? preview : <>{preview.slice(0, at)}<mark>{preview.slice(at, at + query.length)}</mark>{preview.slice(at + query.length)}</>;
}

export function Search({ scope: start, initialQuery = "" }: { scope?: SearchScope; initialQuery?: string }) {
  const [scope, setScope] = useState<SearchScope>(start);
  const [query, setQuery] = useState(initialQuery);
  const [index, setIndex] = useState(0);
  const [chosenFile, setChosenFile] = useState<string>();
  const snap = useFlowStore(s => s.snapshot);
  const overrides = useDesk(s => s.prefs.shortcuts);
  const selected = useFlowStore(s => s.selectedWorktreeId);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const q = query.trim().toLowerCase();
  const fileScope = scope === "files" || scope === "markdown";
  const fileId = (fileScope || !scope && q) && selected ? selected : undefined;
  const files = useFileMatches(fileId, query, scope === "markdown" ? "markdown" : undefined);
  const checking = useFileOpen(fileId, query, scope);
  const history = useMessageMatches(!scope || scope === "chats" ? q : "");
  const rows: Row[] = [];
  if (!scope || scope === "workspace") {
    for (const wt of snap.worktrees) {
      const project = snap.projects.find(p => p.id === wt.projectId);
      rows.push({
        label: project?.name + " / " + worktreeName(wt), icon: wt.isMainCheckout ? <House/> : <GitBranch/>,
        hint: [project?.isGitRepo && wt.branch, stageLabels[wt.stage ?? defaultWorkspaceStage]].filter(Boolean).join(" · "),
        keywords: wt.path + " " + (wt.comment || ""), run: () => flow().selectWorktree(wt.id),
      });
    }
  }
  if (!scope || scope === "bots") {
    for (const bot of snap.roleBots) rows.push({
      label: bot.name, icon: <Avatar bot={bot} size={21}/>, hint: "Bot · " + bot.providerId, run: () => botChat(bot),
    });
  }
  if (!scope || scope === "chats") {
    for (const room of snap.teamRooms) rows.push({
      label: room.name, hint: "群聊 · " + room.topic, icon: <Users/>, run: () => openRoom(room),
    });
    for (const session of snap.agentSessions) {
      const wt = snap.worktrees.find(w => w.id === session.worktreeId);
      rows.push({
        label: session.title, hint: (wt?.name || "") + " · " + session.surface.toUpperCase(),
        icon: <AgentIcon id={session.providerId}/>, keywords: session.providerId,
        run: () => openChat(session.worktreeId, session.id),
      });
    }
    for (const terminal of snap.terminals.filter(t => !t.linkedAgentSessionId)) rows.push({
      label: terminal.title, hint: terminal.cwd, icon: <SquareTerminal/>,
      run: () => {
        flow().selectWorktree(terminal.worktreeId);
        desk().open(terminal.worktreeId, { kind: "terminal", id: terminal.id });
      },
    });
  }
  if (!scope) rows.push(
    { label: "添加本地项目", hint: "项目", icon: <FolderOpen/>, run: () => report(addProject()) },
    { label: "新建工作区", hint: shortcutLabel("newWorkspace", overrides, true), icon: <GitBranch/>, run: () => createWorktree() },
    { label: "工作区看板", hint: shortcutLabel("workspaceBoard", overrides, true), icon: <Kanban/>,
      keywords: "进度 workspace board kanban", run: () => show({ type: "workspaceBoard" }) },
    { label: "会话中心", hint: shortcutLabel("sessionCenter", overrides, true), icon: <MessagesSquare/>,
      keywords: "智能体 协作 群聊 草稿 未读 队列 待处理 agent sessions chat cli", run: () => show({ type: "sessionCenter" }) },
    { label: "新建智能体", hint: shortcutLabel("newAgent", overrides, true), icon: <Plus/>, run: () => newAgent() },
    { label: "新建聊天", hint: "智能体", icon: <Plus/>, run: () => newChat() },
    { label: "新建群聊", hint: "Bots", icon: <Users/>, run: createRoom },
    { label: "新建浏览器标签", hint: shortcutLabel("newBrowser", overrides, true), icon: <Globe/>, run: () => newBrowser() },
    { label: "新建终端", hint: shortcutLabel("newTerminal", overrides, true), icon: <SquareTerminal/>, run: () => report(newTerminal()) },
    { label: "智能体设置", hint: shortcutLabel("settings", overrides, true), icon: <Settings/>, keywords: "Flow 权限 打开方式 管理智能体", run: () => show({ type: "settings" }) },
  );
  if (!scope && q) {
    const settings = agentPreferences(snap);
    for (const agent of snap.installedAgents) {
      const id = agent.providerId;
      const spec = AGENT_CATALOG[id];
      const keywords = [id, spec.command, ...spec.aliases ?? []].join(" ");
      if (canLaunch(agent)) rows.push({
        label: "新建 " + spec.label, icon: <AgentIcon id={id}/>, keywords,
        hint: agentSurface(settings, agent) === "cli" ? "终端" : "聊天", run: () => newAgent(id),
      });
      if (agent.installed || q.length >= 2) rows.push({
        label: spec.label + " 设置", icon: <AgentIcon id={id}/>, keywords,
        hint: !agent.installed ? "可安装" : agent.enabled === false ? "已停用" : "智能体",
        run: () => show({ type: "settings", agent: id }),
      });
    }
  }
  const words = q.split(/\s+/);
  const filtered = rows.filter(item => {
    const text = (item.label + " " + item.hint + " " + (item.keywords || "")).toLowerCase();
    return words.every(word => text.includes(word));
  });
  for (const { kind, conversationId, messageId, preview } of history.matches) {
    const session = kind === "session" ? snap.agentSessions.find(s => s.id === conversationId) : undefined;
    const room = kind === "room" ? snap.teamRooms.find(r => r.id === conversationId) : undefined;
    if (!session && !room) continue;
    const project = snap.projects.find(p => p.id === (session || room)?.projectId);
    filtered.push({
      label: preview, match: true, icon: room ? <Users/> : <MessageSquare/>,
      hint: [project?.name, session ? session.title : room && room.name].filter(Boolean).join(" · "),
      run: () => {
        useMessageTarget.setState({ target: { conversationId, messageId, query: query.trim() } });
        if (room) openRoom(room);
        if (session) {
          openChat(session.worktreeId, session.id);
          if (session.surface === "cli") show({ type: "history", id: session.id, title: session.title });
        }
      },
    });
  }
  if (selected && fileId) {
    const { line, column } = files.target ?? {};
    const fileRows = files.paths.map(path => ({
      label: path.split("/").pop()!, hint: fileLocation(path, line, column), icon: <FileText/>,
      file: path, recent: !q && files.recent.includes(path), run: () => openFileAt(selected, path, line, column),
    }));
    if (line || files.target?.absolute) filtered.unshift(...fileRows);
    else filtered.push(...fileRows);
  }
  // A delayed history response can insert rows above a keyboard-selected file.
  const current = chosenFile ? filtered.findIndex(row => row.file === chosenFile) : Math.min(index, filtered.length - 1);
  const select = (i: number) => { setIndex(i); setChosenFile(filtered[i]?.file); };
  const resetSelection = () => { setIndex(0); setChosenFile(undefined); };
  const choose = (row: Row | undefined) => {
    if (!row) return;
    const finish = () => { show(null); row.run(); };
    if (!row.file) {
      checking.reset();
      return finish();
    }
    setChosenFile(row.file);
    input.current?.focus();
    void checking.open(row.file, finish);
  };
  useEffect(() => { setIndex(0); setChosenFile(undefined); }, [selected]);
  const switchScope = (next: SearchScope) => { setScope(next); resetSelection(); input.current?.focus(); };
  useEffect(() => {
    list.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  }, [current, scope, query]);
  const refresh = () => {
    checking.reset();
    resetSelection();
    input.current?.focus();
    files.refresh();
  };
  const close = () => { checking.reset(); show(null); };
  return <Modal title="搜索" close={close} width={560} search>
    <div className="search-field">
      <SearchIcon size={18}/><input ref={input} data-autofocus role="combobox" aria-controls="search-list" aria-expanded
        aria-activedescendant={current >= 0 ? "result-" + current : undefined} aria-label="搜索内容"
        value={query} maxLength={fileScope ? 2048 : 256} placeholder={fileScope ? "搜索文件或粘贴路径，如 src/app.ts:12:5" : "搜索 Bots、工作区、会话与消息…"}
        onChange={e => { setQuery(e.target.value); resetSelection(); }}
        onKeyDown={e => {
          if (inputMethodActive(e.nativeEvent)) return;
          if (e.key === "Escape") { e.preventDefault(); close(); return; }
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
      <button key={key} aria-pressed={(scope ?? "") === key} onClick={() => switchScope(key || undefined)}>{name}</button>)}</div>
    <div className="search-results" role="listbox" id="search-list" ref={list}>
      {filtered.map((item, i) => <button type="button" key={i} id={"result-" + i} role="option" aria-selected={i === current}
        className="menu-row" title={item.file ? item.hint : undefined} onMouseMove={e => { if (e.movementX || e.movementY) select(i); }} onClick={() => choose(item)}>
        {item.icon}<span className="truncate">{item.match ? <Highlight preview={item.label} query={q}/> : item.label}</span>
        {item.recent && <small>最近</small>}
        <small className="truncate" dir={item.file ? "rtl" : undefined}><bdi>{item.hint}</bdi></small>
        {i === current && <CornerDownLeft size={13}/>}
      </button>)}
      {!filtered.length && <div className="empty-note">{history.loading ? "正在查找历史消息…" :
        fileId && files.loading ? "正在读取文件…" :
        history.error || files.error || (fileScope && !selected ? "请先添加项目" :
          fileScope && q && !files.target ? "请输入当前工作区内的文件路径" : "没有匹配的结果")}</div>}
    </div>
    {checking.status && <div className="search-foot" role="status">
      {checking.status.error ? <>
        <bdi>{checking.status.path}</bdi>　{checking.status.error}　<button className="underline" onClick={() => {
          input.current?.focus();
          checking.status?.retry?.();
        }}>重试</button>　<button className="underline" onClick={refresh}>刷新文件清单</button>
      </> : "正在打开文件…"}
    </div>}
    {!fileScope && !!filtered.length && files.loading && <div className="search-foot" role="status">正在查找文件…</div>}
    {files.error && <div className="search-foot" role="alert">无法查找文件　<button className="underline" onClick={refresh}>刷新文件清单</button></div>}
    <div className="search-foot">↑ ↓ 选择　 Enter 打开　 Tab 切换范围
      {files.truncated && <span role="status">　仅显示部分匹配，请细化文件路径</span>}
    </div>
  </Modal>;
}
