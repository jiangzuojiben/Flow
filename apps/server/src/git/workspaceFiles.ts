import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import type { FlowCommandResultMap, WorkspaceFile, WorkspaceMatch, WorkspaceSearchOptions, WorktreeRecord } from "@flow/shared";
import { workspacePath } from "./workspacePath.js";
import { createWorkspaceSearch } from "./workspaceSearch.js";

const exec = promisify(execFile);
const FILE_LIMIT = 1_048_576;
export const LIST_LIMIT = 20_000;
const RESULT_LIMIT = 200;
const pendingWrites = new Map<string, Promise<void>>();
export const excluded = new Set([".git", "node_modules", ".venv", ".next", ".turbo", "dist", "target", "__pycache__"]);

export async function scanFiles(wt: WorktreeRecord, includeDirectories: boolean, limit: number) {
  const paths: string[] = [];
  const directories: string[] = [];
  const git = wt.baseCommit !== "NONE";
  let tracked: Set<string> | undefined;
  const ignored = new Set<string>();
  if (git) {
    const ls = (...args: string[]) => exec("git", ["ls-files", "-z", "--others", "--exclude-standard", ...args], {
      cwd: wt.path, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    });
    // The reusable index already intersects Git's names with a complete
    // on-disk walk. Asking Git to stat every tracked path as well is expensive,
    // especially on Windows. Bounded listings still need --deleted because
    // their directory walk can stop early or be skipped altogether.
    const verifyByWalk = includeDirectories && limit === Infinity;
    const [{ stdout }, excludedPaths] = await Promise.all([
      ls("-t", "--cached", ...(verifyByWalk ? [] : ["--deleted"])),
      includeDirectories ? ls("--ignored", "--directory") : undefined,
    ]);
    const unique = new Set<string>();
    for (const entry of stdout.split("\0")) {
      if (!entry) continue;
      if (entry.startsWith("R ")) unique.delete(entry.slice(2));
      else unique.add(entry.slice(2));
    }
    // Git also lists symlinks and submodules. For the reusable index,
    // intersect with regular files from the explorer walk.
    if (verifyByWalk) tracked = unique;
    else for (const path of unique) {
      if (paths.length > limit) break;
      paths.push(path);
    }
    if (excludedPaths) {
      for (const path of excludedPaths.stdout.split("\0")) {
        if (path.endsWith("/")) ignored.add(path.slice(0, -1));
      }
    }
  }
  // Git doesn't track empty directories. Only the explorer needs this walk.
  if (!git || includeDirectories) {
    async function walk(dir: string) {
      const entries = await readdir(join(wt.path, dir), { withFileTypes: true });
      for (const entry of entries) {
        if (directories.length > limit || !git && paths.length > limit) return;
        if (entry.isSymbolicLink() || /^\.git$/i.test(entry.name) || !git && excluded.has(entry.name.toLowerCase())) continue;
        const path = dir ? dir + "/" + entry.name : entry.name;
        if (entry.isDirectory() && !ignored.has(path)) {
          if (includeDirectories) directories.push(path);
          await walk(path).catch(() => {});
        } else if (entry.isFile() && (!git || tracked?.has(path))) paths.push(path);
      }
    }
    await walk("");
  }
  return { paths, directories, ignored };
}

export async function listFiles(wt: WorktreeRecord, includeDirectories = false) {
  const { paths, directories } = await scanFiles(wt, includeDirectories, LIST_LIMIT);
  const truncated = paths.length > LIST_LIMIT || directories.length > LIST_LIMIT;
  return { paths: paths.slice(0, LIST_LIMIT).sort(), truncated,
    ...(includeDirectories && { directories: directories.slice(0, LIST_LIMIT).sort() }) };
}

