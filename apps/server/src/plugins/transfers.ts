import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, unlink } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { meshyFormats, type PluginReply } from "@flow/shared";
import { workspaceParts, workspacePath } from "../git/workspacePath.js";
import { check, object, publicUrl } from "@flow/shared/plugin-node";
import type { PluginNetwork } from "./network.js";
import { validateArguments, type RemoteMcp, type RemoteTool } from "./remote.js";
import { requestId } from "./meshy.js";

type Params = Record<string, unknown>;
const imageFormats = ["png", "jpg", "jpeg", "webp"];
const modelFormats = ["glb", "gltf", "obj", "fbx", "stl"];
const maxDownload = 512 * 1024 * 1024;

export function storageUrl(value: unknown) {
  const url = publicUrl(value);
  check(/(?:^|\.)(?:meshy\.(?:ai|cn)|amazonaws\.com(?:\.cn)?|aliyuncs\.com|myqcloud\.com|r2\.cloudflarestorage\.com|storage\.googleapis\.com)$/.test(url.hostname),
    "Meshy 返回的存储站点未获允许。");
  return url.href;
}

function pathArg(value: unknown) {
  check(typeof value === "string" && value.trim() === value && value.length < 512, "请提供工作区相对路径。");
  return workspaceParts(value).join("/");
}

function uploadArgs(tool: RemoteTool, format: string, image: boolean, size: number) {
  const fields = object(tool.inputSchema.properties) ? tool.inputSchema.properties : {};
  const length = ["size_bytes", "file_size_bytes", "size", "file_size", "byte_size"].find(k => Object.hasOwn(fields, k)) ?? "size_bytes";
  const formatKey = Object.hasOwn(fields, "file_format") ? "file_format" : "format";
  const field = fields[formatKey];
  const allowed = object(field) && Array.isArray(field.enum) ? field.enum : [];
  if (allowed.length && !allowed.includes(format) && (format === "jpg" || format === "jpeg")) format = format === "jpg" ? "jpeg" : "jpg";
  const args = { purpose: image ? "image" : "model", [formatKey]: format, [length]: size,
    ...(Array.isArray(tool.inputSchema.required) && tool.inputSchema.required.includes("request_id") && { request_id: randomUUID() }) };
  validateArguments(tool.inputSchema, args);
  return args;
}

function payload(result: unknown): Params {
  check(object(result), "Meshy 没有返回传输信息。");
  return object(result.result) ? result.result : object(result.data) ? result.data : result;
}

export async function prepareUpload(root: string, args: Params, tool: RemoteTool) {
  const path = pathArg(args.path);
  const format = extname(path).slice(1).toLowerCase();
  const image = imageFormats.includes(format);
  check(image || modelFormats.includes(format), "支持 PNG、JPEG、WebP、GLB、glTF、OBJ、FBX 和 STL。");
  const full = await workspacePath(root, path);
  const stat = await lstat(full);
  const limit = image ? 20 * 1000 * 1000 : 100 * 1024 * 1024;
  check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limit,
    "请选择非空的工作区常规文件。图片最大 20 MB，模型最大 100 MiB。");
  const params = uploadArgs(tool, format, image, stat.size);
  return {
    detail: { path, ...params },
    async run(client: RemoteMcp, network: PluginNetwork, signal: AbortSignal): Promise<PluginReply> {
      const current = await workspacePath(root, path);
      check(current === full, "文件位置已变化，请重新确认。");
      const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const bytes = new Uint8Array(stat.size);
      try {
        const verify = async () => {
          const now = await handle.stat();
          check(now.isFile() && now.dev === stat.dev && now.ino === stat.ino && now.nlink === 1 &&
            now.size === stat.size && now.ctimeMs === stat.ctimeMs && now.mtimeMs === stat.mtimeMs, "文件已经变更，请重新确认上传。");
        };
        await verify();
        let position = 0;
        while (position < stat.size) {
          const { bytesRead } = await handle.read(bytes, position, stat.size - position, position);
          check(bytesRead, "上传文件不完整。");
          position += bytesRead;
        }
        await verify();
      } finally { await handle.close(); }
      const upload = payload(await client.call("create_upload", params));
      const id = upload.upload_id;
      check(typeof id === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(id), "未取得有效的上传 ID。");
      const url = storageUrl(upload.upload_url);
      const headers: Record<string, string> = {};
      check(object(upload.upload_headers), "未取得上传请求头。");
      for (const [key, value] of Object.entries(upload.upload_headers)) {
        if (key.toLowerCase() === "content-length") {
          check(String(value) === String(stat.size), "服务端要求的上传长度与所选文件不一致。");
          headers[key] = String(stat.size);
          continue;
        }
        check(/^(content-type|content-md5|content-disposition|cache-control|x-(?:amz|oss|cos|goog)-[a-z0-9-]+)$/i.test(key) &&
          typeof value === "string" && !/[\r\n]/.test(value), "上传请求头无效。");
        headers[key] = value;
      }
      await network.request(url, { method: "PUT", headers, body: bytes, signal }, async response => {
        check(response.ok, "文件上传失败，请检查网络与文件格式。");
      }, 120_000);
      return { data: { upload_id: id, path, bytes: bytes.length, purpose: params.purpose } };
    },
  };
}

