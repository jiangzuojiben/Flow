import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { FlowCommand, GitComparison, GitHistoryCommit, GitHistoryDiff, GitHistoryPage, WorktreeRecord } from "@flow/shared";
import { runGit } from "./runGit.js";

type HistoryRequest = Extract<FlowCommand, { type: "worktree.history" }>;
type PatchRequest = Extract<FlowCommand, { type: "worktree.historyPatch" }>;
const pageSize = 50;
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const stale = "分支或提交已变化，请刷新源代码管理后重试。";

// Only inspect local objects. In particular, a partial clone must not contact
// its remote, and repository-specific diff drivers must not run for previews.
async function git(wt: WorktreeRecord, args: string[]) {
  try {
    const { stdout } = await runGit(wt.path, [
      "--no-optional-locks", "--no-replace-objects", "--literal-pathspecs",
      "-c", "core.quotePath=false", "-c", "core.fsmonitor=false", ...args,
    ], { GIT_NO_LAZY_FETCH: "1" });
    return stdout;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      throw new Error("Git 历史或差异过大，请在终端查看。");
    throw new Error("无法读取本地 Git 历史，请检查仓库或刷新后重试。");
  }
}

async function checkRoot(wt: WorktreeRecord) {
  if (wt.baseCommit === "NONE" || process.env.GIT_DIR || process.env.GIT_WORK_TREE ||
    process.env.GIT_COMMON_DIR || process.env.GIT_INDEX_FILE || process.env.GIT_OBJECT_DIRECTORY ||
    process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES) throw new Error("请选择本地 Git 工作区。");
  const root = await git(wt, ["rev-parse", "--show-toplevel"]);
  if (realpathSync.native(root.trimEnd()) !== realpathSync.native(wt.path)) throw new Error("工作区的 Git 根目录已变化。");
}

