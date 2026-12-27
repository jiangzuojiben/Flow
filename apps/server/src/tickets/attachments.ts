import { randomUUID } from "node:crypto";
import type { ChatImage, TicketAttachmentInput, TicketAttachmentMeta, TicketAttachmentPayload } from "@flow/shared";
import { validateImages } from "../sessions/chatImages.js";

function checkTotals(files: TicketAttachmentMeta[]) {
  if (files.length > 20 || new Set(files.map(f => f.id)).size !== files.length) throw new Error("附件重复或超过 20 个");
  let images = 0, imageBytes = 0, textBytes = 0;
  for (const file of files) {
    if (file.kind === "image") {
      images++;
      imageBytes += file.sizeBytes;
    } else textBytes += file.sizeBytes;
  }
  if (images > 4 || imageBytes > 6 * 1024 * 1024) throw new Error("最多 4 张图片，合计不能超过 6 MB");
  if (textBytes > 256 * 1024) throw new Error("文本附件合计不能超过 256 KB");
}

export function metadata(files: TicketAttachmentMeta[]) {
  const result = files.map(({ id, name, kind, mime, sizeBytes }) => {
    if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id) || typeof name !== "string" || !name.trim() ||
        name.length > 255 || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || typeof mime !== "string" ||
        mime.length > 100 || !(kind === "image" ? /^image\/(png|jpeg|webp)$/.test(mime)
          : kind === "text" && /^(text\/[\w.+-]+|application\/(json|xml|x-ndjson|octet-stream))$/i.test(mime))) {
      throw new Error("附件格式无效");
    }
    return { id, name, kind, mime, sizeBytes };
  });
  checkTotals(result);
  return result;
}

// Compute all sizes from the content, including for authenticated Hub uploads.
export function prepareAttachments(inputs: TicketAttachmentInput[], ids?: string[]): TicketAttachmentPayload[] {
  if (!Array.isArray(inputs) || inputs.length > 20) throw new Error("最多添加 20 个附件");
  const files = inputs.map(({ name, mime, base64, text }, i): TicketAttachmentPayload => {
    const id = ids ? ids[i] : randomUUID();
    if (typeof text === "string" && base64 === undefined && !text.includes("\0")) {
      return { id, name, mime, kind: "text", text, sizeBytes: Buffer.byteLength(text) };
    }
    if (typeof base64 !== "string" || text !== undefined) throw new Error("请选择图片或 UTF-8 文本附件");
    validateImages([{ name, mime: mime as ChatImage["mime"], base64 }]);
    return { id, name, mime, kind: "image", base64, sizeBytes: Buffer.byteLength(base64, "base64") };
  });
  metadata(files);
  return files;
}
