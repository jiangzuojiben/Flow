import { useEffect, useState, type ReactNode } from "react";
import { Check, GitBranch } from "lucide-react";
import type { AgentProviderId, BotRoleType, PermissionPolicy, ProjectRecord, RoleBotRecord, TeamDeliverableKind, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, importProject, openFile, openRoom, show, useOverlay, type Overlay } from "./actions";
import { defaults, useDesk } from "./desk";
import { providerNames, tabName, worktreeName } from "./tabs";
import { AgentIcon, Avatar, mascotCount, Modal } from "./ui";
import { Search } from "./Search";
import { Timeline } from "./Chat";
import { OrcaProjects } from "./OrcaProjects";
import { GitCommit } from "./GitCommit";
import { addNote, locationLabel, type CodeContext, type ReviewNote } from "./review";
import { shortcutList } from "./shortcuts";

const close = () => show(null);
function Form({ title, children, accept, submit, danger = false, disabled, width }: {
  title: string; children: ReactNode; accept: string; submit: () => void | Promise<void>;
  danger?: boolean; disabled?: boolean; width?: number;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <Modal title={title} width={width} close={() => { if (!busy) close(); }}>
    <form className="form-body" onSubmit={async e => {
      e.preventDefault();
      if (busy || disabled) return;
      setBusy(true);
      try {
        await submit();
        close();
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
        <button type="button" className="secondary" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className={danger ? "destructive" : "primary"} disabled={busy || disabled}>
          {busy ? "请稍候…" : accept}
        </button>
      </footer>
    </form>
  </Modal>;
}

function Settings() {
  const prefs = useDesk(s => s.prefs);
  const agents = useFlowStore(s => s.snapshot.installedAgents);
  const configure = desk().configure;
  return <Modal title="设置" width={540} close={close}>
    <div className="form-body setting-list">
      <h3>聊天</h3>
      <label>新聊天使用的智能体
        <select value={prefs.preferred} onChange={e => configure({ preferred: e.target.value as AgentProviderId })}>
          {agents.map(a => <option key={a.providerId} disabled={!a.installed} value={a.providerId}>{providerNames[a.providerId]}</option>)}
        </select>
      </label>
      <label>新聊天的权限
        <select value={prefs.policy} onChange={e => configure({ policy: e.target.value as PermissionPolicy })}>
          <option value="worktree_write">工作区可写</option><option value="plan_readonly">只读规划</option>
        </select>
      </label>
      <label>发送快捷键
        <select value={prefs.sendWithMod ? "mod" : "enter"} onChange={e => configure({ sendWithMod: e.target.value === "mod" })}>
          <option value="enter">Enter</option><option value="mod">Ctrl + Enter</option>
        </select>
      </label>
      <label>在本机保留未发送的文字草稿
        <input type="checkbox" checked={prefs.rememberDrafts} onChange={e => configure({ rememberDrafts: e.target.checked })}/>
      </label>
      <h3>外观</h3>
      <label>显示导航栏<input type="checkbox" checked={prefs.rail} onChange={e => configure({ rail: e.target.checked })}/></label>
      <label>编辑器自动换行<input type="checkbox" checked={prefs.wrapLines} onChange={e => configure({ wrapLines: e.target.checked })}/></label>
      <label>窗口缩放 · {Math.round(prefs.zoom * 100)}%
        <input type="range" min={0.8} max={1.5} step={0.1} value={prefs.zoom} onChange={e => configure({ zoom: Number(e.target.value) })}/>
      </label>
      <label>聊天字号 · {prefs.chatFont} px
        <input type="range" min={12} max={20} value={prefs.chatFont} onChange={e => configure({ chatFont: Number(e.target.value) })}/>
      </label>
      <label>终端字号 · {prefs.terminalFont} px
        <input type="range" min={10} max={22} value={prefs.terminalFont} onChange={e => configure({ terminalFont: Number(e.target.value) })}/>
      </label>
      <h3>本机智能体</h3>
      {agents.map(a => <div key={a.providerId} className="agent-info" title={a.binaryPath}>
        <AgentIcon id={a.providerId}/>{a.displayName}<span>{a.installed ? a.version === "installed" ? "已安装" : a.version : "未安装"}</span>
      </div>)}
      <footer>
        <button className="secondary" onClick={() => configure({
          ...defaults, avatars: prefs.avatars, pinned: prefs.pinned, policy: prefs.policy, preferred: prefs.preferred,
          sendWithMod: prefs.sendWithMod, rememberDrafts: prefs.rememberDrafts, botsHeight: undefined,
        })}>重置布局</button>
        <button className="secondary" onClick={() => show({ type: "shortcuts" })}>键盘快捷键</button>
        <button className="primary" onClick={close}>完成</button>
      </footer>
    </div>
  </Modal>;
}

function WorktreeForm({ project, wt, initialBase }: { project: ProjectRecord; wt?: WorktreeRecord; initialBase?: string }) {
  const [name, setName] = useState(wt ? worktreeName(wt) : "");
  const [comment, setComment] = useState(wt?.comment ?? "");
  const [branches, setBranches] = useState<string[]>([]);
  const [baseRef, setBaseRef] = useState(initialBase || project.defaultBranch);
  useEffect(() => {
    if (wt) return;
    void flow().fetchBranches(project.id).then(list => {
      setBranches(list);
      if (list.length) setBaseRef(base => list.includes(base) ? base : list[0]);
    });
  }, [project, wt]);
  return <Form title={wt ? "编辑工作区" : "新建工作区"} accept={wt ? "保存" : "创建工作区"} disabled={!name.trim()}
    submit={async () => {
      if (wt) {
        await flow().dispatchCommand({ type: "worktree.update", worktreeId: wt.id, name, comment });
        return;
      }
      const { worktree } = await flow().dispatchCommand({
        type: "worktree.create", projectId: project.id, name: name.trim(), comment: comment.trim(), baseRef,
      });
      desk().configure({ leftOpen: true, collapsed: desk().prefs.collapsed.filter(id => id !== project.id && id !== "projects") });
      flow().selectWorktree(worktree.id);
    }}>
    <p className="modal-sub"><GitBranch size={14}/>{project.name} · {wt?.branch || "Git 工作树"}</p>
    <label>名称<input data-autofocus required maxLength={100} value={name} placeholder="工作区名称" onChange={e => setName(e.target.value)}/></label>
    {!wt && <label>基于分支
      {branches.length ? <select value={baseRef} onChange={e => setBaseRef(e.target.value)}>
        {branches.map(b => <option key={b}>{b}</option>)}
      </select> : <input value={baseRef} onChange={e => setBaseRef(e.target.value)}/>}
    </label>}
    <label>备注<textarea rows={2} value={comment} placeholder="可选" onChange={e => setComment(e.target.value)}/></label>
  </Form>;
}

function ReviewForm({ scope, edit }: { scope: CodeContext; edit?: ReviewNote }) {
  const [text, setText] = useState(edit?.text ?? "");
  return <Form title={edit ? "编辑评审意见" : "添加评审意见"} accept={edit ? "保存意见" : "添加意见"}
    disabled={!text.trim()} width={520} submit={() => addNote(scope, text, edit?.id)}>
    <p className="modal-sub">{locationLabel(scope)}</p>
    {scope.excerpt && <pre className="review-code">{scope.excerpt}</pre>}
    <label>评审意见<textarea data-autofocus value={text} rows={4} maxLength={5000}
      placeholder="说明需要修改或确认的内容…" onChange={e => setText(e.target.value)}/></label>
    <p className="modal-sub">可在右侧「源代码管理」中汇总意见，再带入聊天。</p>
  </Form>;
}

function FileForm({ wt, markdown }: Extract<Overlay, { type: "newFile" }>) {
  const [name, setName] = useState("");
  const path = name.trim() + (markdown && !/\.(md|markdown)$/i.test(name.trim()) ? ".md" : "");
  return <Form title={markdown ? "新建 Markdown" : "新建文件"} accept="创建文件" disabled={!name.trim()} submit={async () => {
    const { file } = await flow().dispatchCommand({ type: "files.create", worktreeId: wt.id, path });
    openFile(wt.id, file.path);
  }}>
    <p className="modal-sub">{wt.path}</p>
    <label>文件名或相对路径<input data-autofocus required maxLength={260} value={name}
      placeholder={markdown ? "工作笔记.md" : "src/index.ts"} onChange={e => setName(e.target.value)}/></label>
  </Form>;
}

function ImportForm() {
  const [path, setPath] = useState("");
  return <Form title="添加本地项目" accept="添加项目" disabled={!path.trim()} submit={() => importProject(path)}>
    <label>Git 仓库或文件夹路径<input data-autofocus required value={path} placeholder="输入绝对路径" onChange={e => setPath(e.target.value)}/></label>
  </Form>;
}

function Rename({ tab, wtId }: Extract<Overlay, { type: "rename" }>) {
  const [title, setTitle] = useState(tabName(tab, flow().snapshot));
  return <Form title="重命名标签页" accept="保存" disabled={!title.trim()} submit={async () => {
    if (tab.kind === "session") {
      await flow().dispatchCommand({ type: "session.update", sessionId: tab.id, title });
    } else if (tab.kind === "draft" || tab.kind === "terminal") desk().open(wtId, { ...tab, title: title.trim() });
  }}>
    <label>标题<input data-autofocus value={title} maxLength={100} onFocus={e => e.target.select()} onChange={e => setTitle(e.target.value)}/></label>
  </Form>;
}

const roleNames = { coordinator: "主管", architect: "架构师", implementer: "实现工程师", reviewer: "评审员", qa: "测试", custom: "自定义" };
function BotForm({ bot }: { bot?: RoleBotRecord }) {
  const agents = useFlowStore(s => s.snapshot.installedAgents);
  const [name, setName] = useState(bot?.name ?? "");
  const [role, setRole] = useState<BotRoleType>(bot?.role ?? "custom");
  const [providerId, setProvider] = useState(bot?.providerId ?? desk().createDraft(flow().snapshot).providerId);
  const [policy, setPolicy] = useState<PermissionPolicy>(bot?.policy ?? "plan_readonly");
  const [model, setModel] = useState(bot?.model || "");
  const [prompt, setPrompt] = useState(bot?.systemPrompt || "");
  const [rules, setRules] = useState(bot?.memoryRules.join("\n") || "");
  const [avatar, setAvatar] = useState(bot ? desk().prefs.avatars[bot.id] : 0);
  return <Form title={bot ? "Bot 设置" : "新建 Bot"} accept={bot ? "保存" : "创建 Bot"}
    width={510} disabled={!name.trim() || !prompt.trim()}
    submit={async () => {
      const { bot: saved } = await flow().dispatchCommand({
        type: "bot.save", id: bot?.id, name, role, providerId, policy, model: model.trim() || undefined,
        systemPrompt: prompt, memoryRules: rules.split("\n"),
      });
      if (avatar !== undefined) desk().configure({ avatars: { ...desk().prefs.avatars, [saved.id]: avatar } });
      if (desk().prefs.collapsed.includes("bots")) desk().toggleCollapsed("bots");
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
      <label>智能体<select value={providerId} onChange={e => { setProvider(e.target.value as AgentProviderId); setModel(""); }}>
        {agents.map(a => <option key={a.providerId} value={a.providerId} disabled={!a.installed}>{providerNames[a.providerId]}</option>)}
      </select></label>
      <label>权限<select value={policy} onChange={e => setPolicy(e.target.value as PermissionPolicy)}>
        <option value="plan_readonly">只读规划</option><option value="worktree_write">工作区可写</option>
      </select></label>
    </div>
    <label>模型<input value={model} placeholder="使用 CLI 默认模型" onChange={e => setModel(e.target.value)}/></label>
    <label>职责<textarea required rows={3} value={prompt} placeholder="它是谁，负责做什么" onChange={e => setPrompt(e.target.value)}/></label>
    <label>长期规则<textarea rows={2} value={rules} placeholder="每行一条，可选" onChange={e => setRules(e.target.value)}/></label>
    {bot && <p className="modal-sub">智能体、模型和权限的更改从新聊天开始生效。</p>}
  </Form>;
}

function RoomForm({ wt }: { wt: WorktreeRecord }) {
  const bots = useFlowStore(s => s.snapshot.roleBots);
  const [name, setName] = useState("");
  const [topic, setTopic] = useState("");
  const [moderator, setModerator] = useState(bots.find(b => b.role === "coordinator")?.id ?? bots[0]?.id);
  const [members, setMembers] = useState<string[]>([]);
  const [rounds, setRounds] = useState(1);
  const [kind, setKind] = useState<TeamDeliverableKind>("report");
  return <Form title="新建群聊" accept="创建群聊" width={475}
    disabled={!name.trim() || !topic.trim() || !moderator || !members.some(id => id !== moderator)}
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

function SessionHistory({ id, title }: { id: string; title: string }) {
  const messages = useFlowStore(s => s.messagesBySession[id]);
  const [find, setFind] = useState(false);
  useEffect(() => { void flow().fetchSessionMessages(id); }, [id]);
  return <Modal title={"聊天记录 · " + title} width={820} close={close}>
    <div className="history-preview">
      {messages ? <Timeline messages={messages} find={find} setFind={setFind}/> : <p className="empty-note">正在读取聊天记录…</p>}
    </div>
  </Modal>;
}

export function Dialogs() {
  const overlay = useOverlay(s => s.overlay);
  if (!overlay) return null;
  switch (overlay.type) {
    case "search": return <Search scope={overlay.scope}/>;
    case "history": return <SessionHistory id={overlay.id} title={overlay.title}/>;
    case "bot": return <BotForm bot={overlay.bot}/>;
    case "room": return <RoomForm wt={overlay.wt}/>;
    case "import": return <ImportForm/>;
    case "orcaProjects": return <OrcaProjects/>;
    case "newFile": return <FileForm {...overlay}/>;
    case "commit": return <GitCommit wt={overlay.wt}/>;
    case "review": return <ReviewForm scope={overlay.scope} edit={overlay.edit}/>;
    case "settings": return <Settings/>;
    case "newWorktree": return <WorktreeForm project={overlay.project} initialBase={overlay.baseRef}/>;
    case "editWorktree": {
      const project = flow().snapshot.projects.find(p => p.id === overlay.wt.projectId);
      return project && <WorktreeForm project={project} wt={overlay.wt}/>;
    }
    case "rename": return <Rename {...overlay}/>;
    case "confirm": return <Form title={overlay.title} accept={overlay.accept} submit={overlay.run} danger={!overlay.neutral}>
      <p className="confirm-copy">{overlay.message}</p>
    </Form>;
    case "shortcuts": return <Modal title="键盘快捷键" close={close} width={490}>
      <div className="form-body setting-list">
        {shortcutList.map(([label, shortcut]) => <div className="agent-info" key={label}>{label}<kbd>{shortcut}</kbd></div>)}
      </div>
    </Modal>;
  }
}
