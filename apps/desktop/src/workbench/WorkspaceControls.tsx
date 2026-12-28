import { useState, type ReactNode } from "react";
import { Activity, ArrowDownWideNarrow, Bell, Check, Folder, GitBranch, Layers, ListFilter, Search } from "lucide-react";
import type { ProjectRecord } from "@flow/shared";
import { desk } from "./actions";
import { Action, Popup } from "./ui";
import type { WorkspaceView } from "./workspaceList";
import "./workspaceControls.css";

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
        <Bell/><span className="truncate">仅看待审批</span>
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
    view.status === "pending" && "待审批",
    view.status === "running" && "会话运行中",
  ].filter(Boolean).join(" · ");
  return <div className="workspace-filter-summary">
    <span className="truncate" title={summary}>{hidden ? "当前项已隐藏 · " : ""}{summary}</span>
    <button type="button" onClick={clear}>清除筛选</button>
  </div>;
}
