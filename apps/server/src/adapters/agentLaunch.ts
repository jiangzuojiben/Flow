import {
  AGENT_CATALOG, agentCommand, modelArgs, permissionArgs, permissionEnv, resumeFlags, splitAgentArgs,
  type AgentPermission, type AgentProviderId, type SessionSurfaceMode,
} from "@flow/shared";
import { commandParts } from "./cliHealth.js";
import type { InteractiveCliLaunchSpec, InteractiveParams } from "./types.js";
import type { AgentSettingsService } from "./agentSettings.js";

const PROXY_ENV_KEYS = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]);

export function resolveProgram(
  id: AgentProviderId, policy: AgentPermission, surface: SessionSurfaceMode, settings?: AgentSettingsService, sessionId?: string
) {
  const agent = settings?.assertAvailable(id, surface, policy);
  const profile = settings?.settings.profiles[id];
  const [command, ...base] = commandParts(agentCommand(id, surface, profile));
  const file = (surface === "chat" && agent?.chatBinaryPath) || agent?.binaryPath || command;
  const custom = splitAgentArgs(profile?.args ?? "");
  const agentOverrides = settings?.getEnv(id);
  const overrides = { ...agentOverrides, ...permissionEnv(id, policy) };
  let env: NodeJS.ProcessEnv = { ...process.env };
  const scrub = id === "copilot" ? ["COPILOT_ALLOW_ALL", "COPILOT_ASSISTED_APPROVAL"]
    : id === "dsh" ? ["DSH_PERMISSION_MODE"] : id === "goose" ? ["GOOSE_MODE"]
    : id === "claude" ? ["CLAUDE_CODE_BYPASS_PERMISSIONS"] : [];
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (name.startsWith("FLOW_") || (policy !== "own" && scrub.includes(name)) ||
        process.platform === "win32" && Object.hasOwn(overrides, name)) delete env[key];
  }
  if (settings?.proxySettings) {
    env = settings.proxySettings.buildEnvForAgent(env, agentOverrides);
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (settings?.proxySettings && PROXY_ENV_KEYS.has(key.toUpperCase())) continue;
    if (process.platform === "win32") {
      const upper = key.toUpperCase();
      for (const existing of Object.keys(env)) {
        if (existing.toUpperCase() === upper) delete env[existing];
      }
    }
    env[key] = value;
  }
  if (sessionId) Object.assign(env, settings?.cliEnvironment?.(env, sessionId));
  // An ACP program has its own subcommand. Never forward terminal-only
  // positional arguments such as "chat --tui" to the stdio transport.
  const acp = surface === "chat" && AGENT_CATALOG[id].acp;
  return { file, env, base: acp ? splitAgentArgs(acp) : base, custom, permissions: permissionArgs(id, policy, surface) };
}

export function quoteArg(val: string): string {
  if (/^[\w@./:-]+$/.test(val)) return val;
  if (/[\r\n\0]/.test(val)) throw new Error("无效的命令行参数");
  return "'" + val.replaceAll("'", process.platform === "win32" ? "''" : "'\\''") + "'";
}

export function buildInteractive(
  id: AgentProviderId, params: InteractiveParams, settings?: AgentSettingsService
): InteractiveCliLaunchSpec {
  const { file, env, base, custom, permissions } = resolveProgram(id, params.policy, "cli", settings);
  const args = [...base, ...custom, ...modelArgs(id, params.model, params.effort)];
  if (id === "codex" && params.fast === true) args.push("-c", "service_tier=fast");
  if (id === "codex") args.push(...permissions);
  if (params.providerSessionId) {
    const flag = resumeFlags[id];
    if (!flag) throw new Error("该终端未提供续接参数，请单独新建 CLI 标签页");
    if (/^-|[\x00-\x1f]/.test(params.providerSessionId)) throw new Error("无效的会话标识");
    if (id === "dsh") args.push("--backend=dsh");
    if (flag.endsWith("=")) args.push(flag + params.providerSessionId);
    else args.push(flag, params.providerSessionId);
  }
  if (id !== "codex") args.push(...permissions);
  return {
    command: [file, ...args].map(quoteArg).join(" "),
    executable: { file, args, env },
    description: AGENT_CATALOG[id].label + " CLI",
  };
}
