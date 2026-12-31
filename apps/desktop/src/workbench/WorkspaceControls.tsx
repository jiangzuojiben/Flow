import { useState, type ReactNode } from "react";
import { Activity, ArrowDownWideNarrow, Bell, Check, CircleAlert, Eye, EyeOff, Flag, Folder, GitBranch, Layers, ListFilter, Search } from "lucide-react";
import type { AppStateSnapshot, ProjectRecord } from "@flow/shared";
import { desk, flow } from "./actions";
import { openActivitySidebar } from "./activity";
import { useRevealHighlight } from "./revealHighlight";
import { isRequestFilter, requestFilters, requestLabels } from "./sessionRequests";
import { Action, Popup } from "./ui";
import type { WorkspaceView } from "./workspaceList";
import "./workspaceControls.css";

export function setProjectHidden(id: string, hide: boolean) {
  const { hiddenProjectIds, workspaceView, collapsed } = desk().prefs;
  const other = hiddenProjectIds.filter(item => item !== id);
  const ids = workspaceView.projectIds.filter(item => item !== id);
  desk().configure({
    hiddenProjectIds: hide ? [...other, id] : other,
    workspaceView: { ...workspaceView, projectIds: !hide && ids.length ? [...ids, id] : ids },
    collapsed: hide ? collapsed : collapsed.filter(item => item !== "projects" && item !== id),
  });
  requestAnimationFrame(() => {
    const list = document.querySelector(".projects-section");
    const tree = flow().snapshot.worktrees.find(w => w.projectId === id);
    const target = hide ? list?.querySelector<HTMLButtonElement>(".hidden-projects") :
      (tree && document.getElementById("wt-" + tree.id)?.querySelector<HTMLButtonElement>(".wt-top")) ??
        list?.querySelector<HTMLButtonElement>(".collapse-heading");
    target?.focus();
  });
}

export function HiddenProjects({ snapshot, ids }: { snapshot: AppStateSnapshot; ids: string[] }) {
  const highlighted = useRevealHighlight(s => s.hiddenProjects);
  const hidden = new Set(ids);
  const projects = snapshot.projects.filter(p => hidden.has(p.id));
  const sessions = new Set(snapshot.agentSessions.filter(s => hidden.has(s.projectId) && s.surface === "chat").map(s => s.id));
  const pending = (snapshot.agentApprovals ?? []).filter(a => sessions.has(a.sessionId)).length +
    snapshot.decisionGates.filter(g => g.status === "needs_you" && hidden.has(g.projectId)).length;
  if (!projects.length) return null;
  return <div className="workspace-filter-summary">
    <Popup label="已隐藏项目" className={"hidden-projects" + (highlighted ? " reveal-highlight" : "")}
      trigger={<><EyeOff size={13}/>已隐藏项目 · {projects.length}</>}
      width={264}>
      <div className="menu-title">仅从侧栏隐藏 · 选择项目恢复</div>
      {projects.map(p => <Action key={p.id} icon={<Eye/>} title={p.repoPath} onClick={() => setProjectHidden(p.id, false)}>
        恢复 {p.name}<small className="workspace-path truncate">{p.repoPath}</small>
      </Action>)}
    </Popup>
    {pending > 0 && <button type="button" onClick={() => {
      desk().configure({ activityStatusFilter: "attention" });
      openActivitySidebar();
    }}>
      <Bell size={12}/>待回应 · {pending} 项请求
    </button>}
  </div>;
}

function configure(change: Partial<WorkspaceView>) {
  const { prefs } = desk();
  desk().configure({
    workspaceView: { ...prefs.workspaceView, ...change },
    collapsed: prefs.collapsed.filter(id => id !== "projects"),
  });
}

function Choice({ children, checked, onClick, multiple, title }: {
  children: ReactNode; checked: boolean; onClick: () => void; multiple?: boolean; title?: string;
}) {
  return <button type="button" className="menu-row" title={title} onClick={onClick}
    role={multiple ? "menuitemcheckbox" : "menuitemradio"} aria-checked={checked}>
    {children}{checked && <Check className="workspace-check"/>}
  </button>;
}

type FilterProps = { projects: ProjectRecord[]; view: WorkspaceView; clear: () => void };

