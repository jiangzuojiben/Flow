import {
  mediaKind,
  mediaType,
  type AgentAttachmentCapabilities,
  type ChatImage,
  type MediaKind,
  type StagedAttachmentInput,
  type StagedAttachmentRecord,
} from "@flow/shared";
import type { Attachment } from "./desk";
import { fileLink } from "./fileLink";

const MB = 1024 * 1024;
const DEFAULT_MAX_IMAGES = 4;
const DEFAULT_MAX_IMAGE_BYTES = 6 * MB;
const MAX_ATTACHMENTS = 20;
const MAX_INLINE_TEXT_BYTES = 256 * 1024;
const MAX_STAGED_FILE_BYTES = 32 * MB;

const INLINE_IMAGE_MIMES = new Set<ChatImage["mime"]>(["image/png", "image/jpeg", "image/webp"]);

export const imageSource = (image: ChatImage) => `data:${image.mime};base64,${image.base64}`;

export function decodedBase64Bytes(base64: string): number {
  if (!base64) return 0;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MB) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
  return `${(bytes / MB).toFixed(1).replace(/\.0$/, "")} MB`;
}

function formatLimitMb(bytes: number): string {
  const mb = bytes / MB;
  return Number.isInteger(mb) ? String(mb) : mb.toFixed(1).replace(/\.0$/, "");
}

export function attachmentCapabilitySummary(
  providerLabel: string,
  capabilities: AgentAttachmentCapabilities,
): string {
  if (!capabilities.inlineImages || capabilities.maxImages <= 0) {
    return `${providerLabel} · 路径/暂存引用模式（自动将图片与媒体转为文件路径）`;
  }
  const single = formatLimitMb(capabilities.maxSingleImageBytes);
  const total = formatLimitMb(capabilities.maxTotalImageBytes);
  const suffix = capabilities.autoCompressImages ? "超限自动压缩或转路径" : "超限自动转路径";
  return `${providerLabel} · 最多 ${capabilities.maxImages} 张图 / 单张 ${single} MB / 合计 ${total} MB · ${suffix}`;
}

async function readBlobAsBase64(blob: Blob): Promise<string> {
  if (typeof FileReader !== "undefined") {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener("error", () => reject(new Error("无法读取文件内容")));
      reader.addEventListener("load", () => {
        const result = String(reader.result ?? "");
        const idx = result.indexOf(",");
        resolve(idx >= 0 ? result.slice(idx + 1) : result);
      });
      reader.readAsDataURL(blob);
    });
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function inferInlineImageMime(file: File): ChatImage["mime"] | undefined {
  if (INLINE_IMAGE_MIMES.has(file.type as ChatImage["mime"])) {
    return file.type as ChatImage["mime"];
  }
  const guessed = mediaType(file.name);
  if (guessed && INLINE_IMAGE_MIMES.has(guessed as ChatImage["mime"])) {
    return guessed as ChatImage["mime"];
  }
  return undefined;
}

function renameImageExtension(name: string, mime: ChatImage["mime"]): string {
  const ext = mime === "image/webp" ? ".webp" : mime === "image/jpeg" ? ".jpg" : ".png";
  if (/\.[a-z0-9]+$/i.test(name)) {
    return name.replace(/\.[a-z0-9]+$/i, ext);
  }
  return name + ext;
}

async function toImage(file: File, mime: ChatImage["mime"]): Promise<ChatImage> {
  const base64 = await readBlobAsBase64(file);
  return { name: file.name, mime, base64 };
}

export interface PreparedImageResult {
  image: ChatImage;
  delivery: "inline" | "compressed";
  sizeBytes: number;
  originalSizeBytes: number;
}

async function encodeBitmapCanvas(
  bitmap: ImageBitmap,
  width: number,
  height: number,
  mime: "image/webp" | "image/jpeg",
  quality: number,
): Promise<Blob | null> {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    if (mime === "image/jpeg") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, width, height);
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    return canvas.convertToBlob({ type: mime, quality });
  }
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    if (mime === "image/jpeg") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, width, height);
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    return new Promise<Blob | null>(resolve => canvas.toBlob(blob => resolve(blob), mime, quality));
  }
  return null;
}

/**
 * Automatically downscales and re-encodes oversized PNG/JPEG/WebP images to WebP/JPEG
 * using createImageBitmap + Canvas. Returns null if the image cannot fit within maxBytes.
 */
