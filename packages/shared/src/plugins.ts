/** The host owns execution, credentials and files. A folder only contributes data. */
export interface PluginPrompt {
  name: string;
  description: string;
  template: string;
}

export interface LocalPluginManifest {
  manifestVersion: 1;
  execution: "declarative";
  id: string;
  name: string;
  version: string;
  description: string;
  contributes: {
    prompts?: PluginPrompt[];
    mcp?: { url: string; auth: "none" | "bearer"; tools: string[] };
  };
}

export type PluginRisk = "read" | "credits" | "upload" | "download" | "external";
export type MeshyRegion = "global" | "cn";

export interface PluginTool {
  name: string;
  description: string;
  risk: PluginRisk;
  inputSchema: Record<string, unknown>;
}

export interface PluginPreview {
  path: string;
  manifest: LocalPluginManifest;
  fingerprint: string;
  catalog?: string;
}

export interface PluginSource {
  id: string;
  name: string;
  source: string;
  fingerprint: string;
  entries: Array<Pick<LocalPluginManifest, "id" | "name" | "description" | "version"> & {
    path: string;
    fingerprint: string;
    endpoint?: string;
    tools: string[];
  }>;
}

export interface PluginInfo {
  id: string;
  name: string;
  description: string;
  version: string;
  source: "bundled" | "local" | "catalog";
  catalog?: string;
  path?: string;
  fingerprint: string;
  enabled: boolean;
  allowAgents: boolean;
  blockedTools: string[];
  endpoint?: string;
  region?: MeshyRegion;
  auth: "none" | "bearer" | "meshy";
  credential?: "key" | "oauth";
  storage: "windows" | "memory";
  login?: "waiting" | "failed";
  error?: string;
  /** Declared names include remote tools not yet advertised by this server. */
  declared: string[];
  tools: PluginTool[];
}

export interface PluginCatalog {
  enabled: boolean;
  plugins: PluginInfo[];
}

export interface PluginLog {
  pluginId: string;
  tool: string;
  provider?: string;
  region?: MeshyRegion;
  createdAt: string;
  status: "ok" | "failed" | "denied";
  durationMs: number;
  worktreeId?: string;
  sessionId?: string;
  requestId?: string;
  taskId?: string;
}

export interface PluginConsent {
  id: string;
  pluginId: string;
  name: string;
  endpoint?: string;
  tool: string;
  risk: PluginRisk;
  worktree?: string;
  agent?: string;
  detail: string;
  cost?: string;
  image?: MeshyPreview;
}

/** A short-lived local reference. Signed storage URLs stay on the host. */
export interface MeshyPreview {
  reference: string;
  taskId: string;
  kind: "image" | "thumbnail";
}

export interface PluginReply {
  data: unknown;
  images?: MeshyPreview[];
  requestId?: string;
  taskId?: string;
  saved?: { path: string; bytes: number };
}

export type PluginCommand =
  | { type: "plugin.list" }
  | { type: "plugin.catalog.list" }
  | { type: "plugin.catalog.inspect"; source: string }
  | { type: "plugin.catalog.add"; source: string; approve: string }
  | { type: "plugin.catalog.remove"; id: string }
  | { type: "plugin.system"; enabled: boolean }
  | { type: "plugin.inspect"; path: string }
  | { type: "plugin.install"; path: string; approve: string }
  | { type: "plugin.uninstall"; id: string }
  | { type: "plugin.enable"; id: string }
  | { type: "plugin.disable"; id: string }
  | { type: "plugin.settings"; id: string; allowAgents?: boolean; blockedTools?: string[]; region?: MeshyRegion }
  | { type: "plugin.login"; id: string }
  | { type: "plugin.cancelLogin"; id: string }
  | { type: "plugin.disconnect"; id: string }
  | { type: "plugin.refresh"; id: string }
  | { type: "plugin.tools"; id: string }
  | { type: "plugin.logs"; id: string }
  | { type: "plugin.call"; id: string; tool: string; args?: Record<string, unknown>; worktreeId?: string };

export interface PluginResults {
  "plugin.list": PluginCatalog;
  "plugin.catalog.list": { sources: PluginSource[] };
  "plugin.catalog.inspect": PluginSource;
  "plugin.catalog.add": PluginSource;
  "plugin.catalog.remove": { removed: boolean };
  "plugin.system": PluginCatalog;
  "plugin.inspect": PluginPreview;
  "plugin.install": PluginInfo;
  "plugin.uninstall": { removed: boolean };
  "plugin.enable": PluginInfo;
  "plugin.disable": PluginInfo;
  "plugin.settings": PluginInfo;
  "plugin.login": { url: string };
  "plugin.cancelLogin": PluginInfo;
  "plugin.disconnect": PluginInfo;
  "plugin.refresh": PluginInfo;
  "plugin.tools": { tools: PluginTool[] };
  "plugin.logs": { logs: PluginLog[] };
  "plugin.call": PluginReply;
}