async function filePath(root: string, path: string, maxSize: number) {
  const actual = await workspacePath(root, path);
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

export async function createFile(root: string, name: string, createParents = false): Promise<WorkspaceFile> {
  const path = name.trim().replaceAll("\\", "/");
  try {
    const full = await workspacePath(root, path, { createParents });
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
    if (update.version !== version(previous)) throw new Error("文件已在其他地方改动，请对照磁盘版本后再保存。");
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

function resumeSearch(cursor: string, scope: string, paths: string[]) {
  const stale = new Error("搜索条件、文件清单或内容已变更，请刷新搜索。");
  if (typeof cursor !== "string" || cursor.length > 512) throw stale;
  let data: unknown;
  try { data = JSON.parse(cursor); } catch { throw stale; }
  if (!Array.isArray(data) || data.length !== 5) throw stale;
  const [key, index, line, column, revision] = data;
  if (key !== scope || !Number.isSafeInteger(index) || !paths[index] ||
      ![line, column].every(n => Number.isSafeInteger(n) && n >= 1 && n <= FILE_LIMIT + 1) ||
      typeof revision !== "string") throw stale;
  return { index, path: paths[index], line, column, revision, stale };
}

export async function searchFiles(wt: WorktreeRecord, query: string, options: WorkspaceSearchOptions = {},
  signal?: AbortSignal, indexedPaths?: () => Promise<readonly string[]>): Promise<FlowCommandResultMap["files.search"]> {
  const search = createWorkspaceSearch(query, options);
  const matches: WorkspaceMatch[] = [];
  if (!query.trim()) return { matches, truncated: false };
  signal?.throwIfAborted();
  const listing = indexedPaths ? { paths: await indexedPaths(), truncated: false } : await listFiles(wt);
  signal?.throwIfAborted();
  const paths: string[] = [];
  let truncated = listing.truncated;
  // A narrowly scoped search may have to filter the entire shared index.
  const deadline = Date.now() + 6000;
  for (let i = 0; i < listing.paths.length; i++) {
    if (i && i % 2048 === 0) {
      await setImmediate(undefined, { signal });
      if (Date.now() > deadline) return { matches, truncated: true,
        ...(options.includePositions && { reason: "timeout" as const }) };
    }
    const path = listing.paths[i];
    if (!search.accepts(path)) continue;
    if (paths.length === LIST_LIMIT) { truncated = true; break; }
    paths.push(path);
  }
  const scope = () => version(JSON.stringify([wt.id, wt.path, wt.branch, wt.baseCommit, query, options.caseSensitive,
    options.wholeWord, options.useRegex, options.includePattern, options.includeDirectory, options.excludePattern, paths]));
  const resume = options.includePositions && options.cursor !== undefined
    ? resumeSearch(options.cursor, scope(), paths) : undefined;
  const partial = truncated && options.includePositions ? { listingTruncated: true } : {};
  // Bound I/O on huge repos. Avoid following links, ignored files or binaries.
  try {
    for (let i = resume?.index ?? 0; i < paths.length; i += 16) {
      signal?.throwIfAborted();
      if (Date.now() > deadline) return { matches, truncated: true,
        ...(options.includePositions && { reason: "timeout" as const, ...partial }) };
      const candidates = paths.slice(i, i + 16);
      const batch = await Promise.all(candidates.map(path => readOrSaveFile(wt.path, path).catch(() => null)));
      signal?.throwIfAborted();
      if (resume && i === resume.index && batch[0]?.version !== resume.revision) throw resume.stale;
      matches.push(...await search.scan(batch, RESULT_LIMIT + 1 - matches.length, signal, resume));
      signal?.throwIfAborted();
      if (matches.length > RESULT_LIMIT) {
        const next = matches.pop()!;
        if (!options.includePositions) return { matches, truncated: true };
        const nextCursor = JSON.stringify([scope(), i + candidates.indexOf(next.path), next.line, next.column, next.fileVersion]);
        return { matches, truncated: true, reason: "limit", nextCursor, ...partial };
      }
    }
    return { matches, truncated, ...(truncated && options.includePositions && { reason: "listing" as const, ...partial }) };
  } finally {
    await search.close();
  }
}
