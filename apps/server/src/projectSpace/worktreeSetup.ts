import { isDeepStrictEqual } from "node:util";
import type { ProjectRecord, WorktreeRecord } from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { runGit } from "../git/runGit.js";
import type { GitWorktreeManager } from "../git/worktreeManager.js";
import { runCommand } from "../workflow/runCommand.js";

// Only the local project record contains commands saved locally or explicitly
// approved on import. Never load executable settings from the new checkout.
async function runWorktreeSetup(store: FlowSqliteStore, worktree: WorktreeRecord, signal: AbortSignal) {
  const project = store.getProject(worktree.projectId);
  if (!project?.isGitRepo) throw new Error("找不到正式单所属的 Git 项目");
  const commands = project.worktreeSetup?.commands ?? [];
  for (const [index, raw] of commands.entries()) {
    signal.throwIfAborted();
    const command = raw.trim();
    if (!command) continue;
    const result = await runCommand(worktree.path, command, signal);
    signal.throwIfAborted();
    if (!result.ok) {
      const detail = (result.stderr || result.stdout).slice(-240);
      throw new Error(`工作区初始化第 ${index + 1} 条命令失败 (exit ${result.exitCode})${detail ? " · " + detail : ""}`);
    }
    // Stop if the project was removed or its commands changed while this step ran.
    if (!isDeepStrictEqual(store.getProject(project.id)?.worktreeSetup?.commands, commands))
      throw new Error("工作区初始化配置已变更，请重新认领");
  }
}

/** Only for a checkout allocated by this operation, never a reused ticket workspace. */
export async function discardTicketWorktree(manager: GitWorktreeManager, project: ProjectRecord, wt: WorktreeRecord) {
  if (wt.isMainCheckout || wt.projectId !== project.id) throw new Error("不能回滚此工作区");
  // Non-forced removal alone does not protect ignored files or new commits.
  const { stdout } = await runGit(wt.path, [
    "status", "--porcelain=v2", "--branch", "--ignored", "--untracked-files=normal", "--ignore-submodules=none",
  ]);
  const lines = stdout.trimEnd().split(/\r?\n/);
  if (!lines.includes(`# branch.oid ${wt.baseCommit}`) || !lines.includes(`# branch.head ${wt.branch}`) ||
      lines.some(line => !line.startsWith("# "))) throw new Error("工作区已有更改");
  await manager.removeIsolatedWorktree(project, wt);
  // Delete only if the ref still points at the original base.
  await runGit(project.repoPath, ["update-ref", "--no-deref", "-d", `refs/heads/${wt.branch}`, wt.baseCommit])
    .catch(() => console.warn("未清理新建工作区分支", wt.branch));
}

export async function createTicketWorktree(store: FlowSqliteStore, manager: GitWorktreeManager,
  params: Parameters<GitWorktreeManager["createIsolatedWorktree"]>[0], signal: AbortSignal) {
  signal.throwIfAborted();
  const wt = await manager.createIsolatedWorktree(params);
  if (wt.isMainCheckout || wt.projectId !== params.project.id || store.getWorktree(wt.id))
    throw new Error("正式单需要当前项目的隔离 Git 工作区");
  try {
    await runWorktreeSetup(store, wt, signal);
    signal.throwIfAborted();
    store.insertWorktree(wt);
    return wt;
  } catch (error) {
    try {
      await discardTicketWorktree(manager, params.project, wt);
    } catch {
      const message = error instanceof Error ? error.message : String(error);
      if (signal.aborted) console.warn("初始化已取消，保留工作区", wt.path, wt.branch);
      throw new Error(`${message}。未自动清理，请检查工作区 ${wt.path}（${wt.branch}）`, { cause: error });
    }
    throw error;
  }
}
