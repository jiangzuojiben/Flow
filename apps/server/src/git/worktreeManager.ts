import { runGit } from "./runGit.js";
import { copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { readOrSaveFile } from "./workspaceFiles.js";
import { inspectTree, operationAt } from "./integrationStatus.js";
import { verifyCheckoutPaths } from "./mergePreview.js";
import type {
  ChangedFileEntry,
  ProjectRecord,
  WorktreeDiffSnapshot,
  WorktreeRecord,
} from "@flow/shared";

function slugify(input: string): string {
  return (
    input
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "").replace(/^\.+$/, "") || "task"
  );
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

  async switchBranch(wt: WorktreeRecord, branch: string) {
    if (!wt.isMainCheckout) throw new Error("独立工作树使用各自的分支。请从项目主目录切换分支。");
    if (!branch || branch.startsWith("-") || !(await this.listBranches(wt.path, true)).includes(branch)) {
      throw new Error("找不到这个本地 Git 分支。");
    }
    const { stdout } = await runGit(wt.path, ["status", "--porcelain=v1"]);
    if (stdout.trim()) throw new Error("当前工作区还有未提交的更改。请先处理这些更改，或新建工作区。");
    await runGit(wt.path, ["switch", "--no-guess", "--no-overwrite-ignore", "--", branch]);
    return (await runGit(wt.path, ["rev-parse", "HEAD"])).stdout.trim();
  }

  async createIsolatedWorktree(params: {
    project: ProjectRecord;
    name: string;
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

    const slug = slugify(name).slice(0, 64);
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

  async assertRemovable(worktree: WorktreeRecord): Promise<void> {
    const { info } = await inspectTree(worktree);
    if (info.error) throw new Error(info.error);
    if (info.operation) throw new Error("此工作树仍有 Git 操作，请先完成或中止。");
    if (info.dirty) throw new Error("此工作区还有未提交的更改，请先处理更改再移除。");
    await verifyCheckoutPaths(worktree, "remove");
  }

  assertManagedPath(worktree: WorktreeRecord) {
    const path = relative(realpathSync(this.worktreesRootDir), realpathSync(worktree.path));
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
