import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { chatImageFormats as formats, type ChatImage } from "@flow/shared";
import { readGeneratedImage } from "../git/workspaceMedia.js";

const extToMime: Record<string, ChatImage["mime"]> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

export interface ImageValidationOptions {
  maxCount?: number;
  maxSingleBytes?: number;
  maxTotalBytes?: number;
}

export function mimeFromImageExtension(filePath: string): ChatImage["mime"] | undefined {
  const match = /\.[a-z0-9]+$/i.exec(filePath);
  return match ? extToMime[match[0].toLowerCase()] : undefined;
}

export function validateImageMagic(data: Buffer, mime: ChatImage["mime"]): void {
  if (!Object.hasOwn(formats, mime)) {
    throw new Error("仅支持 PNG、JPEG、WebP 图片。");
  }
  if (data.length < 12 ||
      !data.subarray(0, 8).toString("hex").startsWith(formats[mime].magic) ||
      (mime === "image/webp" && data.toString("ascii", 8, 12) !== "WEBP")) {
    throw new Error("图片格式与内容不匹配。");
  }
}

export function validateImages(images: ChatImage[], retainedBytes = 0, options: ImageValidationOptions = {}) {
  const maxCount = options.maxCount ?? 4;
  const maxTotalBytes = options.maxTotalBytes ?? 6 * 1024 * 1024;
  const maxSingleBytes = options.maxSingleBytes ?? maxTotalBytes;
  const limitMb = Math.round(maxTotalBytes / (1024 * 1024));
  const singleMb = Math.round(maxSingleBytes / (1024 * 1024));
  if (!Array.isArray(images) || images.length > maxCount) {
    throw new Error(maxCount === 4 ? "每条消息最多添加 4 张图片。" : `最多支持 ${maxCount} 张图片。`);
  }
  let remaining = maxTotalBytes - retainedBytes;
  const maxBase64Len = Math.ceil(maxSingleBytes * 4 / 3) + 16;
  for (const image of images) {
    if (!image || !Object.hasOwn(formats, image.mime) || typeof image.name !== "string" ||
        image.name.length > 255 || typeof image.base64 !== "string" || image.base64.length > maxBase64Len) {
      throw new Error(`仅支持 PNG、JPEG、WebP 图片，单张最多 ${singleMb} MB，合计最多 ${limitMb} MB。`);
    }
    const data = Buffer.from(image.base64, "base64");
    if (data.length > maxSingleBytes) {
      throw new Error(`单张图片不能超过 ${singleMb} MB。`);
    }
    remaining -= data.length;
    if (remaining < 0) throw new Error(`图片合计不能超过 ${limitMb} MB。`);
    if (data.toString("base64") !== image.base64) {
      throw new Error("图片格式与内容不匹配。");
    }
    validateImageMagic(data, image.mime);
  }
}

/** Malformed or oversized output must not fail a successful text turn. */
export class ReplyImages {
  readonly items: ChatImage[] = [];
  private bytes = 0;
  add(raw: unknown, mime?: unknown) {
    if (typeof raw !== "string" || !raw || raw.length > 8 * 1024 * 1024 + 64 || this.items.length >= 4) return;
    const prefix = /^data:(image\/(?:png|jpeg|webp));base64,/i.exec(raw);
    const base64 = raw.slice(prefix?.[0].length ?? 0);
    const type = mime ?? prefix?.[1] ?? (base64.startsWith("/9j/") ? "image/jpeg" :
      base64.startsWith("UklGR") ? "image/webp" : "image/png");
    if (typeof type !== "string" || !Object.hasOwn(formats, type) || base64.length > 8 * 1024 * 1024 ||
        this.items.some(item => item.base64 === base64)) return;
    const format = type as ChatImage["mime"];
    const image = { name: "图片 " + (this.items.length + 1) + "." + formats[format].ext, mime: format, base64 };
    try { validateImages([image], this.bytes); } catch { return; }
    this.bytes += Buffer.byteLength(base64, "base64");
    this.items.push(image);
  }
}

// Some Codex versions omit the bytes and return only a generated file path.
// A path from the provider must never become a general local file reader.
export class CodexReplyImages extends ReplyImages {
  private readonly files = new Set<string>();

  generated(item: Record<string, unknown>) {
    if (item.failure || item.status === "failed" || this.items.length >= 4) return;
    const count = this.items.length;
    this.add(item.result);
    const path = item.savedPath ?? item.saved_path;
    if (this.items.length === count && typeof path === "string" && path.length <= 4096 && this.files.size < 4) {
      this.files.add(path);
    }
  }

  async collect(cwd: string, threadId: string | undefined, codexHome?: string) {
    const home = codexHome || join(homedir(), ".codex");
    for (const path of this.files) {
      if (this.items.length >= 4) break;
      const full = resolve(cwd, path);
      const generated = relative(home, full).split(sep);
      // Only this native thread's direct image files may live outside the
      // checkout. Check every folder below CODEX_HOME for symlinks as well.
      const root = isAbsolute(home) && generated.length === 3 && generated[0] === "generated_images" &&
        generated[1] === threadId ? home : cwd;
      const image = await readGeneratedImage(root, relative(root, full)).catch(() => undefined);
      if (image) this.add(image.base64, image.mime);
    }
  }
}

// Codex accepts local paths. Never place a user-provided name on disk or
// write an attachment into the checkout that the agent is working in.
export async function withImagePaths<T>(images: ChatImage[] | undefined, run: (paths: string[]) => Promise<T>) {
  if (!images?.length) return run([]);
  const dir = await mkdtemp(join(tmpdir(), "flow-chat-"));
  const paths: string[] = [];
  try {
    for (const image of images) {
      const path = join(dir, String(paths.length) + "." + formats[image.mime].ext);
      await writeFile(path, Buffer.from(image.base64, "base64"), { flag: "wx", mode: 0o600 });
      paths.push(path);
    }
    return await run(paths);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
