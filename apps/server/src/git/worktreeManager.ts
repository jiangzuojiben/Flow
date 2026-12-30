import { runGit } from "./runGit.js";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { readOrSaveFile } from "./workspaceFiles.js";
import { inspectTree, operationAt } from "./integrationStatus.js";
import { verifyCheckoutPaths } from "./mergePreview.js";
import type {
  ChangedFileEntry,
  EpicLandPolicy,
  MainPreviewRecord,
  ProjectRecord,
  WorktreeDiffSnapshot,
  WorktreeRecord,
} from "@flow/shared";

interface DeliveryCheckout {
  head: string;
  tree: string;
  gitDir: string;
  commonDir: string;
  dirty: boolean;
}

export interface DeliveryRefTarget {
  ref: string;
  branch: string;
  head: string;
  tree: string;
  commonDir: string;
}

export class DeliveryConflictError extends Error {
  constructor(reason: string, readonly files: string[]) {
    super(reason);
  }
}

export async function mergeTree(
  path: string,
  base: string,
  head: string,
  env?: NodeJS.ProcessEnv,
  mergeBase?: string
) {
  try {
    const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z"];
    if (mergeBase) args.push(`--merge-base=${mergeBase}`);
    args.push(base, head);
    const { stdout } = await runGit(path, args, env);
    const tree = stdout.split("\0")[0];
    if (!tree) throw new Error("Git 未返回合入文件树。");
    return tree;
  } catch (error) {
    // Exit 1 is a conflicted merge. Other failures (including an old Git)
    // must never be treated as a clean preflight.
    const { code, stdout } = error as { code?: number; stdout?: string };
    if (code !== 1 || !stdout) throw error;
    const [, ...paths] = stdout.split("\0");
    throw new DeliveryConflictError("合入将产生冲突，请先在隔离工作树中解决。", paths.filter(Boolean));
  }
}

function slugify(input: string): string {
  return (
    input
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "").replace(/^\.+$/, "") || "task"
  );
}

export function previewRefForProject(projectId: string): string {
  if (!projectId || !/^[A-Za-z0-9._-]+$/.test(projectId) || projectId.includes("..")) {
    throw new Error(`Invalid project ID for preview ref: ${projectId}`);
  }
  return `refs/flow/preview/${projectId}`;
}

export function formatMainPreviewGuardMessage(
  actionLabel: string,
  preview?: Pick<MainPreviewRecord, "sourceBranch" | "originalBranch" | "originalHead">
): string {
  const source = preview?.sourceBranch ? `（正在试玩 ${preview.sourceBranch}）` : "";
  const restoreTarget = preview?.originalBranch
    ? `原分支 ${preview.originalBranch}`
    : preview?.originalHead
      ? `原提交 ${preview.originalHead.slice(0, 7)}`
      : "原主分支";
  return `主工程正处于临时试玩模式${source}，已拦截「${actionLabel}」。请先结束试玩并还原${restoreTarget}后再继续操作。`;
}

export async function hasActiveMainPreviewRef(repoPath: string, projectId: string): Promise<boolean> {
  let previewRef: string;
  try {
    previewRef = previewRefForProject(projectId);
  } catch {
    return false;
  }
  try {
    await runGit(repoPath, ["show-ref", "--verify", "--quiet", previewRef]);
    return true;
  } catch {
    return false;
  }
}

export async function assertMainCheckoutNotInPreview(
  wt: WorktreeRecord,
  actionLabel: string,
  activePreview?: MainPreviewRecord
): Promise<void> {
  if (!wt.isMainCheckout) return;
  if (activePreview) {
    throw new Error(formatMainPreviewGuardMessage(actionLabel, activePreview));
  }
  if (await hasActiveMainPreviewRef(wt.path, wt.projectId)) {
    throw new Error(formatMainPreviewGuardMessage(actionLabel));
  }
}

export class GitWorktreeManager {
  constructor(private readonly worktreesRootDir: string) {
    mkdirSync(this.worktreesRootDir, { recursive: true });
  }

  async inspectWorkspace(targetPath: string): Promise<{
    normalizedPath: string;
    isGitRepo: boolean;
    defaultBranch: string;
    headCommit: string;
  }> {
    const resolved = resolve(targetPath);
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
      throw new Error(`Directory does not exist: ${resolved}`);
    }

