import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatImage } from "@flow/shared";

const formats = {
  "image/png": { ext: "png", magic: "89504e470d0a1a0a" },
  "image/jpeg": { ext: "jpg", magic: "ffd8ff" },
  "image/webp": { ext: "webp", magic: "52494646" },
};

export function validateImages(images: ChatImage[], retainedBytes = 0) {
  if (!Array.isArray(images) || images.length > 4) throw new Error("每条消息最多添加 4 张图片。");
  let remaining = 6 * 1024 * 1024 - retainedBytes;
  for (const image of images) {
    if (!image || !Object.hasOwn(formats, image.mime) || typeof image.name !== "string" ||
        image.name.length > 255 || typeof image.base64 !== "string" || image.base64.length > 8 * 1024 * 1024) {
      throw new Error("仅支持 PNG、JPEG、WebP 图片，合计最多 6 MB。");
    }
    const data = Buffer.from(image.base64, "base64");
    remaining -= data.length;
    if (remaining < 0) throw new Error("图片合计不能超过 6 MB。");
    if (data.length < 12 || data.toString("base64") !== image.base64 ||
        !data.subarray(0, 8).toString("hex").startsWith(formats[image.mime].magic) ||
        (image.mime === "image/webp" && data.toString("ascii", 8, 12) !== "WEBP")) {
      throw new Error("图片格式与内容不匹配。");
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
