import { useState } from "react";
import { ArrowRight, Check, ChevronDown, Copy, GitBranch, ListTree, Plus, ShieldCheck, Trash2 } from "lucide-react";
import {
  agentNames, agentPermissions, dispatchLimits, dispatchModel, type AgentProviderId, type DispatchPlan, type DispatchTaskSpec,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { show } from "../../workbench/actions";
import { AgentIcon, IconButton, Modal } from "../../workbench/ui";
import { dispatchAgents, dispatchPreviewModel, dispatchProblem, replaceTasks, taskSpec, withSummary, type DispatchDraft } from "./dispatchPlan";
import { launchDispatch, removeDispatchDraft, updateDispatchDraft } from "./dispatchDesk";
import { candidateEfforts } from "./ticketShared";

function TaskFields({ draft, task, index, git }: {
  draft: DispatchDraft; task: DispatchTaskSpec; index: number; git: boolean;
}) {
  const snap = useFlowStore(s => s.snapshot);
  const { tasks } = draft.plan;
  const summary = task.id === draft.plan.summaryId;
  const agents = dispatchAgents(snap);
  const bots = snap.roleBots.filter(b => (b.policy === "plan_readonly" || !summary && git && b.policy === "worktree_write") &&
    agents.some(a => a.providerId === b.providerId) && agentPermissions(b.providerId, "chat").includes(b.policy));
  const label = "任务 " + (index + 1);
  const bot = bots.find(b => b.id === task.botId);
  const agent = agents.find(a => a.providerId === task.providerId);
  const profile = snap.agentSettings?.profiles[task.providerId];
  const model = task.model || bot?.model || profile?.model;
  const efforts = candidateEfforts(task.providerId, agent, model, task.effort);
  const valid = agent && (!task.botId || bot && bot.providerId === task.providerId && bot.policy === task.policy);
  const setTasks = (next: DispatchTaskSpec[]) => updateDispatchDraft(replaceTasks(draft, next));
  const update = (patch: Partial<DispatchTaskSpec>) => setTasks(tasks.map(t => t === task ? { ...task, ...patch } : t));
  const parents = tasks.filter(t => t !== task && t.id !== draft.plan.summaryId);
  const choose = (id: string) => {
    const assigned = bots.find(b => "bot/" + b.id === id);
    if (assigned) update({ botId: assigned.id, providerId: assigned.providerId, policy: assigned.policy,
      model: undefined, effort: undefined, fast: undefined });
    else {
      const providerId = id as AgentProviderId;
      const write = git && !summary && !task.botId && task.policy === "worktree_write" &&
        agentPermissions(providerId, "chat").includes("worktree_write");
      update({ botId: undefined, providerId, policy: write ? "worktree_write" : "plan_readonly", model: undefined,
        effort: undefined, fast: undefined });
    }
  };
  return <article className="dispatch-fields" data-summary={summary} aria-label={label}>
    <div className="dispatch-task-top">
      <span className="dispatch-index">{summary ? <ListTree size={15}/> : index + 1}</span>
      <input className="dispatch-title-input" aria-label={label + " 名称"} placeholder="任务名称"
        value={task.title} maxLength={dispatchLimits.title} onChange={e => update({ title: e.target.value })}/>
      <div className="dispatch-owner">
        <AgentIcon id={task.providerId}/>
        <select aria-label={label + " 执行者"} value={!valid ? "" : task.botId ? "bot/" + task.botId : task.providerId}
          onChange={e => choose(e.target.value)}>
          {!valid && <option value="" disabled>执行者不可用</option>}
          <optgroup label="智能体">{agents.map(a => <option key={a.providerId} value={a.providerId}>{a.displayName}</option>)}</optgroup>
          <optgroup label="角色 Bot">{bots.map(b => <option key={b.id} value={"bot/" + b.id}>
            {b.name} · {agentNames[b.providerId]}{b.policy === "worktree_write" ? " · 写入" : ""}
          </option>)}</optgroup>
        </select>
      </div>
      <select aria-label={label + " 权限"} title={summary ? "汇总任务保持只读" : task.botId ? "权限由所选 Bot 决定" : "写入任务使用独立 Git 工作树"}
        value={task.policy} disabled={summary || !!task.botId} data-write={task.policy === "worktree_write"}
        onChange={e => update({ policy: e.target.value as DispatchTaskSpec["policy"] })}>
        <option value="plan_readonly">只读</option>
        <option disabled={!git || !agentPermissions(task.providerId, "chat").includes("worktree_write")} value="worktree_write">独立写入</option>
      </select>
      {!summary && <IconButton label={"复制" + label} disabled={tasks.length >= dispatchLimits.tasks}
        onClick={() => setTasks([...tasks, { ...task, title: (task.title + " 副本").slice(0, dispatchLimits.title), id: crypto.randomUUID() }])}>
        <Copy/>
      </IconButton>}
      <IconButton label={"移除" + label} disabled={tasks.length <= 1 || !summary && draft.plan.summaryId !== undefined && tasks.length === 2}
        onClick={() => setTasks(tasks.filter(t => t !== task))}><Trash2/></IconButton>
    </div>
    <textarea aria-label={label + " 要求"} placeholder="说明范围、交付内容和验收标准" rows={2} value={task.prompt}
      maxLength={dispatchLimits.prompt} onChange={e => update({ prompt: e.target.value })}/>
    <div className="dispatch-options">
      {summary ? <span>等待以上全部任务成功，再只读汇总</span> :
        <details>
          <summary><ChevronDown size={12}/>{task.dependsOn.length
            ? "依赖 " + task.dependsOn.map(id => "#" + (1 + tasks.findIndex(t => t.id === id))).join("、") : "无前置任务"}</summary>
          <div className="dispatch-deps">
            {!parents.length && "添加其他任务后可选择依赖"}
            {parents.map(p => <label key={p.id}>
              <input type="checkbox" checked={task.dependsOn.includes(p.id)} onChange={e => update({
                dependsOn: e.target.checked ? [...task.dependsOn, p.id] : task.dependsOn.filter(id => id !== p.id),
              })}/>#{tasks.indexOf(p) + 1} {p.title || "未命名"}
            </label>)}
          </div>
        </details>}
      <label>模型<input aria-label={label + " 模型"} list={"models-" + task.id} value={task.model ?? ""}
        maxLength={256} onChange={e => update({ model: e.target.value || undefined, effort: undefined })}
        placeholder={bot?.model || profile?.model || "默认"}/>
        <datalist id={"models-" + task.id}>{agent?.models?.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}</datalist>
      </label>
      {efforts.length > 0 && <label>推理<select value={task.effort ?? ""} aria-label={label + " 推理强度"}
        onChange={e => update({ effort: e.target.value || undefined })}>
        <option value="">默认</option>{efforts.map(e => <option value={e} key={e}>{e}</option>)}
      </select></label>}
      {task.providerId === "codex" && <label>速度<select value={task.fast === undefined ? "" : String(task.fast)}
        aria-label={label + " 速度"} onChange={e => update({ fast: e.target.value === "" ? undefined : e.target.value === "true" })}>
        <option value="">{agent?.defaultFast ? "默认快速" : "默认"}</option>
        <option value="true">快速</option><option value="false">标准</option>
      </select></label>}
    </div>
  </article>;
}

export function DispatchComposer({ draft }: { draft: DispatchDraft }) {
  const snap = useFlowStore(s => s.snapshot);
  const connected = useFlowStore(s => !!s.socketSnapshot);
  const [preview, setPreview] = useState(false);
  const { plan, projectId, starting } = draft;
  const { tasks } = plan;
  const sources = snap.worktrees.filter(w => w.projectId === projectId && w.status !== "archived");
  const source = sources.find(w => w.id === plan.worktreeId);
  const git = !!snap.projects.find(p => p.id === projectId)?.isGitRepo;
  const problem = !connected ? "正在等待本地运行时连接" : dispatchProblem(draft, snap);
  const writes = tasks.filter(t => t.policy === "worktree_write").length;
  const mock = tasks.filter(t => t.providerId === "mock").length;
  const full = tasks.length >= dispatchLimits.tasks;
  const change = (patch: Partial<DispatchPlan>) => updateDispatchDraft({ ...draft, plan: { ...plan, ...patch } });
  const add = () => {
    const task = taskSpec();
    updateDispatchDraft(replaceTasks(draft, [...tasks, task]));
    requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.dispatch-fields:nth-child(' +
      (tasks.length + (draft.plan.summaryId ? 0 : 1)) + ') .dispatch-title-input')?.focus());
  };
  const close = () => setPreview(false);
  return <div className="dispatch-compose">
    <div className="dispatch-scroll">
      <fieldset disabled={starting} className="dispatch-body">
        <header className="dispatch-head">
          <div><h2>分派任务</h2><p>{draft.origin || "任务各用独立会话，草稿会在本窗口保留。"}</p></div>
          <div className="spacer"/>
          {draft.splitSource && <button className="dispatch-subtle" onClick={() => show(draft.splitSource!)}>返回原拆单</button>}
          {draft.mergeSource && <button className="dispatch-subtle" onClick={() => show(draft.mergeSource!)}>返回合并</button>}
          {draft.deliverySource && <button className="dispatch-subtle" onClick={() => show(draft.deliverySource!)}>返回测试与 PR</button>}
          <button className="dispatch-subtle" disabled={!source}
            onClick={() => source && show({ type: "ticketSplit", wt: source, initialPrompt: plan.goal, providerId: plan.tasks[0]?.providerId })}>
            <ListTree size={14}/>AI 拆单
          </button>
          <IconButton label="丢弃分派草稿" onClick={() => show({ type: "confirm", title: "丢弃这份草稿？",
            message: "只会移除当前未执行的分派草稿。", accept: "丢弃草稿", run: () => removeDispatchDraft(draft) })}><Trash2/></IconButton>
        </header>
        <div className="dispatch-brief">
          <label>分派名称<input aria-label="分派名称" value={plan.title} maxLength={dispatchLimits.title}
            onChange={e => change({ title: e.target.value })} placeholder="例如，登录模块改造"/></label>
          <label>来源工作区<select value={source?.id ?? ""} aria-label="来源工作区" onChange={e => change({ worktreeId: e.target.value })}>
            {!source && <option value="" disabled>选择工作区</option>}
            {sources.map(w => <option key={w.id} value={w.id}>{w.name}{git ? " · " + w.branch : ""}</option>)}
          </select></label>
          <label>同时执行<select aria-label="最大并发数" value={plan.concurrency} onChange={e => change({ concurrency: Number(e.target.value) })}>
            {[1, 2, 3, 4].map(n => <option value={n} key={n}>{n === 1 ? "串行 · 1" : "最多 " + n + " 项"}</option>)}
          </select></label>
          <label>共同目标<textarea aria-label="共同目标" value={plan.goal} maxLength={dispatchLimits.goal} rows={3}
            onChange={e => change({ goal: e.target.value })} placeholder="写下要解决的问题与共同约束，每位执行者都会收到。"/></label>
        </div>
        <div className="dispatch-section">
          <h3>任务清单 <span>{tasks.length} / {dispatchLimits.tasks}</span></h3><div className="spacer"/>
          {!draft.plan.summaryId && <button className="dispatch-subtle" disabled={full} onClick={() => updateDispatchDraft(withSummary(draft, snap))}>
            <ListTree size={14}/>加只读汇总</button>}
          <button className="dispatch-subtle" disabled={full} onClick={add}><Plus size={14}/>添加任务</button>
        </div>
        <div className="dispatch-list">{tasks.map((task, i) =>
          <TaskFields key={task.id} draft={draft} task={task} index={i} git={git}/>)}</div>
        <button className="dispatch-add" disabled={full} onClick={add}><Plus size={14}/>添加任务</button>
      </fieldset>
    </div>
    <footer className="dispatch-footer">
      <div>
        <strong>{tasks.length} 个会话 · {writes ? writes + " 个独立工作树" : "全部只读"}{mock ? " · " + mock + " 项模拟" : ""}</strong>
        <p className={draft.error ? "error-text" : ""} aria-live="polite">{draft.error || problem ||
          (writes ? "从已提交的 HEAD 开始，不含未提交改动。" : "前置任务成功后，自动传递结果摘要。")}</p>
      </div>
      <button className="primary" disabled={!!problem || starting} onClick={() => setPreview(true)}>
        {starting ? "正在分派…" : "预览分派"}<ArrowRight size={14}/></button>
    </footer>
    {preview && <Modal title="确认分派" close={close} width={580}>
      <div className="dispatch-preview">
        <h3>{plan.title}</h3><p>{source?.name} · 最多同时执行 {plan.concurrency} 项 · 全部批次共用 4 个执行位</p>
        <ol>{tasks.map((task, i) => <li key={task.id}>
          <span className="dispatch-index">{i + 1}</span>
          <div><strong>{task.title}</strong>
            <p>{[snap.roleBots.find(b => b.id === task.botId)?.name, agentNames[task.providerId], dispatchModel(dispatchPreviewModel(task, snap)),
              task.dependsOn.length ? "等待 " + task.dependsOn.map(id => "#" + (1 + tasks.findIndex(t => t.id === id))).join("、") : "就绪"].filter(Boolean).join(" · ")}</p>
          </div>
          {task.policy === "worktree_write" ? <span className="dispatch-write"><GitBranch size={13}/>独立写入</span> : <span><ShieldCheck size={13}/>只读</span>}
        </li>)}</ol>
        <p>只读任务查看来源工作区。{writes > 0 && "每个写入任务从当前 HEAD 创建独立分支，不包含未提交改动，不自动合并。"}
          下游只收到前置任务的结果摘要和改动清单。</p>
        <p>{mock > 0 && mock + " 项使用 Flow Mock 模拟，不执行真实分析。"}
          {mock < tasks.length && "将向所选智能体发送任务和前置结果，可能消耗额度。"}</p>
        {problem && <p className="error-text" role="alert">{problem}</p>}
        <footer><button className="secondary" onClick={close}>返回编辑</button>
          <button className="primary" disabled={!!problem || starting} onClick={() => { close(); void launchDispatch(draft.id); }}>
            <Check size={14}/>确认启动 {tasks.length} 项</button></footer>
      </div>
    </Modal>}
  </div>;
}
