import { ChevronDown, Hand, LockKeyhole, Pencil, Settings2, ShieldAlert, ShieldCheck, Sparkles } from "lucide-react";
import { permissionLabels, type AgentPermission } from "@flow/shared";
import { Action, Popup } from "./ui";

export const fullAccessWarning = "智能体可以不经询问访问工作区以外的文件、联网或执行命令。仅在你信任该智能体和当前项目时启用。";
const descriptions: Record<AgentPermission, string> = {
  ask: "需要权限时请求批准。未提供交互审批的命令行会拒绝操作。",
  auto: "由智能体审核操作，必要时再询问你。",
  "accept-edits": "允许编辑文件，其他操作按智能体的规则审批。",
  "full-access": "允许无需询问即可执行操作，可能超出工作区。",
  own: "沿用智能体本身的配置，不追加权限参数。",
  plan_readonly: "只检查和规划，不允许修改工作区。",
  worktree_write: "允许原有 Flow 智能体修改工作区，其他智能体使用支持的审批方式。",
};
const icons = {
  ask: Hand, auto: Sparkles, "accept-edits": Pencil, "full-access": ShieldAlert,
  own: Settings2, plan_readonly: LockKeyhole, worktree_write: ShieldCheck,
};

export function PermissionName({ value, short }: { value: AgentPermission; short?: boolean }) {
  const Icon = icons[value];
  return <span className={value === "full-access" ? "permission-name unrestricted" : "permission-name"}>
    <Icon size={14}/><span className="truncate">{short && value === "own" ? "智能体自身设置" : permissionLabels[value]}</span>
  </span>;
}

export function PermissionMenu({ value, options, onChange, label, inherit, compact, busy }: {
  value?: AgentPermission; options: AgentPermission[]; onChange: (p?: AgentPermission) => void;
  label: string; inherit?: AgentPermission; compact?: boolean; busy?: boolean;
}) {
  const current = value ?? inherit!;
  const Icon = icons[current];
  return <Popup label={label} className={compact ? "icon-btn" : "pref-select permission-select"} width={292}
    disabled={busy} above={compact} align={inherit ? "end" : "start"} trigger={compact ?
      current === "worktree_write" ? <Settings2/> : <Icon className={current === "full-access" ? "unrestricted" : ""}/> :
      <>{inherit && !value && <span className="truncate">与所有智能体相同 ·</span>}
        <PermissionName value={current} short={!!inherit}/><ChevronDown size={12}/></>}>
    <div className="menu-title">{compact ? "权限" : label}</div>
    {inherit && <><Action checked={!value} onClick={() => onChange()}>与所有智能体相同</Action><hr/></>}
    {options.map(p => <Action key={p} checked={value === p} onClick={() => onChange(p)}>
      <span className="permission-item">
        {compact && p === "worktree_write" ? <span className="permission-name"><Pencil size={14}/>允许修改工作区</span>
          : <PermissionName value={p} short={!!inherit}/>}
        <small>{descriptions[p]}</small>
      </span>
    </Action>)}
  </Popup>;
}
