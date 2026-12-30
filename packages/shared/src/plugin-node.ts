import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isIP } from "node:net";
import { basename, isAbsolute, join } from "node:path";
import type { LocalPluginManifest, PluginPreview, PluginPrompt, PluginTool } from "./plugins.ts";

export function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

export function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function fields(value: unknown, names: string[]) {
  check(object(value) && Object.keys(value).every(name => names.includes(name)),
    "插件清单包含无效字段。支持的字段为 " + names.join("、"));
  return value;
}

export function text(value: unknown, max: number, multiline = false) {
  check(typeof value === "string" && value.trim() && value.length <= max &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value) &&
    (multiline || !/[\r\n\t]/.test(value)), "请检查插件文本的长度或控制字符。");
  return value.trim();
}

export function publicUrl(value: unknown) {
  let url: URL;
  try { url = new URL(text(value, 4096)); } catch { throw new Error("请输入有效的 HTTPS 地址。"); }
  const host = url.hostname;
  check(url.protocol === "https:" && !url.username && !url.password && !url.port && !url.hash &&
    !isIP(host) && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(host) &&
    !/\.(localhost|local|internal|lan|home|arpa|onion)$/i.test(host), "仅支持不含凭据的公共 HTTPS 域名。");
  return url;
}

function variables(template: string) {
  return [...new Set(Array.from(template.matchAll(/\{\{([a-z][a-z0-9_]{0,31})\}\}/g), m => m[1]))];
}

export function parseManifest(value: unknown): LocalPluginManifest {
  const input = fields(value, ["manifestVersion", "execution", "id", "name", "description", "version", "contributes"]);
  check(input.manifestVersion === 1 && input.execution === "declarative", "仅支持 manifestVersion 1 的声明式插件。");
  const id = text(input.id, 22);
  check(/^[a-z][a-z0-9-]*$/.test(id) && !/^(flow(?:-|$)|meshy(?:-|$)|constructor$|prototype$)/.test(id),
    "插件标识请使用小写字母、数字和连字符，避开 Flow 和 Meshy 保留名称。");
  const version = text(input.version, 48);
  check(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/.test(version),
    "插件版本应为 x.y.z，例如 1.0.0。");
  const parts = fields(input.contributes, ["prompts", "mcp"]);
  const contributes: LocalPluginManifest["contributes"] = {};
  const names = new Set<string>();
  const uniqueName = (v: unknown) => {
    const name = text(v, 36);
    check(/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name) && !Object.hasOwn(Object.prototype, name) &&
      name !== "prototype" && !names.has(name.toLowerCase()), "工具名不合法或重复。");
    names.add(name.toLowerCase());
    return name;
  };
  if (parts.prompts !== undefined) {
    check(Array.isArray(parts.prompts) && parts.prompts.length <= 32, "最多声明 32 个提示模板。");
    contributes.prompts = parts.prompts.map(entry => {
      const p = fields(entry, ["name", "description", "template"]);
      const template = text(p.template, 8000, true);
      const params = variables(template);
      check(params.length <= 16 && params.every(k => !Object.hasOwn(Object.prototype, k) && k !== "prototype"),
        "提示模板的变量无效或超过 16 个。");
      return { name: uniqueName(p.name), description: text(p.description, 300), template };
    });
  }
  if (parts.mcp !== undefined) {
    const mcp = fields(parts.mcp, ["url", "auth", "tools"]);
    const url = publicUrl(mcp.url);
    check(!url.search && url.pathname.length <= 256 && !/(?:^|\.)meshy\.(?:ai|cn)$/.test(url.hostname),
      "本地 MCP 地址不能包含查询参数。请通过内置插件使用 Meshy。");
    check(mcp.auth === "none" || mcp.auth === "bearer", "MCP 认证应为 none 或 bearer。");
    check(Array.isArray(mcp.tools) && mcp.tools.length > 0 && mcp.tools.length <= 32, "请明确列出 1 到 32 个远程工具。");
    contributes.mcp = { url: url.href, auth: mcp.auth, tools: mcp.tools.map(uniqueName) };
  }
  check(names.size, "插件必须贡献至少一个工具或提示模板。");
  return { manifestVersion: 1, execution: "declarative", id, version, name: text(input.name, 64),
    description: text(input.description, 500), contributes };
}

/** Read only a fixed file. Pin the bytes and source, never re-evaluate a live path at startup. */
export async function readPluginFile(path: string, filename: "flow-plugin.json" | "flow-plugin-catalog.json", maxBytes: number) {
  check(typeof path === "string" && isAbsolute(path) && !/^(?:\\\\|\/\/)/.test(path), "请选择本机目录或 " + filename + "。");
  const file = (await lstat(path)).isDirectory() ? join(path, filename) : path;
  check(basename(file) === filename && !(await lstat(file)).isSymbolicLink(), "只能加载常规文件 " + filename + "。");
  const source = await realpath(file);
  const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    check(stat.isFile() && stat.nlink === 1 && stat.size <= maxBytes, "清单须为不超过 " + maxBytes / 1024 + " KB 的独立常规文件。");
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(bytes);
    check(bytesRead === stat.size, "清单读取不完整，请重试。");
    return { path: source, bytes };
  } finally { await handle.close(); }
}

export function readManifestJson(bytes: Buffer) {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown; }
  catch { throw new Error("请检查清单的 UTF-8 编码和 JSON 格式。"); }
}

export function pluginFingerprint(source: string, bytes: Buffer) {
  return "fp1-" + createHash("sha256").update(source).update("\0").update(bytes).digest("hex");
}

export async function inspectPlugin(input: string): Promise<PluginPreview> {
  const { path, bytes } = await readPluginFile(input, "flow-plugin.json", 64 * 1024);
  return { path, manifest: parseManifest(readManifestJson(bytes)), fingerprint: pluginFingerprint(path, bytes) };
}

export function promptTool(prompt: PluginPrompt): PluginTool {
  const required = variables(prompt.template);
  return {
    name: prompt.name, description: prompt.description, risk: "read",
    inputSchema: { type: "object", required, additionalProperties: false,
      properties: Object.fromEntries(required.map(k => [k, { type: "string", maxLength: 2000 }])) },
  };
}

export function renderPrompt(prompt: PluginPrompt, args: Record<string, unknown>) {
  const names = variables(prompt.template);
  check(Object.keys(args).every(key => names.includes(key)), "提示模板收到了未知变量。");
  const params = new Map(names.map(k => [k, text(args[k], 2000, true)]));
  const result = prompt.template.replace(/\{\{([a-z][a-z0-9_]{0,31})\}\}/g, (_, key: string) => params.get(key)!);
  check(result.length <= 32000, "模板内容过长。");
  return result;
}
