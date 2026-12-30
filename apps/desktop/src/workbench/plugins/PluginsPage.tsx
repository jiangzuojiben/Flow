import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, Bot, Check, ChevronDown, ChevronRight, FolderOpen, Package, Plus, RefreshCw, Search, ShieldCheck } from "lucide-react";
import type { PluginCatalog, PluginCommand, PluginInfo, PluginPreview } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { flow } from "../actions";
import { Modal } from "../ui";
import { PluginConnection } from "./PluginConnection";
import { PluginTools } from "./PluginTools";
import { PluginLogs } from "./PluginLogs";
import { PluginSources } from "./PluginSources";

export type Review = { title: string; detail: string; action: string; command: PluginCommand };
type Section = "连接与权限" | "工具台" | "调用记录";
const filters = ["全部", "已启用", "本地", "插件源"] as const;

function PluginIcon({ native }: { native: boolean }) {
  return native ? <svg className="plugin-logo" viewBox="0 0 48 48" aria-hidden="true">
    <rect width="48" height="48" rx="12" fill="#20312a"/>
    <g fill="none" stroke="#c2fa78" strokeWidth="1.55" strokeLinejoin="round">
      <path d="M24 7 39 16v16L24 41 9 32V16Z M9 16l15 9 15-9M24 25v16"/>
      <path d="m9 32 8-11L24 7l7 14 8 11-15 1Z M17 21l7 12 7-12" opacity=".72"/>
    </g>
  </svg> : <div className="plugin-logo plugin-package"><Package size={25}/></div>;
}

export type PluginUpdate = (command: PluginCommand) => Promise<boolean>;

function PluginCard({ plugin, global, open, toggle, busy, update, review, inspect, openAgents }: {
  plugin: PluginInfo; global: boolean; open: boolean; toggle(): void; busy: boolean; update: PluginUpdate;
  review(value: Review): void; inspect(path: string): void; openAgents(): void;
}) {
  const [section, select] = useState<Section>("连接与权限");
  const [task, setTask] = useState<string>();
  const { id, name, enabled } = plugin;
  const native = plugin.source === "bundled";
  const active = enabled && global;
  const connected = !plugin.endpoint || (native ? !!plugin.credential : plugin.tools.some(t => t.risk === "external"));
  const status = !enabled ? "未启用" : !global ? "已暂停" : plugin.login ? "等待授权" :
    !connected ? "待连接" : "已启用";
  return <article className="pref-card plugin-card" data-plugin={id}>
    <header>
      <button className="plugin-summary" aria-expanded={open} onClick={toggle}>
        <PluginIcon native={native}/>
        <span className="plugin-heading">
          <span><strong>{name}</strong><small>{native ? "内置" : plugin.catalog ? "插件源" : "本地"} · v{plugin.version}</small></span>
          <span className="plugin-description">{plugin.description}</span>
        </span>
      </button>
      <div className="plugin-summary-actions">
        <span className="plugin-state" data-online={active && connected}>{status}</span>
        <button className="pref-switch" role="switch" aria-label={"启用 " + name} aria-checked={enabled}
          disabled={busy || !global && !enabled} onClick={() => {
            if (!enabled && !open) toggle();
            if (!enabled) select("连接与权限");
            void update({ type: enabled ? "plugin.disable" : "plugin.enable", id });
          }}><i/></button>
        <button className="icon-btn" aria-label={(open ? "收起 " : "展开 ") + name} aria-expanded={open}
          onClick={toggle}>{open ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}</button>
      </div>
    </header>
    {open && <div className="plugin-details">
      <nav aria-label={name + " 插件详情"}>
        {(["连接与权限", "工具台", "调用记录"] as const).map(tab =>
          <button key={tab} aria-current={tab === section ? "page" : undefined} onClick={() => { setTask(undefined); select(tab); }}>
            {tab}{tab === "工具台" && !!plugin.tools.length && <small>{plugin.tools.length}</small>}
          </button>)}
      </nav>
      {section === "连接与权限" && <PluginConnection plugin={plugin} active={active} busy={busy} update={update}
        review={review} openAgents={openAgents} tools={() => select("工具台")}/>}
      {section === "工具台" && <PluginTools plugin={plugin} task={task} active={active} busy={busy} update={update}
        connect={() => select("连接与权限")}/>}
      {section === "调用记录" && <PluginLogs plugin={plugin} active={active} track={id => { setTask(id); select("工具台"); }}/>}
      {!native && <div className="plugin-local-actions">
        <span title={plugin.catalog ?? plugin.path}>{plugin.catalog ?? plugin.path}</span>
        <button className="secondary" disabled={busy} onClick={() => inspect(plugin.path!)}><RefreshCw size={13}/>检查更新</button>
        <button className="secondary" disabled={busy} onClick={() => review({
          title: "卸载 " + name + "？", detail: "将移除本机授权、凭据和调用记录。源目录与已有文件会保留。", action: "卸载插件",
          command: { type: "plugin.uninstall", id },
        })}>卸载</button>
      </div>}
    </div>}
  </article>;
}

