import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  unresolvedMarkers, type ConflictContents, type ConflictEntry, type MergeAction, type MergeState, type WorktreeRecord,
} from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { fingerprint, inspectTree, localGit, localGitEnv, staleIntegration, validOid, type GitStatus } from "./integrationStatus.js";
import { readOrSaveFile } from "./workspaceFiles.js";
import { verifyCheckoutPaths } from "./mergePreview.js";
import { workspacePath } from "./workspacePath.js";
import { runGit } from "./runGit.js";

interface Unmerged extends ConflictEntry {
  ids: Partial<Record<"base" | "ours" | "theirs", string>>;
  stamp?: string;
}

const sizeLimit = 1024 * 1024;
const exec = promisify(execFile);

// Stages are taken exclusively from the current unmerged index. The client
// can select a literal listed path but cannot request arbitrary Git objects.
async function conflicts(status: GitStatus) {
  const raw = await localGit(status.wt, ["ls-files", "-u", "-z"]);
  const files = new Map<string, Unmerged>();
  for (const row of raw.split("\0")) {
    if (!row) continue;
    const match = /^(\d+) ([a-f0-9]+) ([123])\t([\s\S]+)$/.exec(row);
    if (!match || !validOid(match[2])) throw new Error(staleIntegration);
    const [, mode, id, stage, path] = match;
    const file: Unmerged = files.get(path) ?? { path, editable: true, ours: false, theirs: false, base: false, ids: {} };
    const side = stage === "1" ? "base" : stage === "2" ? "ours" : "theirs";
    file[side] = true;
    file.ids[side] = id;
    if (!["100644", "100755"].includes(mode) || path.includes("\\") || path.includes("\uFFFD")) file.editable = false;
    files.set(path, file);
  }
  if (files.size !== status.info.conflicts) throw new Error(staleIntegration);
  return files;
}

async function fileStamp(wt: WorktreeRecord, file: Unmerged) {
  if (!file.editable) return;
  try {
    const full = await workspacePath(wt.path, file.path);
    const st = await lstat(full);
    if (st.isFile() && st.nlink === 1 && st.size <= sizeLimit) {
      const data = await readFile(full);
      file.editable = isUtf8(data) && !data.includes(0);
      return fingerprint(st.mode, data.toString("base64"));
    }
  } catch { /* Missing files and unsafe paths cannot be auto-restored. */ }
  file.editable = false;
}

export async function captureMerge(status: GitStatus) {
  const { wt, identity, incoming, info } = status;
  if (!info.operation) throw new Error("此工作树已没有待处理的 Git 操作，请刷新。");
  const files = await conflicts(status);
  const stamps: (string | undefined)[] = [];
  for (const file of files.values()) {
    file.stamp = await fileStamp(wt, file);
    stamps.push(file.stamp);
  }
  const revision = fingerprint(wt.id, info.operation, identity, status.raw, stamps);
  return { status, files, revision, incoming, restorable: stamps.every(Boolean) && !status.submodule && !status.pending.length };
}
type Captured = Awaited<ReturnType<typeof captureMerge>>;

export class MergeJournal {
  constructor(private readonly store: FlowSqliteStore) {
    // Persist operation identity, never working files or a flag inferred only
    // from a branch name. A later external merge may use the same two commits.
    store.db.exec(`CREATE TABLE IF NOT EXISTS pending_merges (
      worktree_id TEXT PRIMARY KEY REFERENCES worktrees(id) ON DELETE CASCADE,
      operation_id TEXT NOT NULL, source TEXT NOT NULL, revision TEXT NOT NULL, git_dir TEXT NOT NULL
    )`);
  }

  remember(state: Captured, source: string) {
    if (!state.status.identity || !state.incoming) throw new Error(staleIntegration);
    this.store.db.prepare(`INSERT OR REPLACE INTO pending_merges
      (worktree_id, operation_id, source, revision, git_dir) VALUES (?, ?, ?, ?, ?)`)
      .run(state.status.wt.id, state.status.identity, source, state.revision, state.status.dir);
  }

  assertWritable(id: string) {
    const row = this.store.db.prepare("SELECT git_dir FROM pending_merges WHERE worktree_id = ?").get(id);
    if (row && existsSync(join(String(row.git_dir), "MERGE_HEAD")))
      throw new Error("此工作树正在合并。请在「工作树与合并」中完成或中止后再启动写入任务。");
  }

  forget(id: string) {
    this.store.db.prepare("DELETE FROM pending_merges WHERE worktree_id = ?").run(id);
  }

  describe(value: Captured): MergeState {
    const { status, files, revision, incoming, restorable } = value;
    const { info, identity, pending, staged } = status;
    const row = identity && incoming && !info.error
      ? this.store.db.prepare("SELECT source, revision FROM pending_merges WHERE worktree_id = ? AND operation_id = ?")
        .get(info.worktreeId, identity) : undefined;
    const managed = !!row;
    return {
      operation: info.operation!, branch: info.branch, head: info.head, incoming, revision, staged, pending,
      source: row ? String(row.source) : undefined, managed,
      conflicts: Array.from(files.values(), ({ ids: _, stamp: _stamp, ...entry }) => entry),
      canAbort: managed && restorable && row?.revision === revision,
      canCommit: managed && !files.size && !pending.length && !status.submodule,
    };
  }

