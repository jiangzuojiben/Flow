import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { changeStage, commitIndex, readIndex } from "./indexActions.js";

const tempRoots: string[] = [];
let server: FlowServerHandle | undefined;

function makeTempDir(prefix = "flow-main-preview-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    windowsHide: true,
    stdio: "pipe",
    encoding: "utf8",
  }).trim();
}

function gitRaw(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    windowsHide: true,
    stdio: "pipe",
    encoding: "utf8",
  });
}

function refExists(cwd: string, ref: string): boolean {
  try {
    execFileSync("git", ["show-ref", "--verify", "--quiet", ref], {
      cwd,
      windowsHide: true,
      stdio: "pipe",
    });
    return true;
  } catch {
    return false;
  }
}

function readText(filePath: string): string {
  return readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
}

function initSampleRepo(): string {
  const repoDir = makeTempDir("flow-preview-repo-");
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.name", "Flow Test");
  git(repoDir, "config", "user.email", "test@flow.local");
  git(repoDir, "config", "commit.gpgSign", "false");

  writeFileSync(join(repoDir, ".gitignore"), ".godot/\ncache/\n", "utf8");
  writeFileSync(join(repoDir, "base.txt"), "base-v1\n", "utf8");
  writeFileSync(join(repoDir, "staged.txt"), "staged-base\n", "utf8");
  writeFileSync(join(repoDir, "obsolete.txt"), "remove-me\n", "utf8");
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "-m", "initial commit");

  // Simulate heavy gitignored engine cache in main checkout (e.g. Godot .godot/)
  mkdirSync(join(repoDir, ".godot", "editor"), { recursive: true });
  writeFileSync(join(repoDir, ".godot", "editor", "cache.bin"), "godot-cache-v1", "utf8");
  return repoDir;
}

