import { useEffect, useRef, useState } from "react";
import type { EditorId, EditorTarget, ProjectSetup } from "../types/desktop";
import { flow, importProject, show, useOverlay } from "./actions";
import { Modal } from "./ui";
import { useNoticeEditor } from "./notifications";

function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method .*?: Error: /, "");
}

export function ProjectSetupDialog() {
  const desktop = window.flowDesktop!;
  const [kind, setKind] = useState<ProjectSetup["kind"] | "">("");
  const [parent, setParent] = useState("");
  const [name, setName] = useState("");
  const [source, setSource] = useState("");
  const [error, setError] = useState("");
  const [phase, setPhase] = useState<"idle" | "setup" | "cancel" | "import">("idle");
  const operation = useRef<string | null>(null);
  const [progress, setProgress] = useState("");
  useEffect(() => desktop.onSetupProgress?.((id, status) => {
    if (id === operation.current) setProgress(status);
  }), [desktop]);
  const busy = phase !== "idle";
  useNoticeEditor(kind || name || parent || source ? "新建或克隆项目" : undefined, busy);
  const target = parent && name.trim() && parent.replace(/[\\/]+$/, "") + (desktop.platform === "win32" ? "\\" : "/") + name.trim();
  const cancel = () => {
    const id = operation.current;
    if (!id) return;
    operation.current = null;
    void desktop.cancelSetup?.(id).catch(() => {});
  };
  useEffect(() => cancel, []);
  const dismiss = () => {
    if (!busy) show(null);
    else if (phase === "setup") { setPhase("cancel"); cancel(); }
  };
  const pick = async (change: (path: string) => void) => {
    try {
      const path = await desktop.pickDirectory();
      if (path) change(path);
    } catch (e) { setError(message(e)); }
  };
  const valid = kind && target && (kind !== "clone" || source.trim());
  return <Modal title="新建或克隆项目" width={520} close={dismiss}>
    <form className="form-body" onSubmit={async e => {
      e.preventDefault();
      if (busy || operation.current || !kind || !valid || !desktop.setupProject) return;
      const id = crypto.randomUUID();
      operation.current = id;
      setPhase("setup");
      setProgress("正在等待确认…");
      setError("");
      let path;
      try {
        path = await desktop.setupProject({ id, kind, parent, name: name.trim(), source: kind === "clone" ? source.trim() : undefined });
        if (!path || operation.current !== id) {
          setError("已取消，未添加项目。若已生成部分文件，请在本机检查。");
          return;
        }
        setPhase("import");
        const pending = await importProject(path);
        if (operation.current === id) show(pending ? { type: "projectConfigImport", pending: [pending] } : null);
      } catch (e) {
        if (operation.current !== id) return;
        flow().clearError();
        setError(message(e) + (path ? " 目录已准备好，可通过「输入文件夹路径」重新添加。" : " 已有目录不会被覆盖或清理。"));
      } finally {
        operation.current = null;
        setPhase("idle");
      }
    }}>
      <div className="creation-fields" inert={busy}>
        <label>创建方式<select data-autofocus value={kind} onChange={e => {
          setKind(e.target.value as ProjectSetup["kind"]); setError("");
        }}>
          <option value="">请选择…</option>
          <option value="folder">空文件夹</option>
          <option value="git">本地 Git 项目</option>
          <option value="clone">克隆 Git 仓库</option>
        </select></label>
        {kind === "clone" && <>
          <label>仓库来源<input required value={source} placeholder="本地仓库绝对路径或公开 HTTPS 地址"
            onChange={e => setSource(e.target.value)}/></label>
          <div className="creation-options">
            <button type="button" className="secondary" onClick={() => void pick(setSource)}>选择本地仓库</button>
            <span className="modal-sub">仅使用可信来源。请勿粘贴令牌，不支持交互登录。</span>
          </div>
        </>}
        <label>父目录<input required value={parent} placeholder="已有文件夹的绝对路径" onChange={e => setParent(e.target.value)}/></label>
        <div className="creation-options"><button type="button" className="secondary" onClick={() => void pick(setParent)}>选择父目录</button>
          {kind === "git" && <span className="modal-sub">初始化 main 分支，首次提交后可建子工作树。</span>}
        </div>
        <label>新目录名<input required maxLength={100} value={name} onChange={e => setName(e.target.value)}/></label>
        <p className="creation-path">目标位置 · {target || "请选择父目录并填写新目录名"}</p>
      </div>
      {busy && <div role="status" className="creation-options">
        <progress aria-label="项目准备进度"/>
        {phase === "import" ? "正在添加到 Flow…" : phase === "cancel" ? "正在取消…" :
          progress}
      </div>}
      {error && <p className="error-text" role="alert">{error}</p>}
      <footer>
        <button type="button" className="secondary" disabled={phase === "import" || phase === "cancel"} onClick={dismiss}>取消</button>
        <button className="primary" disabled={!valid || busy}>确认{kind === "clone" ? "克隆" : "创建"}并添加</button>
      </footer>
    </form>
  </Modal>;
}

export function EditorDialog({ target }: { target: EditorTarget }) {
  const [editor, setEditor] = useState<EditorId | "">("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const close = () => { if (!busy) show(null); };
  const launch = async (open: Promise<void>) => {
    setBusy(true); setError("");
    const opening = useOverlay.getState().overlay;
    try {
      await open;
      if (useOverlay.getState().overlay === opening) show(null);
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  };
  return <Modal title="用外部编辑器打开" close={close}>
    <form className="form-body" onSubmit={e => {
      e.preventDefault();
      if (editor && !busy) void launch(window.flowDesktop!.openEditor!(target, editor));
    }}>
      <p className="creation-path">{target.worktreeId ? "工作区" : "项目根目录"} · {target.path}</p>
      <label>本机编辑器<select data-autofocus disabled={busy} value={editor} onChange={e => {
        setEditor(e.target.value as EditorId); setError("");
      }}>
        <option value="">请选择…</option>
        <option value="code">Visual Studio Code</option>
        <option value="cursor">Cursor</option>
        <option value="zed">Zed</option>
      </select></label>
      {error && <p role="alert" className="error-text">{error}</p>}
      <footer>
        <button type="button" className="secondary" disabled={busy}
          onClick={() => void launch(window.flowDesktop!.openInExplorer(target.path))}>系统文件管理器</button>
        <button type="button" disabled={busy} className="secondary" onClick={close}>取消</button>
        <button className="primary" disabled={busy || !editor}>打开</button>
      </footer>
    </form>
  </Modal>;
}