async function branches(wt: WorktreeRecord): Promise<GitHistoryPage["branches"]> {
  const refs = await git(wt, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", "refs/heads", "refs/remotes"]);
  return refs.split(/\r?\n/).flatMap(line => {
    const [ref, sha, symbolic] = line.split("\0");
    return !symbolic && objectId.test(sha) ? [{ ref, sha }] : [];
  });
}

export async function gitLog(wt: WorktreeRecord, revision: string, count: number, offset = 0) {
  const raw = await git(wt, [
    "log", "--topo-order", "--no-show-signature", "--no-notes", "--no-color", "-z",
    "--format=%H%x00%P%x00%an%x00%aI%x00%s", "--max-count=" + count, "--skip=" + offset,
    revision, "--",
  ]);
  const fields = raw.split("\0");
  const commits: GitHistoryCommit[] = [];
  for (let i = 0; i + 4 < fields.length; i += 5) {
    const [sha, parents, author, date, subject] = fields.slice(i, i + 5);
    commits.push({ sha, parents: parents ? parents.split(" ") : [], author, date, subject });
  }
  return commits;
}

export async function readHistory(wt: WorktreeRecord, cmd: HistoryRequest): Promise<GitHistoryPage> {
  const { offset = 0 } = cmd;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 0x7fffffff || (offset && !cmd.headCommit))
    throw new Error("无效的 Git 历史分页。");
  await checkRoot(wt);
  const [refs, ref] = await Promise.all([
    branches(wt), git(wt, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => ""),
  ]);
  const branch = ref.trim().replace(/^refs\/heads\//, "") || null;
  const headCommit = branch ? refs.find(b => b.ref === ref.trim())?.sha ?? null :
    (await git(wt, ["rev-parse", "--verify", "HEAD"])).trim();
  if (cmd.headCommit !== undefined && cmd.headCommit !== headCommit) throw new Error(stale);
  const commits = headCommit ? await gitLog(wt, headCommit, pageSize + 1, offset) : [];
  return { headCommit, branch, branches: refs, commits: commits.slice(0, pageSize), hasMore: commits.length > pageSize };
}

async function resolveRange(wt: WorktreeRecord, scope: GitComparison): Promise<Omit<GitHistoryDiff, "changedFiles">> {
  await checkRoot(wt);
  if (scope?.kind === "branch") {
    if (scope.expected) {
      // PR review is bound to the displayed pair. A local tracking ref is
      // sufficient, but a stale local branch must never silently substitute.
      const { head, target } = scope.expected;
      if (!scope.baseRef?.startsWith("refs/heads/") || !objectId.test(target) || !objectId.test(head))
        throw new Error(stale);
      const refs = [scope.baseRef, "refs/remotes/origin/" + scope.baseRef.slice(11)];
      if (!(await branches(wt)).some(b => refs.includes(b.ref) && b.sha === target))
        throw new Error("本地还没有匹配 PR 的目标分支版本。请同步 origin 或在 GitHub 核对。");
      if ((await git(wt, ["rev-parse", "--verify", "HEAD"])).trim() !== head)
        throw new Error("本地提交与 PR 不一致。请同步来源分支并刷新。");
      const baseCommit = (await git(wt, ["merge-base", "--all", target, head]).catch(() => "")).trim();
      if (!objectId.test(baseCommit)) throw new Error("无法确定唯一的共同祖先，请在 GitHub 核对。");
      return { baseCommit, headCommit: head };
    }
    const base = scope.baseRef === null && !wt.isMainCheckout ? wt.baseCommit :
      (await branches(wt)).find(b => b.ref === scope.baseRef)?.sha;
    if (!base || !objectId.test(base)) throw new Error("请选择有效的对比分支。");
    const headCommit = (await git(wt, ["rev-parse", "--verify", "HEAD"])).trim();
    const baseCommit = await git(wt, ["merge-base", base, headCommit]).catch(() => {
      throw new Error("找不到共同祖先，请选择其他对比分支或检查本地历史是否完整。");
    });
    return { baseCommit: baseCommit.trim(), headCommit };
  }
  if (scope?.kind !== "commit" || typeof scope.sha !== "string" || !/^[a-f0-9]{7,64}$/i.test(scope.sha))
    throw new Error("请输入有效的提交哈希（至少 7 位）。");
  // Never accept revision expressions, trees, or private checkpoint refs.
  const sha = (await git(wt, ["rev-parse", "--verify", "--end-of-options", scope.sha + "^{commit}"])
    .catch(() => { throw new Error("找不到唯一的本地提交，请检查提交哈希。"); })).trim();
  if (!objectId.test(sha) || !sha.startsWith(scope.sha.toLowerCase())) throw new Error("无效的提交哈希。");
  await git(wt, ["merge-base", "--is-ancestor", sha, "HEAD"]).catch(async () => {
    const reachable = await git(wt, ["for-each-ref", "--count=1", "--contains=" + sha, "--format=%(objectname)", "refs/heads", "refs/remotes"]);
    if (!reachable.trim()) throw new Error("此提交不在本地分支历史中。");
  });
  const [commit] = await gitLog(wt, sha, 1);
  if (!commit || commit.sha !== sha) throw new Error(stale);
  // Git log hides parents at shallow boundaries. Do not label that snapshot
  // as an initial commit or display the entire tree as additions.
  if (!commit.parents.length && /^tree \S+\nparent /.test(await git(wt, ["cat-file", "commit", sha])))
    throw new Error("本地历史缺少父提交，无法对比此提交。");
  return { baseCommit: commit.parents[0] ?? null, headCommit: sha, commit };
}

function diffArgs({ baseCommit, headCommit }: Pick<GitHistoryDiff, "baseCommit" | "headCommit">) {
  return ["diff-tree", "--no-commit-id", "-r", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv",
    ...(baseCommit ? [baseCommit, headCommit] : ["--root", headCommit])];
}

export async function readHistoryDiff(wt: WorktreeRecord, scope: GitComparison): Promise<GitHistoryDiff> {
  const range = await resolveRange(wt, scope);
  return readTreeDiff(wt, range);
}

// Callers must first resolve both objects from the current local repository.
export async function readTreeDiff(wt: WorktreeRecord, range: Omit<GitHistoryDiff, "changedFiles">): Promise<GitHistoryDiff> {
  // --raw gives statuses, --numstat gives counts. Both are NUL-delimited,
  // including paths that contain tabs, spaces or non-ASCII characters.
  const raw = await git(wt, [...diffArgs(range), "--raw", "--numstat", "-z", "--"]);
  const fields = raw.split("\0");
  const statuses = new Map<string, string>();
  let i = 0;
  while (fields[i]?.startsWith(":")) {
    statuses.set(fields[i + 1], fields[i].slice(-1));
    i += 2;
  }
  const changedFiles: GitHistoryDiff["changedFiles"] = [];
  for (; i < fields.length && fields[i]; i++) {
    const [added, deleted, ...parts] = fields[i].split("\t");
    const path = parts.join("\t");
    const status = statuses.get(path);
    changedFiles.push({
      path, status: status === "D" || status === "A" ? status : "M",
      binary: added === "-" || deleted === "-", additions: Number(added) || 0, deletions: Number(deleted) || 0,
    });
  }
  return { ...range, changedFiles };
}

export async function readHistoryPatch(wt: WorktreeRecord, cmd: PatchRequest) {
  const range = await resolveRange(wt, cmd.scope);
  if (range.baseCommit !== cmd.baseCommit || range.headCommit !== cmd.headCommit) throw new Error(stale);
  return readTreePatch(wt, range, cmd.path);
}

export async function readTreePatch(wt: WorktreeRecord, range: Pick<GitHistoryDiff, "baseCommit" | "headCommit">, path: string) {
  if (typeof path !== "string" || !path || isAbsolute(path) || path.includes("\0") ||
    path.split(/[\\/]/).some(p => !p || p === "." || p === ".." || /^\.git[. ]*$/i.test(p)))
    throw new Error("请选择有效的变更文件。");
  const raw = await git(wt, [...diffArgs(range), "--raw", "-z", "-p", "--src-prefix=a/", "--dst-prefix=b/", "--", path]);
  // A literal pathspec also matches descendants when a file became a folder.
  // Match the raw NUL-delimited path, independent of Git's header quoting.
  const boundary = raw.indexOf("\0\0");
  const files = raw.slice(0, boundary).split("\0");
  const index = files.findIndex((value, i) => i % 2 === 1 && value === path);
  if (boundary < 0 || index < 0) throw new Error("请选择当前范围内的变更文件。");
  const text = raw.slice(boundary + 2);
  const patch = files.length === 2 ? text : text.split(/\n(?=diff --git )/)[(index - 1) / 2];
  if (!patch) throw new Error("无法读取所选文件的差异。");
  const limit = 1024 * 1024;
  return { patch: patch.slice(0, limit), truncated: patch.length > limit };
}
