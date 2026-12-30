import { meshyFormats, type PluginTool } from "@flow/shared";

export type Params = Record<string, unknown>;
export const record = (v: unknown): v is Params => !!v && typeof v === "object" && !Array.isArray(v);

export const labels: Record<string, string> = {
  task_id: "任务 ID", preview_task_id: "白模任务 ID", input_task_id: "源任务 ID",
  prompt: "描述", negative_prompt: "不需要的元素", ai_model: "生成模型", format: "导出格式",
  path: "工作区相对路径", topology: "拓扑", target_polycount: "目标面数", enable_pbr: "PBR 贴图",
  image_url: "图片地址", image_urls: "图片地址列表", image_upload_id: "上传的图片 ID",
  image_upload_ids: "上传的图片 ID 列表", model_upload_id: "上传的模型 ID", texture_prompt: "贴图描述",
  texture_model: "贴图模型", texture_resolution: "贴图分辨率", wait_seconds: "等待秒数", request_id: "重试请求 ID",
  page_size: "每页数量", limit: "返回数量", animation_id: "动画 ID", height_meters: "高度（米）",
  origin_at: "原点位置", auto_size: "自动缩放", should_texture: "生成贴图", should_remesh: "重建拓扑",
};

export function formFields(tool: PluginTool) {
  const schema = tool.inputSchema;
  const required = Array.isArray(schema.required) ? schema.required : [];
  const properties = record(schema.properties) ? schema.properties : {};
  return Object.entries(properties).map(([key, raw]) => {
    const spec = record(raw) ? raw : {};
    const choice = Array.isArray(spec.anyOf) ? spec.anyOf.find(v => record(v) && v.type !== "null") : undefined;
    const field = record(choice) ? { ...spec, ...choice } : spec;
    const type = Array.isArray(field.type) ? field.type.find(v => v !== "null") : field.type;
    const choices = Array.isArray(field.enum) ? field.enum.filter(v => typeof v === "string" || typeof v === "number") :
      key === "format" && tool.risk === "download" ? meshyFormats : type === "boolean" ? [true, false] : undefined;
    const label = Object.hasOwn(labels, key) ? labels[key] : key;
    const hint = typeof field.description === "string" ? field.description : "";
    const placeholder = key === "path" && tool.risk === "download" ? "默认保存到 assets/meshy/" :
      key === "path" ? "assets/front.png" : type === "array" ? '["…"]' : type === "object" ? "{}" :
        field.default != null ? "默认 " + String(field.default) : key === "prompt" ? "描述外形、材质与用途" : "";
    return { key, type, choices, label, hint, placeholder, required: required.includes(key),
      common: required.includes(key) || ["prompt", "path", "format", "task_id", "ai_model", "target_polycount",
        "image_url", "image_upload_id", "model_upload_id", "texture_prompt"].includes(key) };
  }).sort((a, b) => Number(b.required) - Number(a.required));
}

export function toParams(tool: PluginTool, drafts: Record<string, string>): Params {
  const entries: [string, unknown][] = [];
  for (const field of formFields(tool)) {
    const value = Object.hasOwn(drafts, field.key) ? drafts[field.key]?.trim() : undefined;
    if (!value) {
      if (field.required) throw new Error("请填写" + field.label);
      continue;
    }
    let input: unknown = value;
    if (field.choices) input = field.choices.find(o => String(o) === value) ?? value;
    else if (field.type === "integer" || field.type === "number") {
      input = Number(value);
      if (!Number.isFinite(input) || field.type === "integer" && !Number.isInteger(input)) throw new Error(field.label + "需要有效的数字");
    } else if (["array", "object"].includes(String(field.type))) {
      try { input = JSON.parse(value); }
      catch { throw new Error(field.label + "需要有效的 JSON"); }
    }
    entries.push([field.key, input]);
  }
  return Object.fromEntries(entries);
}
