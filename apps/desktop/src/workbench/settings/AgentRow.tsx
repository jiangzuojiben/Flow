import { useState, type KeyboardEvent } from "react";
import {
  Check, ChevronDown, ChevronRight, Copy, Ellipsis, ExternalLink, FolderOpen, LoaderCircle,
  Play, Plus, RotateCcw, Star, Trash2, X,
} from "lucide-react";
import {
  AGENT_CATALOG, ANTIGRAVITY_EFFORTS, agentCommandPreview, agentPermissions, agentPolicy, agentSurface, canLaunch, permissionEnv, permissionLabels,
  type AgentChanges, type AgentCliHealth, type AgentMutation, type AgentSettings, type SessionSurfaceMode,
} from "@flow/shared";
import { Action, AgentIcon, IconButton, Popup } from "../ui";
import { PermissionMenu } from "../AgentPermissionMenu";
import { copyText, flow, newAgent, show } from "../actions";
import { useNoticeEditor, useNoticeTarget } from "../notifications";
import { useAgentModels } from "../useAgentModels";
import { effortNames } from "../tabs";

export type SaveAgent = (change: AgentMutation) => Promise<boolean>;

function TextSetting({ label, saved = "", placeholder, save, pick, list }: {
  label: string; saved?: string; placeholder: string; save: (value: string) => Promise<boolean>;
  pick?: boolean; list?: string;
}) {
  const [value, setValue] = useState(saved);
  const [busy, setBusy] = useState(false);
  const changed = value.trim() !== saved;
  useNoticeEditor(changed ? label : undefined, busy);
  const commit = async (text: string) => {
    if (busy || text.trim() === saved) return;
    setBusy(true);
    try { if (await save(text.trim())) setValue(text.trim()); }
    finally { setBusy(false); }
  };
  const key = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") e.currentTarget.blur();
    if (e.key === "Escape" && changed) {
      e.stopPropagation();
      e.preventDefault();
      setValue(saved);
    }
  };
  return <div className="agent-field">
    <span>{label}</span>
    <div className="agent-input" onBlur={e => {
      // Focusing a notice dialog is not a request to save the active field.
      if (!useNoticeTarget.getState().confirmation && !e.currentTarget.contains(e.relatedTarget)) void commit(value);
    }}>
      <input aria-label={label} list={list} spellCheck={false} value={value} placeholder={placeholder}
        disabled={busy} autoComplete="off" onKeyDown={key} onChange={e => setValue(e.target.value)}/>
      {busy ? <LoaderCircle className="animate-spin" size={13}/> : <>
        {changed && <IconButton label={"保存" + label} onClick={() => void commit(value)}><Check/></IconButton>}
        {(saved || changed) && <IconButton label={"重置" + label} onClick={() => {
          setValue(""); void commit("");
        }}><RotateCcw/></IconButton>}
        {pick && window.flowDesktop?.pickAgentExecutable && <IconButton label="选择可执行文件" onClick={async () => {
          const path = await window.flowDesktop?.pickAgentExecutable();
          if (path) { setValue(path); await commit(path); }
        }}><FolderOpen/></IconButton>}
      </>}
    </div>
  </div>;
}

