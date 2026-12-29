import { createHash } from "node:crypto";
import { existsSync, realpathSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  operationNames, type IntegrationCatalog, type IntegrationOperation, type TreeStatus, type WorktreeRecord,
} from "@flow/shared";
import { runGit } from "./runGit.js";

export const staleIntegration = "分支、文件或 Git 操作已变化。请刷新并重新核对。";
export const validOid = (id: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id);
export const fingerprint = (...values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
export const localGitEnv = { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" };

export async function localGit(wt: WorktreeRecord, args: string[], acceptOne = false) {
  return (await localGitResult(wt, args, acceptOne)).stdout;
}

export async function localGitResult(wt: WorktreeRecord, args: string[], acceptOne = false) {
  try {
    const { stdout } = await runGit(wt.path, ["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false",
      "-c", "core.quotePath=false", ...args], localGitEnv, { timeout: 30000 });
    return { code: 0, stdout };
  } catch (e) {
    const err = e as { code?: number | string; stdout?: string };
    if (acceptOne && err.code === 1 && typeof err.stdout === "string") return { code: 1, stdout: err.stdout };
    throw new Error(err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "本次 Git 数据过大，请在终端核对。" :
      "无法读取本地 Git 数据，请检查工作树路径、Git 版本和提交记录。");
  }
}

function guardEnvironment() {
  if (["GIT_DIR", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_QUARANTINE_PATH"].some(name => process.env[name]))
    throw new Error("当前环境重定向了 Git 目录、分支或暂存区，请在终端处理。");
}

export async function rootInfo(wt: WorktreeRecord, common?: string) {
  guardEnvironment();
  const [top, dir, gitCommon] = (await localGit(wt, ["rev-parse", "--path-format=absolute",
    "--show-toplevel", "--absolute-git-dir", "--git-common-dir"])).trimEnd().split(/\r?\n/);
  if (!gitCommon || realpathSync.native(wt.path) !== realpathSync.native(top) || common && common !== realpathSync.native(gitCommon))
    throw new Error("工作树已移动或不属于此仓库，请检查路径。");
  return { dir: realpathSync.native(dir), common: realpathSync.native(gitCommon) };
}

export function operationAt(dir: string): IntegrationOperation | undefined {
  const has = (marker: string) => existsSync(join(dir, marker));
  if (has("rebase-merge")) return "rebase";
  if (has("rebase-apply")) return has("rebase-apply/applying") ? "am" : "rebase";
  if (has("CHERRY_PICK_HEAD")) return "cherry-pick";
  if (has("REVERT_HEAD")) return "revert";
  if (has("BISECT_START")) return "bisect";
  if (has("sequencer") || has("REBASE_HEAD") || has("MERGE_AUTOSTASH")) return "other";
  if (has("MERGE_HEAD")) return "merge";
}

export interface GitStatus {
  wt: WorktreeRecord;
  info: TreeStatus;
  dir: string;
  common: string;
  staged: string[];
  pending: string[];
  raw: string;
  incoming?: string;
  identity?: string;
  submodule: boolean;
}

export async function inspectTree(wt: WorktreeRecord, common?: string): Promise<GitStatus> {
  const root = await rootInfo(wt, common);
  if (existsSync(join(root.dir, "index.lock"))) throw new Error("暂存区正被其他 Git 操作使用，请稍后刷新。");
  const raw = await localGit(wt, ["status", "--porcelain=v2", "-z", "--branch", "--no-ahead-behind", "--no-renames",
    "--untracked-files=all", "--ignore-submodules=none"]);
  const staged: string[] = [], pending: string[] = [];
  let conflicts = 0, untracked = 0, branch = "", head = "", submodule = false;
  for (const row of raw.split("\0")) {
    if (row.startsWith("# branch.oid ")) head = row.slice(13);
    if (row.startsWith("# branch.head ")) branch = row.slice(14);
    if (!row || row.startsWith("# ")) continue;
    if (row.startsWith("u ")) { conflicts++; continue; }
    if (row.startsWith("? ")) { untracked++; pending.push(row.slice(2)); continue; }
    const match = /^1 (..) (....) \d+ \d+ \d+ \S+ \S+ ([\s\S]+)$/.exec(row);
    if (!match) throw new Error("暂存区格式未知，请先在终端检查 Git 状态。");
    const [, xy, sub, path] = match;
    if (sub.startsWith("S")) submodule = true;
    if (xy[0] !== ".") staged.push(path);
    if (xy[1] !== ".") pending.push(path);
  }
  if (!validOid(head)) throw new Error("此工作区还没有提交，请先完成首次提交。");
  const operation = operationAt(root.dir) ?? (conflicts ? "unmerged" : undefined);
  let incoming: string | undefined, identity: string | undefined;
  if (operation === "merge") {
    const marker = join(root.dir, "MERGE_HEAD");
    incoming = readFileSync(marker, "utf8").trim();
    const stat = statSync(marker, { bigint: true });
    identity = fingerprint(head, branch, incoming, String(stat.ino), String(stat.birthtimeNs), String(stat.mtimeNs));
    if (!validOid(incoming)) incoming = undefined;
  }
  const info: TreeStatus = { worktreeId: wt.id, head, branch, dirty: new Set([...staged, ...pending]).size + conflicts,
    conflicts, untracked, staged: staged.length, operation };
  if (!branch || branch === "(detached)" || wt.branch !== branch)
    info.error = "工作区与实际检出分支不一致，请在分支菜单刷新或切回原分支。";
  return { ...root, wt, info, raw, staged, pending, submodule, incoming, identity };
}

export function obstacles(info: TreeStatus, label: string) {
  const reasons: string[] = [];
  if (info.error) reasons.push(info.error);
  if (info.busy) reasons.push(label + "工作树" + info.busy);
  if (info.operation) reasons.push(label + "工作树正在处理" + operationNames[info.operation]);
  else if (info.dirty) reasons.push(label + "有 " + info.dirty + " 个未提交文件");
  return reasons;
}

export async function readBranches(wt: WorktreeRecord) {
  const raw = await localGit(wt, ["for-each-ref", "--format=%(refname:strip=2)%00%(objectname)%00%(symref)%00%(worktreepath)", "refs/heads"]);
  return raw.split(/\r?\n/).flatMap(row => {
    const [branch, head, symbolic, path] = row.split("\0");
    return branch && branch !== "flow-tickets" && !symbolic && validOid(head) ? [{ branch, head, path }] : [];
  });
}

export async function counts(wt: WorktreeRecord, target: string, source: string) {
  const value = await localGit(wt, ["rev-list", "--left-right", "--count", target + "..." + source, "--"]);
  const [behind, ahead] = value.trim().split(/\s+/).map(Number);
  if (!Number.isSafeInteger(ahead) || !Number.isSafeInteger(behind)) throw new Error(staleIntegration);
  return { ahead, behind };
}

export async function catalog(target: WorktreeRecord, trees: WorktreeRecord[], common: string,
  busy: (id: string) => string | undefined): Promise<IntegrationCatalog> {
  const targetState = await inspectTree(target, common);
  const current = targetState.info;
  const refs = await readBranches(target);
  const result: TreeStatus[] = [];
  // Bound process fan-out when a project retains many prior attempts.
  for (let offset = 0; offset < trees.length; offset += 4) {
    result.push(...await Promise.all(trees.slice(offset, offset + 4).map(async wt => {
      try {
        const status = wt.id === target.id ? current : (await inspectTree(wt, common)).info;
        status.busy = busy(wt.id);
        if (!status.error && wt.id !== target.id)
          Object.assign(status, await counts(target, current.head, status.head));
        return status;
      } catch (err) {
        return { worktreeId: wt.id, head: "", branch: wt.branch, dirty: 0, conflicts: 0, untracked: 0, staged: 0,
          error: err instanceof Error ? err.message : "此工作树暂不可用" };
      }
    })));
  }
  const managed = new Set(trees.map(w => w.branch));
  return { target: current, trees: result,
    local: refs.filter(r => !r.path && !managed.has(r.branch)).map(({ branch, head }) => ({ branch, head })) };
}
