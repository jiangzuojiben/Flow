import { AGENT_CATALOG, type AgentProviderId } from "./agentCatalog.ts";
import type { AgentCliHealth, AgentSessionRecord, PermissionPolicy, SessionMessageRecord, SessionSurfaceMode } from "./domain.js";

// Workflow and bot policies stay restricted to PermissionPolicy. Interactive
// sessions snapshot their own choice at creation, including after a restart.
export type AgentPermission = PermissionPolicy | "own" | "ask" | "accept-edits" | "auto" | "full-access";
export type DefaultAgent = AgentProviderId | "auto" | "blank";

export interface AgentDefaults {
  surface: SessionSurfaceMode;
  preferred: DefaultAgent;
  permission: AgentPermission;
  withoutAuto: "own" | "ask" | "full-access";
  isolatedAutoFullAccess: boolean;
  codexTerminalIsolation: boolean;
  codexSharedServerWarning: boolean;
  checkCliUpdates: boolean;
}

export interface AgentProfile {
  enabled?: boolean;
  surface?: SessionSurfaceMode;
  permission?: AgentPermission;
  command?: string;
  args?: string;
  model?: string;
  effort?: string;
  envNames?: string[];
}

export interface AgentSettings extends AgentDefaults {
  revision: number;
  profiles: Partial<Record<AgentProviderId, AgentProfile>>;
}

export interface AgentCliRelease {
  id: AgentProviderId;
  packageName: string;
  installed: string;
  latest?: string;
  status: "available" | "current" | "unavailable";
}

export type AgentChanges = { [K in Exclude<keyof AgentProfile, "envNames">]?: AgentProfile[K] | null };
export type AgentMutation =
  | { kind: "defaults"; patch: Partial<AgentDefaults> }
  | { kind: "follow"; field: "permission" | "surface"; revision: number }
  | { kind: "profile"; id: AgentProviderId; patch: AgentChanges }
  | { kind: "environment"; id: AgentProviderId; name: string; value: string | null }
  | { kind: "reset"; id: AgentProviderId };

export interface AgentQuestion {
  header: string;
  question: string;
  multiple: boolean;
  allowOther?: boolean;
  options: { label: string; description: string; preview?: string }[];
}

export interface AgentApproval {
  id: string;
  sessionId: string;
  title: string;
  detail?: string;
  questions?: AgentQuestion[];
  options: { optionId: string; name: string; kind: string }[];
}

export const DEFAULT_AGENTS: AgentSettings = {
  revision: 0, surface: "chat", preferred: "codex", permission: "worktree_write",
  withoutAuto: "ask", isolatedAutoFullAccess: false, codexTerminalIsolation: true, codexSharedServerWarning: true, checkCliUpdates: false, profiles: {},
};

export function supportsImages(id: AgentProviderId, agent?: AgentCliHealth) {
  if (agent?.providerId === id && agent.supportsImageInput !== undefined) return agent.supportsImageInput;
  // DSH defaults to text until its ACP server advertises image support.
  return id === "mock" || (id !== "dsh" && Boolean(AGENT_CATALOG[id].chat));
}

export const ANTIGRAVITY_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];

export function supportsEffort(id: AgentProviderId) {
  return id === "claude" || id === "codex" || id === "gemini" || id === "pi" || AGENT_CATALOG[id].chat === "acp";
}

export function supportsSessionFork(session: AgentSessionRecord) {
  if (session.surface !== "chat" || session.activeTerminalId || !AGENT_CATALOG[session.providerId]?.chat) return false;
  // A new thread must have a concrete policy. Never silently grant full access.
  if (session.providerId === "codex") return ["plan_readonly", "ask", "auto", "worktree_write"].includes(session.policy);
  return session.policy !== "full-access" && agentPermissions(session.providerId, "chat").includes(session.policy);
}

export function nativeForkAvailable(session: AgentSessionRecord) {
  return !!session.providerSessionId && ["mock", "codex", "claude", "antigravity"].includes(session.providerId);
}

export class HistoryForkRequired extends Error {
  constructor(message = "此智能体不支持在该回答处创建原生分叉。") { super(message); }
}

export function isRewindPoint(message: SessionMessageRecord) {
  return message.source === "chat" && message.role === "user" && message.status === "completed" && !message.steeredTo;
}

export function isForkReply(message: SessionMessageRecord) {
  return message.source === "chat" && message.role === "assistant" &&
    message.status === "completed" && !!message.content.trim();
}

