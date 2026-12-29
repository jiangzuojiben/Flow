import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitComparison, GitHistoryDiff } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { readHistory } from "./history.js";

let root: string;
let runtime: FlowServerHandle | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  await runtime?.close();
  runtime = undefined;
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 6 });
});

function gitAt(cwd: string) {
  return (...args: string[]) => execFileSync("git", args, {
    cwd, windowsHide: true, stdio: "pipe", encoding: "utf8",
  }).trim();
}

async function prepare() {
  root = mkdtempSync(join(tmpdir(), "flow-history-"));
  const dir = join(root, "repository");
  mkdirSync(dir);
  const git = gitAt(dir);
  git("init", "-b", "main");
  git("config", "user.name", "Flow 测试");
  git("config", "user.email", "history@flow.local");
  git("config", "commit.gpgSign", "false");
  git("config", "core.autocrlf", "false");
  const server = runtime = await createFlowServer({ port: 0, dataDir: join(root, "runtime") });
  const run = server.executeCommand;
  const { project, mainWorktree } = await run({ type: "project.import", repoPath: dir });
  const worktreeId = mainWorktree.id;
  const history = () => run({ type: "worktree.history", worktreeId });
  const diff = (scope: GitComparison) => run({ type: "worktree.historyDiff", worktreeId, scope });
  const patch = (scope: GitComparison, range: GitHistoryDiff, path: string) => run({
    type: "worktree.historyPatch", worktreeId, scope, path, baseCommit: range.baseCommit, headCommit: range.headCommit,
  });
  const commit = (title: string) => {
    git("add", "-A");
    git("commit", "--allow-empty", "-m", title);
    return git("rev-parse", "HEAD");
  };
  return { dir, git, server, run, mainWorktree, project, worktreeId, history, diff, patch, commit };
}

