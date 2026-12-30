import type { DatabaseSync } from "node:sqlite";
import { meshyActions, type MeshyRegion, type PluginCatalog, type PluginInfo, type PluginLog, type PluginPreview } from "@flow/shared";
import { check, parseManifest, promptTool } from "@flow/shared/plugin-node";
import { PluginSources } from "./catalogs.js";
import type { PluginNetwork } from "./network.js";
import { PluginCredentials, type Credential } from "./credentials.js";
import { meshyTool } from "./meshy.js";
import { MeshyPreviews } from "./meshyPreviews.js";
import { meshyEndpoint } from "./meshyLogin.js";
import type { RemoteTool } from "./remote.js";

interface PluginState {
  local?: PluginPreview;
  enabled: boolean;
  allowAgents: boolean;
  blockedTools: string[];
  region: MeshyRegion;
  remote: RemoteTool[];
}

export class InstalledPlugin {
  lifetime = new AbortController();
  readonly previews = new MeshyPreviews();
  login?: AbortController;
  error?: string;
  renewing?: Promise<Credential>;
  connecting = false;
  credential?: Credential["type"];

  constructor(readonly state: PluginState) {}

  get id() { return this.state.local?.manifest.id ?? "meshy"; }
  get fingerprint() { return this.state.local?.fingerprint ?? "bundled:meshy:1"; }
  get contributions() { return this.state.local?.manifest.contributes; }
  get endpoint() { return this.state.local ? this.contributions?.mcp?.url : meshyEndpoint(this.state.region); }
  get auth() { return this.state.local ? this.contributions?.mcp?.auth ?? "none" : "meshy"; }
  get scope() { return this.fingerprint + ":" + this.endpoint; }
  get remoteNames() { return this.state.local ? this.contributions?.mcp?.tools ?? [] : Object.keys(meshyActions); }
  get declared() { return [...(this.contributions?.prompts ?? []).map(p => p.name), ...this.remoteNames]; }
  get tools() {
    const prompts = this.contributions?.prompts?.map(promptTool) ?? [];
    const remote = this.state.remote.filter(tool => this.remoteNames.includes(tool.name)).map(tool =>
      this.state.local ? { ...tool, risk: "external" as const } : meshyTool(tool));
    return [...prompts, ...remote];
  }

  stop() {
    this.previews.clear();
    this.login?.abort();
    this.login = undefined;
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.renewing = undefined;
    this.connecting = false;
    this.error = undefined;
  }
}

export class PluginRegistry {
  readonly installed = new Map<string, InstalledPlugin>();
  readonly credentials: PluginCredentials;
  readonly sources: PluginSources;
  enabled = true;

  constructor(private db: DatabaseSync, readonly changed: () => void, network?: PluginNetwork) {
    this.sources = new PluginSources(db, changed, network);
    this.credentials = new PluginCredentials(db);
    db.exec(`CREATE TABLE IF NOT EXISTS plugin_settings (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS plugin_log (seq INTEGER PRIMARY KEY, plugin TEXT NOT NULL, entry TEXT NOT NULL)`);
    this.installed.set("meshy", new InstalledPlugin({
      enabled: false, allowAgents: true, blockedTools: [], region: "global", remote: [],
    }));
    for (const row of db.prepare("SELECT * FROM plugin_settings").all()) {
      if (row.id === "_system") { this.enabled = row.data === "on"; continue; }
      try {
        const state: PluginState = JSON.parse(String(row.data));
        if (state.local) state.local.manifest = parseManifest(state.local.manifest);
        const plugin = new InstalledPlugin(state);
        if (plugin.id !== row.id || !Array.isArray(state.remote) || !Array.isArray(state.blockedTools)) continue;
        try { plugin.credential = this.credentials.get(plugin.scope)?.type; }
        catch { plugin.error = "无法读取上次连接，请重新连接。"; }
        if (!plugin.credential && plugin.auth !== "none") state.remote = [];
        this.installed.set(plugin.id, plugin);
      } catch { /* A corrupt local entry must not prevent Flow from starting. */ }
    }
  }

  get(id: string) {
    const plugin = this.installed.get(id);
    check(plugin, "找不到此插件。");
    return plugin;
  }

  active(id: string) {
    const plugin = this.get(id);
    check(this.enabled && plugin.state.enabled, "插件已停用，请在设置中启用。");
    return plugin;
  }

  info(plugin: InstalledPlugin): PluginInfo {
    const { local, enabled, allowAgents, blockedTools, region } = plugin.state;
    return {
      id: plugin.id, name: local?.manifest.name ?? "Meshy 3D",
      description: local?.manifest.description ?? "从文字或参考图生成 3D 模型，制作贴图、调整面数，下载到工作区。",
      version: local?.manifest.version ?? "1.0.0", source: local?.catalog ? "catalog" : local ? "local" : "bundled",
      catalog: local?.catalog,
      path: local?.path, fingerprint: plugin.fingerprint, region: local ? undefined : region,
      auth: plugin.auth, endpoint: plugin.endpoint, storage: this.credentials.storage,
      credential: plugin.credential, error: plugin.error, login: plugin.login ? "waiting" : undefined,
      enabled, allowAgents, blockedTools: [...blockedTools], declared: plugin.declared, tools: structuredClone(plugin.tools),
    };
  }

