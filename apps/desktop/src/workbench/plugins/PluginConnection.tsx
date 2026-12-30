import { useState } from "react";
import { Bot, CheckCircle2, ExternalLink, KeyRound, LogIn, RefreshCw, ShieldCheck, Unplug, Wrench } from "lucide-react";
import { AGENT_CATALOG, canLaunch, chooseAgent, type MeshyRegion, type PluginInfo } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { desk, flow, show } from "../actions";
import { updatePrompt } from "../desk";
import { ToggleRow } from "../settings/AgentsPage";
import type { PluginUpdate, Review } from "./PluginsPage";

function KeyForm({ plugin, done }: { plugin: PluginInfo; done(): void }) {
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const href = plugin.region === "cn" ? "https://meshy.cn/developers/keys" : "https://www.meshy.ai/developers/keys";
  const save = async () => {
    if (!key.trim() || saving) return;
    setSaving(true);
    setError("");
    try {
      const response = await fetch(flow().serverUrl + "/api/plugins/key", {
        method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: plugin.id, fingerprint: plugin.fingerprint, endpoint: plugin.endpoint, key: key.trim() }),
      });
      const reply = await response.json();
      if (!reply.ok) throw new Error(reply.error);
      setKey("");
      done();
    } catch (err) { setError((err as Error).message); }
    finally { setSaving(false); }
  };
  return <form className="plugin-key" onSubmit={e => { e.preventDefault(); void save(); }}>
    <label>API Key
      {plugin.auth === "meshy" && <a href={href} target="_blank" rel="noreferrer">获取密钥<ExternalLink size={12}/></a>}
      <input type="password" autoComplete="off" autoFocus spellCheck={false} required maxLength={4096}
        placeholder="粘贴密钥，不含 Bearer 前缀" value={key} onChange={e => setKey(e.target.value)} aria-label="插件 API Key"/>
    </label>
    <p>仅发送至 {plugin.endpoint}。{plugin.storage === "windows" ? "由 Windows 加密保存。" : "仅保留到 Flow 服务退出。"}</p>
    {error && <p className="plugin-error" role="alert">{error}</p>}
    <div className="plugin-actions">
      <button className="primary" disabled={!key.trim() || saving}>{saving ? "连接中…" : "验证并连接"}</button>
      <button className="secondary" disabled={saving} type="button" onClick={done}>取消</button>
    </div>
  </form>;
}

