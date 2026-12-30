import { useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { PermissionMenu, fullAccessWarning } from "./AgentPermissionMenu";
import { show } from "./actions";
import { agentPreferences } from "./desk";
import { agentPolicy, canLaunch, permissionLabels, type AgentCliHealth, type AgentPermission } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { type ChatConfig, effortNames, providerNames } from "./tabs";
import { Action, AgentIcon, Popup } from "./ui";
import { useNoticeEditor } from "./notifications";
import { useAgentModelProbe } from "./useAgentModels";

type Props = {
  config: ChatConfig;
  change: (config: Partial<ChatConfig>) => void;
  draft: boolean;
  busy: boolean;
};

export function PermissionPicker({ config, options, change, busy }: Omit<Props, "draft"> & { options: AgentPermission[] }) {
  return <PermissionMenu compact value={config.policy} label={"权限 · " + permissionLabels[config.policy]}
    busy={busy} options={options} onChange={policy => {
      if (!policy || policy === config.policy) return;
      if (policy === "full-access") show({
        type: "confirm", title: "允许此会话完全访问？", message: fullAccessWarning,
        accept: "启用完全访问", run: () => change({ policy }),
      });
      else change({ policy });
    }}/>;
}

function modelInfo(agent?: AgentCliHealth, selected?: string) {
  const id = selected || agent?.defaultModel;
  const model = agent?.models?.find(m => m.id === id);
  const defaultEffort = (id === agent?.defaultModel ? agent?.defaultEffort : undefined) ?? model?.defaultEffort;
  const supportsFast = agent?.providerId === "codex" && !!model?.supportsFast;
  return { levels: model?.efforts ?? [], defaultEffort, name: model?.label || id, supportsFast };
}

function CustomModel({ saved, submit }: { saved: string; submit: (id: string) => void }) {
  const [custom, setCustom] = useState(saved);
  useNoticeEditor(custom !== saved ? "指定模型" : undefined, false, () => setCustom(saved));
  return <form className="filter-input model-input" onSubmit={e => {
    e.preventDefault();
    if (custom.trim()) submit(custom.trim());
  }}>
    <input aria-label="指定模型" placeholder="输入模型 ID" value={custom} maxLength={128} onChange={e => setCustom(e.target.value)}/>
    <button type="submit" title="使用此模型" disabled={!custom.trim()} className="icon-btn"><Check/></button>
  </form>;
}

export function ModelPicker({ config, change, draft, busy }: Props) {
  const snap = useFlowStore(s => s.snapshot);
  const settings = agentPreferences(snap);
  const agents = snap.installedAgents.filter(a => canLaunch(a, "chat"));
  const agent = agents.find(a => a.providerId === config.providerId);
  const { connected, loading, failed, retry } = useAgentModelProbe(agent);
  const disabled = busy || !connected || !agent;
  const { levels, defaultEffort, name, supportsFast } = modelInfo(agent, config.model);
  const selectedEffort = config.effort && levels.includes(config.effort) ? config.effort : "";
  const effort = selectedEffort || (defaultEffort && levels.includes(defaultEffort) ? defaultEffort : "");
  const isFast = supportsFast && !!config.fast;
  const selectModel = (model: string, effort = "") => {
    const target = modelInfo(agent, model);
    change({ model, effort: target.levels.includes(effort) ? effort : "",
      ...(config.providerId === "codex" && !target.supportsFast ? { fast: false } : {}) });
  };
  return <Popup key={String(disabled)} label="模型和推理强度" above align="end" width={296} className="model-trigger" disabled={disabled}
    trigger={<>
      <AgentIcon id={config.providerId} size={12}/>
      <span className="truncate">{name || providerNames[config.providerId] + " 默认"}</span>
      {effort && <span className="effort">{effortNames[effort] || effort}</span>}
      {isFast && <span className="fast-pill" title="Codex Fast 极速模式已开启 (2x Speed)">⚡Speed</span>}
      <ChevronDown size={12}/>
    </>}>
    {close => <>
      {draft && <><div className="menu-title">智能体</div>
        <div className="provider-switch">
          {agents.map(a => <button key={a.providerId} title={a.displayName + (a.installed ? "" : " · 未安装")}
            disabled={!a.installed} aria-pressed={a.providerId === config.providerId}
            onClick={() => {
              const profile = settings.profiles[a.providerId];
              const target = modelInfo(a, profile?.model);
              change({
                providerId: a.providerId,
                model: profile?.model ?? "",
                effort: profile?.effort && target.levels.includes(profile.effort) ? profile.effort : "",
                fast: a.providerId === "codex" && a.defaultFast ? target.supportsFast : undefined,
                policy: config.botId ? config.policy : agentPolicy(settings, a.providerId, "chat"),
              });
            }}>
            <AgentIcon id={a.providerId}/>{a.providerId === "mock" ? "Mock" : providerNames[a.providerId]}
          </button>)}
        </div>
        <Action onClick={() => show({ type: "settings" })}>管理智能体</Action><hr/></>}
      <div className="menu-title">{agent?.displayName} · 模型</div>
      {loading && <div className="empty-note" role="status">正在读取模型和推理强度…</div>}
      {failed && <div className="empty-note" role="status">未能读取模型列表。<button type="button" className="underline" onClick={retry}>重试</button></div>}
      <div className="model-list">
        <Action checked={!config.model} onClick={() => selectModel("")}>使用 CLI 默认值</Action>
        {agent?.models?.map(m => <Action key={m.id} checked={m.id === config.model}
          keepOpen={config.providerId === "antigravity" && !!m.efforts.length}
          onClick={() => selectModel(m.id, m.defaultEffort)}>{m.label}</Action>)}
      </div>
      {config.providerId !== "mock" && <CustomModel key={config.providerId + ":" + (config.model ?? "")}
        saved={config.model ?? ""} submit={id => { selectModel(id); close(); }}/>}
      {(levels.length > 0 || config.effort) && <>
        <hr/><div className="menu-title">推理强度</div>
        <div className="effort-list">
          <button aria-pressed={!config.effort} data-close onClick={() => change({ effort: "" })}>默认</button>
          {levels.map(level => <button key={level} title={level} aria-pressed={level === selectedEffort} data-close
            onClick={() => change({ effort: level })}>{effortNames[level] ?? level}</button>)}
        </div>
      </>}
      {supportsFast && <>
        <hr/><div className="menu-title">极速服务层</div>
        <button
          type="button"
          role="switch"
          aria-checked={isFast}
          className="fast-toggle-row"
          onClick={() => change({ fast: !config.fast })}
        >
          <span className="fast-toggle-copy">
            <span className="fast-toggle-label">⚡ Fast 极速模式 (2x Speed)</span>
            <small className="fast-toggle-hint">2x 速度 · 增加用量</small>
          </span>
          <span className="fast-toggle-switch" data-on={isFast}>
            <span className="fast-toggle-knob"/>
          </span>
        </button>
      </>}
    </>}
  </Popup>;
}
