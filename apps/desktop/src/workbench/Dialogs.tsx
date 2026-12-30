import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Check, FileWarning, GitBranch } from "lucide-react";
import type { AgentProviderId, BotRoleType, PermissionPolicy, ProjectRecord, RoleBotRecord, TeamDeliverableKind, WorkspaceStage, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { addProject, desk, fail, flow, notice, openFile, openFileInPane, openRoom, selected, show, useOverlay, type Overlay } from "./actions";
import { renameFileEntry } from "./fileRename";
import { originPane } from "./tabSearch";
import { AGENT_CATALOG, botsForProject, canLaunch, defaultWorkspaceStage, workspaceStages } from "@flow/shared";
import { stageLabels, revealWorkspace } from "./workspaceList";
import { useActivity } from "./activity";
import { providerNames, renameLocalTab, tabName, worktreeName } from "./tabs";
import { Avatar, mascotCount, Modal } from "./ui";
import { Search } from "./Search";
import { SessionHistory } from "./SessionHistory";
import { EditorDialog, ProjectSetupDialog } from "./ProjectTools";
import { OrcaProjects } from "./OrcaProjects";
import { GitCommit } from "./GitCommit";
import { TicketSplitDialog } from "../components/teamwork/TicketSplitDialog";
import { TeamHubDialog } from "../components/teamwork/TeamHubDialog";
import { ProjectMemoryDialog } from "../components/teamwork/ProjectMemoryDialog";
import { ProjectConfigImportDialog } from "../components/teamwork/ProjectConfigImportDialog";
import { BotScopeField, botScopePlan, initialBotScope } from "../components/teamwork/BotScopeField";
import { addNote, locationLabel, type CodeContext, type ReviewNote } from "./review";
import { useBuffers, useDesk } from "./desk";
import { worktreeSource } from "./worktreeSource";
import "./projectTools.css";
import { scopeNames, shortcutIds, shortcutListLabel, shortcuts, shortcutScopes } from "./keybindings";
import { useNoticeEditor } from "./notifications";

const SettingsPage = lazy(() => import("./settings/SettingsPage").then(m => ({ default: m.SettingsPage })));
const WorkspaceBoard = lazy(() => import("./WorkspaceBoard"));
const IntegrationDesk = lazy(() => import("./integration/IntegrationDesk"));
const DeliveryDesk = lazy(() => import("./delivery/DeliveryDesk"));
const SessionCenter = lazy(() => import("./SessionCenter"));
const Handoff = lazy(() => import("./HandoffDialog"));
const OnboardingWizard = lazy(() => import("./onboarding/OnboardingWizard").then(m => ({ default: m.OnboardingWizard })));
const close = () => show(null);
function Form({ title, children, accept, submit, danger = false, disabled, width, dismiss = close, alternate }: {
  title: string; children: ReactNode; accept: string; submit: () => void | Promise<void | false>;
  danger?: boolean; disabled?: boolean; width?: number; dismiss?: () => void;
  alternate?: { label: string; run: () => void };
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [edited, setEdited] = useState(false);
  useNoticeEditor(edited ? title : undefined, busy);
  return <Modal title={title} width={width} close={() => { if (!busy) dismiss(); }}>
    <form className="form-body" onChangeCapture={() => setEdited(true)} onClickCapture={e => {
      if ((e.target as Element).closest("button[aria-pressed]")) setEdited(true);
    }} onSubmit={async e => {
      e.preventDefault();
      if (busy || disabled) return;
      setBusy(true);
      try {
        setError("");
        const current = useOverlay.getState().overlay;
        if (await submit() !== false) {
          if (useOverlay.getState().overlay === current) dismiss();
        } else setEdited(false);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        flow().clearError();
      } finally {
        setBusy(false);
      }
    }}>
      {children}
      {error && <p className="error-text" role="alert">{error}</p>}
      <footer>
        <button type="button" className="secondary" disabled={busy} onClick={dismiss}>取消</button>
        {alternate && <button type="button" className="secondary" disabled={busy}
          onClick={() => { alternate.run(); dismiss(); }}>{alternate.label}</button>}
        <button type="submit" className={danger ? "destructive" : "primary"} disabled={busy || disabled}>
          {busy ? "请稍候…" : accept}
        </button>
      </footer>
    </form>
  </Modal>;
}

export function WorktreeForm({ project: original, global, wt, initialBase, initialStage, parent, parentHead, dismiss, onSaved }: {
  project: ProjectRecord; global?: boolean; wt?: WorktreeRecord; initialBase?: string; initialStage?: WorkspaceStage; dismiss?: () => void;
  parent?: WorktreeRecord;
  parentHead?: string;
  onSaved?: (updated: WorktreeRecord, previousStage?: WorkspaceStage) => void;
}) {
  const snapshot = useFlowStore(s => s.snapshot);
  const projects = snapshot.projects.filter(p => p.isGitRepo);
  const [projectId, setProjectId] = useState(original.id);
  const project = projects.find(p => p.id === projectId) ?? original;
  const [pastedLink, setPastedLink] = useState("");
  const [agent, setAgent] = useState<AgentProviderId | "">("");
  const [task, setTask] = useState<string>();
  const [source, setSource] = useState("");
  const [again, setAgain] = useState(false);
  const nameField = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(wt ? worktreeName(wt) : "");
  const [comment, setComment] = useState(wt?.comment ?? "");
  const [stage, setStage] = useState(wt?.stage ?? initialStage ?? defaultWorkspaceStage);
  const [branches, setBranches] = useState<string[]>([]);
  const [baseRef, setBaseRef] = useState(initialBase || project.defaultBranch);
  const [loading, setLoading] = useState(!wt);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState("");
  const suggestion = !wt && !source && worktreeSource(pastedLink || name, projectId, snapshot, branches);
  const agents = snapshot.installedAgents.filter(a => canLaunch(a, "chat"));
  const parentMatches = parent?.projectId === projectId && parent.branch === baseRef;
  useEffect(() => {
    if (wt) return;
    let active = true;
    void flow().fetchBranches(projectId).catch((): string[] => []).then(list => {
      if (!active) return;
      setBranches(list);
      if (list.length) setBaseRef(base => list.includes(base) ? base : list[0]);
      setLoading(false);
    });
    return () => { active = false; };
  }, [projectId, wt]);
  const unavailable = !wt && !projects.some(p => p.id === projectId);
  return <Form title={wt ? "编辑工作区" : "新建工作区"} accept={wt ? "保存" : "创建工作区"}
    disabled={!name.trim() || unavailable || loading || !!agent && !agents.some(a => a.providerId === agent)} dismiss={dismiss}
    submit={async () => {
      if (wt) {
        // Leave the automatic main checkout name and unrelated concurrent updates intact.
        const previousStage = wt.stage ?? defaultWorkspaceStage;
        const changed = stage !== previousStage;
        const { worktree } = await flow().dispatchCommand({ type: "worktree.update", worktreeId: wt.id,
          name: name.trim() === worktreeName(wt) ? undefined : name,
          comment: comment === (wt.comment ?? "") ? undefined : comment,
          ...(changed ? { stage, expectedStage: previousStage } : {}),
        });
        onSaved?.(worktree, changed ? previousStage : undefined);
        return;
      }
      setCreating(true);
      setCreated("");
      const { worktree } = await flow().dispatchCommand({
        type: "worktree.create", projectId, name: name.trim(), baseRef, stage,
        comment: [comment.trim(), source.trim() && "来源 · " + source.trim()].filter(Boolean).join("\n"),
        parentWorktreeId: parentMatches ? parent.id : undefined,
        parentHead: parentMatches ? parentHead : undefined,
      }).finally(() => setCreating(false));
      if (agent) {
        const tab = desk().createDraft(flow().snapshot, undefined, agent);
        desk().open(worktree.id, tab);
        useBuffers.getState().setPrompt(tab.id, { text: task ?? comment, attachments: [] });
      }
      if (onSaved) onSaved(worktree);
      else {
        desk().configure(revealWorkspace(flow().snapshot, desk().prefs, useActivity.getState().unread, worktree.id));
        flow().selectWorktree(worktree.id);
      }
      if (again) {
        setCreated(worktree.name);
        setName("");
        setPastedLink("");
        setComment("");
        setSource("");
        setTask(undefined);
        setAgent("");
        setStage(initialStage ?? defaultWorkspaceStage);
        const initial = (project.id === original.id && initialBase) || project.defaultBranch;
        setBaseRef(!branches.length || branches.includes(initial) ? initial : branches[0]);
        requestAnimationFrame(() => nameField.current?.focus());
        return false as const;
      }
    }}>
    <div className="creation-fields" inert={creating}>
      {created && <p role="status" className="modal-sub">已创建 {created}，可继续新建。</p>}
      {global ? <label>目标项目<select value={projectId} onChange={e => {
        const next = projects.find(p => p.id === e.target.value);
        if (!next) return;
        setProjectId(next.id);
        setPastedLink("");
        setLoading(true);
        setBranches([]);
        setBaseRef(next.defaultBranch);
        setSource("");
        setTask(undefined);
        setAgent("");
        setCreated("");
      }}>
        {unavailable && <option value={projectId} disabled>项目已不可用</option>}
        {projects.map(p => <option key={p.id} value={p.id}>{p.name} · {p.repoPath}</option>)}
      </select></label> :
        <p className="modal-sub"><GitBranch size={14}/>{project.name} · {project.isGitRepo ? wt?.branch || "Git 工作树" : "本地文件夹"}</p>}
      {unavailable && <p role="alert" className="error-text">目标项目已不可用，请重新选择。</p>}
      <label>名称<input ref={nameField} data-autofocus required maxLength={100} value={name} placeholder="工作区名称"
        onChange={e => { setName(e.target.value); setPastedLink(""); }} onPaste={e => {
          if (wt) return;
          const value = e.clipboardData.getData("text").trim();
          if (!/^https?:\/\//i.test(value)) return;
          const link = worktreeSource(value, projectId, snapshot, branches);
          if (!link?.remote) return;
          e.preventDefault();
          setName(link.title);
          setSource("");
          setPastedLink(link.source);
        }}/></label>
      {!wt && !source && <div className="creation-options">
        {suggestion ? <>
          <span className="modal-sub">{suggestion.remote ? "仅本地预览 · " : ""}{suggestion.source} · {suggestion.title}</span>
          <button type="button" className="secondary" disabled={loading} onClick={() => {
            setName(suggestion.title);
            setPastedLink("");
            setSource(suggestion.source);
            if (suggestion.branch) setBaseRef(suggestion.branch);
          }}>使用预填</button>
        </> : <span className="modal-sub">也可输入本项目工单号、分支或链接。链接仅在本机解析。</span>}
      </div>}
      {source && <label>来源（附在备注后，清空可移除）<input value={source} onChange={e => setSource(e.target.value)}/></label>}
      {!wt && <label>基于分支
        {loading ? <span role="status">正在读取分支…</span> : branches.length ? <select value={baseRef} onChange={e => setBaseRef(e.target.value)}>
          {branches.map(b => <option key={b}>{b}</option>)}
        </select> : <input value={baseRef} onChange={e => setBaseRef(e.target.value)}/>}
      </label>}
      {parentHead && parentMatches && <p className="modal-sub">
        从 {baseRef} 的提交 {parentHead.slice(0, 8)} 创建独立分支。未提交的改动留在原工作树。
      </p>}
      <label>看板进度<select value={stage} onChange={e => setStage(e.target.value as WorkspaceStage)}>
        {workspaceStages.map(id => <option key={id} value={id}>{stageLabels[id]}</option>)}
      </select></label>
      <label>备注<textarea rows={2} value={comment} placeholder="可选" onChange={e => setComment(e.target.value)}/></label>
      {!wt && <>
        <label>首条任务<select value={agent} onChange={e => setAgent(e.target.value as AgentProviderId | "")}>
          <option value="">只创建工作区</option>
          {agents.map(a => <option key={a.providerId} value={a.providerId}>{providerNames[a.providerId]} · 聊天草稿</option>)}
        </select></label>
        {agent && <>
          <label>任务草稿<textarea rows={3} placeholder="输入任务，创建后手动发送" value={task ?? comment}
            onChange={e => setTask(e.target.value)}/></label>
          <div className="creation-options">
            <button className="secondary" type="button" onClick={() => setTask(undefined)}>复用备注</button>
            <span className="modal-sub">仅存为草稿，需在聊天中手动发送。</span>
          </div>
        </>}
        <div className="creation-options"><label><input type="checkbox" checked={again}
          onChange={e => setAgain(e.target.checked)}/>创建后继续新建</label></div>
      </>}
    </div>
  </Form>;
}

function ReviewForm({ scope, edit }: { scope: CodeContext; edit?: ReviewNote }) {
  const [text, setText] = useState(edit?.text ?? "");
  const [id] = useState(() => crypto.randomUUID());
  return <Form title={edit ? "编辑评审意见" : "添加评审意见"} accept={edit ? "保存意见" : "添加意见"}
    disabled={!text.trim()} width={520} submit={() => addNote(scope, text, id, edit)}>
    <p className="modal-sub">{locationLabel(scope)}</p>
    {scope.excerpt && <pre className="review-code">{scope.excerpt}</pre>}
    <label>评审意见<textarea data-autofocus value={text} rows={4} maxLength={5000}
      placeholder="说明需要修改或确认的内容…" onChange={e => setText(e.target.value)}/></label>
    <p className="modal-sub">{edit ? "保存不会改写已带入的草稿或待发消息。" :
      "意见和选中原文保存在本机。可在「源代码管理」中带入聊天，发送成功后自动移除。"}</p>
  </Form>;
}

function FileForm(props: Extract<Overlay, { type: "newFile" | "newDirectory" }>) {
  const { wt, parent } = props;
  const folder = props.type === "newDirectory";
  const markdown = !folder && props.markdown;
  const origin = folder ? undefined : props.origin;
  const [name, setName] = useState(folder ? "" : props.initialPath ?? "");
  const path = (parent ? parent + "/" : "") + name.trim() + (markdown && !/\.(md|markdown)$/i.test(name.trim()) ? ".md" : "");
  return <Form title={folder ? "新建目录" : markdown ? "新建 Markdown" : "新建文件"}
    accept={folder ? "创建目录" : "创建文件"} disabled={!name.trim()} submit={async () => {
      if (folder) {
        const result = await flow().dispatchCommand({ type: "files.mkdir", worktreeId: wt.id, path });
        notice("已创建目录 " + result.path);
      } else {
        if (origin) {
          const current = selected();
          if (originPane(origin, current.wt, current.layout) < 0) throw new Error("原工作区或窗格已变更，请重新选择文件位置。");
        }
        const { file } = await flow().dispatchCommand({ type: "files.create", worktreeId: wt.id, path, createParents: true });
        if (!origin) openFile(wt.id, file.path);
        else if (!openFileInPane(origin, file.path)) notice("文件已创建，原工作区或窗格已变更。");
      }
    }}>
    <p className="modal-sub"><span className="truncate" title={wt.path}>位置 · {parent || wt.path}</span></p>
    <label>{folder ? "目录名或相对路径" : "文件名或相对路径"}<input data-autofocus required maxLength={260} value={name}
      placeholder={folder ? "文档/指南" : markdown ? "工作笔记.md" : "src/index.ts"} onChange={e => setName(e.target.value)}/></label>
    {/[\\/]/.test(name) && <p className="modal-sub">缺少的上级目录将一并创建。</p>}
  </Form>;
}

function RenameEntry({ wt, path, directory }: Extract<Overlay, { type: "renameEntry" }>) {
  const original = path.split("/").at(-1)!;
  const [name, setName] = useState(original);
  const initialFocus = useRef(true);
  return <Form title={directory ? "重命名目录" : "重命名文件"} accept="重命名"
    disabled={!name.trim() || name === original} submit={async () => {
      const result = await renameFileEntry(wt, path, name, directory);
      notice("已重命名为 " + result.path);
    }}>
    <p className="modal-sub"><span className="truncate" title={path}>{path}</span></p>
    <label>新名称<input data-autofocus required maxLength={255} value={name}
      onFocus={e => {
        if (!initialFocus.current) return;
        initialFocus.current = false;
        const dot = name.lastIndexOf(".");
        e.target.setSelectionRange(0, !directory && dot > 0 ? dot : name.length);
      }} onChange={e => setName(e.target.value)}/></label>
    {directory && <p className="modal-sub">目录内已打开的文件和未保存的更改将保留在新路径。</p>}
  </Form>;
}

function ImportForm() {
  const [path, setPath] = useState("");
  return <Form title="添加本地项目" accept="添加项目" disabled={!path.trim()} submit={() => addProject(path)}>
    <label>Git 仓库或文件夹路径<input data-autofocus required value={path} placeholder="输入绝对路径" onChange={e => setPath(e.target.value)}/></label>
  </Form>;
}

function Rename({ tab, wtId, dismiss }: Extract<Overlay, { type: "rename" }> & { dismiss?: () => void }) {
  const [title, setTitle] = useState(tabName(tab, flow().snapshot));
  return <Form title="重命名标签页" accept="保存" dismiss={dismiss} disabled={!title.trim()} submit={async () => {
    if (tab.kind === "session") {
      await flow().dispatchCommand({ type: "session.update", sessionId: tab.id, title });
    } else if (tab.kind === "draft" || tab.kind === "terminal") {
      const layout = desk().layouts[wtId];
      if (!layout || ![...layout.groups.flatMap(g => g.tabs), ...layout.closed].some(t => t.id === tab.id && t.kind === tab.kind))
        throw new Error("标签页已移除，请重新选择。");
      desk().update(wtId, l => renameLocalTab(l, tab.id, title));
    }
  }}>
    <label>标题<input data-autofocus value={title} maxLength={100} onFocus={e => e.target.select()} onChange={e => setTitle(e.target.value)}/></label>
  </Form>;
}

const roleNames = { coordinator: "主管", architect: "架构师", implementer: "实现工程师", reviewer: "评审员", qa: "测试", custom: "自定义" };
function BotForm({ bot }: { bot?: RoleBotRecord }) {
  const inventory = useFlowStore(s => s.snapshot.installedAgents);
  const projects = useFlowStore(s => s.snapshot.projects);
  const [scope, setScope] = useState(() => initialBotScope(bot));
  const plan = botScopePlan(bot, scope, projects);
  const agents = inventory.filter(a => a.providerId === bot?.providerId ||
    AGENT_CATALOG[a.providerId].chat === "native" && canLaunch(a, "chat"));
  const chosen = desk().createDraft(flow().snapshot).providerId;
  const [name, setName] = useState(bot?.name ?? "");
  const [role, setRole] = useState<BotRoleType>(bot?.role ?? "custom");
  const [providerId, setProvider] = useState(bot?.providerId ?? (agents.some(a => a.providerId === chosen) ? chosen : agents[0]?.providerId ?? "mock"));
  const [policy, setPolicy] = useState<PermissionPolicy>(bot?.policy ?? "plan_readonly");
  const [model, setModel] = useState(bot?.model || "");
  const [effort, setEffort] = useState(bot?.effort ?? "");
  const [prompt, setPrompt] = useState(bot?.systemPrompt || "");
  const [rules, setRules] = useState(bot?.memoryRules.join("\n") || "");
  const [avatar, setAvatar] = useState(bot ? desk().prefs.avatars[bot.id] : 0);
  const accept = plan.cleanup ? "保存并清理镜像" : scope.shared ? "保存并共享" : bot ? "保存" : "创建 Bot";
  return <Form title={bot ? "Bot 设置" : "新建 Bot"} accept={accept} danger={plan.cleanup}
    width={560} disabled={!name.trim() || !prompt.trim() || !plan.save}
    submit={async () => {
      if (!plan.save) return;
      if (bot && flow().snapshot.roleBots.find(b => b.id === bot.id)?.updatedAt !== bot.updatedAt) {
        throw new Error("这个 Bot 已变更或移除，请重新打开设置确认共享范围。");
      }
      const { bot: saved, warning } = await flow().dispatchCommand({
        type: "bot.save", id: bot?.id, name, role, providerId, policy, model: model.trim(),
        systemPrompt: prompt, memoryRules: rules.split("\n"), effort: effort.trim(),
        ...plan.save,
      });
      if (avatar !== undefined) desk().configure({ avatars: { ...desk().prefs.avatars, [saved.id]: avatar } });
      if (desk().prefs.collapsed.includes("bots")) desk().toggleCollapsed("bots");
      if (warning) fail(warning);
    }}>
    <div className="avatar-picker">
      {Array.from({ length: mascotCount }, (_, i) =>
        <button type="button" key={i} aria-pressed={avatar === i} onClick={() => setAvatar(i)} title={"头像 " + (i + 1)}>
          <Avatar index={i} size={31}/>{avatar === i && <Check size={10}/>}
        </button>)}
    </div>
    <div className="form-pair">
      <label>名称<input data-autofocus value={name} maxLength={80} placeholder="为 Bot 取名" onChange={e => setName(e.target.value)}/></label>
      <label>角色<select value={role} onChange={e => setRole(e.target.value as BotRoleType)}>
        {Object.entries(roleNames).map(([id, title]) => <option key={id} value={id}>{title}</option>)}
      </select></label>
    </div>
    <div className="form-pair">
      <label>智能体<select value={providerId} onChange={e => { setProvider(e.target.value as AgentProviderId); setModel(""); setEffort(""); }}>
        {!agents.some(a => a.providerId === providerId) && <option value={providerId} disabled>{providerNames[providerId]}（本机不可用）</option>}
        {agents.map(a => <option key={a.providerId} value={a.providerId} disabled={!canLaunch(a, "chat")}>
          {providerNames[a.providerId]}{!canLaunch(a, "chat") && "（本机不可用）"}
        </option>)}
      </select></label>
      <label>权限<select value={policy} onChange={e => setPolicy(e.target.value as PermissionPolicy)}>
        <option value="plan_readonly">只读规划</option><option value="worktree_write">工作区可写</option>
      </select></label>
    </div>
    <div className="form-pair">
      <label>模型<input value={model} placeholder="使用 CLI 默认模型" onChange={e => setModel(e.target.value)}/></label>
      <label>推理强度<input value={effort} placeholder="跟随本机设置" onChange={e => setEffort(e.target.value)}/></label>
    </div>
    <label>职责<textarea required rows={3} value={prompt} placeholder="它是谁，负责做什么" onChange={e => setPrompt(e.target.value)}/></label>
    <label>长期规则<textarea rows={2} value={rules} placeholder="每行一条，可选" onChange={e => setRules(e.target.value)}/></label>
    {bot && <p className="modal-sub">智能体和模型的更改从新聊天开始生效。项目范围和权限上限立即生效。</p>}
    <BotScopeField projects={projects} scope={scope} plan={plan} onChange={setScope}/>
  </Form>;
}

function RoomForm({ wt }: { wt: WorktreeRecord }) {
  const bots = botsForProject(useFlowStore(s => s.snapshot.roleBots), wt.projectId);
  const [name, setName] = useState("");
  const [topic, setTopic] = useState("");
  const [selectedModerator, setModerator] = useState<string>();
  const moderator = bots.find(b => b.id === selectedModerator)?.id ?? bots.find(b => b.role === "coordinator")?.id ?? bots[0]?.id;
  const [selectedMembers, setMembers] = useState<string[]>([]);
  const members = selectedMembers.filter(id => id !== moderator && bots.some(b => b.id === id));
  const [rounds, setRounds] = useState(1);
  const [kind, setKind] = useState<TeamDeliverableKind>("report");
  return <Form title="新建群聊" accept="创建群聊" width={475}
    disabled={!name.trim() || !topic.trim() || !moderator || !members.length}
    submit={async () => {
      const { room } = await flow().dispatchCommand({
        type: "team.room.create", name, topic, projectId: wt.projectId, worktreeId: wt.id, moderatorBotId: moderator,
        memberBotIds: members, maxRounds: rounds, deliverableKind: kind,
      });
      if (desk().prefs.collapsed.includes("bots")) desk().toggleCollapsed("bots");
      openRoom(room);
    }}>
    <p className="modal-sub"><GitBranch size={14}/>{wt.name} · {wt.branch}</p>
    <label>群聊名称<input data-autofocus maxLength={80} value={name} placeholder="为群聊取名" onChange={e => setName(e.target.value)}/></label>
    <label>主题<textarea value={topic} rows={2} placeholder="希望大家讨论什么？" onChange={e => setTopic(e.target.value)}/></label>
    <label>主持人<select value={moderator} onChange={e => setModerator(e.target.value)}>
      {bots.map(b => <option key={b.id} value={b.id}>{b.name} · {providerNames[b.providerId]}</option>)}
    </select></label>
    <div className="member-list">
      {bots.filter(b => b.id !== moderator).map(bot => <button type="button" key={bot.id}
        className="member-chip" aria-pressed={members.includes(bot.id)} aria-label={bot.name}
        onClick={() => setMembers(ids => ids.includes(bot.id) ? ids.filter(id => id !== bot.id) : [...ids, bot.id])}>
        <Avatar bot={bot} size={21}/><span className="truncate">{bot.name}</span><small>{providerNames[bot.providerId]}</small>
      </button>)}
    </div>
    <p className="modal-sub">选择至少一名成员。发送后，所选成员会以只读模式讨论，主持人负责总结。</p>
    <div className="form-pair">
      <label>讨论轮次<select value={rounds} onChange={e => setRounds(Number(e.target.value))}>
        {[1,2,3,4,5,6].map(n => <option key={n} value={n}>{n} 轮</option>)}
      </select></label>
      <label>输出<select value={kind} onChange={e => setKind(e.target.value as TeamDeliverableKind)}>
        <option value="report">总结</option><option value="plan">计划</option><option value="decision_gate">提交给我决策</option>
      </select></label>
    </div>
  </Form>;
}

function ShortcutList() {
  const prefs = useDesk(s => s.prefs);
  return <Modal title="键盘快捷键" close={close} width={520}>
    <div className="form-body setting-list">
      <button className="secondary" onClick={() => show({ type: "settings", page: "shortcuts" })}>自定义快捷键</button>
      {shortcutScopes.map(scope => <section key={scope}>
        <h3>{scopeNames[scope]}</h3>
        {shortcutIds.filter(id => shortcuts[id].scope === scope).map(id =>
          <div className="agent-info" key={id}>{shortcuts[id].label}<kbd>{shortcutListLabel(id, prefs.shortcuts) || "未设置"}</kbd></div>)}
      </section>)}
      <h3>输入与列表导航</h3>
      <div className="agent-info">发送消息<kbd>{prefs.sendWithMod ? "Ctrl+Enter" : "Enter"}</kbd></div>
      <div className="agent-info">在项目列表中切换、打开或编辑<kbd>↑ ↓ / Enter / F2</kbd></div>
    </div>
  </Modal>;
}

function MainPreviewDirtyDialog({
  projectId,
  title,
  message,
  dirtyFiles,
  canForce,
  acceptLabel,
  runForce,
}: Extract<Overlay, { type: "mainPreviewDirty" }>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mainWt = useFlowStore(s =>
    s.snapshot.worktrees.find(w => w.projectId === projectId && w.isMainCheckout)
  );

  const inspectMain = () => {
    if (!mainWt) return;
    flow().selectWorktree(mainWt.id);
    desk().showPanel("diff", false);
    void flow().refreshDiff(mainWt.id);
    close();
  };

  return <Modal title={title} width={520} close={() => { if (!busy) close(); }}>
    <form className="form-body preview-dirty-dialog" onSubmit={async e => {
      e.preventDefault();
      if (!canForce || !runForce || busy) return;
      setBusy(true);
      setError("");
      try {
        await runForce();
        close();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        flow().clearError();
      } finally {
        setBusy(false);
      }
    }}>
      <div className="preview-dirty-alert" role="alert">
        <AlertTriangle size={16}/>
        <div>
          <p className="confirm-copy">{message}</p>
          <p className="preview-dirty-hint">
            {canForce
              ? "取消将保留主工程当前现场；确认后将丢弃以下未提交改动（保留 .godot/ 等被 .gitignore 忽略的缓存目录）。"
              : "为保护主工程原有未提交工作，Flow 不会自动丢弃这些改动。请先在主工程中提交、暂存或手动清理后再试玩。"}
          </p>
        </div>
      </div>
      <div className="preview-dirty-files-wrap">
        <div className="preview-dirty-files-head">
          <FileWarning size={13}/>
          <span>改动文件列表（共 {dirtyFiles.length} 个）</span>
        </div>
        <ul className="preview-dirty-list" aria-label="主工程未提交改动文件">
          {dirtyFiles.map(file => <li key={file}><code>{file}</code></li>)}
        </ul>
      </div>
      {error && <p className="error-text" role="alert">{error}</p>}
      <footer>
        {mainWt && (
          <button type="button" className="secondary preview-dirty-inspect" disabled={busy} onClick={inspectMain}>
            查看主工程更改
          </button>
        )}
        <button type="button" className={canForce ? "secondary" : "primary"} disabled={busy} onClick={close}>
          {canForce ? "取消（保留现场）" : "知道了"}
        </button>
        {canForce && runForce && (
          <button type="submit" className="destructive" disabled={busy}>
            {busy ? "处理中…" : acceptLabel}
          </button>
        )}
      </footer>
    </form>
  </Modal>;
}

function CloseSessionDialog({
  title, pinned, running, isCli, onCloseTab, onDeleteSession,
}: Extract<Overlay, { type: "closeSession" }>) {
  const [dontAskAgain, setDontAskAgain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const canOptOut = !pinned && !running && !isCli;
  const heading = running
    ? `关闭运行中的对话“${title}”？`
    : pinned
      ? `关闭已置顶对话“${title}”？`
      : `关闭对话“${title}”？`;
  const handleDelete = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await onDeleteSession();
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      flow().clearError();
    } finally {
      setBusy(false);
    }
  };
  const handleCloseTab = () => {
    if (busy) return;
    onCloseTab(canOptOut && dontAskAgain);
    close();
  };
  return <Modal title={heading} width={472} close={() => { if (!busy) close(); }}>
    <div className="form-body close-session-dialog">
      {(pinned || running || isCli) && <div className="close-session-badges">
        {pinned && <span className="close-session-badge">已置顶</span>}
        {running && <span className="close-session-badge is-warning">运行中</span>}
        {isCli && <span className="close-session-badge">CLI 终端</span>}
      </div>}
      <p className="confirm-copy">
        {running
          ? "当前会话正在运行中。仅关闭标签页会让任务在后台继续执行，稍后可按 Ctrl+Shift+T 或在会话历史中重新打开；删除会话会先停止当前回合，再删除记录并关闭关联终端。"
          : isCli
            ? "仅关闭标签页会保留 CLI 会话并在后台运行，稍后可按 Ctrl+Shift+T 或在会话历史中重新打开；删除会话将移除聊天记录并关闭关联终端。"
            : "仅关闭标签页会保留聊天记录，可按 Ctrl+Shift+T 或在会话历史中重新打开；删除会话将彻底移除聊天记录并关闭关联终端。"}
      </p>
      {canOptOut && <label className="close-session-optout">
        <input type="checkbox" checked={dontAskAgain} disabled={busy}
          onChange={e => setDontAskAgain(e.target.checked)}/>
        <span>下次不再提示（默认仅关闭标签页）</span>
      </label>}
      {error && <p className="error-text" role="alert">{error}</p>}
      <footer>
        <button type="button" className="secondary" data-autofocus disabled={busy} onClick={close}>取消</button>
        <button type="button" className="secondary" disabled={busy} onClick={handleCloseTab}>仅关闭标签页</button>
        <button type="button" className="destructive" disabled={busy} onClick={() => void handleDelete()}>
          {busy ? "处理中…" : running ? "停止并删除会话" : "删除会话"}
        </button>
      </footer>
    </div>
  </Modal>;
}

export function Dialogs() {
  const overlay = useOverlay(s => s.overlay);
  if (!overlay) return null;
  switch (overlay.type) {
    case "search": return <Search {...overlay} initialQuery={overlay.query}/>;
    case "workspaceBoard": return <Suspense fallback={null}><WorkspaceBoard Editor={WorktreeForm}/></Suspense>;
    case "integration": return <Suspense fallback={null}>
      <IntegrationDesk key={overlay.worktreeId} entry={overlay} Editor={WorktreeForm}/>
    </Suspense>;
    case "delivery": return <Suspense fallback={null}>
      <DeliveryDesk key={overlay.worktreeId} entry={overlay}/>
    </Suspense>;
    case "sessionCenter": return <Suspense fallback={null}><SessionCenter {...overlay} Editor={Rename}/></Suspense>;
    case "handoff": return <Suspense fallback={null}><Handoff source={overlay.source}/></Suspense>;
    case "history": return <SessionHistory key={overlay.id} id={overlay.id} title={overlay.title}/>;
    case "bot": return <BotForm key={overlay.bot?.id} bot={overlay.bot}/>;
    case "room": return <RoomForm key={overlay.wt.id} wt={overlay.wt}/>;
    case "projectMemory": return <ProjectMemoryDialog key={overlay.projectId} projectId={overlay.projectId}/>;
    case "projectConfigImport": return <ProjectConfigImportDialog {...overlay}/>;
    case "ticketSplit": return <TicketSplitDialog key={overlay.bufferId ?? overlay.sessionId ?? overlay.wt.id} {...overlay}/>;
    case "teamHub": return <TeamHubDialog/>;
    case "projectSetup": return <ProjectSetupDialog/>;
    case "externalEditor": return <EditorDialog target={overlay.target}/>;
    case "import": return <ImportForm/>;
    case "orcaProjects": return <OrcaProjects/>;
    case "newFile":
    case "newDirectory": return <FileForm {...overlay}/>;
    case "renameEntry": return <RenameEntry {...overlay}/>;
    case "commit": return <GitCommit wt={overlay.wt}/>;
    case "review": return <ReviewForm scope={overlay.scope} edit={overlay.edit}/>;
    case "onboarding": return <Suspense fallback={null}><OnboardingWizard key={overlay.step ?? "start"}
      initialStep={overlay.step} replay={overlay.replay}/></Suspense>;
    case "settings": return <Suspense fallback={null}><SettingsPage key={overlay.agent ?? overlay.page}
      target={overlay.agent} initialPage={overlay.page}/></Suspense>;
    case "newWorktree": return <WorktreeForm key={overlay.project.id} global={overlay.global} project={overlay.project} initialBase={overlay.baseRef}/>;
    case "editWorktree": {
      const project = flow().snapshot.projects.find(p => p.id === overlay.wt.projectId);
      return project && <WorktreeForm project={project} wt={overlay.wt}/>;
    }
    case "rename": return <Rename {...overlay}/>;
    case "mainPreviewDirty": return <MainPreviewDirtyDialog {...overlay}/>;
    case "closeSession": return <CloseSessionDialog {...overlay}/>;
    case "confirm": return <Form title={overlay.title} accept={overlay.accept} submit={overlay.run} danger={!overlay.neutral}
      alternate={overlay.alternate}>
      <p className="confirm-copy">{overlay.message}</p>
    </Form>;
    case "shortcuts": return <ShortcutList/>;
  }
}
