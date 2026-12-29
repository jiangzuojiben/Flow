import { watch, type FSWatcher } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { fileCandidates, workspaceFileQuery, type FlowCommand, type WorktreeRecord } from "@flow/shared";
import { excluded, LIST_LIMIT, scanFiles } from "./workspaceFiles.js";
import { workspacePath } from "./workspacePath.js";

type Query = Extract<FlowCommand, { type: "files.find" }>;
type Index = Awaited<ReturnType<typeof scanFiles>>;
type Entry = {
  key: string;
  index?: Promise<Index>;
  watchers: FSWatcher[];
  ignored?: Set<string>;
  expires?: NodeJS.Timeout;
  debounce?: NodeJS.Timeout;
  loaded: number;
};

export class WorkspaceIndexes {
  private entries = new Map<string, Entry>();
  constructor(private changed: (worktreeId: string) => void) {}

  invalidate(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    clearTimeout(entry.debounce);
    entry.index = undefined;
  }

  private discard(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.invalidate(id);
    clearTimeout(entry.expires);
    for (const watcher of entry.watchers) watcher.close();
    this.entries.delete(id);
  }

  close() {
    for (const id of this.entries.keys()) this.discard(id);
  }

  private observe(wt: WorktreeRecord, entry: Entry, dir = "") {
    const recursive = process.platform === "win32" || process.platform === "darwin";
    const notify = () => {
      if (this.entries.get(wt.id) !== entry) return;
      clearTimeout(entry.debounce);
      entry.debounce = setTimeout(() => {
        this.invalidate(wt.id);
        this.changed(wt.id);
      }, 260).unref();
    };
    try {
      const watcher = watch(join(wt.path, dir), { recursive, persistent: false }, (event, name) => {
        if (!name) return notify();
        const parts = name.toLowerCase().split(/[\\/]/);
        if (parts.includes(".git") || wt.baseCommit === "NONE" && parts.some(p => excluded.has(p))) return;
        if (entry.ignored?.size) {
          const path = (dir ? dir + "/" : "") + name.replaceAll("\\", "/");
          for (let end = path.indexOf("/"); end >= 0; end = path.indexOf("/", end + 1)) {
            if (entry.ignored.has(path.slice(0, end))) return;
          }
        }
        // Writing the contents of an existing file does not change the path list.
        if (event === "rename" || parts.at(-1) === ".gitignore") notify();
      });
      watcher.on("error", () => { watcher.close(); });
      entry.watchers.push(watcher);
    } catch { /* Network drives and watch limits: manual/focus refresh remains available. */ }
  }

  private load(wt: WorktreeRecord, refresh = false) {
    const key = JSON.stringify([wt.path, wt.branch, wt.baseCommit]);
    if (this.entries.get(wt.id)?.key !== key) this.discard(wt.id);
    const entry: Entry = this.entries.get(wt.id) ?? { key, watchers: [], loaded: 0 };
    this.entries.delete(wt.id);
    this.entries.set(wt.id, entry);
    if (this.entries.size > 8) this.discard(this.entries.keys().next().value!);
    clearTimeout(entry.expires);
    entry.expires = setTimeout(() => this.discard(wt.id), 90_000).unref();
    if (entry.index && (!entry.loaded || !refresh && Date.now() - entry.loaded < 45_000)) return entry.index;
    for (const watcher of entry.watchers.splice(0)) watcher.close();
    this.observe(wt, entry);
    entry.loaded = 0;
    const pending = scanFiles(wt, true, Infinity).then(index => {
      index.paths.sort();
      index.directories.sort();
      if (entry.index === pending) {
        entry.loaded = Date.now();
        entry.ignored = index.ignored;
        // Avoid recursive emulation on Linux: it can descend into ignored or linked trees.
        if (process.platform !== "win32" && process.platform !== "darwin") {
          for (const dir of index.directories.slice(0, 512)) this.observe(wt, entry, dir);
        }
      }
      return index;
    }).catch(error => {
      if (entry.index === pending) entry.index = undefined;
      throw error;
    });
    entry.index = pending;
    return pending;
  }

  /** Shared, sorted index. Callers must revalidate each file on disk before reading. */
  async indexedPaths(wt: WorktreeRecord, signal?: AbortSignal, refresh = false): Promise<readonly string[]> {
    signal?.throwIfAborted();
    const pending = this.load(wt, refresh);
    if (!signal) return (await pending).paths;
    // Stop waiting without cancelling a shared load needed by other readers.
    let cancel: () => void;
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
    });
    try {
      return (await Promise.race([pending, aborted])).paths;
    } finally {
      signal.removeEventListener("abort", cancel!);
    }
  }

  async list(wt: WorktreeRecord, refresh = false) {
    const { paths, directories } = await this.load(wt, refresh);
    return { paths: paths.slice(0, LIST_LIMIT), directories: directories.slice(0, LIST_LIMIT),
      truncated: paths.length > LIST_LIMIT || directories.length > LIST_LIMIT };
  }

  async find(wt: WorktreeRecord, cmd: Query, signal?: AbortSignal) {
    if (typeof cmd.query !== "string" || cmd.query.length > 2048) throw new Error("文件查询过长");
    const paths = await this.indexedPaths(wt, signal);
    signal?.throwIfAborted();
    const target = workspaceFileQuery(cmd.query, wt.path, paths);
    const limit = cmd.mention ? 10 : 100;
    const recent = Array.isArray(cmd.recent) ? cmd.recent.slice(0, 100).filter(p => typeof p === "string") : [];
    // Never use a user-supplied path to bypass Git exclusions. Only probe
    // exact members of the index and recheck the workspace boundary on disk.
    const allowed = async (path: string) => {
      try {
        const dir = path.endsWith("/");
        const stat = await lstat(await workspacePath(wt.path, dir ? path.slice(0, -1) : path));
        return dir ? stat.isDirectory() : stat.isFile() && stat.nlink === 1;
      } catch { return false; }
    };
    if (target && !cmd.query.endsWith(" ") && (target.absolute || target.path.includes("/"))
      && (!cmd.markdown || /\.(md|markdown)$/i.test(target.path)) && paths.includes(target.path)
      && await allowed(target.path)) {
      signal?.throwIfAborted();
      return { paths: [target.path], truncated: false };
    }
    const hits = fileCandidates(paths, cmd.query, wt.path, recent, !!cmd.markdown, !!cmd.mention, limit + 1);
    signal?.throwIfAborted();
    const safe = await Promise.all(hits.map(allowed));
    signal?.throwIfAborted();
    const matches = hits.filter((_, i) => safe[i]);
    return { paths: matches.slice(0, limit), truncated: matches.length > limit };
  }
}