describe("read-only Git history", () => {
  it("anchors PR review to the displayed head and local or origin target, rechecking on every file", async () => {
    const { dir, git, diff, patch, commit } = await prepare();
    const target = commit("base");
    git("switch", "-c", "dev");
    writeFileSync(join(dir, "feature"), "expected change");
    const head = commit("feature");
    const scope = { kind: "branch", baseRef: "refs/heads/main", expected: { head, target } } as const;
    const range = await diff(scope);
    expect(range).toMatchObject({ headCommit: head, baseCommit: target });
    git("branch", "-f", "main", head);
    await expect(patch(scope, range, "feature")).rejects.toThrow(/目标分支版本/);
    git("update-ref", "refs/remotes/origin/main", target);
    expect((await patch(scope, range, "feature")).patch).toContain("+expected change");
    commit("new source");
    await expect(patch(scope, range, "feature")).rejects.toThrow(/本地提交/);
    await expect(diff({ ...scope, expected: { head, target: "HEAD" } })).rejects.toThrow(/已变化/);
  }, 30000);

  it("compares committed trees from the merge base, keeping partial stages, untracked files and the index intact", async () => {
    const { dir, git, history, diff, patch, commit, server, mainWorktree } = await prepare();
    const path = "示例 [1].md";
    writeFileSync(join(dir, path), "original\n");
    writeFileSync(join(dir, "removed.txt"), "deleted\n");
    const rootSha = commit("首次提交");
    git("switch", "-c", "feature");
    writeFileSync(join(dir, path), "feature\n");
    writeFileSync(join(dir, "示例 1.md"), "unrelated\n");
    writeFileSync(join(dir, "binary"), Buffer.from([0, 1, 2]));
    git("rm", "removed.txt");
    const feature = commit("分支改动");
    git("switch", "main");
    writeFileSync(join(dir, "upstream"), "only on main\n");
    commit("另一条分支的提交");
    git("update-ref", "refs/remotes/origin/main", "main");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git("switch", "feature");
    writeFileSync(join(dir, path), "staged\n");
    git("--literal-pathspecs", "add", "--", path);
    writeFileSync(join(dir, path), "working copy\n");
    writeFileSync(join(dir, "untracked"), "local\n");
    const index = () => readFileSync(join(dir, ".git", "index"));
    const before = index();
    const events = server.store.getSnapshot().recentEvents;
    const page = await history();
    expect(page).toMatchObject({ branch: "feature", headCommit: feature, hasMore: false });
    expect(page.branches.map(b => b.ref)).toEqual(["refs/heads/feature", "refs/heads/main", "refs/remotes/origin/main"]);
    expect(page.commits).toEqual([
      expect.objectContaining({ sha: feature, parents: [rootSha], author: "Flow 测试", subject: "分支改动" }),
      expect.objectContaining({ sha: rootSha, parents: [], subject: "首次提交" }),
    ]);
    const scope = { kind: "branch", baseRef: "refs/heads/main" } as const;
    vi.stubEnv("GIT_EXTERNAL_DIFF", "flow-history-should-never-run");
    git("config", "diff.test.textconv", "flow-history-should-never-run");
    writeFileSync(join(dir, ".git", "info", "attributes"), "*.md diff=test\n");
    const branch = await diff(scope);
    expect(branch).toMatchObject({ baseCommit: rootSha, headCommit: feature });
    expect(branch.changedFiles).toEqual([
      { path: "binary", status: "A", binary: true, additions: 0, deletions: 0 },
      { path: "removed.txt", status: "D", binary: false, additions: 0, deletions: 1 },
      { path: "示例 1.md", status: "A", binary: false, additions: 1, deletions: 0 },
      { path, status: "M", binary: false, additions: 1, deletions: 1 },
    ]);
    expect(await diff({ kind: "branch", baseRef: "refs/remotes/origin/main" })).toEqual(branch);
    const text = (await patch(scope, branch, path)).patch;
    expect(text).toContain("-original\n+feature");
    expect(text).not.toMatch(/staged|working copy|unrelated/);
    expect((await patch(scope, branch, "removed.txt")).patch).toContain("-deleted");
    const initial = { kind: "commit", sha: rootSha.slice(0, 8) } as const;
    const first = await diff(initial);
    expect(first).toMatchObject({ baseCommit: null, headCommit: rootSha });
    expect((await patch(initial, first, path)).patch).toContain("+original");
    const live = await server.worktrees.getDiffSnapshot(mainWorktree, "uncommitted");
    expect(live.unifiedDiff).toContain("+working copy");
    expect(live.unifiedDiff).toContain("+local");
    expect(live.unifiedDiff).not.toContain("+unrelated");
    expect(index()).toEqual(before);
    expect(git("show", ":" + path)).toBe("staged");
    expect(git("rev-parse", "HEAD")).toBe(feature);
    expect(server.store.getSnapshot().recentEvents).toEqual(events);
  });

  it("shows all graph parents but compares merges against their first parent and handles empty commits", async () => {
    const { dir, git, history, diff, patch, commit } = await prepare();
    expect(await history()).toMatchObject({ headCommit: null, commits: [], branch: "main", hasMore: false });
    const rootSha = commit("空提交");
    expect((await diff({ kind: "commit", sha: rootSha })).changedFiles).toEqual([]);
    git("switch", "-c", "topic");
    writeFileSync(join(dir, "topic"), "from topic\n");
    const topic = commit("topic");
    git("switch", "main");
    writeFileSync(join(dir, "main"), "from main\n");
    const main = commit("main");
    git("merge", "--no-ff", "topic", "-m", "merge");
    const sha = git("rev-parse", "HEAD");
    const scope = { kind: "commit", sha } as const;
    expect((await history()).commits[0]).toMatchObject({ sha, parents: [main, topic], subject: "merge" });
    const merged = await diff(scope);
    expect(merged.baseCommit).toBe(main);
    expect(merged.changedFiles.map(f => f.path)).toEqual(["topic"]);
    expect((await patch(scope, merged, "topic")).patch).toContain("+from topic");
    git("switch", "--detach", topic);
    expect(await history()).toMatchObject({ branch: null, headCommit: topic });
    expect((await diff(scope)).headCommit).toBe(sha);
  });

  it("preserves the legacy worktree delta and isolates desktop changes from earlier commits", async () => {
    const { server, project, run, commit } = await prepare();
    const start = commit("start");
    const { worktree: wt } = await run({ type: "worktree.create", projectId: project.id, name: "topic" });
    const git = gitAt(wt.path);
    writeFileSync(join(wt.path, "committed"), "done\n");
    git("add", ".");
    git("commit", "-m", "topic");
    writeFileSync(join(wt.path, "pending"), "later\n");
    const route = "http://127.0.0.1:" + server.port + "/api/worktrees/" + wt.id + "/diff";
    const live = await (await fetch(route + "?scope=uncommitted")).json();
    expect(live).toMatchObject({ ok: true, diff: {
      baseCommit: git("rev-parse", "HEAD"), changedFiles: [{ path: "pending" }],
    } });
    const legacy = await (await fetch(route)).json();
    expect(legacy).toMatchObject({ ok: true, diff: {
      baseCommit: start, changedFiles: [{ path: "committed" }, { path: "pending" }],
    } });
    const diff = await run({ type: "worktree.historyDiff", worktreeId: wt.id, scope: { kind: "branch", baseRef: null } });
    expect(diff).toMatchObject({ baseCommit: start, changedFiles: [{ path: "committed" }] });
  });

  it("only shows the selected file when its path became a folder, and reports missing shallow parents", async () => {
    const { dir, git, diff, patch, commit } = await prepare();
    writeFileSync(join(dir, "entry"), "old\n");
    commit("file");
    git("rm", "entry");
    mkdirSync(join(dir, "entry"));
    writeFileSync(join(dir, "entry", "child"), "new\n");
    const scope = { kind: "commit", sha: commit("folder") } as const;
    const range = await diff(scope);
    const { patch: removed } = await patch(scope, range, "entry");
    expect(removed).toContain("-old");
    expect(removed).not.toContain("child");
    expect((await patch(scope, range, "entry/child")).patch).toContain("+new");
    await expect(patch(scope, range, "missing")).rejects.toThrow(/变更文件/);
    writeFileSync(join(dir, ".git", "shallow"), scope.sha + "\n");
    await expect(diff(scope)).rejects.toThrow(/缺少父提交/);
  });

  it("rejects invalid or stale scopes, hidden checkpoints, foreign roots and plain folders", async () => {
    const { dir, git, run, worktreeId, history, diff, patch, commit, mainWorktree } = await prepare();
    const sha = commit("start");
    git("branch", "before");
    writeFileSync(join(dir, "file"), "changed\n");
    commit("next");
    const scope = { kind: "branch", baseRef: "refs/heads/before" } as const;
    const range = await diff(scope);
    for (const path of ["../file", "..\\file", join(dir, "file"), ".git/index", "file\0"]) {
      await expect(patch(scope, range, path)).rejects.toThrow(/文件/);
    }
    await expect(patch(scope, { ...range, headCommit: sha }, "file")).rejects.toThrow(/变化/);
    git("branch", "-f", "before", "HEAD");
    await expect(patch(scope, range, "file")).rejects.toThrow(/变化/);
    const checkpoint = await run({ type: "worktree.checkpoint", worktreeId });
    await expect(diff({ kind: "commit", sha: checkpoint.commitSha })).rejects.toThrow(/历史/);
    for (const sha of ["HEAD~1", "--all", "abc", "a".repeat(65), git("rev-parse", "HEAD^{tree}")]) {
      await expect(diff({ kind: "commit", sha })).rejects.toThrow(/提交/);
    }
    for (const baseRef of [null, "--output=file", "HEAD", "refs/heads/before~1", checkpoint.checkpointRef]) {
      await expect(diff({ kind: "branch", baseRef })).rejects.toThrow(/分支/);
    }
    const subdir = join(dir, "nested");
    mkdirSync(subdir);
    await expect(readHistory({ ...mainWorktree, path: subdir }, { type: "worktree.history", worktreeId })).rejects.toThrow(/根目录/);
    const folder = join(root, "folder");
    mkdirSync(folder);
    const plain = await run({ type: "project.import", repoPath: folder });
    for (const id of ["unknown", plain.mainWorktree.id]) {
      await expect(run({ type: "worktree.history", worktreeId: id })).rejects.toThrow(/工作区/);
    }
    vi.stubEnv("GIT_INDEX_FILE", join(dir, "file"));
    await expect(history()).rejects.toThrow(/工作区/);
  });

  it("paginates from the same HEAD without duplicate commits or mixing in a new tip", async () => {
    const { dir, run, worktreeId, history, commit } = await prepare();
    const input = Array.from({ length: 53 }, (_, i) =>
      "commit refs/heads/main\ncommitter Flow <test@flow.local> " + (1700000000 + i) + " +0000\ndata 3\n" +
      String(i).padStart(3, "0") + "\n\n").join("");
    execFileSync("git", ["fast-import", "--quiet"], { cwd: dir, input, windowsHide: true });
    const first = await history();
    expect(first.hasMore).toBe(true);
    expect(first.commits).toHaveLength(50);
    const load = (offset: number) => run({ type: "worktree.history", worktreeId, offset, headCommit: first.headCommit! });
    const second = await load(first.commits.length);
    expect(second.hasMore).toBe(false);
    expect(second.commits.map(c => c.subject)).toEqual(["002", "001", "000"]);
    expect(first.commits.at(-1)?.parents).toEqual([second.commits[0].sha]);
    await expect(load(-1)).rejects.toThrow(/分页/);
    commit("new tip");
    await expect(load(first.commits.length)).rejects.toThrow(/变化/);
  });
});
