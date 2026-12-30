import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { isCompanionMedia, mediaType } from "@flow/shared";
import { workspacePath } from "./workspacePath.js";

const HEAD_BYTES = 4096;
const MB = 1024 * 1024;
const TGA_IMAGE_TYPES = new Set([1, 2, 3, 9, 10, 11]);
const TGA_PIXEL_DEPTHS = new Set([8, 15, 16, 24, 32]);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

// Chromium requests individual byte ranges when loading metadata and seeking.
function byteRange(range: string | undefined, size: number) {
  if (!range) return { start: 0, end: size - 1 };
  const pair = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!pair || (!pair[1] && !pair[2])) return;
  const start = pair[1] ? Number(pair[1]) : Math.max(0, size - Number(pair[2]));
  const end = pair[1] && pair[2] ? Math.min(Number(pair[2]), size - 1) : size - 1;
  if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end) return { start, end };
}

export function maxMediaBytes(mime: string): number | undefined {
  switch (mime) {
    case "model/vnd.autodesk.fbx":
    case "model/obj":
    case "model/mtl":
    case "model/gltf-binary":
    case "model/gltf+json":
    case "model/stl":
    case "model/ply":
    case "application/octet-stream":
      return 128 * MB;
    case "image/x-tga":
    case "image/vnd.radiance":
    case "image/x-exr":
    case "image/x-icon":
    case "application/pdf":
      return 64 * MB;
    case "text/html":
      return 2 * MB;
    default:
      return mime.startsWith("image/") ? 32 * MB : undefined;
  }
}

function decodeUtf8Text(head: Buffer, isPartial: boolean): string | undefined {
  if (!head.length || head.includes(0)) return undefined;
  let end = head.length;
  if (isPartial) {
    // Trim a multi-byte UTF-8 sequence split across the head read boundary.
    let i = end - 1;
    let continuations = 0;
    while (i >= 0 && continuations < 3 && (head[i] & 0xc0) === 0x80) {
      i--;
      continuations++;
    }
    if (i >= 0) {
      const lead = head[i];
      let expected = 1;
      if ((lead & 0xe0) === 0xc0) expected = 2;
      else if ((lead & 0xf0) === 0xe0) expected = 3;
      else if ((lead & 0xf8) === 0xf0) expected = 4;
      if (expected > 1 && end - i < expected) end = i;
    }
  }
  if (!end) return undefined;
  try {
    return utf8Decoder.decode(head.subarray(0, end));
  } catch {
    return undefined;
  }
}

function matchesTga(head: Buffer): boolean {
  if (head.length < 18) return false;
  const colorMapType = head[1];
  const imageType = head[2];
  const width = head.readUInt16LE(12);
  const height = head.readUInt16LE(14);
  const pixelDepth = head[16];
  return (colorMapType === 0 || colorMapType === 1) &&
    TGA_IMAGE_TYPES.has(imageType) &&
    width > 0 && height > 0 && width <= 32768 && height <= 32768 &&
    TGA_PIXEL_DEPTHS.has(pixelDepth);
}

function matchesGltf(head: Buffer, isPartial: boolean, tail?: Buffer): boolean {
  const raw = decodeUtf8Text(head, isPartial);
  if (!raw) return false;
  const text = raw.replace(/^\uFEFF/, "");
  if (!/^\s*\{/.test(text)) return false;
  if (!isPartial) {
    try {
      const parsed = JSON.parse(text) as unknown;
      return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed) && "asset" in parsed);
    } catch {
      return false;
    }
  }
  if (/"asset"\s*:/.test(text)) return true;
  if (tail && tail.length > 0 && !tail.includes(0)) {
    return /"asset"\s*:/.test(tail.toString("utf8"));
  }
  return false;
}

export function matchesMedia(
  mime: string,
  head: Buffer,
  size = head.length,
  options?: { allowCompanion?: boolean; tail?: Buffer },
): boolean {
  const isPartial = size > head.length;
  const tag = (value: string, at = 0) =>
    head.length >= at + value.length && head.toString("latin1", at, at + value.length) === value;
  switch (mime) {
    case "image/png": return tag("\x89PNG\r\n\x1a\n");
    case "image/jpeg": return tag("\xff\xd8\xff");
    case "image/webp": return tag("RIFF") && tag("WEBP", 8);
    case "image/gif": return tag("GIF87a") || tag("GIF89a");
    case "image/bmp": return tag("BM");
    case "image/avif": return tag("ftypavif", 4) || tag("ftypavis", 4);
    case "image/svg+xml": return /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head.toString("utf8"));
    case "image/x-icon": return head.length >= 6 && head[0] === 0x00 && head[1] === 0x00 && head[2] === 0x01 && head[3] === 0x00;
    case "image/x-tga": return matchesTga(head);
    case "image/vnd.radiance": return tag("#?RADIANCE") || tag("#?RGBE");
    case "image/x-exr": return head.length >= 4 && head[0] === 0x76 && head[1] === 0x2f && head[2] === 0x31 && head[3] === 0x01;
    case "video/mp4": case "video/quicktime": case "audio/mp4": return tag("ftyp", 4);
    case "video/webm": return tag("\x1aE\xdf\xa3");
    case "video/ogg": case "audio/ogg": return tag("OggS");
    case "audio/mpeg": return tag("ID3") || (head.length >= 2 && head[0] === 255 && (head[1] & 224) === 224);
    case "audio/wav": return tag("RIFF") && tag("WAVE", 8);
    case "audio/flac": return tag("fLaC");
    case "model/vnd.autodesk.fbx": {
      if (tag("Kaydara FBX Binary  \0")) return true;
      const text = decodeUtf8Text(head, isPartial);
      return Boolean(text && /(?:;\s*FBX|\bFBXHeaderExtension\b)/.test(text));
    }
    case "model/gltf-binary": return head.length >= 12 && tag("glTF");
    case "model/gltf+json": return matchesGltf(head, isPartial, options?.tail);
    case "model/obj":
    case "model/mtl":
      return decodeUtf8Text(head, isPartial) !== undefined;
    case "application/octet-stream":
      return Boolean(options?.allowCompanion && head.length > 0);
    case "model/stl": {
      if (size >= 84 && head.length >= 84 && 84 + head.readUInt32LE(80) * 50 === size) return true;
      const text = decodeUtf8Text(head, isPartial);
      return Boolean(text && /^\s*solid(?:\s|$)/i.test(text));
    }
    case "model/ply":
      return head.length >= 4 && /^ply(?:\r?\n|\s)/.test(head.toString("latin1", 0, Math.min(head.length, 16)));
    case "application/pdf":
      return tag("%PDF-");
    case "text/html":
      return decodeUtf8Text(head, isPartial) !== undefined;
    default: return false;
  }
}