    try {
      const top = await runGit(resolved, ["rev-parse", "--show-toplevel"]);
      const rootPath = resolve(top.stdout.trim());
      let branch = "main";
      try {
        const b = await runGit(rootPath, ["symbolic-ref", "--short", "HEAD"]);
        if (b.stdout.trim()) branch = b.stdout.trim();
      } catch {
        // Detached HEAD fallback
      }
      let headCommit = "UNBORN";
      try {
        const rev = await runGit(rootPath, ["rev-parse", "HEAD"]);
        headCommit = rev.stdout.trim();
      } catch {
        // Repo initialized without initial commit yet
      }
      return {
        normalizedPath: rootPath,
        isGitRepo: true,
        defaultBranch: branch,
        headCommit,
      };
    } catch {
      return {
        normalizedPath: resolved,
        isGitRepo: false,
        defaultBranch: "folder",
        headCommit: "NONE",
      };
    }
  }

  async listBranches(repoPath: string, localOnly = false): Promise<string[]> {
    try {
      const { stdout } = await runGit(repoPath, [
        "for-each-ref",
        localOnly ? "--format=%(refname:strip=2)" : "--format=%(refname:short)",
        "refs/heads",
        ...localOnly ? [] : ["refs/remotes/origin"],
      ]);
      return stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !s.endsWith("/HEAD") && s !== "flow-tickets" && s !== "origin/flow-tickets");
    } catch {
      return [];
    }
  }

  async assertMainCheckoutNotInPreview(
    wt: WorktreeRecord,
    actionLabel: string,
    activePreview?: MainPreviewRecord
  ): Promise<void> {
    await assertMainCheckoutNotInPreview(wt, actionLabel, activePreview);
  }

  async switchBranch(wt: WorktreeRecord, branch: string, activePreview?: MainPreviewRecord) {
    if (!wt.isMainCheckout) throw new Error("独立工作树使用各自的分支。请从项目主目录切换分支。");
    await this.assertMainCheckoutNotInPreview(wt, "切换分支", activePreview);
    if (!branch || branch.startsWith("-") || !(await this.listBranches(wt.path, true)).includes(branch)) {
      throw new Error("找不到这个本地 Git 分支。");
    }
    const { stdout } = await runGit(wt.path, ["status", "--porcelain=v1"]);
    if (stdout.trim()) throw new Error("当前工作区还有未提交的更改。请先处理这些更改，或新建工作区。");
    await runGit(wt.path, ["switch", "--no-guess", "--no-overwrite-ignore", "--", branch]);
    return (await runGit(wt.path, ["rev-parse", "HEAD"])).stdout.trim();
  }

  async mergeIntoMain(params: {
    mainWorktree: WorktreeRecord;
    sourceBranch: string;
    activePreview?: MainPreviewRecord;
    noFf?: boolean;
    message?: string;
  }): Promise<{ mergedCommit: string; targetBranch: string }> {
    const { mainWorktree, sourceBranch, activePreview, noFf, message } = params;
    if (!mainWorktree.isMainCheckout) {
      throw new Error("目标工作区不是主工程目录。");
    }
    await this.assertMainCheckoutNotInPreview(mainWorktree, "合入分支到主工程", activePreview);
    if (!sourceBranch || sourceBranch.startsWith("-")) {
      throw new Error("无效的待合入分支名称。");
    }
    await this.assertNoInProgressGitOp(mainWorktree.path);
    const dirtyFiles = await this.listDirtyFiles(mainWorktree.path);
    if (dirtyFiles.length > 0) {
      throw new Error("主工程存在未提交改动，请先处理后再合入其他分支。");
    }
    const headState = await this.inspectHeadState(mainWorktree.path);
    if (!headState.branch) {
      throw new Error("主工程当前处于游离 HEAD 状态，请先切换到目标分支后再合入。");
    }
    const args = ["merge"];
    if (noFf) args.push("--no-ff");
    if (message?.trim()) args.push("-m", message.trim());
    args.push("--", sourceBranch);
    await runGit(mainWorktree.path, args);
    const mergedCommit = (await runGit(mainWorktree.path, ["rev-parse", "HEAD"])).stdout.trim();
    return { mergedCommit, targetBranch: headState.branch };
  }

  async createIsolatedWorktree(params: {
    project: ProjectRecord;
    name: string;
    branchSlug?: string;
    baseRef?: string;
    parentWorktreeId?: string;
    comment?: string;
    // Internal only. A verified, unoccupied refs/heads entry, never an
    // arbitrary expression supplied by the worktree.create RPC.
    existingBranch?: string;
  }): Promise<WorktreeRecord> {
    const { project, name, parentWorktreeId, comment } = params;
    if (!project.isGitRepo) {
      throw new Error(`Project "${project.name}" is a plain folder, not a Git repository.`);
    }

    const slug = slugify(params.branchSlug ?? name).slice(0, 64).replace(/-+$/g, "") || "task";
    const shortId = randomUUID().slice(0, 6);
    const branchName = params.existingBranch ?? `flow/${slug}-${shortId}`;
    const projectDir = join(this.worktreesRootDir, slugify(project.name));
    mkdirSync(projectDir, { recursive: true });
    const targetPath = resolve(join(projectDir, `${slug}-${shortId}`));
    const baseRef = params.baseRef?.trim() || project.defaultBranch || "HEAD";
    if (baseRef.startsWith("-")) throw new Error("无效的起始分支");

    // Ensure repo has at least one commit before creating worktree
    try {
      await runGit(project.repoPath, ["rev-parse", "--verify", "HEAD"]);
    } catch {
      throw new Error(
        `Git repository "${project.name}" has no commits yet. Make an initial commit before creating child worktrees.`
      );
    }

    if (params.existingBranch) {
      await runGit(project.repoPath, ["worktree", "add", "--no-guess-remote", "--", targetPath, params.existingBranch]);
    } else await runGit(project.repoPath, ["worktree", "add", "-b", branchName, targetPath, baseRef]);
    const { stdout: commitOut } = await runGit(targetPath, ["rev-parse", "HEAD"]);
    const baseCommit = commitOut.trim();
    const now = new Date().toISOString();

    return {
      id: randomUUID(),
      projectId: project.id,
      name: name.trim(),
      branch: branchName,
      path: targetPath,
      baseRef,
      baseCommit,
      isMainCheckout: false,
      parentWorktreeId,
      status: "ready",
      comment,
      createdAt: now,
      updatedAt: now,
    };
  }

  /**
   * T3 Code style hidden-ref Git checkpoint: snapshots full working tree (including untracked files)
   * into `refs/flow/checkpoints/<worktreeId>/<ts>` without touching user's branch or staging index.
   */
  async createHiddenCheckpoint(
    worktree: WorktreeRecord,
    label = "checkpoint"
  ): Promise<{ checkpointRef: string; commitSha: string }> {
    const tempIndex = join(tmpdir(), `flow-idx-${randomUUID()}`);
    try {
      const gitDirOut = await runGit(worktree.path, ["rev-parse", "--git-dir"]);
      const realIndex = resolve(worktree.path, gitDirOut.stdout.trim(), "index");
      if (existsSync(realIndex)) {
        copyFileSync(realIndex, tempIndex);
      }
      const env = { GIT_INDEX_FILE: tempIndex };
      await runGit(worktree.path, ["add", "-A"], env);
      const treeOut = await runGit(worktree.path, ["write-tree"], env);
      const treeSha = treeOut.stdout.trim();

      let parentArgs: string[] = [];
      try {
        const headOut = await runGit(worktree.path, ["rev-parse", "HEAD"]);
        parentArgs = ["-p", headOut.stdout.trim()];
      } catch {
        // Unborn HEAD
      }

      const commitOut = await runGit(
        worktree.path,
        ["commit-tree", treeSha, ...parentArgs, "-m", `Flow checkpoint: ${label}`],
        env
      );
      const commitSha = commitOut.stdout.trim();
      const checkpointRef = `refs/flow/checkpoints/${worktree.id}/${Date.now()}`;
      await runGit(worktree.path, ["update-ref", checkpointRef, commitSha]);
      return { checkpointRef, commitSha };
    } finally {
      if (existsSync(tempIndex)) {
        rmSync(tempIndex, { force: true });
      }
    }
  }

  previewRefForProject(projectId: string): string {
    return previewRefForProject(projectId);
  }

  async listDirtyFiles(repoPath: string): Promise<string[]> {
    const { stdout } = await runGit(repoPath, [
      "--no-optional-locks",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ]);
    const parts = stdout.split("\0");
    const dirtyFiles: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const filePath = entry.slice(3);
      if (filePath) dirtyFiles.push(filePath);
      if (xy[0] === "R" || xy[0] === "C") {
        i++;
      }
    }
    return dirtyFiles;
  }

  private async assertNoInProgressGitOp(repoPath: string): Promise<void> {
    const { stdout } = await runGit(repoPath, ["rev-parse", "--absolute-git-dir"]);
    const gitDir = stdout.trim();
    if (
      [
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "REBASE_HEAD",
        "rebase-merge",
        "rebase-apply",
        "sequencer",
      ].some((marker) => existsSync(join(gitDir, marker)))
    ) {
      throw new Error("主工程当前存在未完成的合并、变基或冲突操作，请先在终端处理。");
    }
  }

  private async inspectHeadState(repoPath: string): Promise<{ branch?: string; headCommit: string }> {
    let headCommit: string;
    try {
      const headOut = await runGit(repoPath, ["rev-parse", "--verify", "HEAD"]);
      headCommit = headOut.stdout.trim();
    } catch {
      throw new Error("主工程尚未有提交记录，无法启用临时试玩。");
    }
    let branch: string | undefined;
    try {
      const symOut = await runGit(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      if (symOut.stdout.trim()) branch = symOut.stdout.trim();
    } catch {
      // Detached HEAD
    }
    return { branch, headCommit };
  }

  private async discardWorkingTreeChanges(repoPath: string): Promise<void> {
    // Strictly avoid `-x` so gitignored cache directories (e.g. .godot/, node_modules/) remain intact.
    await runGit(repoPath, ["reset", "--hard", "HEAD"]);
    await runGit(repoPath, ["clean", "-fd"]);
  }

  /**
   * Packs the full working tree of an isolated worktree (tracked, staged, unstaged, and
   * untracked non-ignored files) into a commit object using a temporary index file.
   * Never mutates the source worktree's real index, working tree, HEAD, or branch history.
   */
  async createPreviewSnapshot(sourceWorktree: WorktreeRecord): Promise<{ snapshotCommit: string }> {
    if (!existsSync(sourceWorktree.path)) {
      throw new Error("源工作树目录不存在，无法打包试玩快照。");
    }
    const tempIndex = join(tmpdir(), `flow-preview-idx-${randomUUID()}`);
    try {
      const gitDirOut = await runGit(sourceWorktree.path, ["rev-parse", "--git-dir"]);
      const realIndex = resolve(sourceWorktree.path, gitDirOut.stdout.trim(), "index");
      if (existsSync(realIndex)) {
        copyFileSync(realIndex, tempIndex);
      }
      const env: NodeJS.ProcessEnv = {
        GIT_INDEX_FILE: tempIndex,
        GIT_AUTHOR_NAME: "Flow Preview",
        GIT_AUTHOR_EMAIL: "preview@flow.local",
        GIT_COMMITTER_NAME: "Flow Preview",
        GIT_COMMITTER_EMAIL: "preview@flow.local",
      };
      await runGit(sourceWorktree.path, ["add", "-A"], env);
      const treeOut = await runGit(sourceWorktree.path, ["write-tree"], env);
      const treeSha = treeOut.stdout.trim();

      let parentArgs: string[] = [];
      try {
        const headOut = await runGit(sourceWorktree.path, ["rev-parse", "--verify", "HEAD"]);
        parentArgs = ["-p", headOut.stdout.trim()];
      } catch {
        // Unborn HEAD fallback
      }

      const commitOut = await runGit(
        sourceWorktree.path,
        [
          "-c",
          "commit.gpgSign=false",
          "commit-tree",
          treeSha,
          ...parentArgs,
          "-m",
          `Flow main preview snapshot: ${sourceWorktree.branch}`,
        ],
        env
      );
      return { snapshotCommit: commitOut.stdout.trim() };
    } finally {
      if (existsSync(tempIndex)) {
        rmSync(tempIndex, { force: true });
      }
    }
  }

  async startMainPreview(params: {
    projectId: string;
    mainWorktree: WorktreeRecord;
    sourceWorktree: WorktreeRecord;
    existingPreview?: MainPreviewRecord;
    force?: boolean;
  }): Promise<
    | {
        status: "started";
        originalBranch?: string;
        originalHead: string;
        snapshotCommit: string;
        previewRef: string;
      }
    | { status: "dirty"; dirtyFiles: string[]; message: string }
  > {
    const { projectId, mainWorktree, sourceWorktree, existingPreview, force } = params;
    if (!mainWorktree.isMainCheckout) {
      throw new Error("目标工作区不是主工程目录。");
    }
    if (sourceWorktree.isMainCheckout) {
      throw new Error("不能将主工程自身作为试玩源工作树，请选择一个隔离工作树。");
    }
    if (!existsSync(mainWorktree.path)) {
      throw new Error("主工程目录不存在。");
    }
    if (!existsSync(sourceWorktree.path)) {
      throw new Error("源工作树目录不存在。");
    }

    await this.assertNoInProgressGitOp(mainWorktree.path);

    const dirtyFiles = await this.listDirtyFiles(mainWorktree.path);
    if (dirtyFiles.length > 0) {
      if (!existingPreview) {
        return {
          status: "dirty",
          dirtyFiles,
          message: `主工程存在 ${dirtyFiles.length} 个未提交改动，请先提交、暂存或清理后再开始临时试玩。`,
        };
      }
      if (!force) {
        return {
          status: "dirty",
          dirtyFiles,
          message: `试玩期间主工程产生了 ${dirtyFiles.length} 个未提交改动，默认拒绝覆盖；确认丢弃请使用 force=true。`,
        };
      }
    }

    const headState = existingPreview
      ? { branch: existingPreview.originalBranch, headCommit: existingPreview.originalHead }
      : await this.inspectHeadState(mainWorktree.path);

    const { snapshotCommit } = await this.createPreviewSnapshot(sourceWorktree);

    if (dirtyFiles.length > 0 && existingPreview && force) {
      await this.discardWorkingTreeChanges(mainWorktree.path);
    }

    await runGit(mainWorktree.path, ["checkout", "--detach", snapshotCommit]);
    const previewRef = this.previewRefForProject(projectId);
    await runGit(mainWorktree.path, ["update-ref", previewRef, snapshotCommit]);

    return {
      status: "started",
      originalBranch: headState.branch,
      originalHead: headState.headCommit,
      snapshotCommit,
      previewRef,
    };
  }

  async refreshMainPreview(params: {
    preview: MainPreviewRecord;
    mainWorktree: WorktreeRecord;
    sourceWorktree: WorktreeRecord;
    force?: boolean;
  }): Promise<
    | { status: "refreshed"; snapshotCommit: string; previewRef: string }
    | { status: "dirty"; dirtyFiles: string[]; message: string }
  > {
    const { preview, mainWorktree, sourceWorktree, force } = params;
    if (!existsSync(mainWorktree.path)) {
      throw new Error("主工程目录不存在。");
    }
    if (!existsSync(sourceWorktree.path)) {
      throw new Error("源工作树目录不存在，无法刷新快照；请停止试玩以还原主工程。");
    }

    await this.assertNoInProgressGitOp(mainWorktree.path);

    const dirtyFiles = await this.listDirtyFiles(mainWorktree.path);
    if (dirtyFiles.length > 0 && !force) {
      return {
        status: "dirty",
        dirtyFiles,
        message: `试玩期间主工程产生了 ${dirtyFiles.length} 个未提交改动，默认拒绝覆盖；确认丢弃请使用 force=true。`,
      };
    }

    const { snapshotCommit } = await this.createPreviewSnapshot(sourceWorktree);

    if (dirtyFiles.length > 0 && force) {
      await this.discardWorkingTreeChanges(mainWorktree.path);
    }

    await runGit(mainWorktree.path, ["checkout", "--detach", snapshotCommit]);
    const previewRef = this.previewRefForProject(preview.projectId);
    await runGit(mainWorktree.path, ["update-ref", previewRef, snapshotCommit]);

    return { status: "refreshed", snapshotCommit, previewRef };
  }

  async stopMainPreview(params: {
    preview: MainPreviewRecord;
    mainWorktree: WorktreeRecord;
    force?: boolean;
  }): Promise<
    | { status: "stopped"; restoredBranch?: string; restoredHead: string }
    | { status: "dirty"; dirtyFiles: string[]; message: string }
  > {
    const { preview, mainWorktree, force } = params;
    if (!existsSync(mainWorktree.path)) {
      throw new Error("主工程目录不存在。");
    }

    await this.assertNoInProgressGitOp(mainWorktree.path);

    const dirtyFiles = await this.listDirtyFiles(mainWorktree.path);
    if (dirtyFiles.length > 0 && !force) {
      return {
        status: "dirty",
        dirtyFiles,
        message: `试玩期间主工程产生了 ${dirtyFiles.length} 个未提交改动，默认拒绝覆盖；确认丢弃并还原请使用 force=true。`,
      };
    }

    if (dirtyFiles.length > 0 && force) {
      await this.discardWorkingTreeChanges(mainWorktree.path);
    }

    let restoredBranch: string | undefined;
    if (preview.originalBranch) {
      let branchExists = false;
      try {
        await runGit(mainWorktree.path, [
          "show-ref",
          "--verify",
          "--quiet",
          `refs/heads/${preview.originalBranch}`,
        ]);
        branchExists = true;
      } catch {
        branchExists = false;
      }
      if (branchExists) {
        await runGit(mainWorktree.path, ["switch", "--no-guess", "--", preview.originalBranch]);
        restoredBranch = preview.originalBranch;
      } else {
        await runGit(mainWorktree.path, ["checkout", "--detach", preview.originalHead]);
      }
    } else {
      await runGit(mainWorktree.path, ["checkout", "--detach", preview.originalHead]);
    }

    const restoredHead = (await runGit(mainWorktree.path, ["rev-parse", "HEAD"])).stdout.trim();
    const previewRef = this.previewRefForProject(preview.projectId);
    await runGit(mainWorktree.path, ["update-ref", "-d", previewRef]);

    return { status: "stopped", restoredBranch, restoredHead };
  }

  async getDiffSnapshot(worktree: WorktreeRecord, scope: "workspace" | "uncommitted" = "workspace"): Promise<WorktreeDiffSnapshot> {
    const now = new Date().toISOString();
    if (!existsSync(worktree.path)) {
      return {
        worktreeId: worktree.id,
        branch: worktree.branch,
        baseCommit: worktree.baseCommit,
        headCommit: "MISSING",
        isClean: false,
        changedFiles: [],
        unifiedDiff: "",
        capturedAt: now,
      };
    }

    if (worktree.baseCommit === "NONE") {
      return { worktreeId: worktree.id, branch: worktree.branch, baseCommit: "NONE", headCommit: "NONE",
        isClean: true, changedFiles: [], unifiedDiff: "", capturedAt: now };
    }
    try {
      let headCommit: string;
      let gitDir: string | undefined;
      try {
        const h = await runGit(worktree.path, ["rev-parse", "--absolute-git-dir", "--verify", "HEAD"]);
        const parts = h.stdout.trimEnd().split(/\r?\n/);
        headCommit = parts.pop()!;
        gitDir = parts.join("\n");
      } catch (error) {
        if (worktree.baseCommit !== "UNBORN") throw error;
        headCommit = "UNBORN";
      }
      const unborn = headCommit === "UNBORN";

      // Plans and teams still need the entire isolated worktree delta.
      // The desktop's uncommitted view always compares with the current HEAD.
      const compareBase =
        scope === "workspace" && worktree.baseCommit && worktree.baseCommit !== "UNBORN" && !worktree.isMainCheckout
          ? worktree.baseCommit
          : headCommit;

      // Git's default output quotes non-ASCII paths and rename pairs. NUL
      // separators keep the path used by the editor identical to the file on disk.
      const diffArgs = ["--no-optional-locks", "-c", "diff.autoRefreshIndex=false", "-c", "core.quotePath=false",
        "diff", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv"];
      const [statusOut, numstatOut, diffOut] = await Promise.all([
        runGit(worktree.path, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--no-renames", "-uall"]),
        unborn ? { stdout: "" } : runGit(worktree.path, [...diffArgs, "--numstat", "-z", compareBase, "--"]),
        unborn ? { stdout: "" } : runGit(worktree.path, [...diffArgs, "--src-prefix=a/", "--dst-prefix=b/", compareBase, "--"]),
      ]);

      const statsByPath = new Map<string, { add: number; del: number }>();
      for (const line of numstatOut.stdout.split("\0")) {
        if (!line) continue;
        const [addStr, delStr, ...fileParts] = line.split("\t");
        const filePath = fileParts.join("\t");
        statsByPath.set(filePath, {
          add: Number.isNaN(Number(addStr)) ? 0 : Number(addStr),
          del: Number.isNaN(Number(delStr)) ? 0 : Number(delStr),
        });
      }

      const changedFilesMap = new Map<string, ChangedFileEntry>();

      // Include committed changes relative to baseCommit on isolated worktrees
      for (const [filePath, stat] of statsByPath.entries()) {
        changedFilesMap.set(filePath, {
          path: filePath,
          status: "M",
          additions: stat.add,
          deletions: stat.del,
        });
      }

      const untrackedDiffSections: string[] = [];
      let previewBudget = 1024 * 1024;
      let truncated = false;
      for (const rawLine of statusOut.stdout.split("\0")) {
        if (rawLine.length < 4) continue;
        const xy = rawLine.slice(0, 2);
        const filePath = rawLine.slice(3);
        // Before the first commit every file is new relative to the empty tree.
        // Preview the working copy even when a different version is staged.
        if (xy === "??" || (unborn && xy[0] === "A" && xy[1] !== "D")) {
          let lineCount = 0;
          try {
            if (previewBudget > 0 && untrackedDiffSections.length < 200) {
              const { text } = await readOrSaveFile(worktree.path, filePath, undefined, 128 * 1024);
              const lines = text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
              lineCount = lines.length;
              previewBudget -= text.length;
              const plusLines = lines.map((l) => `+${l}`).join("\n");
              untrackedDiffSections.push(
                `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${lines.length} @@\n${plusLines}`
              );
            } else truncated = true;
          } catch {
            // Binary or inaccessible untracked file
          }
          changedFilesMap.set(filePath, {
            path: filePath,
            status: xy === "??" ? "?" : "A",
            additions: lineCount,
            deletions: 0,
          });
        } else {
          const code = xy.includes("U") || xy === "AA" || xy === "DD" ? "U" : xy.replace(" ", "")[0] ?? "M";
          const status = (["M", "A", "D", "R", "U"].includes(code) ? code : "M") as ChangedFileEntry["status"];
          const existing = statsByPath.get(filePath);
          changedFilesMap.set(filePath, {
            path: filePath,
            status,
            additions: existing?.add ?? 0,
            deletions: existing?.del ?? 0,
          });
        }
      }

      const changedFiles = Array.from(changedFilesMap.values());
      const combinedDiff = [diffOut.stdout.replace(/\n$/, ""), ...untrackedDiffSections]
        .filter((part) => part.length > 0)
        .join("\n\n");

      return {
        worktreeId: worktree.id,
        branch: worktree.branch,
        baseCommit: scope === "uncommitted" ? compareBase : worktree.baseCommit,
        headCommit,
        gitOperation: (gitDir ? operationAt(gitDir) : undefined) ?? (changedFiles.some(f => f.status === "U") ? "unmerged" : undefined),
        isClean: changedFiles.length === 0,
        changedFiles,
        unifiedDiff: combinedDiff,
        truncated,
        capturedAt: now,
      };
    } catch (err) {
      return {
        worktreeId: worktree.id,
        branch: worktree.branch,
        baseCommit: worktree.baseCommit,
        headCommit: worktree.baseCommit,
        isClean: false,
        error: err instanceof Error && "code" in err && err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
          ? "差异过大，请在终端查看。" : "Git 状态读取失败，请在终端运行 git status 检查仓库。",
        changedFiles: [],
        unifiedDiff: "",
        capturedAt: now,
      };
    }
  }

  async deliveryCheckout(wt: WorktreeRecord): Promise<DeliveryCheckout> {
    if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_INDEX_FILE || process.env.GIT_COMMON_DIR) {
      throw new Error("当前环境指定了外部 Git 目录或暂存区，无法安全合入。");
    }
    const info = await runGit(wt.path, ["rev-parse", "--path-format=absolute", "--show-toplevel",
      "--absolute-git-dir", "--git-common-dir", "HEAD", "HEAD^{tree}"]);
    const [top, gitDir, commonDir, head, tree] = info.stdout.trimEnd().split(/\r?\n/);
    // Git expands Windows short paths (e.g. the system temp directory).
    if (!tree || realpathSync.native(top) !== realpathSync.native(wt.path)) throw new Error("工作区的 Git 根目录已变化。");
    const { stdout } = await runGit(wt.path, ["--no-optional-locks", "status", "--porcelain=v2", "-z",
      "--branch", "--no-ahead-behind", "--no-renames", "--ignore-submodules=none", "--untracked-files=normal"]);
    const lines = stdout.split("\0").filter(Boolean);
    // An interrupted rebase detaches HEAD. Keep the conflict action available
    // only for the checkout that actually owns this operation.
    const rebaseHead = join(gitDir, "rebase-merge", "head-name");
    const rebasing = !wt.isMainCheckout && lines.includes("# branch.head (detached)") &&
      existsSync(rebaseHead) && readFileSync(rebaseHead, "utf8").trim() === "refs/heads/" + wt.branch;
    if ((!rebasing && !lines.includes("# branch.head " + wt.branch)) || !lines.includes("# branch.oid " + head)) {
      throw new Error(`工作区分支或提交已变化，请确认当前检出的是 ${wt.branch}。`);
    }
    if (rebasing || lines.some(line => line.startsWith("u "))) {
      const conflicts = await runGit(wt.path, ["diff", "--name-only", "--diff-filter=U", "-z", "--"]);
      throw new DeliveryConflictError(rebasing ? `${wt.branch} 有未完成的变基，请在隔离工作树中处理。` :
        `${wt.branch} 存在未解决的冲突。`, conflicts.stdout.split("\0").filter(Boolean));
    }
    if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "index.lock"]
      .some(marker => existsSync(join(gitDir, marker)))) {
      throw new Error(`${wt.branch} 有未完成的 Git 操作，请先处理。`);
    }
    return { gitDir, commonDir: realpathSync.native(commonDir), head, tree, dirty: lines.some(line => !line.startsWith("# ")) };
  }

  async deliveryRef(repoPath: string, branch: string): Promise<DeliveryRefTarget> {
    if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_INDEX_FILE || process.env.GIT_COMMON_DIR) {
      throw new Error("当前环境指定了外部 Git 目录或暂存区，无法安全预检。");
    }
    const trimmed = branch.trim();
    if (!trimmed || trimmed.startsWith("-") || trimmed === "flow-tickets") {
      throw new Error(`无效的目标基准分支：${branch}`);
    }
    const ref = `refs/heads/${trimmed}`;
    let verifiedSha: string;
    try {
      const verified = await runGit(repoPath, ["--no-optional-locks", "show-ref", "--verify", "--", ref]);
      verifiedSha = verified.stdout.trim().split(/\s+/)[0] ?? "";
    } catch {
      throw new Error(`找不到目标分支引用 ${ref}，请确认本地分支存在。`);
    }
    if (!verifiedSha) {
      throw new Error(`找不到目标分支引用 ${ref}，请确认本地分支存在。`);
    }
    const info = await runGit(repoPath, [
      "--no-optional-locks",
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
      `${verifiedSha}^{commit}`,
      `${verifiedSha}^{tree}`,
    ]);
    const [commonDir, head, tree] = info.stdout.trimEnd().split(/\r?\n/);
    if (!commonDir || !head || !tree || head !== verifiedSha) {
      throw new Error(`无法解析目标分支引用 ${ref} 的提交或文件树。`);
    }
    return {
      ref,
      branch: trimmed,
      head,
      tree,
      commonDir: realpathSync.native(commonDir),
    };
  }

  async hasCommitsSinceBase(
    repoPath: string,
    baseCommit: string,
    sourceHead: string,
    sourceTree: string,
  ): Promise<boolean> {
    if (!baseCommit || baseCommit === "UNBORN" || baseCommit === "NONE" || baseCommit === sourceHead) {
      return false;
    }
    try {
      const countOut = await runGit(repoPath, [
        "--no-optional-locks",
        "rev-list",
        "--count",
        `${baseCommit}..${sourceHead}`,
      ]);
      const count = Number(countOut.stdout.trim());
      if (!Number.isFinite(count) || count <= 0) return false;
      const baseTreeOut = await runGit(repoPath, [
        "--no-optional-locks",
        "rev-parse",
        `${baseCommit}^{tree}`,
      ]);
      return baseTreeOut.stdout.trim() !== sourceTree;
    } catch {
      return false;
    }
  }

  async arePatchesAbsorbed(repoPath: string, targetHead: string, sourceHead: string): Promise<boolean> {
    try {
      await runGit(repoPath, ["--no-optional-locks", "merge-base", "--is-ancestor", sourceHead, targetHead]);
      return true;
    } catch (error) {
      if ((error as { code?: number }).code !== 1) throw error;
    }
    const mergesOut = await runGit(repoPath, [
      "--no-optional-locks",
      "rev-list",
      "--merges",
      "--count",
      `${targetHead}..${sourceHead}`,
    ]);
    if (Number(mergesOut.stdout.trim()) > 0) return false;

    const cherryOut = await runGit(repoPath, [
      "--no-optional-locks",
      "cherry",
      targetHead,
      sourceHead,
    ]);
    const lines = cherryOut.stdout
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);
    if (!lines.length) return false;
    return lines.every(line => line.startsWith("- "));
  }

  async previewDelivery(
    base: Pick<WorktreeRecord, "path">,
    source: WorktreeRecord,
    target: Pick<DeliveryCheckout, "head" | "tree" | "commonDir">,
    from: DeliveryCheckout,
  ) {
    if (target.commonDir !== from.commonDir) throw new Error("母单工作树与基准工作区不属于同一仓库。");
    // Even merge-tree writes objects. Keep preview blobs, synthetic commit and
    // conflict trees out of the real object database and never create a ref.
    const dir = mkdtempSync(join(tmpdir(), "flow-delivery-"));
    try {
      const objects = join(dir, "objects");
      mkdirSync(objects);
      const env = {
        GIT_OBJECT_DIRECTORY: objects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: join(from.commonDir, "objects"),
        GIT_INDEX_FILE: join(dir, "index"),
        GIT_AUTHOR_NAME: "Flow", GIT_AUTHOR_EMAIL: "flow@localhost",
        GIT_COMMITTER_NAME: "Flow", GIT_COMMITTER_EMAIL: "flow@localhost",
      };
      let sourceTree = from.tree;
      let head = from.head;
      if (from.dirty) {
        copyFileSync(join(from.gitDir, "index"), env.GIT_INDEX_FILE);
        await runGit(source.path, ["add", "-A"], env);
        sourceTree = (await runGit(source.path, ["write-tree"], env)).stdout.trim();
        if (sourceTree === from.tree) {
          throw new Error("隔离工作树有未提交状态，但全部暂存后没有可提交的改动，请先核对暂存区。");
        }
        head = (await runGit(source.path, ["commit-tree", sourceTree, "-p", head, "-m", "Flow preview"], env)).stdout.trim();
      }
      return { sourceTree, tree: await mergeTree(base.path, target.head, head, env) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async landDelivery(base: WorktreeRecord, source: WorktreeRecord, target: DeliveryCheckout, from: DeliveryCheckout,
    preview: { sourceTree: string; tree: string }, mode: EpicLandPolicy["mode"], message: string,
    { beforeMerge, rebaseAndVerify }: {
      beforeMerge: () => void;
      rebaseAndVerify?: (checkout: DeliveryCheckout) => Promise<DeliveryCheckout>;
    }) {
    const changed = "工作区在预检后发生了变化，已停止合入，请重新检查。";
    const checkBase = async () => {
      const current = await this.deliveryCheckout(base);
      if (current.dirty || current.head !== target.head || current.commonDir !== target.commonDir) throw new Error(changed);
    };
    let head = from.head;
    if (from.dirty) {
      await checkBase();
      const current = await this.deliveryCheckout(source);
      if (current.head !== head || current.commonDir !== from.commonDir) throw new Error(changed);
      await runGit(source.path, ["add", "-A"]);
      if ((await runGit(source.path, ["write-tree"])).stdout.trim() !== preview.sourceTree) throw new Error(changed);
      await runGit(source.path, ["commit", "-m", message]);
      head = (await runGit(source.path, ["rev-parse", "HEAD"])).stdout.trim();
    }
    let sourceTree = preview.sourceTree;
    if (rebaseAndVerify) {
      await checkBase();
      const current = await this.deliveryCheckout(source);
      if (current.dirty || current.head !== head || current.tree !== sourceTree || current.commonDir !== from.commonDir) {
        throw new Error(changed);
      }
      beforeMerge();
      const rebased = await rebaseAndVerify(current);
      if (rebased.dirty || rebased.tree !== preview.tree || rebased.commonDir !== from.commonDir) throw new Error(changed);
      head = rebased.head;
      sourceTree = rebased.tree;
    }
    const merged = await mergeTree(base.path, target.head, head);
    if (merged !== preview.tree) throw new Error(changed);
    // Prepare exactly the checked tree. Fast-forwarding to it cannot stage
    // unrelated base changes or leave a half-finished squash/merge in the index.
    const parents = ["-p", target.head, ...(mode === "merge" ? ["-p", head] : [])];
    const commit = rebaseAndVerify && mode === "merge" ? head :
      (await runGit(base.path, ["commit-tree", merged, ...parents, "-m", message])).stdout.trim();
    const latest = await this.deliveryCheckout(source);
    if (latest.dirty || latest.head !== head || latest.tree !== sourceTree || latest.commonDir !== from.commonDir) throw new Error(changed);
    await checkBase();
    beforeMerge();
    await runGit(base.path, ["merge", "--no-squash", "--ff-only", "--no-autostash", "--no-overwrite-ignore", commit]);
    if ((await this.deliveryCheckout(base)).head !== commit) throw new Error(changed);
    return { head, commit };
  }

  async deleteLandedBranch(project: ProjectRecord, wt: WorktreeRecord, head: string) {
    const ref = "refs/heads/" + wt.branch;
    const { stdout } = await runGit(project.repoPath, ["worktree", "list", "--porcelain", "-z"]);
    if (wt.isMainCheckout || !wt.branch.startsWith("flow/") || stdout.split("\0").includes("branch " + ref)) {
      throw new Error("该分支不是空闲的 Flow 临时分支，已保留。");
    }
    // Squash does not make the source an ancestor. Delete only the exact
    // source tip that was incorporated, never a new commit made meanwhile.
    await runGit(project.repoPath, ["update-ref", "--no-deref", "-d", ref, head]);
  }

  async assertRemovable(worktree: WorktreeRecord): Promise<void> {
    const { info } = await inspectTree(worktree);
    if (info.error) throw new Error(info.error);
    if (info.operation) throw new Error("此工作树仍有 Git 操作，请先完成或中止。");
    if (info.dirty) throw new Error("此工作区还有未提交的更改，请先处理更改再移除。");
    await verifyCheckoutPaths(worktree, "remove");
  }

  assertManagedPath(worktree: WorktreeRecord) {
    const path = relative(realpathSync.native(this.worktreesRootDir), realpathSync.native(worktree.path));
    if (worktree.isMainCheckout || !path || isAbsolute(path) || path === ".." || path.startsWith(".." + sep))
      throw new Error("仅可移除 Flow 管理的独立工作树。");
  }

  async removeIsolatedWorktree(
    project: ProjectRecord,
    worktree: WorktreeRecord,
    force = false
  ): Promise<void> {
    if (worktree.isMainCheckout) {
      throw new Error("Cannot delete the main repository checkout.");
    }
    const args = ["worktree", "remove"];
    if (force) args.push("--force");
    args.push(worktree.path);

    try {
      await runGit(project.repoPath, args);
    } catch (err) {
      if (force && existsSync(worktree.path)) {
        rmSync(worktree.path, { recursive: true, force: true });
        await runGit(project.repoPath, ["worktree", "prune"]);
      } else {
        throw err;
      }
    }
  }

  defaultProjectName(repoPath: string): string {
    return basename(resolve(repoPath)) || "workspace";
  }
}
