import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { WorkspaceFile, WorkspaceMatch, WorktreeRecord } from "@flow/shared";

const exec = promisify(execFile);
const FILE_LIMIT = 1_048_576;
const LIST_LIMIT = 20_000;
const RESULT_LIMIT = 200;
const pendingWrites = new Map<string, Promise<void>>();
const excluded = new Set([".git", "node_modules", ".venv", ".next", ".turbo", "dist", "target", "__pycache__"]);

export async function listFiles(wt: WorktreeRecord) {
  const paths: string[] = [];
  if (wt.baseCommit !== "NONE") {
    const { stdout } = await exec("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: wt.path, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    });
    const unique = new Set(stdout.split("\0").filter(Boolean));
    for (const path of unique) {
      if (paths.length > LIST_LIMIT) break;
      paths.push(path);
    }
  } else {
    async function walk(dir: string) {
      const entries = await readdir(join(wt.path, dir), { withFileTypes: true });
      for (const entry of entries) {
        if (paths.length > LIST_LIMIT) return;
        if (entry.isSymbolicLink() || excluded.has(entry.name)) continue;
        const path = dir ? dir + "/" + entry.name : entry.name;
        if (entry.isDirectory()) await walk(path).catch(() => {});
        else if (entry.isFile()) paths.push(path);
      }
    }
    await walk("");
  }
  const truncated = paths.length > LIST_LIMIT;
  return { paths: paths.slice(0, LIST_LIMIT).sort(), truncated };
}

// Check each component before resolving paths, including every parent of a new file.
async function filePath(root: string, path: string, maxSize: number, create = false) {
  const parts = path.split(/[\\/]/);
  if (isAbsolute(path) || path.includes(":") || parts.some((p) =>
    !p || p === "." || p === ".." || /^\.git[. ]*$/i.test(p) || p.includes("\0") ||
    (process.platform === "win32" && (/[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))))) {
    throw new Error("文件路径必须在当前工作区内");
  }
  const base = await realpath(root);
  const leaf = create ? parts.pop() : undefined;
  let full = base;
  for (const part of parts) {
    full = resolve(full, part);
    if ((await lstat(full)).isSymbolicLink()) throw new Error("无法打开符号链接");
  }
  const actual = await realpath(full);
  const inside = relative(base, actual);
  if (inside === ".." || inside.startsWith(".." + sep) || isAbsolute(inside)) {
    throw new Error("文件路径必须在当前工作区内");
  }
  if (leaf) return join(actual, leaf);
  const stat = await lstat(actual);
  if (!stat.isFile() || stat.nlink > 1) throw new Error("只能打开常规文件");
  if (stat.size > maxSize) throw new Error("文件过大，请用外部编辑器打开");
  return actual;
}

// Discovery needs just the metadata prefix, with the same workspace boundary
// as the editor. Never allocate a buffer based on an untrusted file's size.
export async function readWorkspaceHeader(root: string, path: string) {
  const full = await filePath(root, path, FILE_LIMIT);
  const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > FILE_LIMIT) throw new Error("无法读取文件头");
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096), 0, 4096, 0);
    const bytes = buffer.subarray(0, bytesRead);
    if (bytes.includes(0)) throw new Error("不支持二进制文件");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: bytesRead < stat.size });
  } finally {
    await handle.close();
  }
}

function version(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export async function createFile(root: string, name: string): Promise<WorkspaceFile> {
  const path = name.trim().replaceAll("\\", "/");
  try {
    const full = await filePath(root, path, FILE_LIMIT, true);
    // The exclusive create also rejects an existing symlink at the leaf.
    const handle = await open(full, "wx");
    await handle.close();
    return { path, text: "", version: version("") };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new Error("同名文件已存在，请换一个名称。");
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error("请在已有的工作区目录中新建文件。");
    throw error;
  }
}

export async function readOrSaveFile(root: string, path: string, update?: WorkspaceFile, maxSize = FILE_LIMIT): Promise<WorkspaceFile> {
  const full = await filePath(root, path, maxSize);
  const key = process.platform === "win32" ? full.toLowerCase() : full;
  const pending = pendingWrites.get(key);
  if (!update) {
    if (pending) await pending;
    return accessFile(full, path, maxSize);
  }
  // Compare the version and write as one operation relative to other Flow
  // windows. Two saves of the same base revision must never both succeed.
  const result = (pending ?? Promise.resolve()).then(() => accessFile(full, path, maxSize, update));
  const finished = result.then(() => {}, () => {});
  pendingWrites.set(key, finished);
  try {
    return await result;
  } finally {
    if (pendingWrites.get(key) === finished) pendingWrites.delete(key);
  }
}

async function accessFile(full: string, path: string, maxSize: number, update?: WorkspaceFile) {
  const handle = await open(full, update ? "r+" : "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink > 1 || stat.size > maxSize) throw new Error("文件已变更，请重新打开");
    const data = await handle.readFile();
    if (data.includes(0) || !isUtf8(data)) throw new Error("不支持二进制文件或非 UTF-8 编码");
    const previous = data.toString("utf8");
    if (!update) return { path, text: previous, version: version(previous) };
    if (update.version !== version(previous)) throw new Error("文件已在其他地方改动。请先复制编辑内容，再重新加载。");
    if (typeof update.text !== "string" || Buffer.byteLength(update.text) > FILE_LIMIT || update.text.includes("\0")) {
      throw new Error("仅支持 1 MB 以内的文本文件");
    }
    const text = previous.includes("\r\n") ? update.text.replace(/\r?\n/g, "\r\n") : update.text;
    const bytes = Buffer.from(text);
    if (bytes.length > FILE_LIMIT) throw new Error("仅支持 1 MB 以内的文本文件");
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
      if (!bytesWritten) throw new Error("无法写入文件");
      offset += bytesWritten;
    }
    await handle.truncate(bytes.length);
    return { path, text, version: version(text) };
  } finally {
    await handle.close();
  }
}

export async function searchFiles(wt: WorktreeRecord, query: string) {
  const needle = query.trim().toLocaleLowerCase();
  const matches: WorkspaceMatch[] = [];
  if (!needle) return { matches, truncated: false };
  const { paths, truncated } = await listFiles(wt);
  // Bound I/O on huge repos. Avoid following links, ignored files or binaries.
  const deadline = Date.now() + 6000;
  for (let i = 0; i < paths.length; i += 16) {
    if (Date.now() > deadline) return { matches, truncated: true };
    const batch = await Promise.all(paths.slice(i, i + 16).map((path) =>
      readOrSaveFile(wt.path, path).catch(() => null)));
    for (const file of batch) {
      if (!file) continue;
      const lines = file.text.split(/\r?\n/);
      for (let line = 0; line < lines.length; line++) {
        const at = lines[line].toLocaleLowerCase().indexOf(needle);
        if (at < 0) continue;
        if (matches.length >= RESULT_LIMIT) return { matches, truncated: true };
        matches.push({
          path: file.path,
          line: line + 1,
          preview: lines[line].slice(Math.max(0, at - 70), at + 120).trim(),
        });
      }
    }
  }
  return { matches, truncated };
}