export async function compressImageIfNeeded(
  file: File,
  maxBytes: number,
): Promise<PreparedImageResult | null> {
  const mime = inferInlineImageMime(file);
  if (!mime || maxBytes <= 0) return null;
  if (file.size <= maxBytes) {
    return {
      image: await toImage(file, mime),
      delivery: "inline",
      sizeBytes: file.size,
      originalSizeBytes: file.size,
    };
  }
  if (typeof createImageBitmap !== "function") return null;

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return null;
  }

  try {
    if (!bitmap.width || !bitmap.height) return null;
    const maxEdge = Math.max(bitmap.width, bitmap.height);
    const initialCap = maxEdge > 3840 ? 3840 / maxEdge : 1;
    const scaleSteps = [initialCap, initialCap * 0.8, initialCap * 0.62, initialCap * 0.45, initialCap * 0.3, initialCap * 0.2];
    const attempts: Array<{ mime: "image/webp" | "image/jpeg"; quality: number }> = [
      { mime: "image/webp", quality: 0.86 },
      { mime: "image/webp", quality: 0.72 },
      { mime: "image/jpeg", quality: 0.82 },
      { mime: "image/jpeg", quality: 0.64 },
    ];

    for (const scale of scaleSteps) {
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      for (const attempt of attempts) {
        const blob = await encodeBitmapCanvas(bitmap, width, height, attempt.mime, attempt.quality).catch(() => null);
        if (!blob || blob.size === 0 || blob.size > maxBytes) continue;
        const outMime = (INLINE_IMAGE_MIMES.has(blob.type as ChatImage["mime"])
          ? blob.type
          : attempt.mime) as ChatImage["mime"];
        const base64 = await readBlobAsBase64(blob);
        if (decodedBase64Bytes(base64) > maxBytes) continue;
        return {
          image: {
            name: renameImageExtension(file.name, outMime),
            mime: outMime,
            base64,
          },
          delivery: "compressed",
          sizeBytes: blob.size,
          originalSizeBytes: file.size,
        };
      }
    }
    return null;
  } finally {
    bitmap.close?.();
  }
}

export function checkLimits(attachments: Attachment[], capabilities?: AgentAttachmentCapabilities) {
  const images = attachments.flatMap(a => a.image ? [a.image] : []);
  const maxImages = capabilities ? (capabilities.inlineImages ? capabilities.maxImages : 0) : DEFAULT_MAX_IMAGES;
  const maxSingleBytes = capabilities ? capabilities.maxSingleImageBytes : DEFAULT_MAX_IMAGE_BYTES;
  const maxTotalBytes = capabilities ? capabilities.maxTotalImageBytes : DEFAULT_MAX_IMAGE_BYTES;

  if (images.length > 0 && maxImages <= 0) {
    throw new Error("当前智能体不支持内联图片，请转为路径引用或移除图片。");
  }
  if (images.length > maxImages) {
    throw new Error(
      capabilities
        ? `当前智能体每条消息最多 ${maxImages} 张内联图片。`
        : "每条消息最多 4 张图片，合计不能超过 6 MB。",
    );
  }
  let totalImageBytes = 0;
  for (const image of images) {
    const bytes = decodedBase64Bytes(image.base64);
    if (capabilities && bytes > maxSingleBytes) {
      throw new Error(`单张图片不能超过 ${formatLimitMb(maxSingleBytes)} MB。`);
    }
    totalImageBytes += bytes;
  }
  if (totalImageBytes > maxTotalBytes) {
    throw new Error(
      capabilities
        ? `内联图片合计不能超过 ${formatLimitMb(maxTotalBytes)} MB。`
        : "每条消息最多 4 张图片，合计不能超过 6 MB。",
    );
  }

  const inlineTextBytes = new Blob(
    attachments
      .filter(a => !a.image && !a.media && !a.stagedPath)
      .map(a => a.text),
  ).size;
  if (attachments.length > MAX_ATTACHMENTS || inlineTextBytes > MAX_INLINE_TEXT_BYTES) {
    throw new Error("最多添加 20 个附件，文本合计不能超过 256 KB。请用 @ 引用工作区内的大文件。");
  }
}

export const localPreviews = new WeakMap<Attachment, File>();

export type StageAttachmentFn = (files: StagedAttachmentInput[]) => Promise<StagedAttachmentRecord[]>;

export interface ReadAttachmentsOptions {
  capabilities?: AgentAttachmentCapabilities;
  workspace?: string;
  existing?: Attachment[];
  stage?: StageAttachmentFn;
}

