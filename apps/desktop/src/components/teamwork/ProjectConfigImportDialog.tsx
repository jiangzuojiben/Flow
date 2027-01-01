import { useState, type ReactNode } from "react";
import type { FlowPreviewFile, ProjectFlowSelection } from "@flow/shared";
import { BookOpen, Bot, RefreshCw, ShieldAlert, SquareTerminal, Workflow } from "lucide-react";
import { flow, notice, scanProjectConfig, show, type Overlay, type PendingProjectConfig } from "../../workbench/actions";
import { providerNames } from "../../workbench/tabs";
import { Modal } from "../../workbench/ui";
import "./projectSpace.css";

type ImportProps = Extract<Overlay, { type: "projectConfigImport" }>;
const statusLabels = { new: "新增", changed: "文件已变化", unchanged: "未变化" };
const nodeLabels = { registered: "注册节点", agent_task: "智能体", shell_verify: "命令验证", decision_gate: "人工决策", team_round: "团队协作", code_step: "代码步骤" };

function FileOption({ file, title, checked, disabled, onChange, children }: {
  file: FlowPreviewFile; title: string; checked: boolean; disabled: boolean;
  onChange: () => void; children: ReactNode;
}) {
  return <div className="project-file">
    <label className="project-space-check">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={onChange} aria-label={title}/>
      <span>{title}</span>
      <small className={file.status}>{statusLabels[file.status]}</small>
    </label>
    <div className="project-file-path">{file.relativePath}</div>
    {children}
  </div>;
}

function WorkflowPreview({ workflow }: Extract<FlowPreviewFile, { kind: "workflow" }>) {
  if (workflow.kind === "ts_code") return <pre>{workflow.tsSource}</pre>;
  if (workflow.kind === "graph_v2") return <>
    <p className="project-space-note">节点图 · 导入后须手动运行。请核对 Agent 指令和输入内容。</p>
    <pre>{JSON.stringify(workflow.graph, null, 2)}</pre>
  </>;
  return <>
    {workflow.description && <p className="project-space-note">{workflow.description}</p>}
    <pre>{workflow.nodes.map(({ title, kind, config }, i) => {
      const command = config.command || (kind === "shell_verify" ? "npm test（默认）" : "");
      return [`${i + 1}. ${title} · ${nodeLabels[kind]}`, config.prompt, config.question, command].filter(Boolean).join("\n");
    }).join("\n\n") || "未配置节点"}</pre>
  </>;
}

export function ProjectConfigImportDialog(props: ImportProps) {
  const [projectId, setProjectId] = useState<string>();
  const current = props.pending.find(item => item.project.id === projectId) ?? props.pending[0];
  return <ProjectReview key={current.project.id + ":" + current.preview.scanId} {...props} {...current} selectProject={setProjectId}/>;
}

