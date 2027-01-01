import { useEffect, useState } from "react";
import { AlertTriangle, Check, CheckCircle2, ClipboardPaste, Copy, Users } from "lucide-react";
import {
  EXPECTED_HUB_SCHEMA_VERSION,
  formatHubVersionLabel,
  HUB_VERSION_AFFECTED_FIELDS,
  resolveTeamHubVersionWarning,
  type TeamHubStatus,
  type TeamMemberRecord,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { flow, show } from "../../workbench/actions";
import { Avatar, IconButton, mascotCount, Modal } from "../../workbench/ui";

const HUB_UPDATE_COMMAND = "pwsh -ExecutionPolicy Bypass -File .\\update-hub.ps1";

export function isAssignedTo(value: string | undefined, self?: TeamMemberRecord) {
  return !!value && !!self && [self.name, self.handle, "@" + self.handle, self.id].includes(value);
}

export function AssigneeField({ value = "", onChange, required = true }: {
  value?: string; onChange: (value: string) => void; required?: boolean;
}) {
  const members = useFlowStore(s => s.snapshot.teamHub.members);
  const [manual, setManual] = useState(false);
  const other = value && !members.some(m => isAssignedTo(value, m));
  if (!members.length || manual || other) return <div className="ticket-row ticket-assignee">
    <input aria-label="负责人" required={required} placeholder={required ? "填写负责人" : "负责人（默认本人）"}
      value={value} onChange={e => onChange(e.target.value)}/>
    {!!members.length && <IconButton label="选择团队成员" onClick={() => { setManual(false); onChange(""); }}>
      <Users size={14}/>
    </IconButton>}
  </div>;
  return <select aria-label="负责人" required={required} value={value} onChange={e => {
    if (e.target.value === "__manual__") { setManual(true); onChange(""); }
    else onChange(e.target.value);
  }}>
    <option value="">选择负责人</option>
    {members.map(m => {
      const duplicate = members.some(n => n.id !== m.id && n.name === m.name);
      const label = duplicate ? m.name + " · @" + m.handle : m.name;
      return <option key={m.id} value={duplicate ? "@" + m.handle : isAssignedTo(value, m) ? value : m.name}>
        {m.online ? "● " : "○ "}{label}
      </option>;
    })}
    <option value="__manual__">手动填写…</option>
  </select>;
}

function Dot({ online }: { online?: boolean }) {
  return <span className="hub-dot" data-online={!!online} aria-label={online ? "在线" : "离线"}/>;
}

export function HubVersionBanner({ hub, variant = "topbar" }: {
  hub: TeamHubStatus;
  variant?: "topbar" | "dialog";
}) {
  const warning = resolveTeamHubVersionWarning(hub);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  if (!warning) return null;

  const expectedSchema = hub.expectedSchemaVersion ?? EXPECTED_HUB_SCHEMA_VERSION;
  const isLegacyUnversioned = hub.hubSchemaVersion === undefined;
  const remoteVersionLabel = formatHubVersionLabel(hub.hubVersion);
  const remoteSchemaLabel = isLegacyUnversioned ? "未返回协议版本" : `schema v${hub.hubSchemaVersion}`;
  const headline = isLegacyUnversioned
    ? "远端 Team Hub 为旧版（未返回协议版本）"
    : "远端 Team Hub 版本落后，需尽快升级";

  if (variant === "dialog") {
    return (
      <div className="hub-version-banner is-dialog" role="alert" data-hub-version-warning="dialog">
        <div className="hub-version-banner-head">
          <AlertTriangle className="hub-version-banner-icon" size={16} aria-hidden="true"/>
          <strong>{headline}</strong>
        </div>
        <dl className="hub-version-meta">
          <div>
            <dt>当前远端</dt>
            <dd>{remoteVersionLabel}（{remoteSchemaLabel} · 客户端要求 schema v{expectedSchema}）</dd>
          </div>
          <div>
            <dt>受影响字段</dt>
            <dd>{HUB_VERSION_AFFECTED_FIELDS}等新字段可能被旧版 Hub 静默丢弃</dd>
          </div>
          <div>
            <dt>升级引导</dt>
            <dd>
              在部署 Hub 的主机运行自动更新脚本，或替换最新 GitHub Release 中的{" "}
              <code>flow-hub-standalone.mjs</code> 并重启；升级完成后本告警会自动消失。
            </dd>
          </div>
        </dl>
        <div className="hub-upgrade-cmd">
          <code>{HUB_UPDATE_COMMAND}</code>
          <button
            type="button"
            className="secondary hub-copy-cmd-btn"
            onClick={() => void navigator.clipboard?.writeText(HUB_UPDATE_COMMAND)
              .then(() => setCopied(true))
              .catch(() => {})}
          >
            {copied ? <><Check size={12}/>已复制</> : <><Copy size={12}/>复制命令</>}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="hub-version-banner is-topbar" role="alert" data-hub-version-warning="topbar">
      <AlertTriangle className="hub-version-banner-icon" size={16} aria-hidden="true"/>
      <div className="hub-version-banner-body">
        <div className="hub-version-banner-head">
          <strong>{headline}</strong>
          <span className="hub-version-chip is-warn">远端：{remoteVersionLabel} · {remoteSchemaLabel}</span>
          <span className="hub-version-chip">要求：schema v{expectedSchema}</span>
        </div>
        <p className="hub-version-banner-desc">
          继续写入可能静默丢弃{HUB_VERSION_AFFECTED_FIELDS}等新字段。请在 Hub 主机运行{" "}
          <code>update-hub.ps1</code> 或更新 <code>flow-hub-standalone.mjs</code> 并重启。
        </p>
      </div>
      <button
        type="button"
        className="hub-version-banner-action"
        onClick={() => show({ type: "teamHub" })}
      >
        查看升级指引
      </button>
    </div>
  );
}

export function HubBadge({ hub }: { hub: TeamHubStatus }) {
  const warning = resolveTeamHubVersionWarning(hub);
  const versionDetail = hub.hubSchemaVersion !== undefined
    ? `${formatHubVersionLabel(hub.hubVersion)} · schema v${hub.hubSchemaVersion}`
    : undefined;
  const title = warning
    ?? hub.lastError
    ?? (hub.serverUrl && versionDetail ? `${hub.serverUrl} · ${versionDetail}` : hub.serverUrl);
  return <button
    className={`hub-badge ticket-row${warning ? " is-warning" : ""}`}
    data-warning={warning ? "true" : undefined}
    title={title}
    onClick={() => show({ type: "teamHub" })}
  >
    {warning ? (
      <>
        <AlertTriangle size={13} aria-hidden="true"/>
        Hub 版本落后 · 需升级
      </>
    ) : (
      <>
        <Dot online={hub.connected}/>
        {hub.connected ? `已连 Hub · 在线 ${hub.members.filter(m => m.online).length} 人`
          : hub.paired ? "Hub 离线 · 重连中" : "本地 Git 模式 · 点击配对服务器"}
      </>
    )}
  </button>;
}

export function TeamHubDialog() {
  const hub = useFlowStore(s => s.snapshot.teamHub);
  const warning = resolveTeamHubVersionWarning(hub);
  const [pairInput, setInput] = useState("");
  const [serverUrl, setServer] = useState("");
  const [code, setCode] = useState("");
  const [memberName, setName] = useState(hub.self?.name ?? "");
  const [avatarIndex, setAvatar] = useState(hub.self?.avatarIndex ?? 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const parse = (text: string) => {
    setInput(text);
    setError("");
    try {
      const link = new URL(text.trim());
      if (!["flow:", "orca:"].includes(link.protocol) || link.hostname !== "pair") throw new Error();
      setServer(link.searchParams.get("server") ?? "");
      setCode(link.searchParams.get("code") ?? "");
    } catch {
      setServer("");
      setCode("");
      if (text) setError("请粘贴完整配对链接，或直接填写地址和配对码");
    }
  };
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (hub.paired) {
        const result = await flow().dispatchCommand({ type: "team.hub.disconnect" });
        setName(result.hub.self?.name ?? "");
      } else {
        await flow().dispatchCommand({ type: "team.hub.pair", pairInput, serverUrl, code, memberName, avatarIndex });
        setCode("");
        setInput("");
      }
    } catch (err) {
      setError((err as Error).message);
      flow().clearError();
    } finally { setBusy(false); }
  };
  return <Modal title="团队服务器与成员" width={540} close={() => { if (!busy) show(null); }}>
    <form className="form-body hub-form" onSubmit={e => { e.preventDefault(); void submit(); }}>
      {hub.paired ? <>
        <div className="ticket-row">
          <Dot online={hub.connected}/><strong>{hub.hubName}</strong>
          {warning ? (
            <span className="hub-version-chip is-warn">
              {hub.hubSchemaVersion === undefined ? "旧版 Hub" : `schema v${hub.hubSchemaVersion}`}
            </span>
          ) : hub.connected && hub.hubSchemaVersion !== undefined ? (
            <span className="hub-version-chip is-ok">
              {formatHubVersionLabel(hub.hubVersion)} · schema v{hub.hubSchemaVersion}
            </span>
          ) : null}
          <span className="spacer"/>{hub.connected ? "已连接" : "正在重连"}
        </div>
        <code className="confirm-copy">{hub.serverUrl}</code>
        <HubVersionBanner hub={hub} variant="dialog"/>
        {hub.connected && !warning && hub.hubSchemaVersion !== undefined && (
          <div className="hub-sync-ok" role="status">
            <CheckCircle2 size={15} aria-hidden="true"/>
            <span>
              协议版本匹配（{formatHubVersionLabel(hub.hubVersion)} · schema v{hub.hubSchemaVersion}），所有单子新字段均正常同步。
            </span>
          </div>
        )}
        {hub.lastError && <span className="error-text">{hub.lastError}</span>}
        <div className="ticket-row hub-self">
          <Avatar index={hub.self?.avatarIndex}/><strong>{hub.self?.name}</strong>
          <span className="modal-sub">@{hub.self?.handle}</span><span className="spacer"/>当前身份
        </div>
        <div className="ticket-stack">
          <h3>团队成员 · {hub.members.filter(m => m.online).length}/{hub.members.length} 在线</h3>
          {hub.members.map(m => <div key={m.id} className="ticket-row">
            <Avatar index={m.avatarIndex} size={24}/>{m.name}
            <span className="modal-sub">@{m.handle}</span>
            <span className="spacer"/><Dot online={m.online}/>{m.online ? "在线" : "离线"}
          </div>)}
        </div>
        <p className="modal-sub">断开后将恢复本地 Git 单池，团队服务器上的单子仍会保留。</p>
      </> : <>
        <label>配对链接
          <div className="ticket-row">
            <input data-autofocus value={pairInput} placeholder="flow://pair?server=…&code=…"
              onChange={e => parse(e.target.value)}/>
            <button className="secondary" type="button" onClick={() => void navigator.clipboard.readText()
              .then(parse).catch(() => setError("请在输入框内直接粘贴配对链接"))}><ClipboardPaste size={14}/>粘贴</button>
          </div>
        </label>
        <div className="form-pair">
          <label>服务器地址<input required type="url" value={serverUrl} placeholder="http://主机名:4318"
            onChange={e => { setServer(e.target.value); setInput(""); setError(""); }}/></label>
          <label>配对码<input required value={code} autoComplete="off"
            onChange={e => { setCode(e.target.value); setInput(""); setError(""); }}/></label>
        </div>
        <label>成员昵称<input value={memberName} maxLength={80} placeholder="默认使用 Git 或系统用户名"
          onChange={e => setName(e.target.value)}/></label>
        <div className="ticket-stack">选择头像
          <div className="avatar-picker">{Array.from({ length: mascotCount }, (_, i) =>
            <button key={i} type="button" aria-label={`头像 ${i + 1}`} aria-pressed={avatarIndex === i} onClick={() => setAvatar(i)}>
              <Avatar index={i}/>{avatarIndex === i && <Check size={13}/>}
            </button>)}</div>
        </div>
        <p className="modal-sub">加入后正式单使用团队服务器。本机 Demo 单始终只保存在本地。</p>
      </>}
      {error && <span className="error-text" role="alert">{error}</span>}
      <footer>
        <button type="button" disabled={busy} className="secondary" onClick={() => show({ type: "settings" })}>打开偏好设置</button>
        <span className="spacer"/>
        <button disabled={busy} className={hub.paired ? "destructive" : "primary"}>
          {busy ? "处理中…" : hub.paired ? "断开连接" : "配对并加入团队"}
        </button>
      </footer>
    </form>
  </Modal>;
}
