import { useState } from "react";
import { Check, ChevronDown, LockKeyhole, Pencil, Settings2 } from "lucide-react";
import type { AgentCliHealth } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { type ChatConfig, effortNames, providerNames } from "./tabs";
import { Action, AgentIcon, Popup } from "./ui";

type Props = {
  config: ChatConfig;
  change: (config: Partial<ChatConfig>) => void;
  draft: boolean;
  busy: boolean;
};

export function PermissionPicker({ config, change, busy }: Omit<Props, "draft">) {
  const read = config.policy === "plan_readonly";
  return <Popup label={"权限 · " + (read ? "只读规划" : "工作区可写")} above width={245}
    disabled={busy} trigger={read ? <LockKeyhole/> : <Settings2/>}>
    <div className="menu-title">权限</div>
    <Action icon={<LockKeyhole/>} checked={read} onClick={() => change({ policy: "plan_readonly" })}>只读规划</Action>
    <Action icon={<Pencil/>} checked={!read} onClick={() => change({ policy: "worktree_write" })}>允许修改工作区</Action>
    <p className="menu-note">下一轮开始时传给本地智能体。普通终端不受此设置限制。</p>
  </Popup>;
}

function modelInfo(config: ChatConfig, agent?: AgentCliHealth) {
  const id = config.model || agent?.defaultModel;
  const model = agent?.models?.find(m => m.id === id);
  const effort = config.effort || agent?.defaultEffort || model?.defaultEffort;
  return { model, effort, name: model?.label || id || providerNames[config.providerId] + " 默认" };
}

export function ModelPicker({ config, change, draft, busy }: Props) {
  const agents = useFlowStore(s => s.snapshot.installedAgents);
  const agent = agents.find(a => a.providerId === config.providerId);
  const { model, effort, name } = modelInfo(config, agent);
  const [custom, setCustom] = useState(config.model ?? "");
  return <Popup label="模型和推理强度" above align="end" width={296} className="model-trigger" disabled={busy}
    trigger={<>
      <AgentIcon id={config.providerId} size={12}/>
      <span className="truncate">{name}</span>
      {effort && <span className="effort">{effortNames[effort] || effort}</span>}<ChevronDown size={12}/>
    </>}>
    {close => <>
      {draft && <><div className="menu-title">智能体</div>
        <div className="provider-switch">
          {agents.map(a => <button key={a.providerId} title={a.displayName + (a.installed ? "" : " · 未安装")}
            disabled={!a.installed} aria-pressed={a.providerId === config.providerId}
            onClick={() => { change({ providerId: a.providerId, model: "", effort: "" }); setCustom(""); }}>
            <AgentIcon id={a.providerId}/>{a.providerId === "mock" ? "Mock" : providerNames[a.providerId]}
          </button>)}
        </div><hr/></>}
      <div className="menu-title">{agent?.displayName} · 模型</div>
      <div className="model-list">
        <Action checked={!config.model} onClick={() => change({ model: "", effort: "" })}>使用 CLI 默认值</Action>
        {agent?.models?.map(m => <Action key={m.id} checked={m.id === config.model}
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
      {model && model.efforts.length > 0 && <>
        <hr/><div className="menu-title">推理强度</div>
        <div className="effort-list">
          {model.efforts.map(level => <button key={level} aria-pressed={level === effort} data-close
            onClick={() => change({ effort: level })}>{effortNames[level] ?? level}</button>)}
        </div>
      </>}
    </>}
  </Popup>;
}
