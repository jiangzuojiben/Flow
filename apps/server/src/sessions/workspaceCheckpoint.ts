import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import type { WorktreeRecord } from "@flow/shared";
import { runGit } from "../git/runGit.js";
import { workspaceParts } from "../git/workspacePath.js";

const exec = promisify(execFile);
const maxFile = 16 * 1024 * 1024, maxTotal = maxFile * 4;
const unavailable = "缺少完整的 Git 文件快照，无法安全还原。";
const changed = "分支、提交或暂存区已变化，请先核对 Git 状态。";
type Blob = { hash: string; mode: number };
type Entry = { path: string; base?: Blob; disk?: Blob };
export type Checkpoint = { root: string; branch: string; head: string; index: string; files: Entry[] };
type Round = { before: Checkpoint; after: Checkpoint };
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const conflict = (path: string) => new Error("文件存在冲突或已被再次修改，未覆盖：" + path);

// Validate each component again immediately before applying a plan. Git paths
// are untrusted and a removed directory may have become a junction meanwhile.
function inspect(root: string, path: string, create = false) {
  if (/[\\\r\n\uFFFD]/.test(path) || path.startsWith('"')) throw conflict(path);
  const parts = workspaceParts(path);
  let full = root;
  for (const part of parts.slice(0, -1)) {
    full = join(full, part);
    let stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat && create) {
      mkdirSync(full);
      stat = lstatSync(full);
    }
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw conflict(path);
  }
  full = join(full, parts.at(-1)!);
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > maxFile)) throw conflict(path);
  return { full, stat };
}

// write-tree on a disposable copy keeps even the index's stat cache untouched.
// Only dirty files need new objects. Store their exact bytes (including CRLF,
// binary content and untracked files), bypassing Git's clean filters.
export async function captureCheckpoint(wt: WorktreeRecord, save = true): Promise<Checkpoint | undefined> {
  if (wt.baseCommit === "NONE" || ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]
    .some(key => process.env[key])) return;
  const indexPath = join(tmpdir(), "flow-rewind-" + randomUUID());
  const git = async (args: string[], input?: string, env?: NodeJS.ProcessEnv) =>
    (await runGit(wt.path, ["--no-optional-locks", ...args], env, { timeout: 6000, input })).stdout;
  try {
    const [top, dir] = (await git(["rev-parse", "--show-toplevel", "--absolute-git-dir"])).trimEnd().split(/\r?\n/);
    const root = realpathSync.native(wt.path);
    if (!dir || relative(realpathSync.native(top), root) || existsSync(join(dir, "index.lock"))) return;
    if (existsSync(join(dir, "index"))) copyFileSync(join(dir, "index"), indexPath);
    const [status, tree] = await Promise.all([
      git(["status", "--porcelain=v2", "--branch", "--no-ahead-behind", "--no-renames", "--untracked-files=all", "-z"]),
      git(["write-tree"], undefined, { GIT_INDEX_FILE: indexPath }),
    ]);
    const index = tree.trim();
    if (!objectId.test(index)) return;
    let head = "", branch = "", total = 0;
    const files = new Map<string, Entry>();
    for (const line of status.split("\0")) {
      if (line.startsWith("# branch.oid ")) head = line.slice(13);
      if (line.startsWith("# branch.head ")) branch = line.slice(14);
      if (!line || line.startsWith("# ")) continue;
      const match = /^1 .. N... (\d+) \d+ \d+ (\w+) \w+ (.+)$/.exec(line);
      if (!match && !line.startsWith("? ")) return;
      const path = match?.[3] ?? line.slice(2);
      const entry: Entry = files.get(path) ?? { path };
      if (match && match[1] !== "000000") {
        if (!/^100(644|755)$/.test(match[1])) return;
        entry.base = { hash: match[2], mode: parseInt(match[1], 8) & 0o777 };
      }
      const { stat } = inspect(root, path);
      if (stat) {
        total += stat.size;
        entry.disk = { hash: "", mode: stat.mode & 0o777 };
      }
      files.set(path, entry);
      if (total > maxTotal || files.size > 1024) return;
    }
    if (!head || branch !== wt.branch) return;
    const present = [...files.values()].filter(f => f.disk);
    if (present.length) {
      const hashes = (await git(["hash-object", ...(save ? ["-w"] : []), "--no-filters", "--stdin-paths"],
        present.map(f => f.path + "\n").join(""))).trim().split(/\r?\n/);
      if (hashes.length !== present.length || hashes.some(h => !objectId.test(h))) return;
      present.forEach((f, i) => { f.disk!.hash = hashes[i]; });
    }
    return { root, branch, head, index, files: [...files.values()] };
  } catch {
    // No Git, a conflict or a large checkout must not prevent sending a prompt.
    return;
  } finally {
    for (const path of [indexPath, indexPath + ".lock"]) {
      try { rmSync(path, { force: true }); } catch { /* A busy temp file must not fail the turn. */ }
    }
  }
}

