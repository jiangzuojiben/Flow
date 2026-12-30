import { randomUUID } from "node:crypto";
import { meshyActions, type PluginTool, type PluginRisk } from "@flow/shared";
import { check, object } from "@flow/shared/plugin-node";
import type { RemoteTool } from "./remote.js";

const reads = new Set(["get_account", "get_balance", "list_tasks", "get_task", "list_animations"]);

export function meshyRisk(name: string): PluginRisk {
  if (reads.has(name)) return "read";
  if (name === "create_upload") return "upload";
  if (name === "download_model") return "download";
  return "credits";
}

export function meshyTool(tool: RemoteTool): PluginTool {
  const name = tool.name as keyof typeof meshyActions;
  const risk = meshyRisk(name);
  const schema = tool.inputSchema;
  const properties = object(schema.properties) ? { ...schema.properties } : {};
  const description = meshyActions[name];
  if (risk === "upload") return {
    name, risk, description: description + "。Flow 直接上传并返回 upload_id，无需运行 shell。",
    inputSchema: { type: "object", required: ["path"], additionalProperties: false,
      properties: { path: { type: "string", description: "工作区相对路径，例如 assets/front.png" } } },
  };
  if (risk === "download") {
    properties.path = { type: "string", description: "工作区目标路径，可省略。默认保存在 assets/meshy 下。压缩包保留为 .zip。" };
  }
  if (risk === "credits") {
    properties.request_id = { type: "string", description: "首次调用请省略，Flow 自动分配。重试同一请求时才传入原 UUID。" };
  }
  if (name === "image_to_3d" && object(properties.image_url)) {
    properties.image_url = { ...properties.image_url, description: "图片 URL 或 get_task 返回的参考图 images[].reference。" };
  }
  return {
    name, risk, description: description + (risk === "credits" ? "。消耗积分，请先查询余额并等待用户确认，超时后先查任务。" :
      risk === "download" ? "。会计入套餐下载次数，Flow 保存文件，勿重复调用。" : ""),
    inputSchema: { ...schema, properties,
      ...(Array.isArray(schema.required) && { required: schema.required.filter(k =>
        k !== "request_id" || risk !== "credits" && risk !== "download") }) },
  };
}

export function requestId(args: Record<string, unknown>) {
  const id = args.request_id ?? randomUUID();
  check(typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id),
    "request_id 必须是 UUID v4。首次请求可省略。");
  return id;
}

export function taskId(data: unknown) {
  if (!object(data)) return;
  for (const item of [data, data.result, data.task, data.data]) {
    const id = object(item) ? item.task_id ?? item.id : item;
    if (typeof id === "string" && /^[a-zA-Z0-9_-]{5,128}$/.test(id)) return id;
  }
}

// Never infer a price for an unlisted option or multiply a default price.
export function creditDetail(name: string, args: Record<string, unknown>, balance: unknown) {
  const raw = object(balance) ? balance : {};
  const value = object(raw.data) ? raw.data : object(raw.result) ? raw.result : raw;
  const prices = object(value.prices) ? value.prices : {};
  const other = object(value.other_prices) ? value.other_prices : {};
  const available = value.balance ?? value.credits ?? value.remaining_credits;
  const lines = [typeof available === "number" ? "当前余额 " + available + " 积分" : "未取得可显示的余额"];
  const price = prices[name] ?? other[name];
  const extra = Object.keys(args).some(k => !["prompt", "request_id", "task_id", "preview_task_id", "image_url",
    "image_upload_id", "image_upload_ids", "image_urls", "model_upload_id", "input_task_id"].includes(k));
  if (name === "texture_model" && object(prices.texture)) {
    const model = String(args.texture_model ?? args.ai_model ?? "");
    const table = Object.hasOwn(prices.texture, model) ? prices.texture[model] : undefined;
    const size = String(args.texture_resolution ?? args.resolution ?? "");
    const exact = object(table) && Object.hasOwn(table, size) ? table[size] : undefined;
    if (typeof exact === "number") return [...lines, "所选模型与分辨率标价 " + exact + " 积分"].join("\n");
  }
  if (!extra && typeof price === "number") lines.push("默认配置标价 " + price + " 积分");
  if (extra || typeof price !== "number") lines.push("本次参数的确切价格未列出，实际扣费以 Meshy 为准。");
  return lines.join("\n");
}

const privateField = /^(?:authorization|password|bearer|access_?token|refresh_?token|api_?key|client_?secret|upload_url|upload_headers|signed_url|download_url|presigned_url)$/i;

export function sanitizeResult(value: unknown, token?: string, depth = 0): unknown {
  if (depth > 16) return null;
  if (typeof value === "string") {
    const clean = token ? value.replaceAll(token, "[已隐藏]") : value;
    return clean.replace(/https?:\/\/[^\s"'<>]*\?[^\s"'<>]*/gi, "[临时链接已隐藏]")
      .replace(/\b(?:msy_[a-z0-9_-]{8,}|Bearer\s+[^\s"']+)/gi, "[已隐藏]");
  }
  if (Array.isArray(value)) return value.map(v => sanitizeResult(v, token, depth + 1));
  if (object(value)) return Object.fromEntries(Object.entries(value).filter(([key]) =>
    !privateField.test(key) && key !== "__proto__" && key !== "constructor" && key !== "prototype" && (!token || !key.includes(token)))
    .map(([key, v]) => [key, sanitizeResult(v, token, depth + 1)]));
  return value;
}
