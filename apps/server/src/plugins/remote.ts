import { check, object } from "@flow/shared/plugin-node";
import { boundedBody, type PluginNetwork } from "./network.js";
import { runtimeVersion } from "../system/cliRuntime.js";

type Json = Record<string, unknown>;
export interface RemoteTool {
  name: string;
  description: string;
  inputSchema: Json;
}

function decode(raw: string): unknown {
  try { return JSON.parse(raw); } catch { throw new Error("MCP 服务返回了无效的 JSON。"); }
}

function httpError(status: number) {
  switch (status) {
    case 401: return "登录已失效或密钥无效，请重新连接并核对站点。";
    case 402: return "当前套餐或余额不足，请在服务端检查额度。";
    case 403: return "请求被拒绝，请检查密钥权限和 IP 白名单。";
    case 429: return "请求过于频繁，请稍后查询任务状态。";
    default: return "MCP 服务请求失败（HTTP " + status + "）。";
  }
}

function failure(message: unknown) {
  // Servers can echo inputs, signed URLs and authentication headers on errors.
  const code = typeof message === "string" ? message : "";
  if (/ip_not_authorized|scope_not_granted/i.test(code)) return httpError(403);
  if (/insufficient|plan_upgrade_required|credits_exceeded/i.test(code)) return httpError(402);
  if (/too many|rate.limit|queue.full/i.test(code)) return httpError(429);
  if (/invalid.param|validation|invalid.input/i.test(code)) return "工具参数不符合要求，请刷新工具并检查输入。";
  return "远程工具执行失败，请检查参数、登录和服务端任务状态。";
}

const maxMessage = 2 * 1024 * 1024;

// A Streamable HTTP server may keep the stream open after returning the matching
// JSON-RPC result. Do not wait for EOF, act on notifications or replay a POST.
async function reply(response: Response, id: number) {
  if (response.headers.get("content-type")?.split(";")[0].trim() !== "text/event-stream")
    return decode((await boundedBody(response, maxMessage)).toString("utf8"));
  check(response.body, "MCP 响应为空。");
  const decoder = new TextDecoder();
  let buffer = "", total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    check(total <= maxMessage, "MCP 事件流过大。");
    buffer += decoder.decode(chunk, { stream: true });
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop()!;
    for (const block of blocks) {
      const data = block.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      if (!data) continue;
      const frame = decode(data);
      if (object(frame) && frame.id === id) return frame;
    }
  }
  throw new Error("MCP 事件流提前结束。");
}

export class RemoteMcp {
  private id = 0;
  private session?: string;
  private protocol?: string;

  constructor(private network: PluginNetwork, private url: string, private token: string | undefined,
    private signal: AbortSignal) {}

  private async send(method: string, params: Json, notify = false): Promise<Json> {
    const id = notify ? undefined : ++this.id;
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (this.token) headers.authorization = "Bearer " + this.token;
    if (this.session) headers["mcp-session-id"] = this.session;
    if (this.protocol) headers["mcp-protocol-version"] = this.protocol;
    return this.network.request(this.url, {
      method: "POST", headers, signal: this.signal, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }, async response => {
      if (!response.ok) throw new Error(httpError(response.status));
      if (method === "initialize") {
        const session = response.headers.get("mcp-session-id");
        if (session) {
          check(/^[\x21-\x7e]{1,512}$/.test(session), "MCP 会话标识无效。");
          this.session = session;
        }
      }
      if (id === undefined) return {};
      const frame = await reply(response, id);
      check(object(frame) && frame.jsonrpc === "2.0" && frame.id === id, "MCP 请求与响应不匹配。");
      if (object(frame.error)) throw new Error(failure(frame.error.message));
      check(object(frame.result), "MCP 服务未返回结果。");
      return frame.result;
    }, method === "tools/call" ? 75_000 : 15_000);
  }