export function PluginsPage({ openAgents }: { openAgents(): void }) {
  const revision = useFlowStore(s => s.pluginRevision);
  const connected = useFlowStore(s => s.connected);
  const [catalog, setCatalog] = useState<PluginCatalog>();
  const [query, search] = useState("");
  const [filter, setFilter] = useState<typeof filters[number]>("全部");
  const [expanded, expand] = useState<string | undefined>("meshy");
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<PluginPreview>();
  const [review, setReview] = useState<Review>();
  const [busy, setBusy] = useState(false);
  const epoch = useRef(0);
  const load = useCallback(async () => {
    const serial = ++epoch.current;
    try {
      const next = await flow().dispatchCommand({ type: "plugin.list" });
      if (epoch.current === serial) setCatalog(next);
    } catch (err) { if (epoch.current === serial) setError((err as Error).message); }
  }, []);
  useEffect(() => { void load(); return () => { epoch.current++; }; }, [load, revision, connected]);

  const update: PluginUpdate = async command => {
    if (busy) return false;
    setBusy(true);
    setError("");
    try {
      const result = await flow().dispatchCommand(command);
      if (command.type === "plugin.install" && "id" in result) {
        setPreview(undefined); expand(result.id); search(""); setFilter("全部");
      }
      if (command.type === "plugin.login" && "url" in result) {
        const url = new URL(result.url);
        if (!["https://www.meshy.ai", "https://meshy.cn"].includes(url.origin) || url.pathname !== "/oauth/authorize")
          throw new Error("登录地址无效。");
        window.open(result.url, "_blank", "noopener,noreferrer");
      }
      await load();
      return true;
    } catch (err) { setError((err as Error).message); return false; }
    finally { setBusy(false); setReview(undefined); }
  };
  const inspect = async (path?: string) => {
    setError("");
    try {
      const dir = path ?? await window.flowDesktop?.pickDirectory();
      if (!dir) return;
      setPreview(await flow().dispatchCommand({ type: "plugin.inspect", path: dir }));
    } catch (err) { setError("无法读取插件目录。" + (err as Error).message); }
  };
  const list = catalog?.plugins.filter(plugin => (filter === "全部" || (filter === "已启用" ? plugin.enabled : plugin.source === "local"))
    && [plugin.name, plugin.description, plugin.id, ...plugin.declared].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const local = preview?.manifest;
  const previous = catalog?.plugins.find(p => p.id === local?.id);
  const unchanged = previous && previous.fingerprint === preview?.fingerprint;
  const added = [...(local?.contributes.prompts ?? []).map(p => p.name), ...(local?.contributes.mcp?.tools ?? [])]
    .filter(name => !previous?.declared.includes(name));
  return <div className="plugins-page">
    <div className="plugin-topline">
      <label><button role="switch" className="pref-switch" disabled={busy || !catalog}
        aria-checked={!!catalog?.enabled} aria-label="插件总开关"
        onClick={() => void update({ type: "plugin.system", enabled: !catalog?.enabled })}><i/></button>
        {catalog?.enabled ? "插件已开启" : catalog ? "所有插件已暂停" : "正在读取插件"}</label>
      <button className="secondary" onClick={() => void inspect()} disabled={busy || !window.flowDesktop?.pickDirectory}>
        <FolderOpen size={15}/>从目录安装</button>
    </div>
    <div className="plugin-filters">
      <div>{filters.map(item => <button key={item} aria-pressed={filter === item} onClick={() => setFilter(item)}>
        {item}{item === "全部" && catalog && <small>{catalog.plugins.length}</small>}</button>)}</div>
      <label className="pref-search"><Search size={14}/><input type="search" value={query} placeholder="搜索插件或工具"
        aria-label="搜索插件或工具" onChange={e => search(e.target.value)}/></label>
    </div>
    {error && !preview && <p role="alert" className="plugin-error">{error}
      <button onClick={() => { setError(""); void load(); }}>刷新</button></p>}
    {filter === "插件源" && <PluginSources installed={catalog?.plugins ?? []} query={query} inspect={path => void inspect(path)} review={setReview}/>}
    {filter !== "插件源" && list?.map(plugin => <PluginCard key={plugin.fingerprint} plugin={plugin} global={!!catalog?.enabled} open={expanded === plugin.id}
      toggle={() => expand(expanded === plugin.id ? undefined : plugin.id)} busy={busy} update={update} review={setReview}
      inspect={path => void inspect(path)} openAgents={openAgents}/>)}
    {filter !== "插件源" && list && !list.length && <div className="pref-card plugin-empty">
      <Package size={26}/><strong>{query ? "没有匹配的插件" : filter === "本地" ? "尚未安装本地插件" : "还没有启用插件"}</strong>
      {filter === "本地" && !query ? <button className="secondary" onClick={() => void inspect()}><Plus size={14}/>选择包含 flow-plugin.json 的目录</button> :
        <button className="secondary" onClick={() => { search(""); setFilter("全部"); }}>查看全部</button>}
    </div>}
    <button className="plugin-agent-link" onClick={openAgents}><Bot size={15}/>管理智能体与聊天权限<ArrowRight size={14}/></button>
    {preview && local && <Modal title={previous ? "检查插件更新" : "检查插件"} width={560} close={() => setPreview(undefined)}>
      <div className="form-body plugin-consent">
        <div><strong>{local.name} · {previous && !unchanged && "v" + previous.version + " → "}v{local.version}</strong>
          <p>{local.description}</p><p>{preview.catalog ?? preview.path}</p></div>
        {previous && !unchanged && <div>
          <p>更新后需重新授权智能体和连接服务。已禁用的同名工具保持停用。</p>
          {!!added.length && <p>新增工具　{added.join("、")}</p>}
          {previous.endpoint !== local.contributes.mcp?.url && <p>服务地址已改变，原服务为 {previous.endpoint ?? "无"}。</p>}
        </div>}
        <p className="plugin-cost"><ShieldCheck size={16}/><span>{unchanged ? "清单未变化，当前已安装此版本。" : "只加载声明式清单。安装后默认不向智能体开放。"}
          {local.contributes.mcp && <>远程工具会将输入发送至 {local.contributes.mcp.url}，调用前需确认。</>}</span></p>
        <pre>{JSON.stringify(local.contributes, null, 2)}</pre>
        <small>清单指纹　{preview.fingerprint}</small>
        {error && <p role="alert">{error}</p>}
        <footer><button className="secondary" data-autofocus onClick={() => setPreview(undefined)}>取消</button>
          <button className="primary" disabled={busy || unchanged} onClick={() => void update({
            type: "plugin.install", path: preview.path, approve: preview.fingerprint,
          })}><Check size={15}/>{previous ? "确认更新" : "确认安装"}</button></footer>
      </div>
    </Modal>}
    {review && <Modal title={review.title} close={() => setReview(undefined)}>
      <div className="form-body"><p>{review.detail}</p>
        <footer><button className="secondary" data-autofocus onClick={() => setReview(undefined)}>取消</button>
          <button className="destructive" disabled={busy} onClick={() => void update(review.command)}>{review.action}</button></footer></div>
    </Modal>}
  </div>;
}