export function PluginConnection({ plugin, active, busy, update, review, openAgents, tools }: {
  plugin: PluginInfo; active: boolean; busy: boolean; update: PluginUpdate;
  review(value: Review): void; openAgents(): void; tools(): void;
}) {
  const [keyForm, setKeyForm] = useState(false);
  const [checked, setChecked] = useState("");
  const snapshot = useFlowStore(s => s.snapshot);
  const wtId = useFlowStore(s => s.selectedWorktreeId);
  const { id, region, endpoint, credential, auth } = plugin;
  const isMeshy = auth === "meshy";
  const ready = active && plugin.tools.some(t => !plugin.blockedTools.includes(t.name));
  const refresh = async () => {
    setChecked("正在检查…");
    const ok = await update({ type: "plugin.refresh", id });
    setChecked(ok ? "连接正常" : "");
  };
  const agents = snapshot.installedAgents.filter(a => canLaunch(a, "chat") &&
    (["codex", "claude"].includes(a.providerId) || AGENT_CATALOG[a.providerId]?.acp));
  const agent = chooseAgent(agents, snapshot.agentSettings?.preferred ?? "auto", "chat");
  const tryAgent = () => {
    if (!agent) return openAgents();
    if (!wtId) return;
    const draft = desk().createDraft(snapshot, undefined, agent.providerId);
    const tool = plugin.tools.find(t => !plugin.blockedTools.includes(t.name));
    updatePrompt(draft.id, { text: isMeshy && plugin.tools.some(t => t.name === "get_balance" && !plugin.blockedTools.includes(t.name))
      ? "请用 Flow 的 Meshy 插件查询积分余额和下载额度。只查询，不生成或下载模型。"
      : "请查看 Flow 插件 " + id + " 的 " + tool?.name + " 工具，告诉我需要哪些参数，先不要调用。" });
    show(null);
    flow().setActiveNav("workspace");
    desk().open(wtId, draft);
  };
  const changeRegion = (value: MeshyRegion) => {
    const command = { type: "plugin.settings", id, region: value } as const;
    setKeyForm(false);
    if (credential) review({ title: "切换 Meshy 站点？", action: "切换站点", command,
      detail: "会断开当前站点，移除本地凭据并取消等待中的调用。已有的云端任务不受影响。" });
    else void update(command);
  };
  return <div className="plugin-connection">
    {isMeshy && <div className="plugin-capabilities">
      <span>文本与图片建模</span><span>贴图与拓扑</span><span>骨骼与动画</span><span>模型导出</span>
    </div>}
    {endpoint && <div className="pref-row">
      <div><h3>{isMeshy ? "服务站点" : "MCP 服务"}</h3><p className="plugin-endpoint">{endpoint}</p></div>
      {isMeshy && <select aria-label="Meshy 服务站点" disabled={busy || !!plugin.login} value={region}
        onChange={e => changeRegion(e.target.value as MeshyRegion)}>
        <option value="global">国际站 · meshy.ai</option><option value="cn">中国站 · meshy.cn</option>
      </select>}
    </div>}
    {plugin.error && <p role="alert" className="plugin-error">{plugin.error}</p>}
    {!active ? <p className="plugin-help">{plugin.enabled ? "插件已暂停，请先打开插件总开关。" :
      "启用后可" + (endpoint ? "连接服务、" : "") + "选择工具，并控制智能体的访问权限。"}</p> :
      plugin.login ? <div className="pref-row">
        <div><h3>正在等待浏览器授权</h3><p>请在 Meshy 核对账号并允许 Flow 连接。链接在 5 分钟内有效。</p></div>
        <button className="secondary" onClick={() => void update({ type: "plugin.cancelLogin", id })}>取消登录</button>
      </div> : endpoint && <div className="plugin-auth">
        {credential || auth === "none" && plugin.tools.some(t => t.risk === "external") ?
          <div className="plugin-actions">
            <strong className="plugin-connected"><CheckCircle2 size={15}/>
              {credential === "oauth" ? "账号已连接" : credential === "key" ? "密钥已连接" : "无需密钥"}</strong>
            {checked && <span role="status">{checked}</span>}
            <button className="secondary" disabled={busy} onClick={() => void refresh()}>
              <RefreshCw size={13}/>测试连接</button>
            {credential && <>
              <button className="secondary" disabled={busy} onClick={() => review({ title: "断开连接？",
                detail: "本机凭据和远程工具缓存将被清除。云端任务不会取消，已有文件将保留。", action: "断开连接",
                command: { type: "plugin.disconnect", id } })}><Unplug size={13}/>断开</button>
            </>}
          </div> :
          keyForm ? <KeyForm key={endpoint} plugin={plugin} done={() => setKeyForm(false)}/> :
            <div className="plugin-actions">
              {isMeshy && <button className="primary" disabled={busy} onClick={() => void update({ type: "plugin.login", id })}>
                <LogIn size={14}/>登录 Meshy</button>}
              {auth === "none" ? <button className="primary" disabled={busy} onClick={() => void update({ type: "plugin.refresh", id })}>
                连接并发现工具</button> :
                <button className="secondary" disabled={busy} onClick={() => setKeyForm(true)}><KeyRound size={14}/>使用 API Key</button>}
            </div>}
        {!keyForm && <p className="plugin-help"><ShieldCheck size={14}/>{isMeshy
          ? "查询余额免费。生成会使用积分，上传或下载会占用额度，执行前分别确认。"
          : "仅列出清单允许的工具。向第三方发送调用参数前，每次都需确认。"}</p>}
      </div>}
    {active && <ToggleRow title="允许智能体调用" value={plugin.allowAgents}
      description="在 Codex、Claude 和支持 MCP 的 ACP 聊天中提供工具。关闭后立即撤销，开启后下一轮可用。"
      onChange={allowAgents => void update({ type: "plugin.settings", id, allowAgents })}/>}
    {ready && <div className="plugin-actions plugin-try">
      <button className="secondary" onClick={tools}><Wrench size={14}/>打开工具台</button>
      {plugin.allowAgents && <button className="secondary" disabled={!!agent && !wtId} onClick={tryAgent}>
        <Bot size={15}/>{!agent ? "设置智能体" : wtId ? "在对话中试用" : "请先选择工作区"}</button>}
    </div>}
  </div>;
}
