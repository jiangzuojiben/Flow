import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { FlowCommand, GitIndexSnapshot, MainPreviewRecord, WorktreeRecord } from "@flow/shared";
import { runGit } from "./runGit.js";
import { assertMainCheckoutNotInPreview } from "./worktreeManager.js";

const changed = "暂存区、分支或工作区状态已变化，请刷新后重新核对。";
const unsupported = "当前仓库有冲突、合并或变基操作，请先在终端处理。";

async function patch(wt: WorktreeRecord, cached: boolean) {
  const { stdout } = await runGit(wt.path, ["--no-optional-locks", "-c", "core.quotePath=false", "diff",
    ...(cached ? ["--cached"] : []), "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
    "--src-prefix=a/", "--dst-prefix=b/", "--"], { GIT_NO_LAZY_FETCH: "1" });
  return stdout;
}

export async function assertWorktreeGitRoot(wt: WorktreeRecord): Promise<{ topLevel: string; gitDir: string }> {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_INDEX_FILE || process.env.GIT_COMMON_DIR)
    throw new Error("当前环境指定了外部 Git 目录或暂存区，请在终端处理。");
  const root = await runGit(wt.path, ["rev-parse", "--show-toplevel", "--absolute-git-dir"]);
  const [top, gitDir] = root.stdout.trimEnd().split(/\r?\n/);
  if (!gitDir || realpathSync.native(top) !== realpathSync.native(wt.path)) throw new Error("工作区的 Git 根目录已变化。");
  if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "sequencer"]
    .some(marker => existsSync(join(gitDir, marker)))) throw new Error(unsupported);
  return { topLevel: top, gitDir };
}

// Porcelain v2 gives us the HEAD and index object IDs as well as literal paths.
// This distinguishes a new staged blob even when the two status letters and
// filename did not change between the preview and the user's confirmation.
export async function readWorktreeStatus(wt: WorktreeRecord) {
  const { stdout } = await runGit(wt.path, ["--no-optional-locks", "status", "--porcelain=v2", "-z",
    "--branch", "--no-ahead-behind", "--no-renames", "--untracked-files=all"]);
  const files = new Map<string, GitIndexSnapshot["files"][number]>();
  let branch = "";
  let headCommit = "UNBORN";
  for (const entry of stdout.split("\0")) {
    if (entry.startsWith("# branch.oid ")) {
      const oid = entry.slice("# branch.oid ".length).trim();
      headCommit = oid && oid !== "(initial)" ? oid : "UNBORN";
    }
    if (entry.startsWith("# branch.head ")) branch = entry.slice("# branch.head ".length);
    if (!entry || entry.startsWith("# ")) continue;
    if (entry.startsWith("u ")) throw new Error(unsupported);
    if (entry.startsWith("? ")) {
      const path = entry.slice(2);
      const previous = files.get(path);
      files.set(path, { path, status: previous?.status ?? "?", staged: !!previous?.staged, unstaged: true, unstagedStatus: "?" });
      continue;
    }
    const match = /^1 (..) (....) \d+ \d+ \d+ \S+ \S+ ([\s\S]+)$/.exec(entry);
    if (!match) throw new Error("无法解析 Git 暂存区，请在终端核对状态。");
    const [, xy, submodule, path] = match;
    if (submodule.startsWith("S")) throw new Error("有子模块改动，请在终端核对并提交。");
    const staged = xy[0] !== ".";
    const unstagedStatus = xy[1] === "." ? files.get(path)?.unstagedStatus : xy[1];
    files.set(path, { path, status: staged ? xy[0] : xy[1], staged, unstaged: !!unstagedStatus, unstagedStatus });
  }
  if (!branch || branch === "(detached)" || wt.branch !== branch) {
    throw new Error("当前分支与工作区不一致，请先检查并切换分支。");
  }
  // Porcelain alone doesn't change on a second edit to an already modified file.
  // Include disk stamps for binary changes and untracked paths absent from git diff.
  const pending = [...files.values()].filter(f => f.unstaged);
  const hash = createHash("sha256").update(wt.id).update("\0").update(stdout);
  for (let i = 0; i < pending.length; i += 32) {
    const stamps = await Promise.all(pending.slice(i, i + 32).map(async file => {
      try {
        const s = await lstat(join(wt.path, file.path), { bigint: true });
        return [s.ino, s.size, s.mtimeNs, s.ctimeNs, s.mode].join(":");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return "missing";
        throw e;
      }
    }));
    hash.update(JSON.stringify(stamps));
  }
  const unstagedDiff = pending.some(f => f.unstagedStatus !== "?") ? await patch(wt, false) : "";
  return { branch, headCommit, revision: hash.update(unstagedDiff).digest("hex"), files: [...files.values()], unstagedDiff };
}