  async review(value: Captured): Promise<MergeState> {
    const state = this.describe(value);
    if (state.canAbort) {
      // E.g. the merge deleted a tracked path and an ignored file was
      // subsequently written in its place. Aborting would overwrite it.
      try { await verifyCheckoutPaths(value.status.wt, [...state.staged, ...value.files.keys()]); }
      catch (err) {
        state.canAbort = false;
        state.abortReason = err instanceof Error ? err.message : staleIntegration;
      }
    }
    if (state.canCommit && state.staged.length) {
      // A user may have resolved and staged outside Flow. Use Git's own
      // marker check, including per-path conflict-marker-size attributes,
      // without making whitespace warnings a merge policy.
      try {
        await runGit(value.status.wt.path, ["diff", "--cached", "--check", "--no-color",
          "--no-ext-diff", "--no-textconv"], { ...localGitEnv, LC_ALL: "C" }, { timeout: 30000 });
      } catch (e) {
        const err = e as { code?: number; stdout?: string };
        if (err.code !== 2) state.commitReason = "无法检查暂存区，请在终端核对后再提交。";
        else if (/:\d+: leftover conflict marker\r?$/m.test(err.stdout ?? ""))
          state.commitReason = "Git 在暂存区检测到疑似冲突标记，请检查并重新暂存。如果有意保留，请在终端处理。";
        if (state.commitReason) state.canCommit = false;
      }
    }
    return state;
  }
}

async function blob(wt: WorktreeRecord, id: string | undefined) {
  if (!id) return;
  try {
    const { stdout } = await exec("git", ["cat-file", "blob", id], { cwd: wt.path, encoding: "buffer",
      env: { ...process.env, ...localGitEnv, GIT_TERMINAL_PROMPT: "0" }, maxBuffer: sizeLimit, timeout: 10000, windowsHide: true });
    if (!isUtf8(stdout) || stdout.includes(0)) throw new Error();
    return stdout.toString("utf8");
  } catch { throw new Error("包含二进制、非 UTF-8 或过大文件，请在终端处理后刷新。"); }
}

export function verifyRevision(value: Captured, revision: string) {
  if (!revision || value.revision !== revision) throw new Error(staleIntegration);
}

export async function conflictContents(value: Captured, path: string): Promise<ConflictContents> {
  const file = value.files.get(path);
  if (!file?.editable) throw new Error("请在终端处理二进制、删除、链接或超过 1 MB 的文件。");
  const { wt } = value.status;
  const [base, ours, theirs, working, attr] = await Promise.all([
    blob(wt, file.ids.base), blob(wt, file.ids.ours), blob(wt, file.ids.theirs),
    readOrSaveFile(wt.path, path, undefined, sizeLimit),
    localGit(wt, ["check-attr", "-z", "conflict-marker-size", "--", path]),
  ]);
  const custom = Number(attr.split("\0")[2]);
  if (custom > 1000) throw new Error("此文件的冲突标记过长，请在终端处理。");
  const markerSize = Number.isInteger(custom) && custom > 0 && custom <= 1000 ? custom : 7;
  return { path, base, ours, theirs, working, markerSize };
}

export async function stageResolution(value: Captured, change: Extract<MergeAction, { action: "resolve" }>) {
  const { status } = value;
  if (status.info.operation !== "merge" || !status.incoming || status.info.error)
    throw new Error("仅支持处理普通双分支合并中的文本冲突。");
  const { working, markerSize } = await conflictContents(value, change.path);
  if (working.version !== change.version) throw new Error(staleIntegration);
  if (typeof change.text !== "string" || Buffer.byteLength(change.text) > sizeLimit || change.text.includes("\0"))
    throw new Error("仅支持 1 MB 以内的文本文件。");
  if (unresolvedMarkers(change.text, markerSize)) throw new Error("结果中仍有冲突标记，请处理后再暂存。");
  const { wt, common } = status;
  verifyRevision(await captureMerge(await inspectTree(wt, common)), change.revision);
  const written = await readOrSaveFile(wt.path, working.path, { ...working, text: change.text }, sizeLimit);
  try {
    const check = await inspectTree(wt, common);
    if (check.identity !== status.identity || (await readOrSaveFile(wt.path, working.path)).version !== written.version)
      throw new Error(staleIntegration);
    await runGit(wt.path, ["--literal-pathspecs", "add", "--", working.path], localGitEnv);
  } catch {
    throw new Error("结果已写入文件，但未能确认暂存。请刷新后核对文件和 Git 状态。");
  }
}

export async function stagedPatch(value: Captured, path: string) {
  const { status } = value;
  if (!status.staged.includes(path)) throw new Error("请选择本次合并已暂存的文件。");
  const patch = await localGit(status.wt, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--cached", "--no-renames",
    "--src-prefix=a/", "--dst-prefix=b/", "--", path]);
  verifyRevision(await captureMerge(await inspectTree(status.wt, status.common)), value.revision);
  return { patch: patch.slice(0, sizeLimit), truncated: patch.length > sizeLimit };
}
