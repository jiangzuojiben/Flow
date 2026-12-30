import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Box, CheckCircle2, ChevronRight, Download, FileUp, Play, RotateCw, Search } from "lucide-react";
import { mediaKind, meshyActions, type PluginInfo, type PluginReply, type PluginTool } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { flow, openFile, show } from "../actions";
import { workspaceRelativePath } from "../attachments";
import type { PluginUpdate } from "./PluginsPage";
import { formFields, record, toParams, type Params } from "./toolForm";
import { taskInfo, taskList } from "./taskInfo";
import { MeshyImage } from "./MeshyImage";

const risks = { read: "只读", upload: "上传文件", download: "下载额度", credits: "使用积分", external: "第三方调用" };
type PickTool = (name: string, initial?: Record<string, string>) => void;

function Results({ result, wtId, select, available, tool, meshy, acceptsImage }: {
  result: PluginReply; wtId?: string; select: PickTool; available(name: string): boolean; tool: PluginTool; meshy: boolean;
  acceptsImage: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => { root.current?.scrollIntoView({ block: "nearest" }); }, []);
  const data = record(result.data) ? result.data : {};
  const taskId = result.taskId;
  const task = taskInfo(result.data);
  const ready = task.ready;
  const imageTask = /(?:text|image)[_-]to[_-]image/i.test(task.kind ?? "") ||
    (!task.kind && result.images?.some(image => image.kind === "image"));
  const entries = meshy && tool.name === "list_tasks" ? taskList(result.data) : [];
  const uploadId = typeof data.upload_id === "string" ? data.upload_id : undefined;
  const saved = result.saved;
  const balance = data.balance ?? data.credits ?? data.remaining_credits;
  return <div className="plugin-result" ref={root}>
    <strong><CheckCircle2 size={15}/>{saved ? "已保存到工作区" : tool.risk === "credits" ? "任务已提交" :
      taskId && tool.name === "get_task" ? "任务状态已更新" :
      meshy && tool.name === "get_balance" && typeof balance === "number" ? "当前余额 " + balance + " 积分" :
      entries.length ? "最近任务" : "调用完成"}</strong>
    {taskId && <p>任务 ID　{taskId}</p>}
    {taskId && task.label && <p className={task.failed ? "plugin-error" : undefined}>
      {task.label}{task.progress !== undefined && " · " + task.progress + "%"}</p>}
    {taskId && task.pending && <progress aria-label="任务进度" max={100} value={task.progress}/>}
    {!!result.images?.length && <div className="plugin-images">
      {result.images.map(image => <MeshyImage key={image.reference} image={image}
        useImage={acceptsImage && image.kind === "image" ? () => select("image_to_3d", { image_url: image.reference }) : undefined}/>)}
    </div>}
    {entries.map((entry, i) => <div className="plugin-task" key={entry.id + "-" + i}>
      <div><span>{entry.kind ?? "Meshy"} · {entry.label || "状态未知"}{entry.progress !== undefined && " · " + entry.progress + "%"}</span>
        <p>{entry.id}</p></div>
      {available("get_task") && <button type="button" className="secondary"
        onClick={() => select("get_task", { task_id: entry.id! })}>查看任务</button>}
    </div>)}
    {saved && <p>{saved.path} · {saved.bytes.toLocaleString()} 字节</p>}
    <div className="plugin-actions">
      {saved && wtId && mediaKind(saved.path) === "model3d" && <button type="button" className="secondary"
        onClick={() => { show(null); openFile(wtId, saved.path); }}><Box size={14}/>预览模型</button>}
      {taskId && !saved && !ready && !task.failed && available("get_task") && <button type="button" className="secondary"
        onClick={() => select("get_task", { task_id: taskId })}><RotateCw size={14}/>查询进度</button>}
      {ready && !imageTask && taskId && available("download_model") && <button type="button" className="secondary"
        onClick={() => select("download_model", { task_id: taskId, format: "glb" })}><Download size={14}/>导出模型</button>}
      {ready && !imageTask && taskId && (!task.kind || /preview/i.test(task.kind)) && available("text_to_3d_refine") && <button type="button" className="secondary"
        onClick={() => select("text_to_3d_refine", { preview_task_id: taskId })}>细化白模<ArrowUpRight size={13}/></button>}
      {meshy && uploadId && data.purpose === "image" && available("image_to_3d") && <button type="button" className="secondary"
        onClick={() => select("image_to_3d", { image_upload_id: uploadId })}>图片建模<ArrowUpRight size={13}/></button>}
      {meshy && uploadId && data.purpose === "model" && available("texture_model") && <button type="button" className="secondary"
        onClick={() => select("texture_model", { model_upload_id: uploadId })}>制作贴图<ArrowUpRight size={13}/></button>}
    </div>
    <details open={!saved && !entries.length && !taskId}><summary>返回数据</summary><pre>{JSON.stringify(result.data, null, 2)}</pre></details>
  </div>;
}