function defaultCapabilitiesForBool(allowImages: boolean): AgentAttachmentCapabilities {
  return {
    inlineImages: allowImages,
    maxImages: allowImages ? DEFAULT_MAX_IMAGES : 0,
    maxSingleImageBytes: allowImages ? DEFAULT_MAX_IMAGE_BYTES : 0,
    maxTotalImageBytes: allowImages ? DEFAULT_MAX_IMAGE_BYTES : 0,
    pathReferences: true,
    autoCompressImages: allowImages,
  };
}

export function workspaceRelativePath(file: File, workspace?: string): string | undefined {
  if (!workspace || typeof window === "undefined") return undefined;
  const full = window.flowDesktop?.getFilePath?.(file);
  if (!full) return undefined;
  return fileLink(encodeURI(full.replaceAll("\\", "/")).replaceAll("#", "%23"), workspace)?.path;
}

async function tryDecodeUtf8(file: File): Promise<string | undefined> {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    return text.includes("\0") ? undefined : text;
  } catch {
    return undefined;
  }
}

export async function readAttachments(
  files: File[],
  allowImagesOrOptions: boolean | ReadAttachmentsOptions,
  workspaceArg?: string,
): Promise<Attachment[]> {
  const options: ReadAttachmentsOptions = typeof allowImagesOrOptions === "boolean"
    ? { capabilities: defaultCapabilitiesForBool(allowImagesOrOptions), workspace: workspaceArg }
    : allowImagesOrOptions;
  const capabilities = options.capabilities ?? defaultCapabilitiesForBool(true);
  const workspace = options.workspace;
  const existing = options.existing ?? [];

  if (existing.length + files.length > MAX_ATTACHMENTS) {
    throw new Error(`最多添加 ${MAX_ATTACHMENTS} 个附件，请减少所选文件。`);
  }

  let usedInlineImages = existing.filter(a => Boolean(a.image)).length;
  let usedInlineImageBytes = existing.reduce((sum, a) => sum + (a.image ? decodedBase64Bytes(a.image.base64) : 0), 0);
  let usedInlineTextBytes = new Blob(
    existing.filter(a => !a.image && !a.media && !a.stagedPath).map(a => a.text),
  ).size;

  interface PendingStage {
    index: number;
    file: File;
    kind?: MediaKind;
    input: StagedAttachmentInput;
  }

  const results: Array<Attachment | undefined> = new Array(files.length);
  const pendingStages: PendingStage[] = [];

  const queueStage = async (index: number, file: File, kind?: MediaKind) => {
    if (!options.stage) return false;
    if (file.size > MAX_STAGED_FILE_BYTES) {
      throw new Error(`文件 ${file.name} 超过 32 MB 暂存上限，请放入工作区目录后使用 @ 引用。`);
    }
    const base64 = await readBlobAsBase64(file);
    pendingStages.push({
      index,
      file,
      kind,
      input: { name: file.name, mime: file.type || mediaType(file.name), base64 },
    });
    return true;
  };

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const kind = mediaKind(file.name);
    const inlineMime = inferInlineImageMime(file);
    const relPath = workspaceRelativePath(file, workspace);
    const isNonInlineMedia = Boolean(
      kind && (kind !== "image" || !inlineMime)
    ) || /^(?:video|audio)\//.test(file.type);

    // 1. Non-inline media (3D, texture, video, audio, HTML, PDF, GIF/SVG/AVIF...)
    if (isNonInlineMedia) {
      const effectiveKind = kind ?? (file.type.startsWith("video/") ? "video" : file.type.startsWith("audio/") ? "audio" : undefined);
      if (relPath) {
        results[i] = {
          name: file.name,
          text: relPath,
          media: true,
          mediaKind: effectiveKind,
          delivery: "workspace_ref",
          sizeBytes: file.size,
        };
        continue;
      }
      if (await queueStage(i, file, effectiveKind)) continue;
      if (workspace) {
        const previewOnly: Attachment = {
          name: file.name,
          text: "",
          media: true,
          mediaKind: effectiveKind,
          sizeBytes: file.size,
        };
        localPreviews.set(previewOnly, file);
        results[i] = previewOnly;
        continue;
      }
      throw new Error("请选择文本或代码文件");
    }

    // 2. Inline-capable image (PNG / JPEG / WebP) or other image/*
    if (inlineMime || file.type.startsWith("image/")) {
      if (inlineMime && capabilities.inlineImages && usedInlineImages < capabilities.maxImages) {
        const remainingTotal = capabilities.maxTotalImageBytes - usedInlineImageBytes;
        const budget = Math.min(capabilities.maxSingleImageBytes, remainingTotal);
        if (budget > 0) {
          if (file.size <= budget) {
            const image = await toImage(file, inlineMime);
            const bytes = decodedBase64Bytes(image.base64);
            usedInlineImages += 1;
            usedInlineImageBytes += bytes;
            results[i] = {
              name: image.name,
              text: "",
              image,
              delivery: "inline",
              mediaKind: "image",
              sizeBytes: bytes,
              originalSizeBytes: file.size,
            };
            continue;
          }
          if (capabilities.autoCompressImages) {
            const compressed = await compressImageIfNeeded(file, budget);
            if (compressed) {
              usedInlineImages += 1;
              usedInlineImageBytes += compressed.sizeBytes;
              results[i] = {
                name: compressed.image.name,
                text: "",
                image: compressed.image,
                delivery: compressed.delivery,
                mediaKind: "image",
                sizeBytes: compressed.sizeBytes,
                originalSizeBytes: compressed.originalSizeBytes,
              };
              continue;
            }
          }
        }
      }

      // Downgrade oversized / overflow / unsupported-inline image to workspace_ref or staged_ref
      if (capabilities.pathReferences) {
        if (relPath) {
          results[i] = {
            name: file.name,
            text: relPath,
            media: true,
            mediaKind: "image",
            delivery: "workspace_ref",
            sizeBytes: file.size,
            originalSizeBytes: file.size,
          };
          continue;
        }
        if (await queueStage(i, file, "image")) continue;
      }

      if (!capabilities.inlineImages) {
        throw new Error("当前智能体只接受文本或代码文件，请切换到支持图片的智能体。");
      }
      if (!inlineMime) {
        throw new Error("请选择 PNG、JPEG 或 WebP 图片。");
      }
      throw new Error(
        `图片 ${file.name} 超过当前智能体限额（最多 ${capabilities.maxImages} 张 / 单张 ${formatLimitMb(capabilities.maxSingleImageBytes)} MB / 合计 ${formatLimitMb(capabilities.maxTotalImageBytes)} MB）。`,
      );
    }

    // 3. Text/code files or generic binary files
    if (file.size <= MAX_INLINE_TEXT_BYTES - usedInlineTextBytes) {
      const text = await tryDecodeUtf8(file);
      if (text !== undefined) {
        const textBytes = new Blob([text]).size;
        if (textBytes <= MAX_INLINE_TEXT_BYTES - usedInlineTextBytes) {
          usedInlineTextBytes += textBytes;
          results[i] = {
            name: file.name,
            text,
            delivery: "inline",
            sizeBytes: file.size,
          };
          continue;
        }
      }
    }

    // Oversized text or binary file: downgrade to workspace_ref or staged_ref
    if (capabilities.pathReferences) {
      if (relPath) {
        results[i] = {
          name: file.name,
          text: relPath,
          media: true,
          delivery: "workspace_ref",
          sizeBytes: file.size,
        };
        continue;
      }
      if (await queueStage(i, file, undefined)) continue;
    }

    if (file.size > MAX_INLINE_TEXT_BYTES) {
      throw new Error("最多添加 20 个附件，文本合计不能超过 256 KB。请用 @ 引用工作区内的大文件。");
    }
    throw new Error("仅支持 UTF-8 文本和代码文件");
  }

  if (pendingStages.length > 0 && options.stage) {
    const stagedRecords = await options.stage(pendingStages.map(item => item.input));
    if (stagedRecords.length !== pendingStages.length) {
      throw new Error("暂存附件数量不匹配，请重试。");
    }
    for (let j = 0; j < pendingStages.length; j++) {
      const pending = pendingStages[j];
      const record = stagedRecords[j];
      const attachment: Attachment = {
        name: pending.file.name,
        text: "",
        media: true,
        mediaKind: pending.kind,
        delivery: "staged_ref",
        stagedPath: record.path,
        sizeBytes: record.sizeBytes,
        originalSizeBytes: pending.file.size,
      };
      localPreviews.set(attachment, pending.file);
      results[pending.index] = attachment;
    }
  }

  const attachments = results.filter((item): item is Attachment => Boolean(item));
  checkLimits([...existing, ...attachments], options.capabilities);
  return attachments;
}

