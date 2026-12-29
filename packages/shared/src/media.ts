import type { ChatImage } from "./domain.js";

const types = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
  gif: "image/gif", avif: "image/avif", bmp: "image/bmp", svg: "image/svg+xml",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", ogv: "video/ogg",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", ogg: "audio/ogg", flac: "audio/flac",
} as const;

export function mediaType(path: string) {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase();
  return ext && Object.hasOwn(types, ext) ? types[ext as keyof typeof types] : undefined;
}

export const chatImageFormats = {
  "image/png": { ext: "png", magic: "89504e470d0a1a0a" },
  "image/jpeg": { ext: "jpg", magic: "ffd8ff" },
  "image/webp": { ext: "webp", magic: "52494646" },
};

// Node transports validate the actual bytes before creating a session or
// saving a message. The server always repeats this check for external clients.
export function chatImageMime(data: Uint8Array) {
  if (data.length < 12) return;
  const signature = Buffer.from(data.subarray(0, 12)).toString("hex");
  return (Object.keys(chatImageFormats) as ChatImage["mime"][]).find(mime =>
    signature.startsWith(chatImageFormats[mime].magic) && (mime !== "image/webp" || signature.slice(16) === "57454250"));
}

export function validateImages(images: ChatImage[], retainedBytes = 0) {
  if (!Array.isArray(images) || images.length > 4) throw new Error("每条消息最多添加 4 张图片。");
  let remaining = 6 * 1024 * 1024 - retainedBytes;
  for (const image of images) {
    if (!image || !Object.hasOwn(chatImageFormats, image.mime) || typeof image.name !== "string" ||
        image.name.length > 255 || typeof image.base64 !== "string" || image.base64.length > 8 * 1024 * 1024) {
      throw new Error("仅支持 PNG、JPEG、WebP 图片，合计最多 6 MB。");
    }
    const data = Buffer.from(image.base64, "base64");
    remaining -= data.length;
    if (remaining < 0) throw new Error("图片合计不能超过 6 MB。");
    if (data.toString("base64") !== image.base64 || chatImageMime(data) !== image.mime) {
      throw new Error("图片格式与内容不匹配。");
    }
  }
}