async function available(full: string) {
  const exists = await lstat(full).then(() => true, error => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  check(!exists, "保存位置已有同名文件，请更换路径。");
}

export async function prepareDownload(root: string, input: Params, tool: RemoteTool) {
  const { path: requested, ...args } = input;
  const id = args.task_id ?? args.id;
  check(typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id), "请提供有效的 Meshy 任务 ID。");
  const format = args.format ?? "glb";
  check(typeof format === "string" && meshyFormats.some(f => f === format), "请指定支持的模型格式。");
  args.format = format;
  if (Array.isArray(tool.inputSchema.required) && tool.inputSchema.required.includes("request_id"))
    args.request_id = requestId(args);
  validateArguments(tool.inputSchema, args);
  const path = pathArg(requested ?? "assets/meshy/" + id + "." + format);
  check(extname(path).toLowerCase() === "." + format, "保存路径的扩展名应与所选格式一致。");
  const zipPath = path.slice(0, -(format.length + 1)) + ".zip";
  // Validate ancestors before charging a download. A missing parent is fine,
  // but creating it, like writing the file, must wait for approval.
  for (const candidate of [path, zipPath]) {
    try { await available(await workspacePath(root, candidate, { createParents: false })); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return {
    detail: { ...args, path, archivePath: zipPath },
    async run(client: RemoteMcp, network: PluginNetwork, signal: AbortSignal, assertWritable: () => void): Promise<PluginReply> {
      assertWritable();
      const target = await workspacePath(root, path, { createParents: true });
      await available(target);
      await available(await workspacePath(root, zipPath, { createParents: false }));
      const result = await client.call("download_model", args);
      const download = typeof result === "string" ? { url: result } : payload(result);
      const url = storageUrl(download.download_url ?? download.url ?? download.file_url ?? download.result);
      const temp = join(dirname(target), ".flow-" + randomUUID() + ".part");
      return network.request(url, { method: "GET", signal }, async response => {
        check(response.status === 200 && response.body && !/text\/html|application\/json/i.test(response.headers.get("content-type") ?? ""),
          "模型下载失败，链接可能已过期。请核对下载额度。");
        const length = Number(response.headers.get("content-length") ?? 0);
        check(length <= maxDownload, "模型下载不能超过 512 MiB。");
        assertWritable();
        check(await workspacePath(root, path, { createParents: false }) === target, "保存目录已变化。");
        const handle = await open(temp, "wx", 0o600);
        let size = 0;
        const magic = Buffer.alloc(4);
        try {
          try {
            for await (const chunk of response.body) {
              signal.throwIfAborted();
              if (size < 4) magic.set(chunk.subarray(0, 4 - size), size);
              size += chunk.byteLength;
              check(size <= maxDownload, "模型下载不能超过 512 MiB。");
              await handle.writeFile(chunk);
            }
          } finally { await handle.close(); }
          check(size > 0 && (!length || response.headers.has("content-encoding") || length === size), "下载内容不完整。");
          const archive = magic.readUInt32LE(0) === 0x04034b50;
          const saved = archive ? zipPath : path;
          signal.throwIfAborted();
          assertWritable();
          const destination = await workspacePath(root, saved, { createParents: false });
          check(dirname(destination) === dirname(temp), "保存目录已变化。");
          // Publish only a completed file. Hard-link creation fails on an
          // existing target, including a symlink created during the transfer.
          await link(temp, destination);
          return { taskId: id, data: { task_id: id, format, archive }, saved: { path: saved, bytes: size } };
        } finally { await unlink(temp).catch(() => {}); }
      }, 180_000);
    },
  };
}
