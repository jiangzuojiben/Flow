import { useEffect, useState } from "react";
import { Folder, LoaderCircle, RefreshCw } from "lucide-react";
import type { OrcaProject } from "../types/desktop";
import { useFlowStore } from "../store/useFlowStore";
import { flow, importProject, notice, show, type PendingProjectConfig } from "./actions";
import { Modal } from "./ui";
import { useNoticeEditor } from "./notifications";

function pathKey(path: string) {
  return window.flowDesktop?.platform === "win32" ? path.replaceAll("\\", "/").toLowerCase() : path;
}

export function OrcaProjects() {
  const projects = useFlowStore(s => s.snapshot.projects);
  const [items, setItems] = useState<OrcaProject[]>([]);
  const [checked, setChecked] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    // Defer until mount so a dismissed dialog or Strict Mode probe doesn't
    // launch another process. Nothing is requested on application startup.
    const timer = setTimeout(() => {
      window.flowDesktop!.listOrcaProjects()
        .then(rows => { if (active) setItems(rows); })
        .catch(e => { if (active) setError(String(e.message).replace(/^.*?Error: (?:Error: )?/, "")); })
        .finally(() => { if (active) setLoading(false); });
    }, 0);
    return () => { active = false; clearTimeout(timer); };
  }, [attempt]);
  const existing = new Set(projects.map(p => pathKey(p.repoPath)));
  const choices = items.filter(item => item.available && !existing.has(pathKey(item.path)));
  const selected = choices.filter(item => checked.includes(item.path));
  useNoticeEditor(selected.length ? "从 Orca 添加项目" : undefined, busy);
  const close = () => { if (!busy) show(null); };
  const add = async () => {
    if (busy || !selected.length) return;
    setBusy(true);
    setError("");
    const failed: string[] = [];
    const pending = new Map<string, PendingProjectConfig>();
    for (const item of selected) {
      try {
        const config = await importProject(item.path, item.name);
        if (config) pending.set(config.project.id, config);
        setChecked(paths => paths.filter(p => p !== item.path));
      } catch (err) {
        flow().clearError();
        failed.push(item.name + " · " + (err instanceof Error ? err.message : "添加失败"));
      }
    }
    setBusy(false);
    if (pending.size) show({ type: "projectConfigImport", pending: [...pending.values()], failures: failed });
    else if (failed.length) setError(failed.join("\n"));
    else {
      show(null);
      notice(`已添加 ${selected.length} 个本地项目`);
    }
  };
  return <Modal title="从 Orca 添加项目" width={520} close={close}>
    <div className="form-body orca-picker">
      <p className="modal-sub">只添加勾选的本地目录。不会导入 Orca 的聊天、账号、工作树或启动脚本。仓库中的 .flow 配置需逐个项目确认。</p>
      {loading ? <p className="modal-sub"><LoaderCircle className="animate-spin" size={13}/>正在读取本机 Orca…</p> :
        items.length ? <div className="orca-projects">
          {items.map(({ path, name, available }) => {
            const added = existing.has(pathKey(path));
            return <label key={path} title={path}>
              <input type="checkbox" aria-label={name} checked={checked.includes(path) && !added}
                disabled={busy || !available || added} onChange={e =>
                  setChecked(e.target.checked ? [...checked, path] : checked.filter(p => p !== path))}/>
              <Folder size={16}/><span><strong className="truncate">{name}</strong><small className="truncate">{path}</small></span>
              {added ? <small>已添加</small> : !available && <small>目录不可用</small>}
            </label>;
          })}
        </div> : !error && <p className="empty-note">Orca 中没有可用的本地项目</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      <footer>
        {!!choices.length && <button type="button" className="secondary" disabled={busy} onClick={() =>
          setChecked(selected.length === choices.length ? [] : choices.map(item => item.path))}>
          {selected.length === choices.length ? "取消全选" : "全选"}
        </button>}
        <span className="spacer"/>
        <button className="secondary" disabled={busy} onClick={close}>取消</button>
        {items.length === 0 && !loading
          ? <button className="primary" onClick={() => { setLoading(true); setError(""); setAttempt(n => n + 1); }}>
              <RefreshCw size={13}/>重新读取
            </button>
          : <button className="primary" disabled={busy || !selected.length} onClick={() => void add()}>
              {busy ? "正在添加…" : "添加所选项目" + (selected.length ? " (" + selected.length + ")" : "")}
            </button>}
      </footer>
    </div>
  </Modal>;
}