/** Only Flow-generated values travel with a fork warning. Never echo CLI errors or thread IDs. */
export class ForkReviewRequired extends Error {
  readonly review: { requestId: string; startedAt: number; retryToken?: string; changed?: boolean };
  constructor(review: ForkReviewRequired["review"]) {
    const when = new Date(review.startedAt).toLocaleString("zh-CN");
    const reason = review.retryToken
      ? (review.changed ? "原回答、工作区或智能体设置已变更。" : "Flow 无法核验分叉结果。") +
        "Codex 可能已创建原生副本，其中可能包含所选回答之后的消息。再次创建可能产生重复副本。"
      : "Codex 已创建原生副本，Flow 尚未保存分叉。恢复时会重新核验该副本，不会再次创建。";
    super(reason + "请在 Codex 会话历史中找到 " + when + " 前后的记录，核对原问题和最后一轮回答。");
    this.review = review;
  }
}

// Native CLI resume syntax. Providers not listed must keep the old tab and
// open a separate terminal instead of silently starting with empty context.
export const resumeFlags: Readonly<Partial<Record<AgentProviderId, string>>> = {
  claude: "--resume", gemini: "--resume", antigravity: "--conversation", kimi: "--session",
  copilot: "--resume=", dsh: "--resume", opencode: "--session", opencode2: "--session",
  pi: "--session", omp: "--resume", grok: "--resume", devin: "--resume", droid: "--resume",
  codebuddy: "--resume", kiro: "--resume-id", "qwen-code": "--resume", "qoder-cn": "--resume",
  cursor: "--resume", "mimo-code": "--session", muse: "resume", hermes: "--resume", codex: "resume",
};

export const permissionLabels: Record<AgentPermission, string> = {
  ask: "请求批准", auto: "自动审批", "accept-edits": "接受编辑", "full-access": "完全访问",
  own: "各智能体自己的设置", plan_readonly: "只读规划", worktree_write: "工作区可写",
};

export function agentPermissions(id: AgentProviderId, surface: SessionSurfaceMode): AgentPermission[] {
  const spec = AGENT_CATALOG[id];
  if (id === "mock") return ["plan_readonly", "worktree_write"];
  if (id === "pi") return surface === "chat" ? ["plan_readonly", "full-access"] : ["own", "full-access"];
  if (id === "aug" && surface === "chat") return ["own"];
  const choices: AgentPermission[] = [];
  if (spec.chat === "native") {
    // Older Gemini terminals silently drop --approval-mode plan when the
    // experiment is off. Only the chat transport can check the active mode.
    if (id !== "gemini" || surface === "chat") choices.push("plan_readonly");
    choices.push("worktree_write");
  }
  if (spec.chat === "native" || (surface === "chat" && spec.chat === "acp") ||
      ["grok", "antigravity", "kimi", "copilot"].includes(id)) choices.push("ask");
  if (["claude", "antigravity", "gemini"].includes(id) ||
      (surface === "chat" && ["hermes", "qwen-code", "devin", "codebuddy"].includes(id))) choices.push("accept-edits");
  if (["claude", "codex", "antigravity"].includes(id) ||
      (surface === "cli" && id === "cursor") ||
      (surface === "chat" && ["kimi", "copilot", "goose", "droid", "qwen-code", "devin", "codebuddy"].includes(id))) choices.push("auto");
  if (spec.full || id === "goose" || id === "dsh" || (spec.chat === "acp" && surface === "chat"))
    choices.push("full-access");
  choices.push("own");
  return choices;
}

export function agentPolicy(settings: AgentSettings, id: AgentProviderId, surface: SessionSurfaceMode): AgentPermission {
  const wanted = settings.profiles[id]?.permission ?? settings.permission;
  const choices = agentPermissions(id, surface);
  // Never downgrade a read-only request to a provider's own (possibly writable)
  // defaults. Callers can explain that this provider needs a different mode.
  if (wanted === "plan_readonly" || choices.includes(wanted)) return wanted;
  if (id === "mock") return wanted === "worktree_write" ? wanted : "plan_readonly";
  if (id === "pi") return surface === "chat" ? "plan_readonly" : "own";
  if (wanted === "auto" && choices.includes(settings.withoutAuto)) return settings.withoutAuto;
  return choices.includes("ask") ? "ask" : "own";
}

export function agentSurface(settings: AgentSettings, agent: AgentCliHealth): SessionSurfaceMode {
  if (!agent.supportsStructuredChat) return "cli";
  if (!agent.supportsInteractiveCli) return "chat";
  return settings.profiles[agent.providerId]?.surface ?? settings.surface;
}

export function canLaunch(agent: AgentCliHealth, surface?: SessionSurfaceMode): boolean {
  return agent.installed && agent.enabled !== false &&
    (!surface || (surface === "chat" ? agent.supportsStructuredChat : agent.supportsInteractiveCli));
}

export function chooseAgent(agents: AgentCliHealth[], preferred: DefaultAgent, surface?: SessionSurfaceMode) {
  const available = agents.filter(a => canLaunch(a, surface));
  return available.find(a => a.providerId === preferred) ?? available[0];
}

