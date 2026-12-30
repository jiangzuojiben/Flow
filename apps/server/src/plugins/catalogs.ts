import type { DatabaseSync } from "node:sqlite";
import type { PluginPreview, PluginSource } from "@flow/shared";
import {
  check, fields, inspectPlugin, parseManifest, pluginFingerprint, publicUrl, readManifestJson, readPluginFile, text,
} from "@flow/shared/plugin-node";
import { boundedBody, PluginNetwork } from "./network.js";

const maxBytes = 512 * 1024;

function parse(source: string, bytes: Buffer) {
  const raw = fields(readManifestJson(bytes), ["catalogVersion", "name", "plugins"]);
  check(raw.catalogVersion === 1 && Array.isArray(raw.plugins) && raw.plugins.length <= 64, "插件源须为版本 1，最多包含 64 个插件。");
  const id = pluginFingerprint(source, Buffer.alloc(0)).slice(4, 28);
  const previews = new Map<string, PluginPreview>();
  const info: PluginSource = {
    name: text(raw.name, 80), source, id, fingerprint: pluginFingerprint(source, bytes),
    entries: raw.plugins.map(item => {
      const manifest = parseManifest(item);
      const { id: plugin, name, description, version, contributes } = manifest;
      const path = "catalog:" + id + "/" + plugin;
      const normalized = Buffer.from(JSON.stringify(manifest));
      check(normalized.length <= 64 * 1024 && !previews.has(path), "插件源含重复标识，或单个清单超过 64 KB。");
      const fingerprint = pluginFingerprint(source, normalized);
      previews.set(path, { path, manifest, fingerprint, catalog: source });
      const tools = [...(contributes.prompts ?? []).map(t => t.name), ...contributes.mcp?.tools ?? []];
      return { id: plugin, name, description, version, path, fingerprint, tools, endpoint: contributes.mcp?.url };
    }),
  };
  return { info, previews };
}

/** Sources are inert snapshots. Reviewing a source never installs code, approves
 * its tools, refreshes it in the background or changes installed plugins. */
export class PluginSources {
  private sources = new Map<string, ReturnType<typeof parse>>();
  constructor(private db: DatabaseSync, private changed: () => void, private network = new PluginNetwork()) {
    db.exec("CREATE TABLE IF NOT EXISTS plugin_sources (id TEXT PRIMARY KEY, source TEXT NOT NULL, bytes BLOB NOT NULL)");
    for (const row of db.prepare("SELECT * FROM plugin_sources").all()) {
      try {
        const source = parse(String(row.source), Buffer.from(row.bytes as Uint8Array));
        if (source.info.id === row.id) this.sources.set(row.id, source);
      } catch { /* A damaged snapshot must not prevent launching Flow. */ }
    }
  }

  private async read(source: string, signal: AbortSignal) {
    check(typeof source === "string" && source.length <= 2048, "请指定本机插件源或公共 HTTPS 地址。");
    if (!/^https?:/i.test(source)) return readPluginFile(source, "flow-plugin-catalog.json", maxBytes);
    const url = publicUrl(source);
    check(!url.search && !url.href.includes("?"), "插件源地址不能含查询参数。");
    const bytes = await this.network.request(url.href, { method: "GET", headers: { accept: "application/json" }, signal },
      async response => {
        check(response.ok, "读取插件源失败（HTTP " + response.status + "）。");
        return boundedBody(response, maxBytes);
      }, 15_000);
    return { path: url.href, bytes };
  }

  async inspect(source: string, signal: AbortSignal) {
    const { path, bytes } = await this.read(source, signal);
    return parse(path, bytes).info;
  }

  async add(source: string, approve: string, signal: AbortSignal) {
    const { path, bytes } = await this.read(source, signal);
    signal.throwIfAborted();
    const parsed = parse(path, bytes);
    const { id, fingerprint } = parsed.info;
    check(approve === fingerprint, "插件源内容已变化，请重新检查并确认指纹。");
    check(this.sources.has(id) || this.sources.size < 16, "最多可添加 16 个插件源。");
    this.db.prepare("INSERT OR REPLACE INTO plugin_sources (id,source,bytes) VALUES (?,?,?)").run(id, path, bytes);
    this.sources.set(id, parsed);
    this.changed();
    return structuredClone(parsed.info);
  }

  remove(id: string) {
    check(this.sources.has(id), "找不到这个插件源。");
    this.db.prepare("DELETE FROM plugin_sources WHERE id=?").run(id);
    this.sources.delete(id);
    this.changed();
    return { removed: true };
  }

  list() { return Array.from(this.sources.values(), s => structuredClone(s.info)); }

  async preview(path: string) {
    if (typeof path !== "string" || !path.startsWith("catalog:")) return inspectPlugin(path);
    const source = this.sources.get(path.slice(8).split("/")[0]);
    const item = source?.previews.get(path);
    check(item, "插件源已移除或不再提供该插件。");
    return structuredClone(item);
  }
}