function same(a?: Entry, b?: Entry) {
  return !!a === !!b && a?.disk?.hash === b?.disk?.hash && a?.disk?.mode === b?.disk?.mode;
}

type Image = { bytes: Buffer; mode: number };
type Change = { path: string; before?: Image; after?: Image };

async function image(root: string, path: string, entry: Entry | undefined, base?: Blob): Promise<Image | undefined> {
  const blob = entry ? entry.disk : base;
  if (!blob) return;
  if (!objectId.test(blob.hash)) throw new Error(unavailable);
  const args = entry ? ["blob", blob.hash] : ["--filters", "--path=" + path, blob.hash];
  const { stdout } = await exec("git", ["cat-file", ...args], {
    cwd: root, windowsHide: true, encoding: "buffer", maxBuffer: maxFile, timeout: 6000,
  }).catch(() => { throw new Error(unavailable); });
  return { bytes: stdout, mode: blob.mode };
}

function replace(root: string, path: string, expected?: Image, value?: Image) {
  const { stat, full } = inspect(root, path, !!value);
  if (!!stat !== !!expected || stat && expected && (!readFileSync(full).equals(expected.bytes) ||
      process.platform !== "win32" && (stat.mode & 0o777) !== expected.mode)) throw conflict(path);
  if (!value) {
    if (stat) unlinkSync(full);
    return;
  }
  const tmp = join(dirname(full), ".flow-" + randomUUID());
  try {
    writeFileSync(tmp, value.bytes, { flag: "wx", mode: value.mode });
    chmodSync(tmp, value.mode);
    if (stat) renameSync(tmp, full);
    else linkSync(tmp, full); // exclusive creation without exposing a partially written file
  } finally { rmSync(tmp, { force: true }); }
}

// Only undo paths changed inside these turns. An unrelated edit between turns
// survives. A second writer on a path we would touch invalidates the plan.
export async function planRestore(wt: WorktreeRecord, rounds: Round[]) {
  const current = await captureCheckpoint(wt, false);
  if (!rounds.length || !current) throw new Error(unavailable);
  const targets = new Map<string, { before?: Entry; after?: Entry; base?: Blob }>();
  const entries = (snap: Checkpoint) => {
    if (snap.root !== current.root || snap.head !== current.head || snap.branch !== current.branch || snap.index !== current.index)
      throw new Error(changed);
    return new Map(snap.files.map(f => [f.path, f]));
  };
  for (const round of rounds) {
    const start = entries(round.before), end = entries(round.after);
    const paths = new Set([...start.keys(), ...end.keys(), ...targets.keys()]);
    // A change to ignore rules can expose an existing file as a new one.
    // Never infer that such a file was created by this turn and delete it.
    const ignoreChanged = [...paths].some(path => /(^|\/)\.gitignore$/i.test(path) && !same(start.get(path), end.get(path)));
    for (const path of paths) {
      const before = start.get(path), after = end.get(path), prior = targets.get(path);
      if (prior && !same(prior.after, before)) throw conflict(path);
      if (same(before, after)) continue;
      if (ignoreChanged && !before && after?.disk && !after.base) throw conflict(path);
      if (prior) prior.after = after;
      else targets.set(path, { before, after, base: before?.base ?? after?.base });
    }
  }
  const now = entries(current), changes: Change[] = [];
  let size = 0;
  for (const [path, { before, after, base }] of targets) {
    if (same(before, after)) continue;
    if (!same(now.get(path), after)) throw conflict(path);
    const { stat } = inspect(current.root, path);
    const next = await image(current.root, path, before, base);
    const previous = await image(current.root, path, after, base);
    if (!!stat !== !!previous) throw conflict(path);
    size += (next?.bytes.length ?? 0) + (previous?.bytes.length ?? 0);
    if (size > maxTotal) throw new Error(unavailable);
    changes.push({ path, before: next, after: previous });
  }
  const applied: Change[] = [];
  return {
    files: changes.map(c => c.path),
    apply() {
      if (realpathSync.native(wt.path) !== current.root) throw new Error(changed);
      for (const change of changes) {
        replace(current.root, change.path, change.after, change.before);
        applied.push(change);
      }
    },
    rollback() {
      for (const change of applied.reverse()) replace(current.root, change.path, change.before, change.after);
    },
  };
}