export function attachmentText(file: Attachment): string {
  if (file.delivery === "staged_ref" || file.stagedPath) {
    if (!file.stagedPath) {
      throw new Error("暂存附件路径缺失，请重新添加。");
    }
    const safeName = file.name.replace(/[\r\n]/g, " ").trim() || "attachment";
    return `临时附件 ${safeName} @${JSON.stringify(file.stagedPath)}`;
  }
  if (file.media || file.delivery === "workspace_ref") {
    if (!file.text) {
      throw new Error("仅供预览的资源无法发送，请先移除或改用工作区内的文件。");
    }
    return "工作区资源 @" + JSON.stringify(file.text);
  }
  return "附件 " + file.name + "\n" + file.text;
}

export interface LocationMention {
  raw: string;
  path: string;
  startLine?: number;
  endLine?: number;
  column?: number;
  /** Formatted range badge such as "#L10-25" or "#L42" (empty when no line is specified). */
  rangeLabel: string;
  start: number;
  end: number;
}

const LOCATION_SUFFIX_RE = /^(?:(?:#L?(\d{1,8})(?:(?:-L?(\d{1,8}))|(?:C(\d{1,8})))?)|(?::(\d{1,8})(?:(?:-(\d{1,8}))|(?::(\d{1,8})))?))$/i;
const TRAILING_PUNCT_RE = /[.,;:!?，。；：！？)）\]】」』>]+$/;