function EnvironmentEditor({ names, save }: { names: string[]; save: (name: string, value: string | null) => Promise<boolean> }) {
  const [editing, setEditing] = useState<string>();
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const edited = editing !== undefined && (name !== editing || value !== "");
  useNoticeEditor(edited ? "环境变量" : undefined, busy);
  const edit = (key?: string) => { setName(key ?? ""); setValue(""); setEditing(key); };
  return <div className="agent-field">
    <div className="pref-line">
      <span>环境变量</span>
      <button className="subtle-action" onClick={() => edit("")} disabled={editing !== undefined}><Plus size={13}/>添加变量</button>
    </div>
    {names.map(key => <div className="agent-env-row" key={key}>
      <code>{key}</code><span>••••••••</span>
      <button disabled={busy} onClick={() => edit(key)}>替换</button>
      <IconButton label={"删除变量 " + key} onClick={async () => {
        if (await save(key, null) && editing === key) edit();
      }}><Trash2/></IconButton>
    </div>)}
    {editing !== undefined && <form className="agent-env-form" onSubmit={async e => {
      e.preventDefault();
      if (!name.trim() || busy) return;
      setBusy(true);
      try { if (await save(name.trim(), value)) edit(); } finally { setBusy(false); }
    }}>
      <input aria-label="变量名" disabled={!!editing} autoFocus={!editing} placeholder="变量名" maxLength={128}
        value={name} spellCheck={false} onChange={e => setName(e.target.value)}/>
      <input aria-label="变量值" type="password" autoComplete="new-password" autoFocus={!!editing}
        placeholder="变量值" value={value} onChange={e => setValue(e.target.value)}/>
      <button type="submit" className="secondary" disabled={!name.trim() || busy}>保存</button>
      <IconButton label="取消编辑变量" onClick={() => edit()}><X/></IconButton>
    </form>}
    <p>变量保存在本机 Flow 数据库中，仅传给这个智能体。保存后只能替换或删除。</p>
  </div>;
}

function ProgramPath({ agent, surface, path }: { agent: AgentCliHealth; surface: SessionSurfaceMode; path: string }) {
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState<string>();
  const check = async () => {
    setBusy(true);
    setVersion(undefined);
    try {
      const result = await flow().dispatchCommand({
        type: "agents.version", id: agent.providerId, surface, binaryPath: path,
      });
      setVersion(result.version);
    } catch { /* The transport displays the error. */ }
    finally { setBusy(false); }
  };
  return <div className="agent-program">
    <code className="detected-path" title={path}>{path}</code>
    {canLaunch(agent, surface) && <button className="subtle-action" onClick={check} disabled={busy}
      title={`运行 ${path} --version，不附带启动参数或自定义环境变量`} aria-live="polite">
      {busy ? <><LoaderCircle className="animate-spin" size={12}/>检查中…</> : version ? "v" + version : "检查版本"}
    </button>}
  </div>;
}

