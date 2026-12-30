import { useEffect, useState } from "react";
import { FolderOpen, Plus, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import type { PluginInfo, PluginSource } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { flow } from "../actions";
import { Modal } from "../ui";
import type { Review } from "./PluginsPage";

export function PluginSources({ installed, query, inspect, review }: {
  installed: PluginInfo[]; query: string; inspect(path: string): void; review(value: Review): void;
}) {
  const revision = useFlowStore(s => s.pluginRevision);
  const [catalogs, setCatalogs] = useState<PluginSource[]>([]);
  const [preview, setPreview] = useState<PluginSource>();
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    flow().dispatchCommand({ type: "plugin.catalog.list" }).then(
      ({ sources }) => { if (live) setCatalogs(sources); },
      err => { if (live) setError(err.message); });
    return () => { live = false; };
  }, [revision]);
  const check = async (source?: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const path = source ?? await window.flowDesktop?.pickDirectory();
      if (path) setPreview(await flow().dispatchCommand({ type: "plugin.catalog.inspect", source: path }));
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  };
  const add = async () => {
    if (!preview || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await flow().dispatchCommand({ type: "plugin.catalog.add", source: preview.source, approve: preview.fingerprint });
      setCatalogs(list => [...list.filter(s => s.id !== result.id), result]);
      setPreview(undefined);
      setAddress("");
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  };
  const prior = catalogs.find(s => s.id === preview?.id);
  const needle = query.trim().toLowerCase();
  const filtered = catalogs.map(s => ({ ...s, entries: s.entries.filter(p =>
    [s.name, p.name, p.description, p.id, ...p.tools].join(" ").toLowerCase().includes(needle)) }));
  return <>
    <div className="pref-card plugin-sources">
      <strong>添加插件源</strong>
      <p className="plugin-description">选择含 flow-plugin-catalog.json 的文件夹，或输入 HTTPS 清单地址。仅在手动检查时获取内容。</p>
      <form className="plugin-actions" onSubmit={e => { e.preventDefault(); if (address.trim()) void check(address.trim()); }}>
        <label className="pref-search"><input value={address} aria-label="插件源地址" placeholder="https://…/flow-plugin-catalog.json"
          type="url" pattern="https://.*" onChange={e => setAddress(e.target.value)}/></label>
        <button type="submit" className="secondary" disabled={busy || !address.trim()}><Plus size={14}/>预览</button>
        <button type="button" className="secondary" onClick={() => void check()} disabled={busy || !window.flowDesktop?.pickDirectory}>
          <FolderOpen size={14}/>选择文件夹</button>
      </form>
      {error && !preview && <p role="alert" className="plugin-error">{error}</p>}
      {busy && !preview && <p role="status" className="plugin-help">正在读取插件源…</p>}
    </div>
    {filtered.map(source => <article key={source.id} className="pref-card plugin-sources">
      <header className="plugin-source-row">
        <div><strong>{source.name}<small>{source.entries.length} 个插件</small></strong>
          <p className="plugin-description">{source.source}</p></div>
        <button className="secondary" disabled={busy} onClick={() => void check(source.source)}><RefreshCw size={13}/>检查来源</button>
        <button className="icon-btn" aria-label={"移除插件源 " + source.name} onClick={() => review({
          title: "移除插件源？", detail: "将从列表移除“" + source.name + "”。已安装的插件仍然可用，后续更新需重新添加来源。",
          action: "移除来源", command: { type: "plugin.catalog.remove", id: source.id },
        })}><Trash2 size={14}/></button>
      </header>
      {source.entries.map(entry => {
        const prior = installed.find(p => p.id === entry.id);
        const match = prior?.fingerprint === entry.fingerprint;
        const conflict = prior && prior.path !== entry.path;
        return <div key={entry.id} className="plugin-source-row">
          <div><strong>{entry.name}<small>v{entry.version}</small></strong>
            <p className="plugin-description">{entry.description}</p>
            <p className="plugin-description">{entry.endpoint ?? "本地模板"} · {entry.tools.join("、")}</p></div>
          <button className="secondary" disabled={busy || match || conflict} onClick={() => inspect(entry.path)}>
            {conflict ? "同名插件" : match ? "已安装" : prior ? "检查更新" : "检查并安装"}</button>
        </div>;
      })}
      {!source.entries.length && <p className="plugin-description">{needle ? "没有匹配的插件" : "插件源为空"}</p>}
    </article>)}
    {preview && <Modal title="检查插件源" width={560} close={() => setPreview(undefined)}>
      <div className="form-body plugin-consent">
        <div><strong>{preview.name} · {preview.entries.length} 个插件</strong><p>{preview.source}</p></div>
        <p className="plugin-cost"><ShieldCheck size={16}/><span>本次只保存插件清单快照。安装、更新及授权需分别确认。</span></p>
        <pre>{preview.entries.map(p => [p.name + " v" + p.version, p.endpoint ?? "本地模板", p.tools.join("、")].join("\n")).join("\n\n")}</pre>
        <small>来源指纹　{preview.fingerprint}</small>
        {preview.fingerprint === prior?.fingerprint && <p>插件源内容没有变化。</p>}
        {error && <p role="alert" className="plugin-error">{error}</p>}
        <footer><button className="secondary" data-autofocus onClick={() => setPreview(undefined)}>取消</button>
          <button className="primary" disabled={busy || preview.fingerprint === prior?.fingerprint} onClick={() => void add()}>
            {prior ? "更新快照" : "添加来源"}</button></footer>
      </div>
    </Modal>}
  </>;
}
