import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Ellipsis, GitBranch, Layers, Plus, Search, Trash2 } from "lucide-react";
import type { FlowProject, GroupBinding, IntegrationCatalog, WorktreeGroup } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { assertSaved, desk, flow, show } from "./actions";
import { useDesk } from "./desk";
import { Action, IconButton, Modal, Popup } from "./ui";
import { GroupSearch } from "./GroupSearch";
import "./projectGroups.css";

const emptyProject = (): FlowProject => ({
  id: "", revision: 0, name: "", defaultRootId: "", groups: [{ id: "", name: "默认", bindings: [] }],
});

function replaceTree(group: WorktreeGroup, rootId: string, worktreeId: string) {
  return { ...group, bindings: group.bindings.map(b => b.rootId === rootId ? { ...b, worktreeId } : b) };
}

function save(project: FlowProject) {
  return flow().dispatchCommand({ type: "project.composition.save", project });
}

export function ProjectEditor({ initial, close, addGroup = false }: {
  initial?: FlowProject; close: () => void; addGroup?: boolean;
}) {
  const snap = useFlowStore(s => s.snapshot);
  const [draft, setDraft] = useState(() => {
    const project = initial ?? emptyProject();
    return addGroup ? { ...project, groups: [...project.groups, {
      ...project.groups[0], id: "", name: "组合 " + (project.groups.length + 1),
    }] } : project;
  });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const native = snap.projects.some(p => p.id === draft.id);
  const members = draft.groups[0].bindings;
  const trees = (id: string) => snap.worktrees.filter(w => w.projectId === id && w.status !== "archived");
  const toggle = (rootId: string, checked: boolean) => {
    const tree = trees(rootId)[0];
    const groups = draft.groups.map(g => ({ ...g, bindings: checked
      ? [...g.bindings, { rootId, worktreeId: tree.id }] : g.bindings.filter(b => b.rootId !== rootId) }));
    const selected = groups[0].bindings;
    setDraft({ ...draft, groups, defaultRootId: selected.some(b => b.rootId === draft.defaultRootId)
      ? draft.defaultRootId : selected[0]?.rootId ?? "" });
  };
  const update = (index: number, patch: Partial<WorktreeGroup>) =>
    setDraft({ ...draft, groups: draft.groups.map((g, i) => i === index ? { ...g, ...patch } : g) });
  const submit = async () => {
    setBusy(true);
    try {
      await save(draft);
      close();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return <Modal title={!initial ? "新建联合项目" : addGroup ? "新建工作树组合" : "管理项目成员"}
    width={520} close={() => !busy && close()}>
    <form className="form-body composition-form" onSubmit={e => { e.preventDefault(); void submit(); }}>
      <label>项目名称<input data-autofocus={!native || undefined} required maxLength={100} disabled={native}
        placeholder="例如 游戏联调" value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })}/></label>
      <fieldset><legend>成员目录</legend>
        {snap.projects.map(p => <label key={p.id} className="composition-option" title={p.repoPath}>
          <input type="checkbox" checked={members.some(b => b.rootId === p.id)}
            disabled={draft.id === p.id || !trees(p.id).length} onChange={e => toggle(p.id, e.target.checked)}/>
          <span>{p.name}</span><small className="truncate">{p.repoPath}</small>
        </label>)}
      </fieldset>
      {!!members.length && <label>默认打开<select value={draft.defaultRootId}
        onChange={e => setDraft({ ...draft, defaultRootId: e.target.value })}>
        {members.map(b => <option key={b.rootId} value={b.rootId}>{snap.projects.find(p => p.id === b.rootId)?.name}</option>)}
      </select></label>}
      {draft.groups.map((group, i) => <fieldset key={group.id || i}>
        <legend>工作树组合 {i + 1}</legend>
        <div className="row"><input aria-label="组合名称" required maxLength={100} value={group.name}
          onChange={e => update(i, { name: e.target.value })}/>
          {draft.groups.length > 1 && <IconButton label={"移除组合 " + group.name} onClick={() =>
            setDraft({ ...draft, groups: draft.groups.filter((_, j) => i !== j) })}><Trash2/></IconButton>}</div>
        {group.bindings.map(b => <label key={b.rootId} className="composition-option">
          <span className="truncate">{snap.projects.find(p => p.id === b.rootId)?.name}</span>
          <select value={b.worktreeId} onChange={e => update(i, replaceTree(group, b.rootId, e.target.value))}>
            {trees(b.rootId).map(w => <option key={w.id} value={w.id}>{w.branch || w.name} · {w.path}</option>)}
          </select>
        </label>)}
      </fieldset>)}
      <button type="button" className="secondary" onClick={() => setDraft({ ...draft, groups: [...draft.groups, {
        ...draft.groups[0], id: "", name: "组合 " + (draft.groups.length + 1),
      }] })}>＋ 添加工作树组合</button>
      <p>复用工作树会共享磁盘修改。点击成员打开对应目录，聊天和终端仍在单个工作树内运行。</p>
      {error && <div role="alert" className="error-text">{error}</div>}
      <footer><button type="button" className="secondary" disabled={busy} onClick={close}>取消</button>
        <button className="primary" disabled={busy || members.length < (initial?.revision ? 1 : 2)}>
          {initial ? "保存组合" : "创建项目"}</button></footer>
    </form>
  </Modal>;
}

