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

export interface AgentAttachmentCapabilities {
  inlineImages: boolean;
  maxImages: number;
  maxSingleImageBytes: number;
  maxTotalImageBytes: number;
  pathReferences: boolean;
  autoCompressImages: boolean;
}

const MB = 1024 * 1024;

export function supportsImages(id: AgentProviderId, agent?: AgentCliHealth) {
  if (agent?.providerId === id && agent.supportsImageInput !== undefined) return agent.supportsImageInput;
  // DSH defaults to text until its ACP server advertises image support.
  return id === "mock" || (id !== "dsh" && Boolean(AGENT_CATALOG[id].chat));
}

export function agentAttachmentCapabilities(
  id: AgentProviderId,
  agent?: AgentCliHealth,
): AgentAttachmentCapabilities {
  if (!supportsImages(id, agent)) {
    return {
      inlineImages: false,
      maxImages: 0,
      maxSingleImageBytes: 0,
      maxTotalImageBytes: 0,
      pathReferences: true,
      autoCompressImages: false,
    };
  }
  if (id === "antigravity" || id === "gemini") {
    return {
      inlineImages: true,
      maxImages: 10,
      maxSingleImageBytes: 10 * MB,
      maxTotalImageBytes: 24 * MB,
      pathReferences: true,
      autoCompressImages: true,
    };
  }
  if (id === "codex") {
    return {
      inlineImages: true,
      maxImages: 10,
      maxSingleImageBytes: 16 * MB,
      maxTotalImageBytes: 32 * MB,
      pathReferences: true,
      autoCompressImages: true,
    };
  }
  if (id === "claude") {
    return {
      inlineImages: true,
      maxImages: 8,
      maxSingleImageBytes: 5 * MB,
      maxTotalImageBytes: 20 * MB,
      pathReferences: true,
      autoCompressImages: true,
    };
  }
  return {
    inlineImages: true,
    maxImages: 6,
    maxSingleImageBytes: 6 * MB,
    maxTotalImageBytes: 16 * MB,
    pathReferences: true,
    autoCompressImages: true,
  };
}

export type ProxyMode = "system" | "manual" | "direct";

export interface NetworkProxySettings {
  mode: ProxyMode;
  httpProxy: string;
  httpsProxy: string;
  allProxy: string;
  noProxy: string;
  applyToAgents: boolean;
  applyToTerminals: boolean;
  applyToServerRequests: boolean;
  applyToBrowser: boolean;
}

export interface NetworkProxySummary extends NetworkProxySettings {
  hasCredentials?: boolean;
  updatedAt?: string;
}

export interface ProxyTestResult {
  ok: boolean;
  targetUrl: string;
  statusCode?: number;
  latencyMs: number;
  mode: ProxyMode;
  proxyUsed?: string;
  error?: string;
}

export const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"] as const;

export const DEFAULT_NETWORK_PROXY: NetworkProxySettings = {
  mode: "system",
  httpProxy: "",
  httpsProxy: "",
  allProxy: "",
  noProxy: LOOPBACK_NO_PROXY.join(","),
  applyToAgents: true,
  applyToTerminals: true,
  applyToServerRequests: true,
  applyToBrowser: true,
};

const ALLOWED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);

const PROXY_ENV_GROUPS = [
  ["HTTP_PROXY", "http_proxy"],
  ["HTTPS_PROXY", "https_proxy"],
  ["ALL_PROXY", "all_proxy"],
  ["NO_PROXY", "no_proxy"],
] as const;

function stripBareTrailingSlash(url: URL): string {
  const href = url.href;
  if (url.pathname === "/" && !url.search && !url.hash && href.endsWith("/")) {
    return href.slice(0, -1);
  }
  return href;
}

/** Validate and normalize a proxy URL while preserving any credentials for runtime use. */
export function normalizeProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error("代理地址不能包含空格或控制字符");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("代理地址格式无效，请使用 http://、https://、socks5:// 或 socks5h:// 开头");
  }
  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error("仅支持 http://、https://、socks5://、socks5h:// 协议的代理地址");
  }
  if (!parsed.hostname) {
    throw new Error("代理地址缺少主机名");
  }
  return stripBareTrailingSlash(parsed);
}

/** Redact credentials from a proxy URL for safe display, snapshots, and logs. */
export function sanitizeProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.password) {
      parsed.password = "***";
    }
    return stripBareTrailingSlash(parsed);
  } catch {
    return trimmed.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s]+)@/i, "$1***@");
  }
}

export function hasProxyCredentials(
  settings: Pick<NetworkProxySettings, "httpProxy" | "httpsProxy" | "allProxy">,
): boolean {
  for (const raw of [settings.httpProxy, settings.httpsProxy, settings.allProxy]) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) return true;
    } catch {
      if (/:\/\/[^/@\s]+@/.test(trimmed)) return true;
    }
  }
  return false;
}