function parseLocationSuffix(suffix: string): {
  startLine?: number;
  endLine?: number;
  column?: number;
  rangeLabel: string;
} {
  if (!suffix) return { rangeLabel: "" };
  const match = LOCATION_SUFFIX_RE.exec(suffix);
  if (!match) return { rangeLabel: "" };
  const startLine = Number(match[1] ?? match[4]);
  if (!Number.isSafeInteger(startLine) || startLine <= 0) return { rangeLabel: "" };
  const rawEnd = match[2] ?? match[5];
  const rawCol = match[3] ?? match[6];
  const endLine = rawEnd ? Number(rawEnd) : undefined;
  const column = rawCol ? Number(rawCol) : undefined;
  if (endLine && Number.isSafeInteger(endLine) && endLine > startLine) {
    return { startLine, endLine, rangeLabel: `#L${startLine}-${endLine}` };
  }
  if (column && Number.isSafeInteger(column) && column > 0) {
    return { startLine, column, rangeLabel: `#L${startLine}:${column}` };
  }
  return { startLine, rangeLabel: `#L${startLine}` };
}

function isAttachmentLinePrefix(text: string, atIndex: number): boolean {
  const lineStart = text.lastIndexOf("\n", atIndex - 1) + 1;
  const before = text.slice(lineStart, atIndex);
  return before === "工作区资源 " || /^临时附件 (?:[^\r\n]+? )?$/.test(before);
}

/**
 * Extracts workspace file & line-range mentions written with @path, @path:10-25,
 * @path#L10-25, or quoted @"path with space"#L10-25.
 */