afterEach(async () => {
  await server?.close();
  server = undefined;
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

describe("Main Preview (Preview in Main)", () => {
  it("packs full isolated worktree state into a hidden snapshot without mutating source index/history, preserves gitignored cache, refreshes, and restores main cleanly", async () => {
    const repoDir = initSampleRepo();
    const dataDir = makeTempDir("flow-preview-data-");
    server = await createFlowServer({ port: 0, dataDir });
    const run = server.executeCommand;

    const { project, mainWorktree } = await run({ type: "project.import", repoPath: repoDir });
    const originalHead = git(repoDir, "rev-parse", "HEAD");
    const { worktree: featureWt } = await run({
      type: "worktree.create",
      projectId: project.id,
      name: "feature-preview",
    });

    // 1. Committed change in isolated worktree
    writeFileSync(join(featureWt.path, "committed.txt"), "from-commit\n", "utf8");
    git(featureWt.path, "add", "committed.txt");
    git(featureWt.path, "commit", "-m", "feature commit");

    // 2. Partially staged change (index != working tree)
    writeFileSync(join(featureWt.path, "staged.txt"), "v1-staged\n", "utf8");
    git(featureWt.path, "add", "staged.txt");
    writeFileSync(join(featureWt.path, "staged.txt"), "v2-working-tree\n", "utf8");

    // 3. Unstaged edit, unstaged delete, untracked non-ASCII file, and source gitignored file
    writeFileSync(join(featureWt.path, "base.txt"), "base-from-feature\n", "utf8");
    rmSync(join(featureWt.path, "obsolete.txt"));
    mkdirSync(join(featureWt.path, "scripts"), { recursive: true });
    writeFileSync(join(featureWt.path, "scripts", "角色.gd"), "extends Node2D\n", "utf8");
    mkdirSync(join(featureWt.path, ".godot"), { recursive: true });
    writeFileSync(join(featureWt.path, ".godot", "source-only.bin"), "ignored-in-source", "utf8");

    // Capture exact source worktree state before preview
    const srcHeadBefore = git(featureWt.path, "rev-parse", "HEAD");
    const srcLogBefore = git(featureWt.path, "log", "--format=%H");
    const srcStatusBefore = gitRaw(featureWt.path, "status", "--porcelain=v1", "-z", "-uall");
    const srcIndexStagedBefore = git(featureWt.path, "show", ":staged.txt");
    expect(srcIndexStagedBefore).toBe("v1-staged");

    // Start preview in main
    const startRes = await run({ type: "worktree.preview.start", worktreeId: featureWt.id });
    expect(startRes.status).toBe("started");
    if (startRes.status !== "started") throw new Error("expected started");

    const preview = startRes.preview;
    expect(preview).toMatchObject({
      projectId: project.id,
      mainWorktreeId: mainWorktree.id,
      sourceWorktreeId: featureWt.id,
      sourceBranch: featureWt.branch,
      originalBranch: "main",
      originalHead,
    });
    expect(preview.snapshotCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(preview.startedAt).toBeTruthy();

    // Projected into AppStateSnapshot.mainPreviews
    expect(server.store.getSnapshot().mainPreviews).toEqual([preview]);

    // Hidden ref exists under refs/flow/preview/<projectId> and is hidden from branches list
    const hiddenRef = `refs/flow/preview/${project.id}`;
    expect(refExists(repoDir, hiddenRef)).toBe(true);
    expect(git(repoDir, "rev-parse", hiddenRef)).toBe(preview.snapshotCommit);
    const { branches } = await run({ type: "worktree.branches", worktreeId: mainWorktree.id });
    expect(branches).toEqual(expect.arrayContaining(["main", featureWt.branch]));
    expect(branches.some((b) => b.includes(project.id) || b.startsWith("refs/flow/preview"))).toBe(false);

    // Main checkout is detached at snapshotCommit, clean, has all source changes, and keeps .godot cache
    expect(git(repoDir, "rev-parse", "HEAD")).toBe(preview.snapshotCommit);
    expect(() => git(repoDir, "symbolic-ref", "--quiet", "HEAD")).toThrow();
    expect(git(repoDir, "status", "--porcelain=v1")).toBe("");
    expect(readText(join(repoDir, "committed.txt"))).toBe("from-commit\n");
    expect(readText(join(repoDir, "staged.txt"))).toBe("v2-working-tree\n");
    expect(readText(join(repoDir, "base.txt"))).toBe("base-from-feature\n");
    expect(existsSync(join(repoDir, "obsolete.txt"))).toBe(false);
    expect(readText(join(repoDir, "scripts", "角色.gd"))).toBe("extends Node2D\n");
    expect(readText(join(repoDir, ".godot", "editor", "cache.bin"))).toBe("godot-cache-v1");
    expect(existsSync(join(repoDir, ".godot", "source-only.bin"))).toBe(false);

    // Source worktree index, status, and commit history are completely untouched
    expect(git(featureWt.path, "rev-parse", "HEAD")).toBe(srcHeadBefore);
    expect(git(featureWt.path, "log", "--format=%H")).toBe(srcLogBefore);
    expect(gitRaw(featureWt.path, "status", "--porcelain=v1", "-z", "-uall")).toBe(srcStatusBefore);
    expect(git(featureWt.path, "show", ":staged.txt")).toBe("v1-staged");

    // Switching branch directly on main while previewing is blocked
    await expect(
      run({ type: "worktree.switchBranch", worktreeId: mainWorktree.id, branch: "main" })
    ).rejects.toThrow(/试玩/);

    // Edit source worktree again and refresh preview
    writeFileSync(join(featureWt.path, "base.txt"), "base-v3-refreshed\n", "utf8");
    writeFileSync(join(featureWt.path, "added-later.txt"), "fresh-file\n", "utf8");

    const refreshRes = await run({ type: "worktree.preview.refresh", projectId: project.id });
    expect(refreshRes.status).toBe("refreshed");
    if (refreshRes.status !== "refreshed") throw new Error("expected refreshed");

    expect(refreshRes.preview.snapshotCommit).not.toBe(preview.snapshotCommit);
    expect(refreshRes.preview.startedAt).toBe(preview.startedAt);
    expect(refreshRes.preview.originalBranch).toBe("main");
    expect(refreshRes.preview.originalHead).toBe(originalHead);
    expect(git(repoDir, "rev-parse", hiddenRef)).toBe(refreshRes.preview.snapshotCommit);
    expect(git(repoDir, "rev-parse", "HEAD")).toBe(refreshRes.preview.snapshotCommit);
    expect(readText(join(repoDir, "base.txt"))).toBe("base-v3-refreshed\n");
    expect(readText(join(repoDir, "added-later.txt"))).toBe("fresh-file\n");
    expect(readText(join(repoDir, ".godot", "editor", "cache.bin"))).toBe("godot-cache-v1");

    // Stop preview: restores main branch, removes hidden ref, clears snapshot, keeps .godot cache
    const stopRes = await run({ type: "worktree.preview.stop", projectId: project.id });
    expect(stopRes).toEqual({
      status: "stopped",
      projectId: project.id,
      restoredBranch: "main",
      restoredHead: originalHead,
    });

    expect(git(repoDir, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(git(repoDir, "rev-parse", "HEAD")).toBe(originalHead);
    expect(git(repoDir, "status", "--porcelain=v1")).toBe("");
    expect(readText(join(repoDir, "base.txt"))).toBe("base-v1\n");
    expect(readText(join(repoDir, "obsolete.txt"))).toBe("remove-me\n");
    expect(existsSync(join(repoDir, "committed.txt"))).toBe(false);
    expect(existsSync(join(repoDir, "scripts", "角色.gd"))).toBe(false);
    expect(existsSync(join(repoDir, "added-later.txt"))).toBe(false);
    expect(readText(join(repoDir, ".godot", "editor", "cache.bin"))).toBe("godot-cache-v1");
    expect(refExists(repoDir, hiddenRef)).toBe(false);
    expect(server.store.getSnapshot().mainPreviews).toEqual([]);
  }, 45000);

  it("refuses to overwrite dirty main checkout by default, returns dirty file list, and discards preview edits only when force=true while preserving gitignored cache", async () => {
    const repoDir = initSampleRepo();
    const dataDir = makeTempDir("flow-preview-dirty-");
    server = await createFlowServer({ port: 0, dataDir });
    const run = server.executeCommand;

    const { project } = await run({ type: "project.import", repoPath: repoDir });
    const originalHead = git(repoDir, "rev-parse", "HEAD");
    const { worktree: featureWt } = await run({
      type: "worktree.create",
      projectId: project.id,
      name: "feature-dirty-guard",
    });
    writeFileSync(join(featureWt.path, "base.txt"), "feature-v1\n", "utf8");

    // 1. Fresh start refused when main checkout itself has uncommitted work (even if force=true)
    writeFileSync(join(repoDir, "base.txt"), "local-main-wip\n", "utf8");
    writeFileSync(join(repoDir, "local-wip.txt"), "do-not-lose\n", "utf8");
    const blockedStart = await run({
      type: "worktree.preview.start",
      worktreeId: featureWt.id,
      force: true,
    });
    expect(blockedStart.status).toBe("dirty");
    if (blockedStart.status !== "dirty") throw new Error("expected dirty");
    expect(blockedStart.dirtyFiles).toEqual(expect.arrayContaining(["base.txt", "local-wip.txt"]));
    expect(readFileSync(join(repoDir, "base.txt"), "utf8")).toBe("local-main-wip\n");
    expect(existsSync(join(repoDir, "local-wip.txt"))).toBe(true);
    expect(server.store.getSnapshot().mainPreviews).toEqual([]);

    // Clean main checkout and start preview
    git(repoDir, "checkout", "--", "base.txt");
    rmSync(join(repoDir, "local-wip.txt"));
    const started = await run({ type: "worktree.preview.start", worktreeId: featureWt.id });
    expect(started.status).toBe("started");

    // 2. Dirty edits made in main during preview block refresh by default
    writeFileSync(join(featureWt.path, "base.txt"), "feature-v2\n", "utf8");
    writeFileSync(join(repoDir, "base.txt"), "edited-in-main-during-preview\n", "utf8");
    writeFileSync(join(repoDir, "试玩临时.txt"), "untracked-during-preview\n", "utf8");

    const blockedRefresh = await run({ type: "worktree.preview.refresh", projectId: project.id });
    expect(blockedRefresh.status).toBe("dirty");
    if (blockedRefresh.status !== "dirty") throw new Error("expected dirty");
    expect(blockedRefresh.dirtyFiles).toEqual(expect.arrayContaining(["base.txt", "试玩临时.txt"]));
    expect(readFileSync(join(repoDir, "base.txt"), "utf8")).toBe("edited-in-main-during-preview\n");
    expect(existsSync(join(repoDir, "试玩临时.txt"))).toBe(true);

    // Force refresh discards dirty edits & untracked non-ignored files, preserves .godot cache
    const forcedRefresh = await run({
      type: "worktree.preview.refresh",
      projectId: project.id,
      force: true,
    });
    expect(forcedRefresh.status).toBe("refreshed");
    expect(readText(join(repoDir, "base.txt"))).toBe("feature-v2\n");
    expect(existsSync(join(repoDir, "试玩临时.txt"))).toBe(false);
    expect(readText(join(repoDir, ".godot", "editor", "cache.bin"))).toBe("godot-cache-v1");

    // 3. Dirty edits made in main during preview block stop by default
    writeFileSync(join(repoDir, "staged.txt"), "dirty-before-stop\n", "utf8");
    mkdirSync(join(repoDir, "temp-dir"), { recursive: true });
    writeFileSync(join(repoDir, "temp-dir", "notes.txt"), "temp\n", "utf8");

    const blockedStop = await run({ type: "worktree.preview.stop", projectId: project.id });
    expect(blockedStop.status).toBe("dirty");
    if (blockedStop.status !== "dirty") throw new Error("expected dirty");
    expect(blockedStop.dirtyFiles).toEqual(expect.arrayContaining(["staged.txt", "temp-dir/notes.txt"]));
    expect(server.store.getSnapshot().mainPreviews).toHaveLength(1);
    expect(readFileSync(join(repoDir, "staged.txt"), "utf8")).toBe("dirty-before-stop\n");

    // Force stop discards dirty edits, restores original branch, deletes ref, preserves .godot cache
    const forcedStop = await run({
      type: "worktree.preview.stop",
      projectId: project.id,
      force: true,
    });
    expect(forcedStop).toEqual({
      status: "stopped",
      projectId: project.id,
      restoredBranch: "main",
      restoredHead: originalHead,
    });
    expect(git(repoDir, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(readText(join(repoDir, "staged.txt"))).toBe("staged-base\n");
    expect(existsSync(join(repoDir, "temp-dir"))).toBe(false);
    expect(readText(join(repoDir, ".godot", "editor", "cache.bin"))).toBe("godot-cache-v1");
    expect(refExists(repoDir, `refs/flow/preview/${project.id}`)).toBe(false);
    expect(server.store.getSnapshot().mainPreviews).toEqual([]);
  }, 45000);

  it("restores detached originalHead when main started detached, persists across restarts, preserves originalBranch when switching previews, and cascades on project.remove", async () => {
    const repoDir = initSampleRepo();
    const dataDir = makeTempDir("flow-preview-persist-");

    // Detach HEAD on main before preview
    const detachedHead = git(repoDir, "rev-parse", "HEAD");
    git(repoDir, "checkout", "--detach", detachedHead);

    server = await createFlowServer({ port: 0, dataDir });
    const { project } = await server.executeCommand({ type: "project.import", repoPath: repoDir });
    const { worktree: wtA } = await server.executeCommand({
      type: "worktree.create",
      projectId: project.id,
      name: "wt-a",
      baseRef: detachedHead,
    });
    const { worktree: wtB } = await server.executeCommand({
      type: "worktree.create",
      projectId: project.id,
      name: "wt-b",
      baseRef: detachedHead,
    });

    writeFileSync(join(wtA.path, "from-a.txt"), "A\n", "utf8");
    writeFileSync(join(wtB.path, "from-b.txt"), "B\n", "utf8");

    const startA = await server.executeCommand({ type: "worktree.preview.start", worktreeId: wtA.id });
    expect(startA.status).toBe("started");
    if (startA.status !== "started") throw new Error("expected started");
    expect(startA.preview.originalBranch).toBeUndefined();
    expect(startA.preview.originalHead).toBe(detachedHead);

    // Simulate server restart
    await server.close();
    server = await createFlowServer({ port: 0, dataDir });

    const persisted = server.store.getSnapshot().mainPreviews ?? [];
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toEqual(startA.preview);

    // Switch preview directly to wtB: originalHead stays detachedHead (not wtA snapshot!)
    const startB = await server.executeCommand({ type: "worktree.preview.start", worktreeId: wtB.id });
    expect(startB.status).toBe("started");
    if (startB.status !== "started") throw new Error("expected started");
    expect(startB.preview.sourceWorktreeId).toBe(wtB.id);
    expect(startB.preview.originalBranch).toBeUndefined();
    expect(startB.preview.originalHead).toBe(detachedHead);
    expect(existsSync(join(repoDir, "from-a.txt"))).toBe(false);
    expect(readText(join(repoDir, "from-b.txt"))).toBe("B\n");

    // Removing source worktree while previewing still lets stop restore originalHead
    await server.executeCommand({ type: "worktree.remove", worktreeId: wtB.id, force: true });
    await expect(
      server.executeCommand({ type: "worktree.preview.refresh", projectId: project.id })
    ).rejects.toThrow(/源工作树已不存在/);

    const stopDetached = await server.executeCommand({ type: "worktree.preview.stop", projectId: project.id });
    expect(stopDetached).toEqual({
      status: "stopped",
      projectId: project.id,
      restoredBranch: undefined,
      restoredHead: detachedHead,
    });
    expect(git(repoDir, "rev-parse", "HEAD")).toBe(detachedHead);
    expect(existsSync(join(repoDir, "from-b.txt"))).toBe(false);
    expect(refExists(repoDir, `refs/flow/preview/${project.id}`)).toBe(false);

    // Start preview again and verify project.remove cascades deletion in main_previews
    const restartA = await server.executeCommand({ type: "worktree.preview.start", worktreeId: wtA.id });
    expect(restartA.status).toBe("started");
    expect(server.store.getSnapshot().mainPreviews).toHaveLength(1);

    await server.executeCommand({ type: "project.remove", projectId: project.id });
    expect(server.store.getSnapshot().mainPreviews).toEqual([]);
    const row = server.store.db.prepare("SELECT COUNT(*) AS cnt FROM main_previews").get() as { cnt: number };
    expect(Number(row.cnt)).toBe(0);
  }, 30000);

  it("rejects invalid preview targets and inactive refresh/stop calls", async () => {
    const repoDir = initSampleRepo();
    const plainDir = makeTempDir("flow-preview-plain-");
    const dataDir = makeTempDir("flow-preview-invalid-");
    server = await createFlowServer({ port: 0, dataDir });
    const run = server.executeCommand;

    const { project, mainWorktree } = await run({ type: "project.import", repoPath: repoDir });
    const { mainWorktree: plainMain } = await run({ type: "project.import", repoPath: plainDir });

    await expect(run({ type: "worktree.preview.start", worktreeId: mainWorktree.id })).rejects.toThrow(/主工程自身/);
    await expect(run({ type: "worktree.preview.start", worktreeId: plainMain.id })).rejects.toThrow(/不是 Git 仓库/);
    await expect(run({ type: "worktree.preview.refresh", projectId: project.id })).rejects.toThrow(/未处于/);
    await expect(run({ type: "worktree.preview.stop", projectId: project.id })).rejects.toThrow(/未处于/);
  }, 20000);

  it("blocks stage, commit, switchBranch, and branch merge into main while previewing, keeps isolated worktrees operable, and lifts guards after stop", async () => {
    const repoDir = initSampleRepo();
    const dataDir = makeTempDir("flow-preview-guards-");
    git(repoDir, "branch", "other-branch");

    server = await createFlowServer({ port: 0, dataDir });
    const run = server.executeCommand;

    const { project, mainWorktree } = await run({ type: "project.import", repoPath: repoDir });
    const originalHead = git(repoDir, "rev-parse", "HEAD");

    const { worktree: featureWt } = await run({
      type: "worktree.create",
      projectId: project.id,
      name: "feature-guarded",
    });
    writeFileSync(join(featureWt.path, "base.txt"), "feature-change\n", "utf8");
    writeFileSync(join(featureWt.path, "feature-new.txt"), "to-commit-in-worktree\n", "utf8");

    const { worktree: mergeWt } = await run({
      type: "worktree.create",
      projectId: project.id,
      name: "merge-candidate",
    });
    writeFileSync(join(mergeWt.path, "from-merge.txt"), "merged-content\n", "utf8");
    git(mergeWt.path, "add", "from-merge.txt");
    git(mergeWt.path, "commit", "-m", "commit ready to merge");

    const startRes = await run({ type: "worktree.preview.start", worktreeId: featureWt.id });
    expect(startRes.status).toBe("started");
    if (startRes.status !== "started") throw new Error("expected started");
    const activePreview = startRes.preview;
    const previewHead = git(repoDir, "rev-parse", "HEAD");

    // Introduce a local file in main during preview so stage/commit attempts have a target file
    writeFileSync(join(repoDir, "main-preview-edit.txt"), "should-not-stage\n", "utf8");

    // 1. Server-level guardrails on main checkout return clear Chinese guidance
    const expectedGuard = /临时试玩模式.*结束试玩.*还原原分支 main/;
    await expect(run({ type: "worktree.index", worktreeId: mainWorktree.id })).rejects.toThrow(expectedGuard);
    await expect(
      run({
        type: "worktree.stage",
        worktreeId: mainWorktree.id,
        revision: "any-rev",
        path: "main-preview-edit.txt",
        staged: true,
      })
    ).rejects.toThrow(expectedGuard);
    await expect(
      run({
        type: "worktree.commit",
        worktreeId: mainWorktree.id,
        revision: "any-rev",
        message: "accidental commit on preview",
      })
    ).rejects.toThrow(expectedGuard);
    await expect(
      run({ type: "worktree.switchBranch", worktreeId: mainWorktree.id, branch: "other-branch" })
    ).rejects.toThrow(expectedGuard);
    await expect(
      run({ type: "worktree.switchBranch", worktreeId: mainWorktree.id, branch: "main" })
    ).rejects.toThrow(expectedGuard);
    await expect(
      server.worktrees.mergeIntoMain({
        mainWorktree,
        sourceBranch: mergeWt.branch,
        activePreview,
      })
    ).rejects.toThrow(expectedGuard);

    // 2. Git-layer defense-in-depth (even without passing activePreview, hidden ref blocks mutations)
    const fallbackGuard = /临时试玩模式.*结束试玩.*还原/;
    await expect(readIndex(mainWorktree)).rejects.toThrow(fallbackGuard);
    await expect(
      changeStage(mainWorktree, {
        type: "worktree.stage",
        worktreeId: mainWorktree.id,
        revision: "any-rev",
        path: "main-preview-edit.txt",
        staged: true,
      })
    ).rejects.toThrow(fallbackGuard);
    await expect(
      commitIndex(mainWorktree, {
        type: "worktree.commit",
        worktreeId: mainWorktree.id,
        revision: "any-rev",
        message: "direct commit blocked",
      })
    ).rejects.toThrow(fallbackGuard);
    await expect(server.worktrees.switchBranch(mainWorktree, "other-branch")).rejects.toThrow(fallbackGuard);
    await expect(
      server.worktrees.mergeIntoMain({ mainWorktree, sourceBranch: mergeWt.branch })
    ).rejects.toThrow(fallbackGuard);

    // Main checkout HEAD and index remain unpolluted
    expect(git(repoDir, "rev-parse", "HEAD")).toBe(previewHead);
    expect(git(repoDir, "diff", "--cached", "--name-only")).toBe("");
    expect(existsSync(join(repoDir, "from-merge.txt"))).toBe(false);

    // 3. Re-importing project during preview does not corrupt mainWorktree branch/baseCommit
    const reimported = await run({ type: "project.import", repoPath: repoDir });
    expect(reimported.project.defaultBranch).toBe("main");
    expect(reimported.mainWorktree.branch).toBe("main");
    expect(reimported.mainWorktree.baseCommit).toBe(originalHead);

    // 4. Isolated worktrees remain fully operable for stage/commit during main preview
    const isoIndex = await run({ type: "worktree.index", worktreeId: featureWt.id });
    await run({
      type: "worktree.stage",
      worktreeId: featureWt.id,
      revision: isoIndex.revision,
      path: "feature-new.txt",
      staged: true,
    });
    const isoStaged = await run({ type: "worktree.index", worktreeId: featureWt.id });
    const isoCommit = await run({
      type: "worktree.commit",
      worktreeId: featureWt.id,
      revision: isoStaged.revision,
      message: "commit in isolated worktree while main previewing",
    });
    expect(isoCommit.branch).toBe(featureWt.branch);

    // 5. Stop preview (discarding preview-only edit) and verify all normal main operations resume
    const stopRes = await run({ type: "worktree.preview.stop", projectId: project.id, force: true });
    expect(stopRes).toEqual({
      status: "stopped",
      projectId: project.id,
      restoredBranch: "main",
      restoredHead: originalHead,
    });

    const mergeRes = await server.worktrees.mergeIntoMain({
      mainWorktree,
      sourceBranch: mergeWt.branch,
      noFf: true,
      message: "merge feature after preview stop",
    });
    expect(mergeRes.targetBranch).toBe("main");
    expect(readText(join(repoDir, "from-merge.txt"))).toBe("merged-content\n");

    writeFileSync(join(repoDir, "after-stop.txt"), "committed-on-main\n", "utf8");
    const mainIdx1 = await run({ type: "worktree.index", worktreeId: mainWorktree.id });
    await run({
      type: "worktree.stage",
      worktreeId: mainWorktree.id,
      revision: mainIdx1.revision,
      path: "after-stop.txt",
      staged: true,
    });
    const mainIdx2 = await run({ type: "worktree.index", worktreeId: mainWorktree.id });
    const mainCommit = await run({
      type: "worktree.commit",
      worktreeId: mainWorktree.id,
      revision: mainIdx2.revision,
      message: "commit on main after stop",
    });
    expect(mainCommit.branch).toBe("main");

    const switched = await run({
      type: "worktree.switchBranch",
      worktreeId: mainWorktree.id,
      branch: "other-branch",
    });
    expect(switched.worktree.branch).toBe("other-branch");
    expect(git(repoDir, "symbolic-ref", "--short", "HEAD")).toBe("other-branch");
  }, 60000);

  it("restores originalBranch and cleans up hidden ref after source worktree deletion and server restart", async () => {
    const repoDir = initSampleRepo();
    const dataDir = makeTempDir("flow-preview-recovery-");
    git(repoDir, "branch", "release");

    server = await createFlowServer({ port: 0, dataDir });
    const { project, mainWorktree } = await server.executeCommand({
      type: "project.import",
      repoPath: repoDir,
    });
    const originalHead = git(repoDir, "rev-parse", "HEAD");
    const hiddenRef = `refs/flow/preview/${project.id}`;

    const { worktree: featureWt } = await server.executeCommand({
      type: "worktree.create",
      projectId: project.id,
      name: "ephemeral-source",
    });
    writeFileSync(join(featureWt.path, "base.txt"), "from-ephemeral-source\n", "utf8");
    writeFileSync(join(featureWt.path, "ephemeral-untracked.txt"), "untracked-in-source\n", "utf8");

    const startRes = await server.executeCommand({
      type: "worktree.preview.start",
      worktreeId: featureWt.id,
    });
    expect(startRes.status).toBe("started");
    if (startRes.status !== "started") throw new Error("expected started");
    expect(startRes.preview.originalBranch).toBe("main");
    expect(refExists(repoDir, hiddenRef)).toBe(true);
    expect(readText(join(repoDir, "ephemeral-untracked.txt"))).toBe("untracked-in-source\n");

    // Remove the source worktree AND delete its branch while preview is active
    await server.executeCommand({ type: "worktree.remove", worktreeId: featureWt.id, force: true });
    git(repoDir, "branch", "-D", featureWt.branch);
    expect(existsSync(featureWt.path)).toBe(false);
    expect(refExists(repoDir, hiddenRef)).toBe(true);

    // Simulate full server restart
    await server.close();
    server = await createFlowServer({ port: 0, dataDir });
    const run = server.executeCommand;

    // Persisted preview survives restart and continues enforcing guardrails
    const persisted = server.store.getSnapshot().mainPreviews ?? [];
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      projectId: project.id,
      mainWorktreeId: mainWorktree.id,
      sourceWorktreeId: featureWt.id,
      originalBranch: "main",
      originalHead,
    });
    await expect(
      run({ type: "worktree.switchBranch", worktreeId: mainWorktree.id, branch: "release" })
    ).rejects.toThrow(/临时试玩模式.*结束试玩.*还原原分支 main/);
    await expect(
      run({
        type: "worktree.commit",
        worktreeId: mainWorktree.id,
        revision: "stale",
        message: "blocked after restart",
      })
    ).rejects.toThrow(/临时试玩模式.*结束试玩.*还原原分支 main/);
    await expect(
      server.worktrees.mergeIntoMain({
        mainWorktree,
        sourceBranch: "release",
        activePreview: persisted[0],
      })
    ).rejects.toThrow(/临时试玩模式.*结束试玩.*还原原分支 main/);

    // Refreshing fails clearly because source worktree no longer exists
    await expect(
      run({ type: "worktree.preview.refresh", projectId: project.id })
    ).rejects.toThrow(/源工作树已不存在/);

    // Dirty edit after restart blocks silent stop; force=true restores originalBranch & deletes hidden ref
    writeFileSync(join(repoDir, "post-restart-dirty.txt"), "dirty-after-restart\n", "utf8");
    const dirtyStop = await run({ type: "worktree.preview.stop", projectId: project.id });
    expect(dirtyStop.status).toBe("dirty");
    if (dirtyStop.status !== "dirty") throw new Error("expected dirty");
    expect(dirtyStop.dirtyFiles).toContain("post-restart-dirty.txt");
    expect(refExists(repoDir, hiddenRef)).toBe(true);

    const stopRes = await run({
      type: "worktree.preview.stop",
      projectId: project.id,
      force: true,
    });
    expect(stopRes).toEqual({
      status: "stopped",
      projectId: project.id,
      restoredBranch: "main",
      restoredHead: originalHead,
    });

    expect(git(repoDir, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(git(repoDir, "rev-parse", "HEAD")).toBe(originalHead);
    expect(git(repoDir, "status", "--porcelain=v1")).toBe("");
    expect(readText(join(repoDir, "base.txt"))).toBe("base-v1\n");
    expect(existsSync(join(repoDir, "ephemeral-untracked.txt"))).toBe(false);
    expect(existsSync(join(repoDir, "post-restart-dirty.txt"))).toBe(false);
    expect(readText(join(repoDir, ".godot", "editor", "cache.bin"))).toBe("godot-cache-v1");
    expect(refExists(repoDir, hiddenRef)).toBe(false);
    expect(server.store.getSnapshot().mainPreviews).toEqual([]);
  }, 45000);
});