// Tokenize a command without expanding shell code, paths, escapes like \t,
// environment variables or globs. In particular, preserve Windows separators.
export function splitAgentArgs(input: string): string[] {
  if (/[\0\r\n]/.test(input)) throw new Error("命令及参数必须是单行文本");
  const args: string[] = [];
  let token = "", quote = "", started = false;
  for (let i = 0; i < input.length; ++i) {
    const c = input[i];
    if (!quote && /\s/.test(c)) {
      if (started) args.push(token);
      token = "";
      started = false;
      continue;
    }
    started = true;
    if (quote && c === quote) quote = "";
    else if (!quote && (c === '"' || c === "'")) quote = c;
    else if (c === "\\" && input[i + 1] === '"' && quote !== "'") token += input[++i];
    else token += c;
  }
  if (quote) throw new Error("请补全参数中的引号");
  if (started) args.push(token);
  return args;
}

export function permissionArgs(id: AgentProviderId, policy: AgentPermission, surface: SessionSurfaceMode): string[] {
  const spec = AGENT_CATALOG[id];
  if (policy === "own" || id === "mock") return [];
  if (id === "pi") return policy === "plan_readonly" ? ["--tools", "read,grep,find,ls", "--no-mcp"] : [];
  if (spec.chat === "acp" && surface === "chat") {
    return id === "antigravity" && policy === "full-access" ? ["--dangerously-skip-permissions"] : [];
  }
  if (policy === "full-access") return splitAgentArgs(spec.full ?? "");
  const plan = policy === "plan_readonly";
  switch (id) {
    case "claude":
      return ["--permission-mode", plan ? "plan" : policy === "ask" ? "default" : policy === "auto" ? "auto" : "acceptEdits"];
    case "codex":
      if (policy === "auto") return ["--approve-for-me"];
      if (policy === "ask") return surface === "cli"
        ? ["-a", "on-request", "-s", "read-only", "-c", "approvals_reviewer=user"]
        : ["-s", "read-only", "-c", "approval_policy=on-request", "-c", "approvals_reviewer=user"];
      if (plan && surface === "cli") return ["-s", "read-only", "-a", "never"];
      return ["-s", plan ? "read-only" : "workspace-write"];
    case "gemini": return ["--approval-mode", plan ? "plan" : policy === "ask" ? "default" : "auto_edit"];
    case "grok": return ["--permission-mode", "default"];
    case "antigravity": return policy === "ask" ? [] : ["--mode", policy];
    case "cursor": return ["--auto-review"];
    default: return [];
  }
}

export function permissionEnv(id: AgentProviderId, policy: AgentPermission): Record<string, string> {
  if (policy === "full-access") {
    if (id === "goose") return { GOOSE_MODE: "auto" };
    if (id === "dsh") return { DSH_PERMISSION_MODE: "danger-full-access" };
  }
  return {};
}

export function agentCommand(id: AgentProviderId, surface: SessionSurfaceMode, profile?: AgentProfile) {
  const spec = AGENT_CATALOG[id];
  if (surface === "chat" && spec.chatCommand) return spec.chatCommand;
  return profile?.command || spec.command;
}

export function modelArgs(id: AgentProviderId, model?: string, effort?: string): string[] {
  const args: string[] = [];
  if (model) args.push(id === "codex" || id === "gemini" ? "-m" : "--model", model);
  if (id === "codex" && effort) args.push("-c", `model_reasoning_effort=${effort}`);
  if ((id === "claude" || id === "antigravity") && effort) args.push("--effort", effort);
  if (id === "pi" && effort) args.push("--thinking", effort);
  return args;
}

// As in Orca, show the human-facing command. ACP's transport subcommand is
// only shown for agents that use separate commands for chats.
export function agentCommandPreview(agent: AgentCliHealth, settings: AgentSettings, surface = agentSurface(settings, agent)) {
  const id = agent.providerId;
  const profile = settings.profiles[id];
  const policy = agentPolicy(settings, id, surface);
  const separate = !!AGENT_CATALOG[id].chatCommand && surface === "chat";
  const cmd = agentCommand(id, surface, profile);
  const display = profile?.command && !separate && /\s/.test(cmd) && !/^["']/.test(cmd) ? `"${cmd}"` : cmd;
  return [
    display, separate && AGENT_CATALOG[id].acp, profile?.args,
    ...modelArgs(id, profile?.model, profile?.effort).map(a => /\s/.test(a) ? JSON.stringify(a) : a),
    ...(separate || !agentPermissions(id, "cli").includes(policy) ? [] : permissionArgs(id, policy, "cli")),
  ].filter(Boolean).join(" ");
}