function ProjectReview({ pending, failures, project, preview, selectProject }:
  ImportProps & PendingProjectConfig & { selectProject: (id: string) => void }) {
  const [trusted, setTrusted] = useState(false);
  const [passive, setPassive] = useState<string[]>([]);
  const [execution, setExecution] = useState<string[]>([]);
  const [busy, setBusy] = useState<"scan" | "apply">();
  const [error, setError] = useState("");
  const { files, skipped, truncated, scanId } = preview;
  const settings = files.find(f => f.kind === "project");
  const bots = files.filter(f => f.kind === "bot");
  const workflows = files.filter(f => f.kind === "workflow");
  const rules = settings?.config.memoryRules;
  const multiple = pending.length > 1;
  const valid = !!scanId && project.id === preview.projectId;
  const locked = !!busy || !valid;
  const close = () => { if (!busy) show(null); };

  // A project file can import memory alone. Authorizing its commands also imports its memory.
  const selections: ProjectFlowSelection[] = [];
  for (const file of files) {
    const { relativePath, contentHash } = file;
    const allowExecution = trusted && file.executable && execution.includes(relativePath);
    if (allowExecution || passive.includes(relativePath)) selections.push({ relativePath, contentHash, allowExecution });
  }
  const option = (file: FlowPreviewFile, executable = file.executable) => {
    const path = file.relativePath;
    const selected = executable ? execution : passive;
    const setSelected = executable ? setExecution : setPassive;
    const linked = !executable && execution.includes(path);
    return {
      file,
      checked: linked || selected.includes(path),
      disabled: locked || linked || (executable && !trusted),
      onChange: () => setSelected(selected.includes(path) ? selected.filter(p => p !== path) : [...selected, path]),
    };
  };
  const reset = () => {
    setPassive([]);
    setExecution([]);
    setTrusted(false);
  };
  const advance = () => {
    const rest = pending.filter(item => item.project.id !== project.id);
    show(rest.length ? { type: "projectConfigImport", pending: rest, failures } : null);
  };
  const rescan = async () => {
    if (busy) return;
    setBusy("scan");
    setError("");
    reset();
    try {
      const next = await scanProjectConfig(project);
      show({ type: "projectConfigImport", failures,
        pending: pending.map(item => item.project.id === project.id ? next : item) });
    } catch (err) {
      setError("重新扫描失败。" + (err instanceof Error ? err.message : String(err)));
      flow().clearError();
    } finally {
      setBusy(undefined);
    }
  };
  const apply = async () => {
    if (locked || !selections.length) return;
    setBusy("apply");
    setError("");
    try {
      const { applied, skippedExecution } = await flow().dispatchCommand({
        type: "project.flow.apply", projectId: project.id, scanId, selections,
      });
      notice(`「${project.name}」已导入 ${applied.length} 个配置文件` +
        (skippedExecution.length ? "，已跳过未授权的执行项" : ""));
      advance();
    } catch (err) {
      reset();
      setError("配置未导入。" + (err instanceof Error ? err.message : String(err)));
      flow().clearError();
    } finally {
      setBusy(undefined);
    }
  };

  return <Modal title="导入 .flow 项目配置" width={660} close={close}>
    <div className="form-body project-space project-import">
      <div>
        <div className="project-space-row">
          {multiple ? <label>待确认项目（剩余 {pending.length} 个）
            <select aria-label="待确认项目" value={project.id} disabled={!!busy} onChange={e => selectProject(e.target.value)}>
              {pending.map(({ project: p }) => <option key={p.id} value={p.id}>{p.name} · {p.repoPath}</option>)}
            </select>
          </label> : <strong>{project.name}</strong>}
          <button type="button" className="secondary" disabled={!!busy} onClick={rescan}>
            <RefreshCw size={13}/>{busy === "scan" ? "扫描中…" : "重新扫描"}
          </button>
        </div>
        <div className="project-file-path">{project.repoPath}</div>
      </div>
      <p className="project-space-note">导入会更新本机对应配置，不会开启仓库同步。取消后保留项目，可从项目菜单重新扫描。</p>
      {!valid && <p className="project-space-warning" role="alert">未能获取有效预览，请重新扫描。</p>}
      {!!failures?.length && <p className="error-text" role="alert">以下 Orca 项目添加失败，请检查目录后重试。{"\n"}{failures.join("\n")}</p>}
      {!!skipped.length && <div className="project-space-warning" role="alert">
        已跳过无效、不安全或无法读取的配置，请检查格式和目录权限。
        <pre>{skipped.join("\n")}</pre>
      </div>}
      {truncated && <p className="project-space-warning" role="alert">文件过多，扫描结果已截断。请精简目录后重新扫描。</p>}
      {valid && !files.length && !skipped.length && <p className="project-memory-empty">未发现可导入的 .flow 配置。</p>}
      {settings && !rules && !settings.executable && <p className="project-space-warning">.flow/project.json 中没有可导入的记忆或命令。</p>}

      {settings && rules && <section>
        <h3><BookOpen size={15}/>项目记忆</h3>
        <FileOption {...option(settings, false)} title={`项目记忆 · ${rules.length} 条规则`}>
          <pre>{rules.join("\n").trim() || "空列表，导入后会清空本机项目记忆。"}</pre>
        </FileOption>
      </section>}
      {!!bots.length && <section>
        <h3><Bot size={15}/>项目 Bot · {bots.length}</h3>
        {bots.map(file => <FileOption key={file.relativePath} {...option(file)} title={file.bot.name}>
          <p className="project-space-note">{providerNames[file.bot.providerId]} · {file.bot.role} · {file.bot.policy === "worktree_write" ? "工作区可写" : "只读规划"}</p>
          <pre>{file.bot.systemPrompt}{!!file.bot.memoryRules.length && "\n\n记忆规则\n" + file.bot.memoryRules.join("\n")}</pre>
        </FileOption>)}
      </section>}
      {settings?.executable && <section>
        <h3><SquareTerminal size={15}/>项目命令</h3>
        <FileOption {...option(settings)} title="启用项目命令">
          {!!settings.config.defaultVerifyCommand?.trim() && <>
            <p className="project-space-note">默认验收命令</p>
            <pre>{settings.config.defaultVerifyCommand}</pre>
          </>}
          {!!settings.config.visualVerifyCommand?.trim() && <>
            <p className="project-space-note">视觉采集命令 · 自动注入 FLOW_TICKET_ID 与 FLOW_VISUAL_DIR</p>
            <pre>{settings.config.visualVerifyCommand}</pre>
          </>}
          {!!settings.config.worktreeSetup?.commands.length && <>
            <p className="project-space-note">Worktree 初始化命令 · 新建正式单隔离工作区时按顺序执行</p>
            <pre>{settings.config.worktreeSetup.commands.map((command, i) => `${i + 1}. ${command}`).join("\n")}</pre>
          </>}
          {rules && <p className="project-space-note">启用命令会同时导入此文件中的项目记忆。</p>}
        </FileOption>
      </section>}
      {!!workflows.length && <section>
        <h3><Workflow size={15}/>工作流 · {workflows.length}</h3>
        {workflows.map(file => <FileOption key={file.relativePath} {...option(file)}
          title={file.workflow.kind === "ts_code" ? `TypeScript · ${file.relativePath.split("/").pop()}` : file.workflow.name}>
          <p className="project-space-note">{file.executable ? "需要执行信任" : "仅决策节点"}</p>
          <WorkflowPreview {...file}/>
        </FileOption>)}
      </section>}

      <div className="project-space-actions">
        {error && <p className="error-text" role="alert">{error}</p>}
        {files.some(file => file.executable) && <div className="project-trust">
          <label className="project-space-check">
            <input type="checkbox" checked={trusted} disabled={locked} onChange={e => {
              setTrusted(e.target.checked);
              setExecution([]);
            }}/>
            <ShieldAlert size={15}/>我信任此项目中勾选的执行项
          </label>
          <p className="project-space-note">命令和工作流可在本机运行代码。请先核对内容，再授权并逐项勾选。仅信任所选文件的当前版本。</p>
        </div>}
        <footer>
          <span className="project-space-note">已选 {selections.length} 个文件{!!execution.length && ` · 授权执行 ${execution.length} 个`}</span>
          <span className="spacer"/>
          <button type="button" className="secondary" disabled={!!busy} onClick={advance}>{multiple ? "跳过此项目" : "取消导入"}</button>
          <button type="button" className="primary" disabled={locked || !selections.length} onClick={apply}>
            {busy === "apply" ? "导入中…" : multiple ? "导入并继续" : "确认导入"}
          </button>
        </footer>
      </div>
    </div>
  </Modal>;
}
