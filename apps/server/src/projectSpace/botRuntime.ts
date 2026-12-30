import {
  botAllowsPolicy, chooseBotAgent, supportsEffort,
  type AgentPermission, type AgentProviderId, type PermissionPolicy, type RoleBotRecord, type SessionSurfaceMode,
} from "@flow/shared";
import type { AgentSettingsService } from "../adapters/agentSettings.js";
import type { FlowSqliteStore } from "../db/sqliteStore.js";

export function requireProjectBot(store: FlowSqliteStore, id: string, projectId: string) {
  const bot = store.getRoleBot(id, projectId);
  if (!bot) throw new Error("这个 Bot 已被移除或未授权给当前项目");
  return bot;
}

export function assertBotPolicy(bot: RoleBotRecord, policy: AgentPermission): asserts policy is PermissionPolicy {
  if (!botAllowsPolicy(bot, policy)) throw new Error("会话权限超出 Bot 的权限上限");
}

export function validModel(value: string | undefined) {
  const model = value?.trim();
  if (model && (model.length > 256 || /^-|[\x00-\x1f]/.test(model))) throw new Error("无效的模型名称");
  return model || undefined;
}

type BotOptions = {
  providerId?: AgentProviderId;
  model?: string;
  effort?: string;
  fast?: boolean;
  policy?: AgentPermission;
  surface?: SessionSurfaceMode;
};

/** Resolve only at launch. The portable recommendation is never rewritten with local settings. */
export function resolveBotRuntime(bot: RoleBotRecord, local: Pick<AgentSettingsService, "agents" | "settings">,
  options: BotOptions = {}) {
  const requested = options.providerId ?? bot.providerId;
  const surface = options.surface ?? "chat";
  const policy = options.policy ?? bot.policy;
  assertBotPolicy(bot, policy);
  const agent = chooseBotAgent(local.agents, local.settings.preferred, requested, policy, surface);
  if (!agent) throw new Error(`没有支持「${bot.name}」权限的可用本机智能体，请检查安装与启用状态`);

  const { providerId, models, defaultModel } = agent;
  const profile = local.settings.profiles[providerId];
  const changed = providerId !== requested;
  const warnings: string[] = [];
  if (changed) warnings.push(`${requested} 不可用，已回退到 ${providerId}`);
  const recommended = requested === bot.providerId;
  const wanted = changed ? undefined : options.model ?? (recommended ? bot.model : undefined);
  let model = validModel(wanted ?? profile?.model ?? (changed ? defaultModel ?? models?.[0]?.id : undefined));
  // An empty catalog is common before the first connection. It cannot disprove a custom model.
  if (models?.length && (model || defaultModel) && !models.some(m => m.id === (model ?? defaultModel))) {
    const replacement = models.find(m => m.id === profile?.model) ?? models.find(m => m.id === defaultModel) ?? models[0];
    warnings.push(`模型 ${model ?? defaultModel} 不可用，已回退到 ${replacement.id}`);
    model = validModel(replacement.id);
  }
  const selected = models?.find(m => m.id === (model ?? defaultModel));
  const requestedEffort = options.effort ?? (recommended ? bot.effort : undefined);
  let effort = (changed ? profile?.effort : requestedEffort ?? profile?.effort)?.trim() || undefined;
  if (changed && requestedEffort && !effort) warnings.push("已清除原智能体的推理强度");
  if (effort && (!supportsEffort(providerId) || !/^[\w-]{1,48}$/.test(effort) ||
      (selected && !selected.efforts.includes(effort)))) {
    warnings.push("已清除不兼容的推理强度");
    effort = undefined;
  }
  const fast = providerId === "codex" && (!selected || selected.supportsFast)
    ? (changed ? undefined : options.fast) ?? (agent.defaultFast || undefined) : undefined;
  const warning = warnings.length ? `${bot.name}：${warnings.join("，")}` : undefined;
  return { providerId, model, effort, fast, policy, warning };
}
