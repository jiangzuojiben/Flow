import type { ChatImage } from "@flow/shared";
import type { Attachment } from "./desk";

export const imageSource = (image: ChatImage) => `data:${image.mime};base64,${image.base64}`;

function toImage(file: File) {
  return new Promise<ChatImage>((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("error", () => reject(new Error("无法读取图片")));
    reader.addEventListener("load", () => resolve({
      name: file.name, mime: file.type as ChatImage["mime"], base64: String(reader.result).split(",")[1],
    }));
    reader.readAsDataURL(file);
  });
}

export function checkLimits(attachments: Attachment[]) {
  const images = attachments.flatMap(a => a.image ? [a.image] : []);
  if (images.length > 4 || images.reduce((n, image) => n + image.base64.length, 0) > 8 * 1024 * 1024) {
    throw new Error("每条消息最多 4 张图片，合计不能超过 6 MB。");
  }
  if (attachments.length > 20 || new Blob(attachments.map(a => a.text)).size > 256 * 1024) {
    throw new Error("最多添加 20 个附件，文本合计不能超过 256 KB。请用 @ 引用工作区内的大文件。");
  }
}

export async function readAttachments(files: File[], allowImages: boolean): Promise<Attachment[]> {
  if (files.length > 20 || files.reduce((n, file) => n + file.size, 0) > 6 * 1024 * 1024 + 256 * 1024) {
    throw new Error("附件过多或过大，请减少所选文件。");
  }
  const attachments = await Promise.all(files.map(async file => {
    if (file.type.startsWith("image/")) {
      if (!allowImages) throw new Error("当前智能体只接受文本或代码文件，请切换到支持图片的智能体。");
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) throw new Error("请选择 PNG、JPEG 或 WebP 图片。");
      return { name: file.name, text: "", image: await toImage(file) };
    }
    if (/^(video|audio)\//.test(file.type)) throw new Error("请选择文本或代码文件");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    if (text.includes("\0")) throw new Error("仅支持 UTF-8 文本和代码文件");
    return { name: file.name, text };
  }));
  checkLimits(attachments);
  return attachments;
}