function RunTool({ plugin, tool, initial, select, available }: {
  plugin: PluginInfo; tool: PluginTool; initial: Record<string, string>; select: PickTool; available(name: string): boolean;
}) {
  const wt = useFlowStore(s => s.snapshot.worktrees.find(w => w.id === s.selectedWorktreeId));
  const [draft, setDraft] = useState(initial);
  const [result, setResult] = useState<PluginReply>();
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  const [tracking, setTracking] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => () => lifetime.current?.abort(), []);
  const run = async (args: Params, poll = false) => {
    if (lifetime.current) return;
    const controller = lifetime.current = new AbortController();
    setError(""); setRunning(true);
    if (!poll) setResult(undefined);
    try {
      const reply = await flow().dispatchCommand({
        type: "plugin.call", id: plugin.id, tool: tool.name, worktreeId: wt?.id, args,
      }, controller.signal);
      if (!controller.signal.aborted) {
        setResult(reply);
        if (!taskInfo(reply.data).pending) setTracking(false);
      }
    } catch (err) {
      setTracking(false);
      if (!poll || !controller.signal.aborted)
        setError(controller.signal.aborted ? "已停止等待。请先查询云端任务，再决定是否重试。" : (err as Error).message);
    } finally { lifetime.current = undefined; setRunning(false); }
  };
  useEffect(() => {
    form.current?.closest(".plugin-tool")?.scrollIntoView({ block: "nearest" });
    if (plugin.id === "meshy" && tool.name === "get_task" && initial.task_id) {
      const timer = window.setTimeout(() => void run(initial), 0);
      return () => clearTimeout(timer);
    }
  }, []);
  // Tracking is opt-in, only polls this read-only tool, and stops on a result,
  // a network failure, leaving the view or revoking the tool.
  useEffect(() => {
    if (!tracking || running || !result?.taskId || plugin.id !== "meshy" || tool.name !== "get_task") return;
    const task_id = result.taskId;
    const canWait = formFields(tool).some(field => field.key === "wait_seconds");
    const timer = window.setTimeout(() => void run({ task_id, ...(canWait && { wait_seconds: 20 }) }, true), 5000);
    return () => clearTimeout(timer);
  }, [tracking, running, result, plugin.id, tool.name]);
  const fields = formFields(tool);
  const advanced = fields.filter(f => !f.common);
  const update = (key: string, value: string) => setDraft(d => ({ ...d, [key]: value }));
  const render = ({ key, type, label, hint, placeholder, choices, required }: typeof fields[number]) => {
    const props = { "aria-label": label, placeholder, disabled: running || tracking,
      value: Object.hasOwn(draft, key) ? draft[key] : "",
      onChange: (e: { target: { value: string } }) => update(key, e.target.value) };
    return <div className="plugin-field" key={key}>
      <label title={hint}><span>{label}{required && <b> *</b>}{key !== label && <small>{key}</small>}</span>
        {choices ? <select {...props}>
          <option value="">{required ? "请选择" : placeholder || "使用默认值"}</option>
          {choices.map(choice => <option key={String(choice)} value={String(choice)}>
            {typeof choice === "boolean" ? choice ? "开启" : "关闭" : String(choice)}</option>)}
        </select> : key.endsWith("prompt") || type === "object" || type === "array" ?
          <textarea {...props} rows={3}/> : <input {...props} type={type === "integer" || type === "number" ? "number" : "text"} step="any"/>}
      </label>
      {key === "path" && tool.risk === "upload" && <>
        <input hidden ref={file} type="file" accept=".png,.jpg,.jpeg,.webp,.glb,.gltf,.obj,.fbx,.stl" onChange={e => {
          const selected = e.target.files?.[0];
          if (!selected) return;
          const path = workspaceRelativePath(selected, wt?.path);
          if (path) { update("path", path); setError(""); }
          else setError("请选择当前工作区中的文件。");
          e.target.value = "";
        }}/>
        <button type="button" className="secondary" disabled={running || !wt} onClick={() => file.current?.click()}>
          <FileUp size={14}/>选择文件</button>
      </>}
    </div>;
  };
  return <form ref={form} className="plugin-run" onSubmit={e => {
    e.preventDefault();
    if (tracking) return;
    try { void run(toParams(tool, draft)); } catch (err) { setError((err as Error).message); }
  }}>
    <p className="plugin-help">{tool.description}</p>
    {(tool.risk === "download" || tool.risk === "upload") && <p className="plugin-help">
      {wt ? "当前工作区　" + wt.path : "请先打开工作区。"}</p>}
    {fields.filter(f => f.common).map(render)}
    {!!advanced.length && <details open={fields.length === advanced.length}>
      <summary>可选参数 · {advanced.length}</summary>{advanced.map(render)}
    </details>}
    <div className="plugin-actions">
      {tracking ? <button type="button" className="secondary" onClick={() => {
        setTracking(false); lifetime.current?.abort();
      }}>停止跟踪</button> : running ? <button type="button" className="secondary" onClick={() => lifetime.current?.abort()}>停止等待</button> :
        <button type="submit" className="primary" disabled={!wt && (tool.risk === "upload" || tool.risk === "download")}>
          <Play size={13}/>{tool.risk === "read" ? "运行工具" : "核对并继续"}</button>}
      {!tracking && !running && plugin.id === "meshy" && tool.name === "get_task" && result?.taskId && taskInfo(result.data).pending &&
        <button type="button" className="secondary" onClick={() => setTracking(true)}>跟踪至完成</button>}
      <span>{tracking ? "正在跟踪此任务，关闭工具台后停止" : running ? "等待响应…" : risks[tool.risk]}</span>
    </div>
    {error && <p className="plugin-error" role="alert">{error}</p>}
    {result && <Results result={result} wtId={wt?.id} select={select} available={available} tool={tool} meshy={plugin.id === "meshy"}
      acceptsImage={available("image_to_3d") && plugin.tools.some(t => t.name === "image_to_3d" && formFields(t).some(f => f.key === "image_url"))}/>}
  </form>;
}

