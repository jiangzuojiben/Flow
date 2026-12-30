import { randomUUID } from "node:crypto";
import type { MeshyPreview } from "@flow/shared";
import { check, object } from "@flow/shared/plugin-node";
import { boundedBody, type PluginNetwork } from "./network.js";
import { storageUrl } from "./transfers.js";

interface Entry {
  info: MeshyPreview;
  url: string;
  expires: number;
}

function imageType(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  throw new Error("预览仅支持 PNG、JPEG 或 WebP 图片。");
}

// Only the authenticated get_task response can create a reference. A renderer
// may request its pixels, but never supply a target URL or read a signature.
export class MeshyPreviews {
  private entries = new Map<string, Entry>();
  private active = 0;

  clear() { this.entries.clear(); }

  collect(value: unknown, taskId: string) {
    if (!object(value)) return;
    const root = object(value.data) ? value.data : value;
    const task = object(root.task) ? root.task : root;
    const images = new Map<string, MeshyPreview["kind"]>();
    const add = (item: unknown, kind: MeshyPreview["kind"]) => {
      if (images.size >= 4) return;
      try {
        const url = storageUrl(object(item) ? item.url ?? item.image_url : item);
        if (!images.has(url)) images.set(url, kind);
      } catch { /* An unsupported preview must not invalidate the task. */ }
    };
    for (const result of [task.output, task.result, task]) {
      if (!object(result)) continue;
      for (const field of [result.images, result.image_urls, result.image_url]) {
        if (Array.isArray(field)) field.slice(0, 4).forEach(item => add(item, "image"));
        else if (field) add(field, "image");
      }
    }
    if (!images.size) add(task.thumbnail_url ?? task.thumbnail ?? task.preview_image_url, "thumbnail");
    if (!images.size) return;
    const now = Date.now();
    for (const [key, entry] of this.entries) if (entry.expires <= now) this.entries.delete(key);
    return Array.from(images, ([url, kind]) => {
      if (this.entries.size >= 64) this.entries.delete(this.entries.keys().next().value!);
      const reference = "flow-meshy:" + randomUUID();
      const info = { reference, taskId, kind };
      this.entries.set(reference, { info, url, expires: now + 10 * 60_000 });
      return info;
    });
  }

  resolve(reference: unknown) {
    const entry = typeof reference === "string" && this.entries.get(reference);
    check(entry && entry.expires > Date.now(), "参考图已失效，请重新查询任务。");
    return entry;
  }

  async read(body: unknown, network: PluginNetwork, signal: AbortSignal) {
    check(object(body), "缺少参考图。");
    const { url } = this.resolve(body.reference);
    check(this.active < 6, "正在加载其他图片，请稍后重试。");
    this.active++;
    try {
      return await network.request(url, { method: "GET", signal }, async response => {
        check(response.status === 200, "预览链接已失效，请重新查询任务。");
        const bytes = await boundedBody(response, 8 * 1024 * 1024);
        return { bytes, type: imageType(bytes) };
      }, 15_000);
    } finally { this.active--; }
  }
}