function AgentDetails({ agent, settings, save, mode }: {
  agent: AgentCliHealth; settings: AgentSettings; save: SaveAgent; mode: SessionSurfaceMode;
}) {
  const id = agent.providerId;
  const spec = AGENT_CATALOG[id];
  const profile = settings.profiles[id] ?? {};
  const inherited = agentPolicy({ ...settings, profiles: {} }, id, mode);
  const choices = agentPermissions(id, mode);
  const patch = (value: AgentChanges) => save({ kind: "profile", id, patch: value });
  const model = agent.models?.find(m => m.id === (profile.model || agent.defaultModel));
  const loading = useAgentModels(agent);
  const [customModel, setCustomModel] = useState(false);
  const levels = id === "antigravity" ? model?.efforts ?? ANTIGRAVITY_EFFORTS
    : model?.efforts.length ? model.efforts : id === "claude" ? ["low", "medium", "high", "xhigh", "max"]
    : id === "pi" ? ["off", "minimal", "low", "medium", "high"] : ["minimal", "low", "medium", "high", "xhigh"];
  const cliEffort = ["claude", "codex", "antigravity", "pi"].includes(id);
  const effective = agentPolicy(settings, id, mode);
  return <div className="agent-details" id={"details-" + id} role="group" aria-label={spec.label + " 设置"}>
    {(choices.length > 1 || !choices.includes(effective) || profile.permission) && <div className="pref-line">
      <span>权限</span>
      <PermissionMenu label={spec.label + " 权限"} options={choices} value={profile.permission}
        inherit={inherited} onChange={permission => void patch({ permission: permission ?? null })}/>
    </div>}
    {!choices.includes(effective) && <p className="pref-warning">
      当前打开方式不支持“{permissionLabels[effective]}”。请为这个智能体单独选择权限后再启动。
    </p>}
    {(profile.permission ?? settings.permission) !== effective &&
      <p>当前打开方式使用“{permissionLabels[effective]}”。所选权限在支持它的打开方式中生效。</p>}
    <TextSetting label="命令" key={"cmd-" + profile.command} placeholder={spec.command} saved={profile.command}
      pick save={command => patch({ command })}/>
    {spec.chatCommand && <p>此命令用于终端。聊天通过 {spec.chatCommand} {spec.acp} 连接 {spec.label}。</p>}
    {id === "pi" && <p>Pi 聊天不提供逐次审批。只读规划需 1.0.4 及以上版本，仅开放读取、搜索与列目录工具，并关闭 MCP。模型请使用 provider/model 格式。</p>}
    {agent.binaryPath && <ProgramPath key={agent.binaryPath} path={agent.binaryPath} surface="cli" agent={agent}/>}
    {agent.chatBinaryPath && <ProgramPath key={agent.chatBinaryPath} path={agent.chatBinaryPath} surface="chat" agent={agent}/>}
    {!agent.installed && <p>如果 {spec.label} 不在 PATH 中，请填写可执行文件的完整路径。</p>}
    {spec.chat && <div className="agent-default-model">
      {id === "antigravity" && !!agent.models?.length && !customModel && (!profile.model || model)
        ? <label className="agent-field">默认模型
          <select aria-label="默认模型" value={profile.model ?? ""} onChange={e => {
            if (e.target.value === "__custom__") setCustomModel(true);
            else void patch({ model: e.target.value || null, effort: null });
          }}>
            <option value="">使用智能体默认值</option>
            {agent.models.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
            <option value="__custom__">手动输入模型…</option>
          </select>
        </label>
        : <TextSetting label="默认模型" key={"model-" + profile.model} placeholder={loading ? "正在读取模型…" : agent.defaultModel || "使用智能体默认值"}
          list={"models-" + id} saved={profile.model} save={model => patch({ model, effort: null })}/>}
      <datalist id={"models-" + id}>{agent.models?.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}</datalist>
      {((cliEffort && !!levels.length) || !!model?.efforts.length || !!profile.effort) && <label className="agent-field">推理强度{!cliEffort && "（聊天）"}
        <select value={profile.effort ?? ""} onChange={e => void patch({ effort: e.target.value || null })}>
          <option value="">使用模型默认值</option>
          {[...new Set([...levels, ...(profile.effort ? [profile.effort] : [])])].map(level => <option key={level} value={level}>
            {id === "antigravity" && effortNames[level] ? effortNames[level] + " (" + level + ")" : level}
          </option>)}
        </select>
      </label>}
    </div>}
    <TextSetting label="启动参数" key={"args-" + profile.args} placeholder="可选，使用引号包裹含空格的参数"
      saved={profile.args} save={args => patch({ args })}/>
    <EnvironmentEditor names={profile.envNames ?? []} save={(name, value) => save({ kind: "environment", id, name, value })}/>
    {profile.surface && <button className="subtle-action" onClick={() => void patch({ surface: null })}>
      <RotateCcw size={12}/>跟随默认打开方式（{settings.surface === "chat" ? "聊天" : "终端"}）
    </button>}
  </div>;
}

export function AgentRow({ agent, settings, save, expanded, toggle, reset }: {
  agent: AgentCliHealth; settings: AgentSettings; save: SaveAgent; expanded: boolean;
  toggle: () => void; reset: () => void;
}) {
  const id = agent.providerId;
  const spec = AGENT_CATALOG[id];
  const profile = settings.profiles[id];
  const mode = agentSurface(settings, agent);
  const enabled = agent.enabled !== false;
  const command = agentCommandPreview(agent, settings);
  const policy = agentPolicy(settings, id, mode);
  const variables = [...new Set([...Object.keys(permissionEnv(id, policy)), ...profile?.envNames ?? []])];
  const launchable = canLaunch(agent);
  const docs = () => { if (spec.url) window.open(spec.url, "_blank", "noopener,noreferrer"); };
  return <article className="agent-row" data-agent={id} data-enabled={enabled}>
    <div className="agent-summary" onClick={e => {
      const el = e.target;
      if (el instanceof Element && e.currentTarget.contains(el) && !el.closest("button, code, .agent-modes")) toggle();
    }}>
      <div className="agent-info">
        <span className="agent-logo"><AgentIcon id={id} size={16}/></span>
        <span className="agent-meta">
          <span className="agent-name">
            <button className="agent-info-button" onClick={toggle} aria-expanded={expanded}
              aria-controls={"details-" + id}>{spec.label}</button>
            {profile?.permission && <button className="agent-exception" aria-label={spec.label + " 单独权限"}
              onClick={e => {
                const row = e.currentTarget.closest("article");
                if (!expanded) toggle();
                requestAnimationFrame(() => {
                  const menu = row?.querySelector<HTMLButtonElement>(".permission-select");
                  menu?.scrollIntoView({ block: "nearest" });
                  menu?.focus({ preventScroll: true });
                  menu?.click();
                });
              }}>{permissionLabels[profile.permission]}</button>}
          </span>
          <code title={command} onCopy={e => {
            e.preventDefault();
            e.clipboardData.setData("text/plain", command);
          }}>{profile?.command && !(spec.chatCommand && mode === "chat") && <del>{spec.command} </del>}
            <span>{command}</span>{variables.length > 0 && <small> {variables.join(" ")}</small>}</code>
        </span>
      </div>
      {agent.installed && <div className="agent-modes" role="group" aria-label={spec.label + " 打开方式"}>
        {(["chat", "cli"] as const).map(surface => {
          const available = surface === "chat" ? agent.supportsStructuredChat : agent.supportsInteractiveCli;
          const title = surface === "chat" ? "聊天" : "CLI";
          return <button aria-pressed={surface === mode} key={surface} disabled={!enabled || !available}
            title={!available ? "尚未安装或不支持此打开方式" : profile?.surface === surface ? "再次点击以跟随默认设置" : "用" + title + "打开"}
            onClick={() => void save({ kind: "profile", id, patch: { surface: profile?.surface === surface ? null : surface } })}>
            {title}
          </button>;
        })}
      </div>}
      {!agent.installed && <button className="install-agent" onClick={docs}>安装 <ExternalLink size={12}/></button>}
      {agent.installed && <button className="pref-switch" role="switch" aria-label={"启用 " + spec.label}
        aria-checked={enabled} onClick={() => void save({ kind: "profile", id, patch: { enabled: !enabled } })}><i/></button>}
      <Popup label={spec.label + " 操作"} align="end" trigger={<Ellipsis/>} width={220}>
        {launchable && <>
          <Action icon={<Play/>} onClick={() => { show(null); newAgent(id); }}>在当前工作区打开</Action>
          <Action icon={<Star/>} checked={settings.preferred === id}
            onClick={() => save({ kind: "defaults", patch: { preferred: id } })}>设为默认智能体</Action>
          <hr/>
        </>}
        <Action icon={<Copy/>} onClick={() => copyText(command)}>复制启动命令</Action>
        <Action icon={<ExternalLink/>} onClick={docs}>{agent.installed ? "文档" : "安装说明"}</Action>
        {profile?.surface && <Action icon={<RotateCcw/>} onClick={() => save({ kind: "profile", id, patch: { surface: null } })}>
          跟随默认打开方式</Action>}
        {profile && <Action icon={<RotateCcw/>} onClick={reset}>重置此智能体</Action>}
      </Popup>
      <IconButton label={(expanded ? "收起 " : "展开 ") + spec.label} aria-expanded={expanded}
        aria-controls={"details-" + id} onClick={toggle}>{expanded ? <ChevronDown/> : <ChevronRight/>}</IconButton>
    </div>
    {expanded && <AgentDetails agent={agent} settings={settings} save={save} mode={mode}/>}
  </article>;
}