  catalog(): PluginCatalog {
    return { enabled: this.enabled, plugins: [...this.installed.values()].map(plugin => this.info(plugin)) };
  }

  save(plugin: InstalledPlugin) {
    this.db.prepare("INSERT OR REPLACE INTO plugin_settings (id, data) VALUES (?,?)").run(plugin.id, JSON.stringify(plugin.state));
    this.installed.set(plugin.id, plugin);
    this.changed();
    return this.info(plugin);
  }

  system(enabled: boolean) {
    check(typeof enabled === "boolean", "请指定插件总开关。");
    this.db.prepare("INSERT OR REPLACE INTO plugin_settings (id, data) VALUES ('_system',?)").run(enabled ? "on" : "off");
    this.enabled = enabled;
    if (!enabled) this.stop();
    this.changed();
    return this.catalog();
  }

  async install(path: string, approve: string) {
    const local = await this.sources.preview(path);
    check(approve === local.fingerprint, "插件内容或路径已更改，请重新预览并确认指纹。");
    const prior = this.installed.get(local.manifest.id);
    if (prior?.fingerprint === approve) return this.info(prior);
    check(!prior || prior.state.local?.path === local.path, "已存在其他来源的同名插件。");
    check(![...this.installed.values()].some(p => p !== prior && p.state.local?.path === local.path),
      "插件标识已变化，请先卸载旧插件。");
    check(prior || this.installed.size <= 32, "最多可安装 32 个本地插件。");
    if (prior) this.forget(prior);
    // Carry forward restrictions, never credentials or agent access.
    const next = new InstalledPlugin({
      local, enabled: prior?.state.enabled ?? true, allowAgents: false, blockedTools: [], region: "global", remote: [],
    });
    next.state.blockedTools = prior?.state.blockedTools.filter(name => next.declared.includes(name)) ?? [];
    return this.save(next);
  }

  forget(plugin: InstalledPlugin) {
    plugin.stop();
    this.credentials.remove(plugin.scope);
    plugin.credential = undefined;
    plugin.state.remote = [];
  }

  uninstall(id: string) {
    const plugin = this.get(id);
    check(plugin.state.local, "无法移除内置插件，可以停用或断开它。");
    this.forget(plugin);
    this.db.prepare("DELETE FROM plugin_settings WHERE id=?").run(id);
    this.db.prepare("DELETE FROM plugin_log WHERE plugin=?").run(id);
    this.installed.delete(id);
    this.changed();
    return { removed: true };
  }

  configure(id: string, updates: { region?: MeshyRegion; allowAgents?: boolean; blockedTools?: string[] }) {
    const plugin = this.get(id);
    const { region, allowAgents, blockedTools } = updates;
    if (region !== undefined) check(!plugin.state.local && (region === "global" || region === "cn"), "不支持该站点。");
    if (allowAgents !== undefined) check(typeof allowAgents === "boolean", "请指定是否允许智能体。");
    if (blockedTools !== undefined) check(Array.isArray(blockedTools) && blockedTools.length <= plugin.declared.length &&
      blockedTools.every(name => plugin.declared.includes(name)), "工具禁用名单无效。");
    if (region && region !== plugin.state.region) {
      this.forget(plugin);
      plugin.state.region = region;
    } else plugin.stop();
    if (blockedTools) plugin.state.blockedTools = [...new Set(blockedTools)];
    if (allowAgents !== undefined) plugin.state.allowAgents = allowAgents;
    return this.save(plugin);
  }

  record(plugin: InstalledPlugin, log: PluginLog) {
    if (this.installed.get(plugin.id) !== plugin || !this.db.isOpen) return;
    this.db.prepare("INSERT INTO plugin_log (plugin,entry) VALUES (?,?)").run(plugin.id, JSON.stringify(log));
    this.db.prepare("DELETE FROM plugin_log WHERE plugin=? AND seq NOT IN (SELECT seq FROM plugin_log WHERE plugin=? ORDER BY seq DESC LIMIT 100)")
      .run(plugin.id, plugin.id);
  }

  logs(id: string): PluginLog[] {
    return this.db.prepare("SELECT entry FROM plugin_log WHERE plugin=? ORDER BY seq DESC LIMIT 100").all(this.get(id).id)
      .map(row => JSON.parse(String(row.entry)));
  }

  stop() { for (const plugin of this.installed.values()) plugin.stop(); }
}
