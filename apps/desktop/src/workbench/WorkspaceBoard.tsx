import { useEffect, useMemo, useRef, useState, type ComponentType, type KeyboardEvent } from "react";
import { defaultWorkspaceStage, workspaceStages, type ProjectRecord, type WorkspaceStage, type WorktreeRecord } from "@flow/shared";
import {
  Bell, Ellipsis, Flag, FlagOff, Folder, FolderOpen, GitBranch, GitMerge, House, MessageSquarePlus, Pencil, Pin, Plus, Search, TestTubeDiagonal, Undo2, Users, X,
} from "lucide-react";
import { useFlowStore } from "../store/useFlowStore";
import { addProject, flow, focusActiveSurface, newChat, openIntegration, report, show, toggleWorkspacePin } from "./actions";
import { toggleFollowUp, useActivity } from "./activity";
import { boardColumns, filterBoard, type BoardRow } from "./boardColumns";
import { allWorkspaces, boardFilters as filters, liveBoardSelection, type BoardSelection } from "./boardFilters";
import { useDesk } from "./desk";
import { inputMethodActive } from "./inputMethod";
import { matchShortcut } from "./keybindings";
import { openNotice } from "./notifications";
import { isRequestFilter } from "./sessionRequests";
import { StageIcon, StageMenu } from "./StageMenu";
import { worktreeName } from "./tabs";
import { Action, AgentIcon, IconButton, Modal, Popup, relativeTime } from "./ui";
import { stageLabels, type WorkspaceItem } from "./workspaceList";
import "./workspaceBoard.css";

const close = () => show(null);
const dragType = "application/x-flow-workspace";
type Move = { wt: WorktreeRecord; to: WorkspaceStage };
type BoardEditor = { project: ProjectRecord; wt?: WorktreeRecord; initialStage?: WorkspaceStage };

function CreateInLane({ projects, stage, edit }: {
  projects: ProjectRecord[]; stage: WorkspaceStage; edit: (editor: BoardEditor) => void;
}) {
  if (!projects.length) return null;
  const create = (project: ProjectRecord) => edit({ project, initialStage: stage });
  const label = "在「" + stageLabels[stage] + "」新建工作区";
  if (projects.length === 1) return <IconButton label={label} onClick={() => create(projects[0])}><Plus/></IconButton>;
  return <Popup label={label} align="end" trigger={<Plus/>} width={252}>
    <div className="menu-title">选择 Git 项目</div>
    {projects.map(p => <Action key={p.id} icon={<Folder/>} onClick={() => create(p)}>
      {p.name}<small className="workspace-path truncate">{p.repoPath}</small>
    </Action>)}
  </Popup>;
}

function enter(wt: WorktreeRecord) {
  close();
  flow().selectWorktree(wt.id);
  requestAnimationFrame(focusActiveSurface);
}