export function PluginTools({ plugin, task, active, busy, update, connect }: {
  plugin: PluginInfo; task?: string; active: boolean; busy: boolean; update: PluginUpdate; connect(): void;
}) {
  const [query, search] = useState("");
  const [selected, setSelected] = useState<{ name: string; initial: Record<string, string>; seq: number } | undefined>(
    task ? { name: "get_task", initial: { task_id: task }, seq: 1 } : undefined);
  const wt = useFlowStore(s => s.selectedWorktreeId);
  const available = (name: string) => active && plugin.tools.some(t => t.name === name) && !plugin.blockedTools.includes(name);
  const select: PickTool = (name, initial = {}) => { search(""); setSelected(prev => ({ name, initial, seq: (prev?.seq ?? 0) + 1 })); };
  const tools = plugin.tools;
  const names = tools.length ? tools.map(t => t.name) : plugin.declared;
  const rows = names.map(name => {
    const tool = tools.find(t => t.name === name);
    const help = plugin.id === "meshy" ? meshyActions[name as keyof typeof meshyActions] : tool?.description;
    return { name, tool, help };
  }).filter(({ name, help }) => !query.trim() || (name + " " + help).toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="plugin-tools">
    <div className="plugin-actions">
      <label className="pref-search"><Search size={14}/><input value={query} aria-label="筛选工具" type="search"
        onChange={e => search(e.target.value)} placeholder="按名称或用途筛选"/></label>
      {active && !!tools.length ? <span>{tools.filter(t => available(t.name)).length} 个工具可用</span> :
        <button className="secondary" onClick={connect}>设置连接</button>}
    </div>
    {!tools.length && <p className="plugin-help">以下为支持的工具，连接后以服务端实际提供的项目为准。</p>}
    {!rows.length && <p className="plugin-empty">没有匹配的工具</p>}
    {rows.map(({ name, tool, help }) => {
      const blocked = plugin.blockedTools.includes(name);
      const expanded = selected?.name === name && available(name);
      return <section className="plugin-tool" key={name}>
        <div className="plugin-tool-heading">
          <button disabled={!available(name)} aria-expanded={expanded}
            onClick={() => expanded ? setSelected(undefined) : select(name)}>
            <ChevronRight size={14}/><span>{help ?? name}<code>{name}</code></span>
            {tool && <small>{risks[tool.risk]}</small>}
          </button>
          {tool && <button className="pref-switch" role="switch" aria-label={"允许工具 " + name} aria-checked={!blocked} disabled={busy}
            onClick={() => void update({ type: "plugin.settings", id: plugin.id, blockedTools: blocked
              ? plugin.blockedTools.filter(t => t !== name) : [...plugin.blockedTools, name] })}><i/></button>}
        </div>
        {tool && expanded && selected && <RunTool key={selected.seq + "-" + wt} plugin={plugin} tool={tool}
          initial={selected.initial} select={select} available={available}/>}
      </section>;
    })}
  </div>;
}