interface Target { project: FlowProject; group: WorktreeGroup; binding: GroupBinding }

function MemberBranch({ target, close }: { target: Target; close: () => void }) {
  const { project, group, binding } = target;
  const snap = useFlowStore(s => s.snapshot);
  const trees = snap.worktrees.filter(w => w.projectId === binding.rootId && w.status !== "archived");
  const current = trees.find(w => w.id === binding.worktreeId);
  const main = trees.find(w => w.isMainCheckout);
  const [catalog, setCatalog] = useState<IntegrationCatalog>();
  const [task, setTask] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  useEffect(() => {
    let active = true;
    if (main) void flow().dispatchCommand({ type: "worktree.catalog", worktreeId: main.id })
      .then(r => { if (active) setCatalog(r); }, e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [main?.id]);
  const source = catalog?.trees.find(t => t.worktreeId === current?.id);
  const choose = async (target: { kind: "reuse"; id: string } | { kind: "mount"; branch: string } | { kind: "create" }) => {
    if (!current || !main || busy) return;
    setBusy(true);
    let created = false;
    try {
      assertSaved([current.id]);
      const wasActive = flow().selectedGroupId === group.id && flow().selectedWorktreeId === current.id;
      if (flow().snapshot.flowProjects?.find(p => p.id === project.id)?.revision !== project.revision)
        throw new Error("组合已变化，请重新打开分支菜单。");
      let id: string;
      if (target.kind === "reuse") id = target.id;
      else if (target.kind === "create") {
        if (!source || source.error || source.operation || !task.trim()) throw new Error("无法从当前工作树创建分支。");
        const result = await flow().dispatchCommand({ type: "worktree.create", projectId: current.projectId,
          parentWorktreeId: current.id, baseRef: current.branch, parentHead: source.head, name: task.trim() });
        created = true;
        id = result.worktree.id;
      } else {
        const { branch } = target;
        const preview = await flow().dispatchCommand({ type: "worktree.compare", worktreeId: main.id, source: branch });
        const result = await flow().dispatchCommand({ type: "worktree.integrate", worktreeId: main.id,
          change: { action: "mount", source: branch, revision: preview.revision } });
        if (!result.createdId) throw new Error("未能创建工作树。");
        id = result.createdId;
        created = true;
      }
      const updated = replaceTree(group, binding.rootId, id);
      await save({ ...project, groups: project.groups.map(g => g.id === group.id ? updated : g) });
      if (wasActive && flow().selectedWorktreeId === current.id && (!flow().selectedGroupId || flow().selectedGroupId === group.id))
        flow().selectWorktree(id, false, false, group.id);
      close();
    } catch (e) {
      setError((created ? "已保留新建的工作树，请重新选择。" : "") + (e as Error).message);
      setBusy(false);
    }
  };
  const match = (name: string) => name.toLowerCase().includes(query.trim().toLowerCase());
  const available = catalog?.local.filter(b => match(b.branch));
  return <Modal title={"切换分支 · " + snap.projects.find(p => p.id === binding.rootId)?.name} width={470} close={() => !busy && close()}>
    <div className="form-body composition-form">
      <p>{project.name} / {group.name} · 仅更换此成员的工作树，原目录保持不变。</p>
      <input data-autofocus placeholder="搜索工作树或本地分支" value={query} onChange={e => setQuery(e.target.value)}/>
      <fieldset><legend>复用已有工作树 · 共享修改</legend>
        {!catalog && !error && <p>正在检查分支与本地修改…</p>}
        {trees.filter(t => match(t.branch) || match(t.name)).map(t => {
          const status = catalog?.trees.find(entry => entry.worktreeId === t.id);
          return <button key={t.id} disabled={busy || current?.id === t.id || !status || !!status.error || !!status.operation}
            className="composition-choice" onClick={() => void choose({ kind: "reuse", id: t.id })}>
            <b>{t.branch} {current?.id === t.id && " · 当前"}</b><small>{t.path}</small>
            {status && <small>{status.error || status.operation || status.busy ||
              (status.dirty ? status.dirty + " 个未提交文件" : "工作树干净")}</small>}
          </button>;
        })}
      </fieldset>
      {!!available?.length && <fieldset><legend>检出到新工作树 · 不带入未提交修改</legend>
        {available.map(({ branch }) => <button key={branch} disabled={busy} className="composition-choice"
          onClick={() => void choose({ kind: "mount", branch })}><b>＋ {branch}</b></button>)}
      </fieldset>}
      {source && !source.error && !source.operation && <fieldset>
        <legend>从 {source.branch} 新建独立工作树</legend>
        <p>以 {source.head.slice(0, 8)} 为起点，自动生成 flow/ 分支，不带入未提交修改。</p>
        <div className="row"><input placeholder="工作树名称" maxLength={100} value={task} onChange={e => setTask(e.target.value)}/>
          <button className="secondary" disabled={busy || !task.trim()} onClick={() => void choose({ kind: "create" })}>创建并切换</button></div>
      </fieldset>}
      {busy && <p role="status">正在准备工作树…</p>}
      {error && <div role="alert" className="error-text">{error}</div>}
    </div>
  </Modal>;
}

export function ProjectGroups({ project, embedded = false }: { project: FlowProject; embedded?: boolean }) {
  const snap = useFlowStore(s => s.snapshot);
  const selected = useFlowStore(s => s.selectedGroupId);
  const active = useFlowStore(s => s.selectedWorktreeId);
  const expanded = useDesk(s => !s.prefs.collapsed.includes(project.id));
  const [editing, setEditing] = useState<"add" | "edit">();
  const [branch, setBranch] = useState<Target>();
  const [search, setSearch] = useState<WorktreeGroup>();
  const remove = () => show({ type: "confirm", title: embedded ? "解除项目组合？" : "移除联合项目？",
    message: "将移除「" + project.name + "」的组合配置。原始项目、工作树、文件和会话均保留。",
    accept: "移除组合配置", run: async () => {
      await flow().dispatchCommand({ type: "project.composition.remove", id: project.id, revision: project.revision });
    } });
  return <section className={embedded ? "embedded-groups" : "project"}>
    <div className="project-head hover-row">
      <button className="project-title" aria-expanded={expanded} onClick={() => embedded ? setEditing("edit") : desk().toggleCollapsed(project.id)}>
        <Layers size={15}/><span className="truncate">{embedded ? "工作树组合" : project.name}</span>
        {!expanded && <ChevronRight size={12}/>}
      </button>
      <div className="row-tools">
        <Popup label={project.name + " 的组合操作"} trigger={<Ellipsis/>} align="end">
          <Action icon={<Layers/>} onClick={() => setEditing("edit")}>管理成员与组合</Action>
          <Action icon={<Trash2/>} danger onClick={remove}>{embedded ? "解除组合" : "移除联合项目"}</Action>
        </Popup>
        <IconButton label={"为 " + project.name + " 新建组合"} onClick={() => setEditing("add")}><Plus/></IconButton>
      </div>
    </div>
    {expanded && <div className="worktrees">{project.groups.map(group => {
      const open = (binding: GroupBinding) => flow().selectWorktree(binding.worktreeId, false, false, group.id);
      return <div key={group.id} className={"wt-card hover-row composition-card" + (selected === group.id ? " selected" : "")}>
        <div className="row">
          <button className="truncate" onClick={() => open(group.bindings.find(b => b.rootId === project.defaultRootId)!)}>
            {group.name}</button>
          <IconButton label={"搜索组合 " + group.name} onClick={() => setSearch(group)}><Search/></IconButton>
        </div>
        {group.bindings.map(b => {
          const root = snap.projects.find(p => p.id === b.rootId);
          const tree = snap.worktrees.find(w => w.id === b.worktreeId);
          if (!root || !tree) return <span key={b.rootId}>工作树不可用</span>;
          return <div className="member-branch" key={root.id}>
            <button className="truncate" title={tree.path} aria-current={selected === group.id && active === tree.id || undefined}
              onClick={() => open(b)}>{root.name}</button>
            {root.isGitRepo ? <button className="member-picker" title={tree.branch + " · " + tree.path}
              aria-label={"切换 " + root.name + " 的分支，当前 " + tree.branch}
              onClick={() => setBranch({ project, group, binding: b })}>
              <GitBranch size={12}/><span className="truncate">{tree.branch}</span><ChevronDown size={12}/>
            </button> : <small>文件夹</small>}
          </div>;
        })}
      </div>;
    })}</div>}
    {editing && <ProjectEditor initial={project} close={() => setEditing(undefined)} addGroup={editing === "add"}/>}
    {branch && <MemberBranch target={branch} close={() => setBranch(undefined)}/>}
    {search && <GroupSearch group={search} close={() => setSearch(undefined)}/>}
  </section>;
}