function BoardCard({ row, current, connected, busy, move, drag, navigate, edit }: {
  row: BoardRow; current: boolean; connected: boolean; busy: boolean;
  edit: (row: WorkspaceItem) => void;
  move: (move: Move) => void; drag: (wt?: WorktreeRecord) => void;
  navigate: (e: KeyboardEvent<HTMLButtonElement>, row: BoardRow) => void;
}) {
  const { wt, project, decision, pinned, conversations, conversation } = row;
  const name = worktreeName(wt);
  type Conversation = BoardRow["conversations"][number]["item"];
  const open = (item: Conversation) => openNotice({
    kind: "topic" in item ? "room" : "session", id: item.id, worktreeId: wt.id, failed: false,
  });
  const icon = (item: Conversation) => "topic" in item ? <Users size={13}/> : <AgentIcon id={item.providerId} size={13}/>;
  return <article className="wb-card" data-id={wt.id} data-current={current} draggable={!busy}
    onDragStart={e => {
      if ((e.target as Element).closest(".popup")) { e.preventDefault(); return; }
      e.dataTransfer.setData(dragType, wt.id);
      e.dataTransfer.effectAllowed = "move";
      drag(wt);
    }} onDragEnd={() => drag()}>
    <div className="wb-card-top">
      <StageMenu wt={wt} disabled={busy} onChange={to => move({ wt, to })}/>
      <span className="truncate" title={project.repoPath}>{!project.isGitRepo && project.name === name ? "本地文件夹" : project.name}</span>
      {wt.isMainCheckout && project.isGitRepo && <House size={12} aria-label="主工作区"/>}
      <span className="spacer"/>
      {row.followUp && <Flag size={13} aria-label="稍后跟进"/>}
      <IconButton className="wb-pin" aria-pressed={pinned} label={pinned ? "取消置顶" : "置顶工作区"}
        onClick={() => toggleWorkspacePin(wt.id)}><Pin/></IconButton>
      <Popup label={name + " 的看板操作"} trigger={<Ellipsis/>} align="end" width={240}>
        {() => <>
          <Action icon={<Pencil/>} hint="F2" onClick={() => edit(row)}>编辑工作区</Action>
          <Action icon={row.followUp ? <FlagOff/> : <Flag/>} onClick={() => toggleFollowUp(wt.id)}>
            {row.followUp ? "取消稍后跟进" : "稍后跟进"}
          </Action>
          {project.isGitRepo && <Action icon={<GitMerge/>} onClick={() => openIntegration(wt)}>工作树与合并</Action>}
          {project.isGitRepo && <Action icon={<TestTubeDiagonal/>} onClick={() => show({ type: "delivery", worktreeId: wt.id })}>测试与 PR</Action>}
          <Action icon={<MessageSquarePlus/>} onClick={() => { close(); flow().selectWorktree(wt.id); newChat(); }}>新建聊天</Action>
          {conversations.length > 0 && <>
            <hr/><div className="menu-title">会话 · {conversations.length}</div>
            {conversations.map(({ item, title, unread, running, statuses, issue }) => <Action key={item.id} icon={icon(item)} onClick={() => open(item)}
              hint={statuses[0] ?? issue ?? (unread ? "未读" : running ? "运行中" : undefined)}>
              {title}
            </Action>)}
          </>}
        </>}
      </Popup>
    </div>
    <button type="button" className="wb-open" title={name + "\n" + wt.path} aria-label={"打开工作区 " + name}
      aria-current={current ? "page" : undefined} onKeyDown={e => navigate(e, row)} onClick={() => enter(wt)}>
      <strong className="truncate">{name}</strong>
      {project.isGitRepo && name !== wt.branch && <span className="wb-branch"><GitBranch size={12}/>
        <span className="truncate">{wt.branch}</span></span>}
      {wt.comment && <span className="wb-note" title={wt.comment}>{wt.comment}</span>}
    </button>
    <div className="wb-info">
      {conversation && <button type="button" className="wb-session" onClick={() => open(conversation.item)}
        title={"打开会话 · " + conversation.title}>
        {icon(conversation.item)}
        {conversation.unread && <span className="message-dot" aria-label="未读"/>}
        {conversation.running && <span className="running-dot" aria-label="会话运行中"/>}
        <span className="truncate">{conversation.title}</span>
      </button>}
      {row.exception && <span className="wb-issue">{conversation?.issue ?? (row.failed ? "失败" : "异常")}</span>}
      {row.requests.length > 1 ? <Popup label={name + " · " + row.requests.length + " 项请求"} className="wb-decision"
        disabled={!connected} width={300} align="end" trigger={<><Bell size={11}/>{row.requests.length} 项请求</>}>
        {row.requests.map(({ target, status, text }, i) => <Action key={target.kind + target.id} title={text} disabled={!connected}
          onClick={() => openNotice(target)}>
          {i + 1} · {status}{"sessionId" in target && " #" + target.sessionId.slice(-6)} · {text}
        </Action>)}
      </Popup> : decision && <button type="button" className="wb-decision" disabled={!connected}
        aria-label={row.requests[0].status + " · " + name} title={row.requests[0].text} onClick={() => openNotice(decision)}>
        <Bell size={11}/>{row.requests[0].status}
      </button>}
      <time>{relativeTime(row.activity ? new Date(row.activity).toISOString() : undefined)}</time>
    </div>
  </article>;
}

