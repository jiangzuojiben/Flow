import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { chatImageMime, mediaType } from "@flow/shared";
import { workspacePath } from "./workspacePath.js";

// Saved image paths in agent replies are untrusted. Resolve them under the
// checkout or current native thread and read only from the checked handle.
export async function readGeneratedImage(root: string, path: string) {
  const mime = mediaType(path);
  if (!mime || !["image/png", "image/jpeg", "image/webp"].includes(mime) || path.length > 4096) return;
  const full = await workspacePath(root, path);
  const info = await lstat(full);
  if (!info.isFile() || info.nlink !== 1) return;
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== info.dev || stat.ino !== info.ino ||
        !stat.size || stat.size > 6 * 1024 * 1024) return;
    const { buffer, bytesRead } = await file.read(Buffer.alloc(stat.size), 0, stat.size, 0);
    if (bytesRead === stat.size && chatImageMime(buffer) === mime) return { mime, base64: buffer.toString("base64") };
  } finally { await file.close(); }
}
