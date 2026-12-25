import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type {
  ChangedFileEntry,
  ProjectRecord,
  WorktreeDiffSnapshot,
  WorktreeRecord,
} from "@flow/shared";

const execFileAsync = promisify(execFile);

async function runGit(
  cwd: string,
  args: string[],
  extraEnv?: NodeJS.ProcessEnv
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extraEnv },
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return { stdout, stderr };
}

function slugify(input: string): string {
  return (
    input
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "task"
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

  async listBranches(repoPath: string): Promise<string[]> {
    try {
      const { stdout } = await runGit(repoPath, [
        "for-each-ref",
        "--format=%(refname:short)",
        "refs/heads",
        "refs/remotes/origin",
      ]);
      return stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !s.endsWith("/HEAD"));
    } catch {
      return [];
    }
  }

  async createIsolatedWorktree(params: {
    project: ProjectRecord;
    name: string;
    baseRef?: string;
    parentWorktreeId?: string;
    comment?: string;
  }): Promise<WorktreeRecord> {
    const { project, name, parentWorktreeId, comment } = params;
    if (!project.isGitRepo) {
      throw new Error(`Project "${project.name}" is a plain folder, not a Git repository.`);
    }

    const slug = slugify(name);
    const shortId = randomUUID().slice(0, 6);
    const branchName = `flow/${slug}-${shortId}`;
    const projectDir = join(this.worktreesRootDir, slugify(project.name));
    mkdirSync(projectDir, { recursive: true });
    const targetPath = resolve(join(projectDir, `${slug}-${shortId}`));
    const baseRef = params.baseRef?.trim() || project.defaultBranch || "HEAD";

    // Ensure repo has at least one commit before creating worktree
    try {
      await runGit(project.repoPath, ["rev-parse", "--verify", "HEAD"]);
    } catch {
      throw new Error(
        `Git repository "${project.name}" has no commits yet. Make an initial commit before creating child worktrees.`
      );
    }

    await runGit(project.repoPath, ["worktree", "add", "-b", branchName, targetPath, baseRef]);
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

  async getDiffSnapshot(worktree: WorktreeRecord): Promise<WorktreeDiffSnapshot> {
    const now = new Date().toISOString();
    if (!existsSync(worktree.path)) {
      return {
        worktreeId: worktree.id,
        branch: worktree.branch,
        baseCommit: worktree.baseCommit,
        headCommit: "MISSING",
        isClean: true,
        changedFiles: [],
        unifiedDiff: "",
        capturedAt: now,
      };
    }

    try {
      let headCommit = worktree.baseCommit;
      try {
        const h = await runGit(worktree.path, ["rev-parse", "HEAD"]);
        headCommit = h.stdout.trim();
      } catch {
        // Plain folder or unborn HEAD
        return {
          worktreeId: worktree.id,
          branch: worktree.branch,
          baseCommit: worktree.baseCommit,
          headCommit: "UNBORN",
          isClean: true,
          changedFiles: [],
          unifiedDiff: "",
          capturedAt: now,
        };
      }

      const compareBase =
        worktree.baseCommit && worktree.baseCommit !== "UNBORN" && !worktree.isMainCheckout
          ? worktree.baseCommit
          : "HEAD";

      const statusOut = await runGit(worktree.path, ["status", "--porcelain=v1", "-uall"]);
      const numstatOut = await runGit(worktree.path, ["diff", "--numstat", compareBase]);
      const diffOut = await runGit(worktree.path, ["diff", compareBase]);

      const statsByPath = new Map<string, { add: number; del: number }>();
      for (const line of numstatOut.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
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
      for (const rawLine of statusOut.stdout.split(/\r?\n/)) {
        if (rawLine.length < 4) continue;
        const xy = rawLine.slice(0, 2);
        const filePath = rawLine.slice(3).trim().replace(/^"(.*)"$/, "$1");
        if (xy === "??") {
          let lineCount = 0;
          const absFile = join(worktree.path, filePath);
          try {
            const st = statSync(absFile);
            if (st.isFile() && st.size < 128 * 1024) {
              const content = readFileSync(absFile, "utf8");
              const lines = content.split(/\r?\n/);
              lineCount = lines.length;
              const plusLines = lines.map((l) => `+${l}`).join("\n");
              untrackedDiffSections.push(
                `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${lines.length} @@\n${plusLines}`
              );
            }
          } catch {
            // Binary or inaccessible untracked file
          }
          changedFilesMap.set(filePath, {
            path: filePath,
            status: "?",
            additions: lineCount,
            deletions: 0,
          });
        } else {
          const code = xy.replace(" ", "")[0] ?? "M";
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
      const combinedDiff = [diffOut.stdout.trimEnd(), ...untrackedDiffSections]
        .filter((part) => part.length > 0)
        .join("\n\n");

      return {
        worktreeId: worktree.id,
        branch: worktree.branch,
        baseCommit: worktree.baseCommit,
        headCommit,
        isClean: changedFiles.length === 0 && headCommit === worktree.baseCommit,
        changedFiles,
        unifiedDiff: combinedDiff,
        capturedAt: now,
      };
    } catch {
      return {
        worktreeId: worktree.id,
        branch: worktree.branch,
        baseCommit: worktree.baseCommit,
        headCommit: worktree.baseCommit,
        isClean: true,
        changedFiles: [],
        unifiedDiff: "",
        capturedAt: now,
      };
    }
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
