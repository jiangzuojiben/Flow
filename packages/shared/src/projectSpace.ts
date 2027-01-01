import { agentPermissions, canLaunch, chooseAgent, type AgentPermission, type DefaultAgent } from "./agents.ts";
import type {
  AgentCliHealth, AgentProviderId, PermissionPolicy, ProjectGitDeliveryPolicy, RoleBotRecord, SessionSurfaceMode,
} from "./domain.js";

export type BotShareState = "private" | "shared";
export type ProjectConfigSyncState = "private" | "synced" | "modified" | "conflict" | "error";

export interface WorktreeSetup {
  commands: string[];
}

/** Portable project settings. Local sync state and permissions stay out of this DTO. */
export interface ProjectConfig {
  memoryRules?: string[];
  defaultVerifyCommand?: string;
  visualVerifyCommand?: string;
  worktreeSetup?: WorktreeSetup;
}

/** Omit a preset to keep it, or pass null to clear it. */
export interface ProjectConfigPatch {
  memoryRules?: string[];
  defaultVerifyCommand?: string | null;
  visualVerifyCommand?: string | null;
  worktreeSetup?: WorktreeSetup | null;
  configSync?: ProjectConfigSyncState;
  gitDeliveryPolicy?: ProjectGitDeliveryPolicy | null;
}

export interface FlowConfigFile {
  projectId: string;
  relativePath: string;
  kind: "project" | "bot" | "workflow";
  entityId?: string;
  source: "local" | "repository";
  contentHash: string;
}

/** Local decisions apply only to this file and revision. */
export interface FlowConfigFileRecord extends FlowConfigFile {
  trustedHash?: string;
  writeBackAllowed: boolean;
}

export function isBotVisibleInProject(bot: Pick<RoleBotRecord, "projectIds">, projectId?: string): boolean {
  const ids = bot.projectIds;
  if (ids === undefined) return true;
  return Array.isArray(ids) && (ids.length === 0 || (projectId !== undefined && ids.includes(projectId)));
}

export function botsForProject(bots: readonly RoleBotRecord[], projectId?: string): RoleBotRecord[] {
  return bots.filter(bot => isBotVisibleInProject(bot, projectId));
}

export function botAllowsPolicy(bot: RoleBotRecord, policy: AgentPermission): policy is PermissionPolicy {
  return policy === "plan_readonly" || (policy === "worktree_write" && bot.policy === policy);
}

/** Drafts and launches must agree on the transport and permission actually available. */
export function chooseBotAgent(agents: AgentCliHealth[], preferred: DefaultAgent, requested: AgentProviderId,
  policy: PermissionPolicy, surface: SessionSurfaceMode) {
  const compatible = agents.filter(a => canLaunch(a, surface) && agentPermissions(a.providerId, surface).includes(policy));
  // Never silently replace a real implementation or review with a simulated success.
  return compatible.find(a => a.providerId === requested) ??
    chooseAgent(compatible.filter(a => a.providerId !== "mock" || preferred === "mock"), preferred, surface);
}
