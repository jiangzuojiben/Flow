import { useId, useMemo, useState } from "react";
import { FolderOpen, Pencil, Plus } from "lucide-react";
import { permissionLabels } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { addProject, desk, flow, notice, show, useOverlay } from "./actions";
import { useDesk } from "./desk";
import { useDismissOnNotice } from "./notifications";
import { draftTextLimit } from "./pastedText";
import { useDraftStatus } from "./promptDrafts";
import { createTaskDraft, openStartTask, taskDestinations, useStartTask } from "./startTaskDraft";
import { providerNames, worktreeName } from "./tabs";
import { Modal } from "./ui";
import { useComposerField } from "./useComposerField";
import "./startTask.css";

const close = () => useStartTask.setState({ open: false });

function TaskField({ welcome = false }: { welcome?: boolean }) {
  const text = useStartTask(s => s.text);
  const hint = useId();
  const { input, fieldProps } = useComposerField(text, value =>
    useStartTask.setState({ text: value, open: !welcome || !!value.trim() }));
  const [fileWarning, setFileWarning] = useState(false);
  return <div className="start-task-field">
    <div className="composer">
      <textarea ref={el => { input.current = el; }} style={fieldProps.style} aria-label="任务草稿" aria-describedby={hint}
        rows={3} spellCheck={false} placeholder="先写任务，再选择项目…" value={text} data-autofocus={!welcome && !text || undefined}
        onChange={e => { setFileWarning(false); fieldProps.onChange(e.target.value, e.target.selectionStart); }}
        onPaste={e => {
          if (e.clipboardData.files.length) { e.preventDefault(); setFileWarning(true); }
        }}
        onDrop={e => {
          if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setFileWarning(true); }
        }}/>
      <div className="start-task-hint" id={hint}>
        {welcome && <span>未选择项目</span>}
        <span>纯文本 · 暂存于当前窗口</span>
      </div>
    </div>
    {fileWarning && <div className="composer-alert" role="status">请在聊天草稿中添加附件。</div>}
  </div>;
}

function ProjectActions({ onPick }: { onPick?: () => void }) {
  const busy = useStartTask(s => !!s.importing);
  const [error, setError] = useState("");
  const pick = async () => {
    if (useStartTask.getState().importing) return;
    setError("");
    onPick?.();
    useStartTask.setState({ importing: onPick ? "review" : "welcome" });
    try { await addProject(); }
    catch (err) {
      setError(err instanceof Error ? err.message : "添加项目失败，请重试。");
      flow().clearError();
    } finally {
      useStartTask.setState({ importing: undefined });
    }
  };
  return <>
    <div className="start-task-actions">
      <button type="button" className={onPick ? "secondary" : "primary"} disabled={busy} onClick={() => void pick()}>
        <Plus size={15}/>{busy ? "正在添加…" : "添加项目"}
      </button>
      {window.flowDesktop && <button type="button" className="secondary" disabled={busy}
        onClick={() => show({ type: "import" })}>输入路径</button>}
      {window.flowDesktop?.listOrcaProjects && <button type="button" className="orca-import" disabled={busy}
        onClick={() => show({ type: "orcaProjects" })}>从 Orca 添加项目</button>}
    </div>
    {error && <div className="error-text" role="alert">{error}</div>}
  </>;
}

export function WelcomeTask() {
  return <>
    <div className="empty-icon"><FolderOpen/></div>
    <h2>打开项目，开始聊天</h2>
    <p>选择本地 Git 仓库或文件夹，也可以先写任务。</p>
    <TaskField welcome/>
    <ProjectActions/>
    <div className="start-task-actions">
      <button className="orca-import" onClick={() => show({ type: "onboarding" })}>离线体验 · Flow Mock</button>
      <button className="orca-import" onClick={() => show({ type: "onboarding", replay: true })}>运行设置引导</button>
    </div>
  </>;
}

function TaskDialog() {
  const snapshot = useFlowStore(s => s.snapshot);
  const connected = useFlowStore(s => s.connected && !!s.socketSnapshot);
  const readError = useDraftStatus(s => s.readError);
  const text = useStartTask(s => s.text);
  const busy = useStartTask(s => !!s.importing);
  const choices = useMemo(() => taskDestinations(snapshot), [snapshot]);
  const [key, setKey] = useState(() =>
    choices.length === 1 && choices[0].wt.id === flow().selectedWorktreeId ? choices[0].key : "");
  const target = choices.find(item => item.key === key);
  const [error, setError] = useState("");
  const prefs = useDesk(s => s.prefs);
  const preview = useMemo(() => desk().createDraft(snapshot), [snapshot, prefs.preferred, prefs.policy]);
  const blocked = readError ? "请先恢复本机草稿，再创建聊天草稿。" : !connected ? "请等待本地运行时重新连接。" :
    key && !target ? "目标已变化，请重新选择项目和工作区。" :
    text.length > draftTextLimit ? "任务过长，请缩短后再创建草稿。" : "";
  const createChatDraft = () => {
    if (busy || !target || blocked || !text.trim()) return;
    try {
      createTaskDraft(key, text, preview);
      if (innerWidth < 980 && prefs.rightOpen) desk().configure({ rightOpen: false });
      notice("已创建聊天草稿，尚未发送。");
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建草稿失败，请重试。");
    }
  };
  return <Modal title="先写任务" width={540} close={close}>
    <div className="start-task-review">
      <TaskField/>
      <label>目标项目与工作区
        <select data-autofocus disabled={busy} value={target?.wt.id ?? ""} onChange={e => {
          setKey(choices.find(item => item.wt.id === e.target.value)?.key ?? "");
          setError("");
        }}>
          <option value="">选择项目与工作区</option>
          {choices.map(({ wt, project }) => <option key={wt.id} value={wt.id}>
            {project.name} / {project.isGitRepo ? worktreeName(wt) : "普通文件夹"} · {wt.path}
          </option>)}
        </select>
      </label>
      <ProjectActions onPick={() => setKey("")}/>
      {target && <div className="start-task-target" role="status">
        <strong>{target.project.name}</strong>
        <span>{target.project.isGitRepo ? "分支 " + target.wt.branch : "普通文件夹 · 无分支"}</span>
        <span>智能体 {providerNames[preview.providerId]}</span>
        <span>权限 {permissionLabels[preview.policy]}</span>
        <small>{target.wt.path}</small>
      </div>}
      {(blocked || error) && <div className="error-text" role="alert">{blocked || error}</div>}
      <footer>
        <span>创建后可编辑，需手动发送。</span>
        <button type="button" className="secondary" onClick={close}>取消</button>
        <button type="button" className="primary" disabled={busy || !target || !text.trim() || !!blocked}
          onClick={createChatDraft}>创建聊天草稿</button>
      </footer>
    </div>
  </Modal>;
}

export function StartTask() {
  const open = useStartTask(s => s.open);
  const pending = useStartTask(s => !!s.text);
  const importing = useStartTask(s => s.importing);
  const overlay = useOverlay(s => !!s.overlay);
  useDismissOnNotice(open, close);
  // Let the importer finish, including multi-project and .flow reviews.
  if (open) return overlay || importing === "welcome" ? null : <TaskDialog/>;
  return pending && <button type="button" className="start-task-resume" onClick={openStartTask}>
    <Pencil size={13}/>继续填写任务 · 未选择项目
  </button>;
}