export function summarizeNetworkProxy(
  settings: NetworkProxySettings,
  updatedAt?: string,
): NetworkProxySummary {
  return {
    ...settings,
    httpProxy: sanitizeProxyUrl(settings.httpProxy),
    httpsProxy: sanitizeProxyUrl(settings.httpsProxy),
    allProxy: sanitizeProxyUrl(settings.allProxy),
    noProxy: mergeLoopbackNoProxy(settings.noProxy),
    hasCredentials: hasProxyCredentials(settings),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

/** Ensure local loopback hosts are always excluded from proxying. */
export function mergeLoopbackNoProxy(noProxy?: string): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  const pushEntry = (entry: string) => {
    const trimmed = entry.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(trimmed);
  };
  for (const host of LOOPBACK_NO_PROXY) pushEntry(host);
  for (const token of (noProxy ?? "").split(/[\s,;]+/)) pushEntry(token);
  return merged.join(",");
}

function findEnvKeysCaseInsensitive(
  env: Record<string, string | undefined>,
  upperName: string,
): string[] {
  return Object.keys(env).filter(key => key.toUpperCase() === upperName);
}

function deleteEnvCaseInsensitive(
  env: Record<string, string | undefined>,
  upperName: string,
): void {
  for (const key of findEnvKeysCaseInsensitive(env, upperName)) {
    delete env[key];
  }
}

function setProxyVarPair(
  env: Record<string, string | undefined>,
  upper: string,
  lower: string,
  value: string,
): void {
  deleteEnvCaseInsensitive(env, upper);
  env[upper] = value;
  env[lower] = value;
}

function extractOverrideGroup(
  overrides: Record<string, string | undefined> | undefined,
  upper: string,
  lower: string,
): { present: boolean; upperVal?: string; lowerVal?: string; fallbackVal?: string } {
  if (!overrides) return { present: false };
  let upperVal: string | undefined;
  let lowerVal: string | undefined;
  let fallbackVal: string | undefined;
  let present = false;
  for (const key of Object.keys(overrides)) {
    if (key.toUpperCase() !== upper) continue;
    const val = overrides[key];
    if (val === undefined) continue;
    present = true;
    if (key === upper) upperVal = val;
    else if (key === lower) lowerVal = val;
    else fallbackVal = val;
  }
  return { present, upperVal, lowerVal, fallbackVal };
}

function applyOverrideGroup(
  env: Record<string, string | undefined>,
  upper: string,
  lower: string,
  override: ReturnType<typeof extractOverrideGroup>,
): void {
  deleteEnvCaseInsensitive(env, upper);
  if (override.upperVal !== undefined && override.lowerVal !== undefined) {
    env[upper] = override.upperVal;
    env[lower] = override.lowerVal;
  } else {
    const val = override.upperVal ?? override.lowerVal ?? override.fallbackVal ?? "";
    env[upper] = val;
    env[lower] = val;
  }
}

/**
 * Compute child-process proxy environment variables with precedence:
 * agentOverrides > Flow NetworkProxySettings > baseEnv.
 * Synchronizes uppercase and lowercase proxy variables (Orca convention),
 * clears inherited proxy variables in "direct" mode, and enforces loopback
 * NO_PROXY protection in "manual" mode.
 */
export function buildConfiguredProxyEnv(
  settings: NetworkProxySettings,
  baseEnv: Record<string, string | undefined> = {},
  agentOverrides?: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv };
  const overridesByUpper = new Map<string, ReturnType<typeof extractOverrideGroup>>();
  for (const [upper, lower] of PROXY_ENV_GROUPS) {
    overridesByUpper.set(upper, extractOverrideGroup(agentOverrides, upper, lower));
  }

  if (settings.mode === "system") {
    for (const [upper, lower] of PROXY_ENV_GROUPS) {
      const override = overridesByUpper.get(upper)!;
      if (override.present) applyOverrideGroup(env, upper, lower, override);
    }
    return env;
  }

  if (settings.mode === "direct") {
    for (const [upper, lower] of PROXY_ENV_GROUPS) {
      const override = overridesByUpper.get(upper)!;
      if (override.present) {
        applyOverrideGroup(env, upper, lower, override);
      } else {
        deleteEnvCaseInsensitive(env, upper);
      }
    }
    return env;
  }

  // manual mode
  const manualValues: Record<string, string> = {
    HTTP_PROXY: settings.httpProxy.trim(),
    HTTPS_PROXY: settings.httpsProxy.trim(),
    ALL_PROXY: settings.allProxy.trim(),
    NO_PROXY: mergeLoopbackNoProxy(settings.noProxy),
  };

  for (const [upper, lower] of PROXY_ENV_GROUPS) {
    const override = overridesByUpper.get(upper)!;
    if (override.present) {
      applyOverrideGroup(env, upper, lower, override);
      continue;
    }
    const configured = manualValues[upper];
    if (configured) {
      setProxyVarPair(env, upper, lower, configured);
    } else {
      deleteEnvCaseInsensitive(env, upper);
    }
  }
  return env;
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
