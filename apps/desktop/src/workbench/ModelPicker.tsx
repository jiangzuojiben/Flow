import { useEffect, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { PermissionMenu, fullAccessWarning } from "./AgentPermissionMenu";
import { show } from "./actions";
import { agentPreferences } from "./desk";
import { ANTIGRAVITY_EFFORTS, agentPermissions, agentPolicy, canLaunch, permissionLabels, type AgentCliHealth } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { type ChatConfig, effortNames, providerNames } from "./tabs";
import { Action, AgentIcon, Popup } from "./ui";
import { useNoticeEditor } from "./notifications";
import { useAgentModels } from "./useAgentModels";

type Props = {
  config: ChatConfig;
  change: (config: Partial<ChatConfig>) => void;
  draft: boolean;
  busy: boolean;
};

export function PermissionPicker({ config, change, busy }: Omit<Props, "draft">) {
  return <PermissionMenu compact value={config.policy} label={"权限 · " + permissionLabels[config.policy]}
    busy={busy} options={agentPermissions(config.providerId, "chat")} onChange={policy => {
      if (!policy || policy === config.policy) return;
      if (policy === "full-access") show({
        type: "confirm", title: "允许此会话完全访问？", message: fullAccessWarning,
        accept: "启用完全访问", run: () => change({ policy }),
      });
      else change({ policy });
    }}/>;
}

function modelInfo(config: ChatConfig, agent?: AgentCliHealth) {
  const id = config.model || agent?.defaultModel;
  const model = agent?.models?.find(m => m.id === id);
  const effort = config.effort || model?.defaultEffort || (id === agent?.defaultModel ? agent?.defaultEffort : undefined);
  return { model, effort, name: model?.label || id || providerNames[config.providerId] + " 默认" };
}

export function ModelPicker({ config, change, draft, busy }: Props) {
  const snap = useFlowStore(s => s.snapshot);
  const settings = agentPreferences(snap);
  const agents = snap.installedAgents.filter(a => canLaunch(a, "chat"));
  const agent = agents.find(a => a.providerId === config.providerId);
  const loading = useAgentModels(agent);
  const { model, effort, name } = modelInfo(config, agent);
  const levels = model?.efforts ?? (config.providerId === "antigravity" && config.model ? ANTIGRAVITY_EFFORTS : []);
  const isFast = config.providerId === "codex" && Boolean(config.fast);
  const showFast = config.providerId === "codex" && (
    Boolean(model?.supportsFast) ||
    (!config.model && Boolean(agent?.models?.some(m => m.supportsFast))) ||
    (!model && Boolean(config.model)) ||
    Boolean(config.fast)
  );
  const [custom, setCustom] = useState(config.model ?? "");
  useNoticeEditor(custom !== (config.model ?? "") ? "指定模型" : undefined, busy, () => setCustom(config.model ?? ""));
  useEffect(() => { setCustom(config.model ?? ""); }, [config.providerId, config.model]);
  return <Popup label="模型和推理强度" above align="end" width={296} className="model-trigger" disabled={busy}
    trigger={<>
      <AgentIcon id={config.providerId} size={12}/>
      <span className="truncate">{name}</span>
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
              change({
                providerId: a.providerId,
                model: profile?.model ?? "",
                effort: profile?.effort ?? "",
                fast: a.providerId === "codex" && a.defaultFast ? true : undefined,
                policy: agentPolicy(settings, a.providerId, "chat"),
              });
              setCustom(profile?.model ?? "");
            }}>
            <AgentIcon id={a.providerId}/>{a.providerId === "mock" ? "Mock" : providerNames[a.providerId]}
          </button>)}
        </div>
        <Action onClick={() => show({ type: "settings" })}>管理智能体</Action><hr/></>}
      <div className="menu-title">{agent?.displayName} · 模型</div>
      {loading && <div className="empty-note" role="status">正在读取模型和推理强度…</div>}
      <div className="model-list">
        <Action checked={!config.model} onClick={() => change({ model: "", effort: "" })}>使用 CLI 默认值</Action>
        {agent?.models?.map(m => <Action key={m.id} checked={m.id === config.model}
          keepOpen={config.providerId === "antigravity" && !!m.efforts.length}
          onClick={() => change({ model: m.id, effort: m.defaultEffort ?? "" })}>{m.label}</Action>)}
      </div>
      {config.providerId !== "mock" && <form className="filter-input model-input" onSubmit={e => {
        e.preventDefault();
        if (!custom.trim()) return;
        change({ model: custom.trim(), effort: "" });
        close();
      }}>
        <input aria-label="指定模型" placeholder="输入模型 ID" value={custom} maxLength={128} onChange={e => setCustom(e.target.value)}/>
        <button type="submit" title="使用此模型" disabled={!custom.trim()} className="icon-btn"><Check/></button>
      </form>}
      {levels.length > 0 && <>
        <hr/><div className="menu-title">推理强度</div>
        <div className="effort-list">
          {levels.map(level => <button key={level} title={level} aria-pressed={level === effort} data-close
            onClick={() => change({ effort: level })}>{effortNames[level] ?? level}</button>)}
        </div>
      </>}
      {showFast && <>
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