function ProjectFilter({ projects, view, clear }: FilterProps) {
  const [query, setQuery] = useState("");
  const search = query.toLowerCase().trim();
  const matches = projects.filter(p => !search || p.name.toLowerCase().includes(search) || p.repoPath.toLowerCase().includes(search));
  const names = new Map<string, number>();
  for (const p of projects) names.set(p.name, (names.get(p.name) ?? 0) + 1);
  const ids = view.projectIds;
  const toggle = (id: string) => configure({ projectIds: ids.includes(id) ? ids.filter(i => i !== id) : [...ids, id] });
  return <>
    <Choice multiple checked={view.hideDefaultBranch} onClick={() => configure({ hideDefaultBranch: !view.hideDefaultBranch })}>
      <GitBranch/><span className="truncate">隐藏默认分支</span>
    </Choice>
    <hr/>
    <div role="group" aria-label="工作区状态">
      <Choice checked={view.status === "all"} onClick={() => configure({ status: "all" })}>
        <Layers/><span className="truncate">全部状态</span>
      </Choice>
      <Choice checked={view.status === "unread"} onClick={() => configure({ status: "unread" })}>
        <span className="workspace-unread"><span className="message-dot"/></span><span className="truncate">仅看未读</span>
      </Choice>
      <Choice checked={view.status === "pending"} onClick={() => configure({ status: "pending" })}>
        <Bell/><span className="truncate">仅看待回应</span>
      </Choice>
      {requestFilters.map(([status, label]) =>
        <Choice key={status} checked={view.status === status} onClick={() => configure({ status })}>
          <span className="workspace-request-type">仅看{label}</span>
        </Choice>)}
      <Choice checked={view.status === "exception"} onClick={() => configure({ status: "exception" })}>
        <CircleAlert/><span className="truncate">仅看异常</span>
      </Choice>
      <Choice checked={view.status === "followUp"} onClick={() => configure({ status: "followUp" })}>
        <Flag/><span className="truncate">仅看稍后跟进</span>
      </Choice>
      <Choice checked={view.status === "running"} onClick={() => configure({ status: "running" })}>
        <Activity/><span className="truncate">仅看运行中的会话</span>
      </Choice>
    </div>
    {(projects.length > 1 || !!ids.length) && <>
      <hr/>
      <div className="workspace-filter-heading menu-title">
        项目{ids.length ? " · 已选 " + ids.length : " · 可多选"}
        <button type="button" disabled={!ids.length} onClick={() => configure({ projectIds: [] })}>全部项目</button>
      </div>
      <div className="filter-input">
        <Search size={13}/><input data-focus aria-label="搜索项目" placeholder="搜索项目名称或路径" value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || !matches.length) return;
            if (e.key === "Enter") toggle(matches[0].id);
            if (e.key === "ArrowDown") e.currentTarget.closest(".popup")?.querySelector<HTMLButtonElement>(".workspace-choices button")?.focus();
          }}/>
      </div>
      <div className="workspace-choices" role="group" aria-label="筛选项目">
        {matches.map(p => <Choice key={p.id} multiple title={p.repoPath} checked={ids.includes(p.id)} onClick={() => toggle(p.id)}>
          <Folder/><span className="truncate">{p.name}
            {names.get(p.name)! > 1 && <small className="workspace-path truncate">{p.repoPath}</small>}
          </span>
        </Choice>)}
        {!matches.length && <p className="menu-note">没有匹配的项目</p>}
      </div>
    </>}
    <hr/>
    <Action disabled={!filtering(view)} onClick={clear}>清除筛选</Action>
  </>;
}

function filtering(view: WorkspaceView) {
  return view.projectIds.length > 0 || view.hideDefaultBranch || view.status !== "all";
}

export function WorkspaceControls(props: FilterProps) {
  const { view } = props;
  return <>
    <Popup label="筛选工作区" width={264} trigger={<ListFilter/>}
      className={"icon-btn" + (filtering(view) ? " workspace-option-active" : "")}>
      <ProjectFilter {...props}/>
    </Popup>
    <Popup label="分组和排序" width={206} trigger={<ArrowDownWideNarrow/>}
      className={"icon-btn" + (view.groupBy !== "project" || view.sortBy !== "default" ? " workspace-option-active" : "")}>
      <div role="group" aria-label="分组">
        <div className="menu-title">分组</div>
        {([["project", "按项目分组"], ["stage", "按看板进度分组"], ["status", "按状态分组"], ["none", "不分组"]] as const).map(([groupBy, label]) =>
          <Choice key={groupBy} checked={view.groupBy === groupBy} onClick={() => configure({ groupBy })}>
            <span className="truncate">{label}</span>
          </Choice>)}
      </div>
      <hr/>
      <div role="group" aria-label="排序">
        <div className="menu-title">排序 · 置顶优先</div>
        <Choice checked={view.sortBy === "default"} onClick={() => configure({ sortBy: "default" })}>
          <span className="truncate">默认顺序</span>
        </Choice>
        <Choice checked={view.sortBy === "recent"} onClick={() => configure({ sortBy: "recent" })}>
          <span className="truncate">最近活动</span>
        </Choice>
      </div>
    </Popup>
  </>;
}

export function FilterSummary({ projects, view, hidden, clear }: FilterProps & { hidden: boolean }) {
  if (!filtering(view)) return null;
  const summary = [
    ...projects.filter(p => view.projectIds.includes(p.id)).map(p => p.name),
    view.hideDefaultBranch && "隐藏默认分支",
    view.status === "unread" && "未读",
    view.status === "pending" && "待回应",
    isRequestFilter(view.status) && requestLabels[view.status],
    view.status === "exception" && "异常",
    view.status === "followUp" && "稍后跟进",
    view.status === "running" && "会话运行中",
  ].filter(Boolean).join(" · ");
  return <div className="workspace-filter-summary">
    <span className="truncate" title={summary}>{hidden ? "当前项已隐藏 · " : ""}{summary}</span>
    <button type="button" onClick={clear}>清除筛选</button>
  </div>;
}