  private async start() {
    if (this.protocol) return;
    const result = await this.send("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "flow", version: runtimeVersion },
    });
    check(typeof result.protocolVersion === "string" &&
      ["2025-11-25", "2025-06-18", "2025-03-26"].includes(result.protocolVersion), "远程 MCP 协议版本不兼容。");
    this.protocol = result.protocolVersion;
    await this.send("notifications/initialized", {}, true);
  }

  async list(allowed: string[]): Promise<RemoteTool[]> {
    await this.start();
    const tools = new Map<string, RemoteTool>();
    let cursor: unknown;
    for (let page = 0; page < 8; page++) {
      const result = await this.send("tools/list", { cursor });
      check(Array.isArray(result.tools), "MCP 工具清单无效。");
      for (const item of result.tools) {
        if (!object(item) || typeof item.name !== "string" || !allowed.includes(item.name)) continue;
        check(!tools.has(item.name) && object(item.inputSchema) && item.inputSchema.type === "object",
          "MCP 工具名称重复或参数定义无效。");
        const schema = JSON.stringify(item.inputSchema);
        check(schema.length <= 64000 && !/"(?:__proto__|prototype|constructor)"\s*:/.test(schema) &&
          !/"\$ref"\s*:\s*"(?!#)/.test(schema), "工具参数定义过大或包含不支持的引用。");
        tools.set(item.name, { name: item.name, inputSchema: item.inputSchema,
          description: typeof item.description === "string" ? item.description.slice(0, 600) : item.name });
      }
      cursor = result.nextCursor;
      if (!cursor) return [...tools.values()];
      check(typeof cursor === "string" && cursor.length <= 2048, "MCP 分页游标无效。");
    }
    throw new Error("MCP 工具清单分页过多。");
  }

  async call(name: string, args: Json): Promise<unknown> {
    await this.start();
    const result = await this.send("tools/call", { name, arguments: args });
    const text = Array.isArray(result.content) ? result.content.filter(c => c?.type === "text" && typeof c.text === "string")
      .map(c => c.text).join("\n") : "";
    if (result.isError) throw new Error(failure(text));
    if (object(result.structuredContent)) return result.structuredContent;
    if (name === "download_model" && Array.isArray(result.content)) {
      const link = result.content.find(item => item?.type === "resource_link" && typeof item.uri === "string");
      if (link) return { download_url: link.uri };
    }
    check(text, "MCP 工具没有返回可读取的内容。");
    try { return JSON.parse(text); } catch { return text; }
  }

  async close() {
    if (!this.session || !this.protocol || this.signal.aborted) return;
    await this.network.request(this.url, {
      method: "DELETE", signal: this.signal, headers: {
        "mcp-session-id": this.session, "mcp-protocol-version": this.protocol,
        ...(this.token && { authorization: "Bearer " + this.token }),
      },
    }, async () => {}, 2500).catch(() => {});
  }
}

// A schema from another host is data, never code. Validate common fields here
// without compiling server-supplied regexes or following schema references.
export function validateArguments(schema: Json, args: Json) {
  const properties = object(schema.properties) ? schema.properties : {};
  if (Array.isArray(schema.required)) for (const key of schema.required)
    check(typeof key === "string" && Object.hasOwn(args, key) && args[key] != null && args[key] !== "", "请填写所有必填参数。");
  for (const [key, value] of Object.entries(args)) {
    const field = Object.hasOwn(properties, key) ? properties[key] : undefined;
    check(field || schema.additionalProperties !== false, "存在未声明的工具参数。");
    if (!object(field)) continue;
    const type = field.type;
    if (typeof type === "string") {
      const ok = type === "integer" ? Number.isSafeInteger(value) : type === "array" ? Array.isArray(value) :
        type === "object" ? object(value) : type === "null" ? value === null : typeof value === type;
      check(ok, "参数类型不符合工具定义。");
    }
    if (Array.isArray(field.enum)) check(field.enum.includes(value), "参数值不在可选范围内。");
    if (typeof value === "number")
      check(Number.isFinite(value) && !(typeof field.minimum === "number" && value < field.minimum) &&
        !(typeof field.maximum === "number" && value > field.maximum), "数值参数超出范围。");
    if (typeof value === "string") check(!(typeof field.minLength === "number" && value.length < field.minLength) &&
      !(typeof field.maxLength === "number" && value.length > field.maxLength), "文本参数长度超出范围。");
  }
}