// Use the editor's checkout boundary. Both playback and image imports must
// read from the checked handle rather than reopening a path after validation.
async function withMedia<T>(
  root: string,
  path: string,
  read: (file: FileHandle, mime: string, size: number) => Promise<T>,
  options?: { allowCompanion?: boolean },
) {
  const mime = mediaType(path);
  if (!mime || path.length > 4096) throw new Error("不支持预览此文件");
  if (mime === "application/octet-stream" && (!options?.allowCompanion || !isCompanionMedia(path))) {
    throw new Error("不支持预览此文件");
  }
  const full = await workspacePath(root, path);
  const stat = await lstat(full);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("只能预览常规文件");
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await file.stat();
    const { size } = current;
    const limit = maxMediaBytes(mime);
    if (!current.isFile() || current.nlink !== 1 || current.dev !== stat.dev || current.ino !== stat.ino ||
        !size || (limit !== undefined && size > limit)) throw new Error("无法预览此文件");
    const headLen = Math.min(HEAD_BYTES, size);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(headLen), 0, headLen, 0);
    const head = buffer.subarray(0, bytesRead);
    let tail: Buffer | undefined;
    if (mime === "model/gltf+json" && size > bytesRead && !/"asset"\s*:/.test(head.toString("utf8"))) {
      const tailLen = Math.min(HEAD_BYTES, size);
      const tailRead = await file.read(Buffer.alloc(tailLen), 0, tailLen, size - tailLen);
      tail = tailRead.buffer.subarray(0, tailRead.bytesRead);
    }
    if (!matchesMedia(mime, head, size, { allowCompanion: options?.allowCompanion, tail })) {
      throw new Error("媒体格式与内容不匹配");
    }
    return await read(file, mime, size);
  } finally { await file.close(); }
}

async function streamMediaResponse(file: FileHandle, mime: string, size: number, res: ServerResponse) {
  const range = res.req.headers.range;
  const bounds = byteRange(range, size);
  if (!bounds) {
    res.writeHead(416, { "Content-Range": "bytes */" + size });
    res.end();
    return;
  }
  const { start, end } = bounds;
  res.writeHead(range ? 206 : 200, {
    "Accept-Ranges": "bytes",
    "Content-Type": mime === "text/html" ? "text/html; charset=utf-8" : mime,
    "Content-Length": end - start + 1,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    ...(range && { "Content-Range": "bytes " + start + "-" + end + "/" + size }),
  });
  await pipeline(file.createReadStream({ start, end, autoClose: false }), res);
}

// The picker only needs a verdict. Use the same checked handle and format
// validation as playback, without requesting media bytes from the renderer.
export function checkWorkspaceMedia(root: string, path: string) {
  return withMedia(root, path, async () => undefined);
}

export function readGeneratedImage(root: string, path: string) {
  return withMedia(root, path, async (file, mime, size) => {
    if (!["image/png", "image/jpeg", "image/webp"].includes(mime) || size > 6 * 1024 * 1024) return;
    const { buffer, bytesRead } = await file.read(Buffer.alloc(size), 0, size, 0);
    if (bytesRead === size) return { mime, base64: buffer.toString("base64") };
  });
}

// Stream byte ranges so large videos and 3D models never enter JSON or the WS snapshot.
export function serveWorkspaceMedia(root: string, path: string, res: ServerResponse) {
  return withMedia(root, path, (file, mime, size) => streamMediaResponse(file, mime, size, res), {
    allowCompanion: true,
  });
}

// Stream media generated inside FLOW_CHAT_SCRATCH_DIR with the same path, symlink,
// hardlink, format and CSP sandbox protections as workspace media.
export function serveSessionScratchMedia(scratchRoot: string, path: string, res: ServerResponse) {
  return withMedia(scratchRoot, path, (file, mime, size) => streamMediaResponse(file, mime, size, res), {
    allowCompanion: true,
  });
}