export async function readIndex(wt: WorktreeRecord, activePreview?: MainPreviewRecord): Promise<GitIndexSnapshot> {
  await assertMainCheckoutNotInPreview(wt, "查看暂存区与提交", activePreview);
  await assertWorktreeGitRoot(wt);
  const current = await readWorktreeStatus(wt);
  const stagedDiff = current.files.some(f => f.staged) ? await patch(wt, true) : "";
  if ((await readWorktreeStatus(wt)).revision !== current.revision) throw new Error(changed);
  return { branch: current.branch, revision: current.revision, files: current.files, unstagedDiff: current.unstagedDiff, stagedDiff };
}

export async function changeStage(
  wt: WorktreeRecord,
  cmd: Extract<FlowCommand, { type: "worktree.stage" }>,
  activePreview?: MainPreviewRecord
) {
  await assertMainCheckoutNotInPreview(wt, cmd.staged ? "暂存文件" : "取消暂存文件", activePreview);
  if (!cmd.path || typeof cmd.path !== "string" || typeof cmd.staged !== "boolean") throw new Error("请选择文件。");
  await assertWorktreeGitRoot(wt);
  const current = await readWorktreeStatus(wt);
  if (current.revision !== cmd.revision) throw new Error(changed);
  const file = current.files.find(f => f.path === cmd.path);
  if (!file || file.staged === cmd.staged) throw new Error("请选择已列出的变更文件。");
  if (file.staged && file.unstaged) throw new Error("文件已有部分暂存的修改，请在终端核对并处理。");
  if (file.path.endsWith("/") || lstatSync(join(wt.path, file.path), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("仅支持逐个暂存普通文件。");
  }
  // Never use a glob, introduce a path the user didn't select, or restore
  // worktree contents. Reset with a path only changes that entry in the index.
  await runGit(wt.path, ["--literal-pathspecs", ...(cmd.staged ? ["add"] : ["reset", "--quiet"]), "--", file.path]);
  return { path: file.path, staged: cmd.staged };
}

export async function commitIndex(
  wt: WorktreeRecord,
  cmd: Extract<FlowCommand, { type: "worktree.commit" }>,
  activePreview?: MainPreviewRecord
) {
  await assertMainCheckoutNotInPreview(wt, "提交改动", activePreview);
  if (typeof cmd.message !== "string" || !cmd.message.trim() || cmd.message.length > 4000 || cmd.message.includes("\0")) {
    throw new Error("请输入 1 到 4,000 个字符的提交说明。");
  }
  await assertWorktreeGitRoot(wt);
  const current = await readWorktreeStatus(wt);
  if (current.revision !== cmd.revision) throw new Error(changed);
  if (!current.files.some(f => f.staged)) throw new Error("请先暂存要提交的文件。");
  // Use the real index, including any existing partial stages. Respect hooks,
  // identity and signing configuration. Never stage extra files or push.
  try {
    await runGit(wt.path, ["commit", "-m", cmd.message.trim()]);
  } catch (error) {
    const result = error as { stderr?: string; stdout?: string };
    const details = (result.stderr || result.stdout || "").trim().slice(-1400);
    throw new Error("Git 提交失败，请检查身份、签名和仓库钩子。" + (details ? "\n" + details : ""));
  }
  const { stdout } = await runGit(wt.path, ["rev-parse", "HEAD"]);
  return { commitSha: stdout.trim(), branch: current.branch };
}
