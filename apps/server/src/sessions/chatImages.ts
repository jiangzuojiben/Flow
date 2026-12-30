import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  agentAttachmentCapabilities,
  chatImageFormats as formats,
  mediaType,
  type AgentCliHealth,
  type AgentProviderId,
  type ChatImage,
  type SessionVisualArtifact,
  type StagedAttachmentRecord,
} from "@flow/shared";
import { readGeneratedImage } from "../git/workspaceMedia.js";

const extToMime: Record<string, ChatImage["mime"]> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

export const MAX_STAGED_ATTACHMENT_BYTES = 32 * 1024 * 1024;
export const MAX_SESSION_VISUAL_HTML_BYTES = 512 * 1024;

export interface ImageValidationOptions {
  maxCount?: number;
  maxSingleBytes?: number;
  maxTotalBytes?: number;
}

export function imageValidationForProvider(
  providerId: AgentProviderId,
  agent?: AgentCliHealth,
): ImageValidationOptions {
  const caps = agentAttachmentCapabilities(providerId, agent);
  return {
    maxCount: caps.inlineImages ? caps.maxImages : 0,
    maxSingleBytes: caps.inlineImages ? caps.maxSingleImageBytes : 0,
    maxTotalBytes: caps.inlineImages ? caps.maxTotalImageBytes : 0,
  };
}

function formatLimitMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return Number.isInteger(mb) ? String(mb) : mb.toFixed(1).replace(/\.0$/, "");
}

function safeScopeSegment(sessionId: string): string {
  if (typeof sessionId !== "string" || !sessionId) {
    throw new Error("无效的会话标识。");
  }
  const draftMatch = /^draft:([a-zA-Z0-9][a-zA-Z0-9._-]{0,120})$/.exec(sessionId);
  const candidate = draftMatch ? `draft-${draftMatch[1]}` : sessionId;
  if (
    candidate === "." ||
    candidate === ".." ||
    candidate.includes("..") ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(candidate)
  ) {
    throw new Error("无效的会话标识。");
  }
  return candidate;
}

export function sessionScratchDir(dataDir: string, sessionId: string): string {
  if (typeof dataDir !== "string" || !dataDir.trim()) {
    throw new Error("无效的数据目录。");
  }
  const scope = safeScopeSegment(sessionId);
  const sessionsRoot = resolve(dataDir, "sessions");
  const dir = resolve(sessionsRoot, scope, "scratch");
  const rel = relative(sessionsRoot, dir);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("无效的会话暂存目录。");
  }
  return dir;
}

const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

function sanitizeAttachmentFilename(rawName: string): string {
  if (typeof rawName !== "string" || !rawName.trim() || rawName.length > 512) {
    throw new Error("附件文件名无效。");
  }
  const leaf = rawName.replaceAll("\\", "/").split("/").pop() ?? "";
  let cleaned = leaf
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, "_")
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    cleaned = "attachment";
  }
  const rawExt = extname(cleaned);
  const ext = rawExt.length <= 16 ? rawExt : "";
  let stem = (ext ? cleaned.slice(0, -ext.length) : cleaned).replace(/[. ]+$/, "") || "attachment";
  if (WINDOWS_RESERVED_NAME.test(stem)) {
    stem = "_" + stem;
  }
  const maxStemLen = Math.max(1, 100 - ext.length);
  if (stem.length > maxStemLen) {
    stem = stem.slice(0, maxStemLen).replace(/[. ]+$/, "") || "attachment";
  }
  return stem + ext;
}

export async function stageSessionAttachment(
  dataDir: string,
  scopeId: string,
  name: string,
  base64: string,
  mime?: string,
): Promise<StagedAttachmentRecord> {
  if (typeof base64 !== "string") {
    throw new Error("附件内容必须是 Base64 字符串。");
  }
  const maxBase64Len = Math.ceil((MAX_STAGED_ATTACHMENT_BYTES * 4) / 3) + 16;
  if (base64.length > maxBase64Len) {
    throw new Error("单个临时附件不能超过 32 MB。");
  }
  const data = Buffer.from(base64, "base64");
  if (data.length > MAX_STAGED_ATTACHMENT_BYTES) {
    throw new Error("单个临时附件不能超过 32 MB。");
  }
  if (data.toString("base64") !== base64) {
    throw new Error("附件 Base64 编码无效。");
  }
  const safeName = sanitizeAttachmentFilename(name);
  const scratchDir = sessionScratchDir(dataDir, scopeId);
  const attachmentsDir = resolve(scratchDir, "attachments");
  await mkdir(attachmentsDir, { recursive: true, mode: 0o700 });
  const diskName = `${randomBytes(4).toString("hex")}-${safeName}`;
  const fullPath = resolve(attachmentsDir, diskName);
  if (dirname(fullPath) !== attachmentsDir) {
    throw new Error("附件目标路径无效。");
  }
  await writeFile(fullPath, data, { flag: "wx", mode: 0o600 });
  return {
    name: safeName,
    relativePath: `attachments/${diskName}`,
    path: fullPath,
    mime: mime || mediaType(safeName),
    sizeBytes: data.length,
  };
}

export async function readSessionVisualHtml(
  dataDir: string,
  sessionId: string,
  file: string,
): Promise<SessionVisualArtifact> {
  if (
    typeof file !== "string" ||
    !file ||
    file.length > 200 ||
    /[/\\:\x00-\x1f\x7f]/.test(file) ||
    file.startsWith(".") ||
    file.includes("..") ||
    /[. ]$/.test(file) ||
    !/\.html?$/i.test(file)
  ) {
    throw new Error("仅支持读取单层 .html 或 .htm 视觉文件。");
  }
  const scratchDir = sessionScratchDir(dataDir, sessionId);
  const fullPath = resolve(scratchDir, file);
  if (dirname(fullPath) !== scratchDir) {
    throw new Error("仅支持读取会话暂存目录内的单层视觉文件。");
  }
  const stat = await lstat(fullPath);
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new Error("只能读取常规 HTML 文件。");
  }
  if (stat.size > MAX_SESSION_VISUAL_HTML_BYTES) {
    throw new Error("HTML 视觉文件超过 512 KB 上限。");
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(fullPath, flags);
  try {
    const current = await handle.stat();
    if (
      !current.isFile() ||
      current.nlink !== 1 ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino
    ) {
      throw new Error("无法校验 HTML 视觉文件。");
    }
    if (current.size > MAX_SESSION_VISUAL_HTML_BYTES) {
      throw new Error("HTML 视觉文件超过 512 KB 上限。");
    }
    const buf = Buffer.alloc(current.size);
    let offset = 0;
    while (offset < current.size) {
      const { bytesRead } = await handle.read(buf, offset, current.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const html = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, offset));
    if (html.includes("\0")) {
      throw new Error("HTML 视觉文件包含无效字符。");
    }
    return {
      file,
      html,
      sizeBytes: offset,
      updatedAt: current.mtime.toISOString(),
    };
  } finally {
    await handle.close();
  }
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
  const limitMb = formatLimitMb(maxTotalBytes);
  const singleMb = formatLimitMb(maxSingleBytes);
  if (!Array.isArray(images) || images.length > maxCount) {
    throw new Error(
      maxCount <= 0
        ? "当前智能体不支持内联图片。"
        : maxCount === 4
          ? "每条消息最多添加 4 张图片。"
          : `最多支持 ${maxCount} 张图片。`,
    );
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