export default function WorkspaceBoard({ Editor }: {
  Editor: ComponentType<BoardEditor & {
    dismiss: () => void; onSaved: (wt: WorktreeRecord, previousStage?: WorkspaceStage) => void;
  }>;
}) {
  const snap = useFlowStore(s => s.snapshot);
  const connected = useFlowStore(s => !!s.socketSnapshot);
  const current = useFlowStore(s => s.selectedWorktreeId);
  const pinned = useDesk(s => s.prefs.pinned);
  const shortcuts = useDesk(s => s.prefs.shortcuts);
  const unread = useActivity(s => s.unread);
  const [query, setQuery] = useState("");
  const followUp = useDesk(s => s.prefs.followUp);
  const savedBoard = useDesk(s => s.prefs.savedBoard);
  const [temporary, setTemporary] = useState(allWorkspaces);
  const selection = liveBoardSelection(savedBoard ?? temporary, snap.projects);
  const { project: projectId, filter } = selection;
  const configure = useDesk(s => s.configure);
  const select = (change: Partial<BoardSelection>) => {
    const next = { ...selection, ...change };
    if (savedBoard) configure({ savedBoard: next });
    else setTemporary(next);
  };
  const projectName = snap.projects.find(p => p.id === projectId)?.name;
  const projects = snap.projects.filter(p => p.isGitRepo && (!projectId || projectId === p.id));
  const nameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of snap.projects) counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
    return counts;
  }, [snap.projects]);
  const columns = useMemo(() => boardColumns(snap, pinned, unread, followUp), [snap, pinned, unread, followUp]);
  const visible = useMemo(() => filterBoard(columns, query, projectId, filter), [columns, query, projectId, filter]);
  const matches = visible.reduce((n, col) => n + col.rows.length, 0);
  const requests = filter === "pending" || isRequestFilter(filter)
    ? visible.reduce((n, col) => n + col.rows.reduce((sum, row) => sum + row.requests.length, 0), 0) : undefined;
  const filtering = !!(query.trim() || projectId || filter !== "all");
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<BoardEditor>();
  const edit = ({ wt, project }: WorkspaceItem) => setEditor({ wt, project });
  const [last, setLast] = useState<Move>();
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState<WorktreeRecord>();
  const [over, setOver] = useState<WorkspaceStage>();
  const grid = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [focusTarget, setFocusTarget] = useState<WorktreeRecord>();
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick(n => n + 1), 60_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    // The HTTP response and the new WebSocket snapshot can arrive in either order.
    if (!focusTarget || editor || !snap.worktrees.some(w => w.id === focusTarget.id && w.stage === focusTarget.stage)) return;
    setFocusTarget(undefined);
    const card = [...grid.current?.querySelectorAll<HTMLElement>(".wb-card") ?? []].find(el => el.dataset.id === focusTarget.id);
    (card?.querySelector<HTMLButtonElement>(".wb-open") ?? search.current)?.focus();
  }, [snap.worktrees, focusTarget, editor]);
  useEffect(() => {
    if (last && !focusTarget && !snap.worktrees.some(w => w.id === last.wt.id && w.stage === last.to)) setLast(undefined);
  }, [snap.worktrees, last, focusTarget]);

  const saved = (wt: WorktreeRecord, previousStage?: WorkspaceStage) => {
    setError("");
    setFocusTarget(wt);
    if (!editor?.wt) {
      // Newly created cards have no sessions or pins and might be hidden by the old query.
      setQuery("");
      select({ filter: "all" });
    } else if (previousStage && wt.stage) {
      setLast({ wt: { ...wt, stage: previousStage }, to: wt.stage });
    }
  };

  async function move(change: Move, undo = false) {
    const { wt, to } = change;
    const from = wt.stage ?? defaultWorkspaceStage;
    if (busy || from === to) return;
    setBusy(true);
    setError("");
    try {
      const { worktree } = await flow().dispatchCommand({ type: "worktree.update", worktreeId: wt.id, expectedStage: from, stage: to });
      setFocusTarget(worktree);
      setLast(undo ? undefined : change);
    } catch (err) {
      setError(err instanceof Error ? err.message : "未能保存工作区进度");
      flow().clearError();
      setLast(undefined);
    } finally { setBusy(false); }
  }
  const drag = (wt?: WorktreeRecord) => { setDragging(wt); setOver(undefined); };
  const reset = () => { select(allWorkspaces); setQuery(""); search.current?.focus(); };
  const navigate = (e: KeyboardEvent<HTMLButtonElement>, row: BoardRow) => {
    if (inputMethodActive(e.nativeEvent) || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key === "F2" && !e.altKey) { e.preventDefault(); edit(row); return; }
    const horizontal = e.key === "ArrowLeft" || e.key === "ArrowRight";
    if (!horizontal && !["ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const step = e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1;
    const lane = workspaceStages.indexOf(row.wt.stage ?? defaultWorkspaceStage);
    if (e.altKey) {
      const to = workspaceStages[lane + step];
      if (horizontal && to && !e.repeat) void move({ wt: row.wt, to });
      return;
    }
    const lanes = grid.current!.querySelectorAll(".wb-lane");
    let target = lane;
    if (horizontal) {
      do { target += step; } while (lanes[target] && !visible[target].rows.length);
    }
    const cards = lanes[target]?.querySelectorAll<HTMLButtonElement>(".wb-open");
    if (!cards) return;
    const index = visible[lane].rows.indexOf(row);
    if (!horizontal && !index && step < 0) search.current?.focus();
    else cards[Math.min(index + (horizontal ? 0 : step), cards.length - 1)]?.focus();
  };
  const onKey = (e: KeyboardEvent) => {
    if (inputMethodActive(e.nativeEvent) || e.defaultPrevented) return;
    const action = matchShortcut(e.nativeEvent, "global", shortcuts);
    if (action === "find") {
      e.preventDefault();
      search.current?.select();
    } else if (action === "workspaceBoard") {
      e.preventDefault();
      if (!e.repeat) close();
    }
  };
  return <><Modal title="工作区看板" width={1260} close={close} backdropClose="click">
    <div className="wb-board" onKeyDown={onKey}>
      <div className="wb-toolbar">
        <div className="wb-search">
          <Search size={14}/>
          <input data-autofocus ref={search} aria-label="搜索看板" maxLength={256} placeholder="搜索工作区、分支、备注或会话"
            value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => {
              if (inputMethodActive(e.nativeEvent)) return;
              if (e.key === "Escape" && query) { e.preventDefault(); setQuery(""); }
              if (e.key === "Enter" || e.key === "ArrowDown") {
                e.preventDefault();
                const first = grid.current?.querySelector<HTMLButtonElement>(".wb-open");
                if (e.key === "Enter") first?.click(); else first?.focus();
              }
            }}/>
          {query && <IconButton label="清空搜索" onClick={() => { setQuery(""); search.current?.focus(); }}><X/></IconButton>}
        </div>
        <select aria-label="看板项目" value={projectId} onChange={e => select({ project: e.target.value })}>
          <option value="">全部项目</option>
          {snap.projects.map(p => <option value={p.id} key={p.id}>{p.name}
            {nameCounts.get(p.name)! > 1 ? " · " + p.repoPath : ""}
          </option>)}
        </select>
        <div className="wb-filters" role="group" aria-label="看板筛选">
          {filters.map(([id, label]) => <button key={id} type="button" aria-pressed={id === filter}
            onClick={() => select({ filter: id })}>{label}</button>)}
        </div>
        <span className="wb-count" role="status" title={"共 " + snap.worktrees.length + " 个工作区"}>
          {matches} 个工作区{requests !== undefined ? " · " + requests + " 项请求" : filtering && " · 共 " + snap.worktrees.length + " 个"}
        </span>
      </div>
      <div className="wb-selection">
        <label title="仅恢复项目和状态，搜索词不会保存">
          <input type="checkbox" checked={!!savedBoard} onChange={e => {
            setTemporary(selection);
            configure({ savedBoard: e.target.checked ? selection : undefined });
          }}/>恢复上次筛选
        </label>
        {projectName && <span className="truncate" title={projectName}>项目 · {projectName}</span>}
        {filter !== "all" && <span>状态 · {filters.find(([id]) => id === filter)?.[1]}</span>}
        {query.trim() && <span>临时搜索</span>}
      </div>
      {!snap.worktrees.length ? <div className="wb-empty">
        <FolderOpen size={30}/><p>添加项目后，可在这里管理各工作区的进度。</p>
        <button className="primary" onClick={() => { close(); report(addProject()); }}>添加项目</button>
      </div> : !matches ? <div className="wb-empty">
        <Search size={28}/><p>没有匹配的工作区</p>
        <button className="secondary" onClick={reset}>清除筛选</button>
      </div> : <div className="wb-grid" ref={grid} onDragLeave={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(undefined);
      }}>
        {visible.map(({ stage, label, rows, total }) => <section className="wb-lane" key={stage} aria-label={label}
          data-stage={stage} data-over={over === stage}
          onDragOver={e => {
            if (!dragging || !e.dataTransfer.types.includes(dragType)) return;
            e.preventDefault();
            const same = (dragging.stage ?? defaultWorkspaceStage) === stage;
            e.dataTransfer.dropEffect = same ? "none" : "move";
            setOver(same ? undefined : stage);
          }} onDrop={e => {
            if (!dragging || e.dataTransfer.getData(dragType) !== dragging.id) return;
            e.preventDefault();
            drag();
            void move({ wt: dragging, to: stage });
          }}>
          <header><StageIcon stage={stage}/>{label}<span>{rows.length}{filtering && " / " + total}</span>
            <div className="spacer"/><CreateInLane projects={projects} stage={stage} edit={setEditor}/>
          </header>
          <div className="wb-cards">
            {rows.map(row => <BoardCard key={row.wt.id} row={row} current={current === row.wt.id} connected={connected}
              busy={busy} move={move} navigate={navigate} drag={drag} edit={edit}/>)}
            {!rows.length && <div className="wb-drop">{total ? "无匹配项" : "拖到此列"}</div>}
          </div>
        </section>)}
      </div>}
      <footer>
        {error ? <span className="error-text truncate" role="alert" title={error}>{error}</span> :
          last ? <><span className="truncate" role="status">{worktreeName(last.wt)} 已移至「{stageLabels[last.to]}」</span>
            <button disabled={busy} onClick={() => void move({
              wt: { ...last.wt, stage: last.to }, to: last.wt.stage ?? defaultWorkspaceStage,
            }, true)}><Undo2 size={13}/>撤销</button></> :
            <span className="truncate">拖动卡片或点进度图标更改进度 · 方向键选择，Alt + ← / → 移动，Enter 打开</span>}
        <span className="spacer"/>
        {filtering && (matches > 0 || !snap.worktrees.length) && <button onClick={reset}>清除筛选</button>}
      </footer>
    </div>
  </Modal>
  {editor && <Editor {...editor} dismiss={() => setEditor(undefined)} onSaved={saved}/>}
  </>;
}
