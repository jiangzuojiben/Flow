import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { mediaType } from "@flow/shared";
import { workspacePath } from "./workspacePath.js";

// Chromium requests individual byte ranges when loading metadata and seeking.
function byteRange(range: string | undefined, size: number) {
  if (!range) return { start: 0, end: size - 1 };
  const pair = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!pair || (!pair[1] && !pair[2])) return;
  const start = pair[1] ? Number(pair[1]) : Math.max(0, size - Number(pair[2]));
  const end = pair[1] && pair[2] ? Math.min(Number(pair[2]), size - 1) : size - 1;
  if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end) return { start, end };
}

function matchesMedia(mime: string, head: Buffer) {
  const tag = (value: string, at = 0) => head.toString("latin1", at, at + value.length) === value;
  switch (mime) {
    case "image/png": return tag("\x89PNG\r\n\x1a\n");
    case "image/jpeg": return tag("\xff\xd8\xff");
    case "image/webp": return tag("RIFF") && tag("WEBP", 8);
    case "image/gif": return tag("GIF87a") || tag("GIF89a");
    case "image/bmp": return tag("BM");
    case "image/avif": return tag("ftypavif", 4) || tag("ftypavis", 4);
    case "image/svg+xml": return /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head.toString("utf8"));
    case "video/mp4": case "video/quicktime": case "audio/mp4": return tag("ftyp", 4);
    case "video/webm": return tag("\x1aE\xdf\xa3");
    case "video/ogg": case "audio/ogg": return tag("OggS");
    case "audio/mpeg": return tag("ID3") || (head[0] === 255 && (head[1] & 224) === 224);
    case "audio/wav": return tag("RIFF") && tag("WAVE", 8);
    case "audio/flac": return tag("fLaC");
    default: return false;
  }
}

// Use the editor's checkout boundary. Both playback and image imports must
// read from the checked handle rather than reopening a path after validation.
async function withMedia<T>(root: string, path: string, read: (file: FileHandle, mime: string, size: number) => Promise<T>) {
  const mime = mediaType(path);
  if (!mime || path.length > 4096) throw new Error("不支持预览此文件");
  const full = await workspacePath(root, path);
  const stat = await lstat(full);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("只能预览常规文件");
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await file.stat();
    const { size } = current;
    if (!current.isFile() || current.nlink !== 1 || current.dev !== stat.dev || current.ino !== stat.ino ||
        !size || (mime.startsWith("image/") && size > 32 * 1024 * 1024)) throw new Error("无法预览此文件");
    const { buffer, bytesRead } = await file.read(Buffer.alloc(4096), 0, 4096, 0);
    if (!matchesMedia(mime, buffer.subarray(0, bytesRead))) throw new Error("媒体格式与内容不匹配");
    return await read(file, mime, size);
  } finally { await file.close(); }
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

// Stream byte ranges so a large video never enters JSON or the WS snapshot.
export function serveWorkspaceMedia(root: string, path: string, res: ServerResponse) {
  return withMedia(root, path, async (file, mime, size) => {
    const range = res.req.headers.range;
    const bounds = byteRange(range, size);
    if (!bounds) {
      res.writeHead(416, { "Content-Range": "bytes */" + size });
      res.end();
      return;
    }
    const { start, end } = bounds;
    res.writeHead(range ? 206 : 200, {
      "Accept-Ranges": "bytes", "Content-Type": mime, "Content-Length": end - start + 1,
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      ...(range && { "Content-Range": "bytes " + start + "-" + end + "/" + size }),
    });
    await pipeline(file.createReadStream({ start, end, autoClose: false }), res);
  });
}
