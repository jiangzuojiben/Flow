import type { ChatImage } from "./domain.js";

export type MediaKind = "image" | "video" | "audio" | "model3d" | "texture" | "html" | "pdf";

const types = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
  gif: "image/gif", avif: "image/avif", bmp: "image/bmp", svg: "image/svg+xml", ico: "image/x-icon",
  tga: "image/x-tga", hdr: "image/vnd.radiance", exr: "image/x-exr",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", ogv: "video/ogg",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", ogg: "audio/ogg", flac: "audio/flac",
  fbx: "model/vnd.autodesk.fbx", obj: "model/obj", mtl: "model/mtl",
  glb: "model/gltf-binary", gltf: "model/gltf+json", bin: "application/octet-stream",
  stl: "model/stl", ply: "model/ply",
  html: "text/html", htm: "text/html",
  pdf: "application/pdf",
} as const;

const kinds: Record<string, MediaKind> = {
  png: "image", jpg: "image", jpeg: "image", webp: "image",
  gif: "image", avif: "image", bmp: "image", svg: "image", ico: "image",
  tga: "texture", hdr: "texture", exr: "texture",
  mp4: "video", m4v: "video", webm: "video", mov: "video", ogv: "video",
  mp3: "audio", wav: "audio", m4a: "audio", ogg: "audio", flac: "audio",
  fbx: "model3d", obj: "model3d", glb: "model3d", gltf: "model3d", stl: "model3d", ply: "model3d",
  html: "html", htm: "html",
  pdf: "pdf",
};

const companionExtensions = new Set(["mtl", "bin"]);

function mediaExtension(path: string): string | undefined {
  return /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase();
}

export function mediaType(path: string) {
  const ext = mediaExtension(path);
  return ext && Object.hasOwn(types, ext) ? types[ext as keyof typeof types] : undefined;
}

export function mediaKind(path: string): MediaKind | undefined {
  const ext = mediaExtension(path);
  return ext && Object.hasOwn(kinds, ext) ? kinds[ext] : undefined;
}

export function isCompanionMedia(path: string): boolean {
  const ext = mediaExtension(path);
  return Boolean(ext && companionExtensions.has(ext));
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

export interface ValidateImagesOptions {
  maxCount?: number;
  maxSingleBytes?: number;
  maxTotalBytes?: number;
}

const DEFAULT_MAX_IMAGES = 4;
const DEFAULT_MAX_TOTAL_BYTES = 6 * 1024 * 1024;

function formatLimitMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return Number.isInteger(mb) ? String(mb) : mb.toFixed(1).replace(/\.0$/, "");
}

export function validateImages(images: ChatImage[], retainedBytes = 0, options?: ValidateImagesOptions) {
  const maxCount = options?.maxCount ?? DEFAULT_MAX_IMAGES;
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const maxSingleBytes = options?.maxSingleBytes ?? maxTotalBytes;
  const hasExplicitSingleLimit = options?.maxSingleBytes !== undefined;

  if (!Array.isArray(images) || images.length > maxCount) {
    throw new Error(maxCount <= 0 ? "当前智能体不支持内联图片。" : `每条消息最多添加 ${maxCount} 张图片。`);
  }
  const maxBase64Len = Math.ceil(Math.max(maxSingleBytes, maxTotalBytes) / 3) * 4 + 4;
  const totalMb = formatLimitMb(maxTotalBytes);
  let remaining = maxTotalBytes - retainedBytes;
  for (const image of images) {
    if (!image || !Object.hasOwn(chatImageFormats, image.mime) || typeof image.name !== "string" ||
        image.name.length > 255 || typeof image.base64 !== "string" || image.base64.length > maxBase64Len) {
      throw new Error(`仅支持 PNG、JPEG、WebP 图片，合计最多 ${totalMb} MB。`);
    }
    const data = Buffer.from(image.base64, "base64");
    if (hasExplicitSingleLimit && data.length > maxSingleBytes) {
      throw new Error(`单张图片不能超过 ${formatLimitMb(maxSingleBytes)} MB。`);
    }
    remaining -= data.length;
    if (remaining < 0) throw new Error(`图片合计不能超过 ${totalMb} MB。`);
    if (data.toString("base64") !== image.base64 || chatImageMime(data) !== image.mime) {
      throw new Error("图片格式与内容不匹配。");
    }
  }
}