export function extractLocationMentions(text: string): LocationMention[] {
  if (!text || !text.includes("@")) return [];
  const results: LocationMention[] = [];
  const seen = new Set<string>();
  const pattern = /(^|[\s([「（【<])@(?:"([^"\r\n]+)"((?:#L?\d{1,8}(?:-L?\d{1,8}|C\d{1,8})?|:\d{1,8}(?:-\d{1,8}|:\d{1,8})?)?)|([^\s"'<>[\]()「」（）【】\r\n]+))/gi;

  for (const match of text.matchAll(pattern)) {
    const prefix = match[1] ?? "";
    const atIndex = (match.index ?? 0) + prefix.length;
    if (isAttachmentLinePrefix(text, atIndex)) continue;

    let rawPath = "";
    let suffix = "";
    let rawToken = "";

    if (match[2] !== undefined) {
      rawPath = match[2];
      suffix = match[3] ?? "";
      rawToken = match[0].slice(prefix.length);
    } else if (match[4] !== undefined) {
      const cleaned = match[4].replace(TRAILING_PUNCT_RE, "");
      if (!cleaned) continue;
      rawToken = "@" + cleaned;
      const suffixMatch = /((?:#L?\d{1,8}(?:-L?\d{1,8}|C\d{1,8})?|:\d{1,8}(?:-\d{1,8}|:\d{1,8})?))$/i.exec(cleaned);
      if (suffixMatch) {
        suffix = suffixMatch[1];
        rawPath = cleaned.slice(0, -suffix.length);
      } else {
        rawPath = cleaned;
      }
      // Skip bare @mentions without path separator, extension, or line suffix (e.g. @alice)
      if (!suffix && !rawPath.includes("/") && !rawPath.includes("\\") && !rawPath.includes(".")) {
        continue;
      }
    }

    const normalizedPath = rawPath.replaceAll("\\", "/").replace(/^\/+/, "");
    if (!normalizedPath || normalizedPath.endsWith("/") || normalizedPath.includes("://")) continue;
    const loc = parseLocationSuffix(suffix);
    const dedupeKey = `${normalizedPath}\0${loc.rangeLabel}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    results.push({
      raw: rawToken,
      path: normalizedPath,
      startLine: loc.startLine,
      endLine: loc.endLine,
      column: loc.column,
      rangeLabel: loc.rangeLabel,
      start: atIndex,
      end: atIndex + rawToken.length,
    });
  }

  return results;
}

export interface ParsedUserAttachment {
  kind: "workspace_ref" | "staged_ref" | "text_attachment";
  name: string;
  path?: string;
  text?: string;
  mediaKind?: MediaKind;
  raw: string;
}

export interface ParsedUserMessage {
  body: string;
  attachments: ParsedUserAttachment[];
  locations: LocationMention[];
}

const WORKSPACE_REF_LINE_RE = /^工作区资源 @("(?:[^"\\\n]|\\.)*")$/;
const STAGED_REF_LINE_RE = /^临时附件 (?:([^\r\n]+?) )?@("(?:[^"\\\n]|\\.)*")$/;
const TEXT_ATTACHMENT_HEADER_RE = /^附件 ([^\r\n]+)$/;

function fileBasename(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/");
  return normalized.split("/").pop() || filePath;
}

/**
 * Parses serialized workspace references, staged attachment references, inline text attachment
 * blocks, and @location mentions from a sent user message without mutating the original content.
 */
export function parseUserMessageAttachments(text: string): ParsedUserMessage {
  if (!text) return { body: "", attachments: [], locations: [] };

  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const attachments: ParsedUserAttachment[] = [];
  const bodyLines: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // 1. Workspace resource reference line
    const wsMatch = WORKSPACE_REF_LINE_RE.exec(line);
    if (wsMatch) {
      try {
        const parsedPath = JSON.parse(wsMatch[1]);
        if (typeof parsedPath === "string" && parsedPath) {
          const name = fileBasename(parsedPath);
          attachments.push({
            kind: "workspace_ref",
            name,
            path: parsedPath,
            mediaKind: mediaKind(parsedPath),
            raw: line,
          });
          i += 1;
          continue;
        }
      } catch {
        // Fall through to prose
      }
    }

    // 2. Staged session attachment reference line
    const stagedMatch = STAGED_REF_LINE_RE.exec(line);
    if (stagedMatch) {
      try {
        const parsedPath = JSON.parse(stagedMatch[2]);
        if (typeof parsedPath === "string" && parsedPath) {
          const name = stagedMatch[1]?.trim() || fileBasename(parsedPath);
          attachments.push({
            kind: "staged_ref",
            name,
            path: parsedPath,
            mediaKind: mediaKind(name) ?? mediaKind(parsedPath),
            raw: line,
          });
          i += 1;
          continue;
        }
      } catch {
        // Fall through to prose
      }
    }

    // 3. Inline text attachment block ("附件 <name>\n<content>") at start or after a blank line
    const prevWasBoundary = i === 0 || lines[i - 1] === "";
    const textHeader = prevWasBoundary ? TEXT_ATTACHMENT_HEADER_RE.exec(line) : null;
    if (textHeader && i + 1 < lines.length) {
      const name = textHeader[1].trim();
      const contentLines: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        if (
          lines[j] === "" &&
          j + 1 < lines.length &&
          (WORKSPACE_REF_LINE_RE.test(lines[j + 1]) ||
            STAGED_REF_LINE_RE.test(lines[j + 1]) ||
            (TEXT_ATTACHMENT_HEADER_RE.test(lines[j + 1]) && j + 2 < lines.length))
        ) {
          break;
        }
        contentLines.push(lines[j]);
        j += 1;
      }
      const raw = [line, ...contentLines].join("\n");
      attachments.push({
        kind: "text_attachment",
        name,
        text: contentLines.join("\n"),
        mediaKind: mediaKind(name),
        raw,
      });
      i = j;
      continue;
    }

    bodyLines.push(line);
    i += 1;
  }

  // Collapse excess blank lines created when attachment blocks were stripped
  const body = bodyLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const locations = extractLocationMentions(body);
  return { body, attachments, locations };
}
