import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildEpicPrTitle, isManagedEpicBranch, type ProjectRecord, type WorktreeRecord } from "@flow/shared";
import { MockAgentAdapter } from "../adapters/cliAdapters.js";
import { FlowSqliteStore } from "../db/sqliteStore.js";
import type { GithubApi } from "../delivery/githubApi.js";
import { validatePullRequestDraft } from "../delivery/publish.js";
import { GitWorktreeManager } from "../git/worktreeManager.js";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { EpicDeliveryService } from "./epicDeliveryService.js";
import { GitTicketRepository } from "./ticketRepository.js";

const target = { projectId: "project", epicId: "E-03" };
const file = "交付 [1].txt";
let root: string;
let store: FlowSqliteStore;
let server: FlowServerHandle | undefined;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8", stdio: "pipe" }).trim();
}

function commitFile(cwd: string, path: string, content: string) {
  writeFileSync(join(cwd, path), content);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-m", path);
  return git(cwd, "rev-parse", "HEAD");
}

function snapshot(path: string) {
  return {
    refs: git(path, "show-ref", "--head"),
    index: readFileSync(join(git(path, "rev-parse", "--absolute-git-dir"), "index")),
    status: git(path, "--no-optional-locks", "status", "--porcelain=v1", "-z"),
    content: readFileSync(join(path, file), "utf8"),
  };
}

function attachBareRemote(main: string, rootDir: string) {
  const bareDir = join(rootDir, "remote.git");
  mkdirSync(bareDir, { recursive: true });
  git(bareDir, "init", "--bare", "--initial-branch=main", "--template=");
  git(main, "remote", "add", "origin", bareDir);
  git(main, "push", "-u", "origin", "main");
  return bareDir;
}

function pushFromOtherClone(bareDir: string, rootDir: string, name: string, fileName: string, content: string) {
  const cloneDir = join(rootDir, name);
  git(rootDir, "clone", bareDir, cloneDir);
  git(cloneDir, "config", "user.name", "Teammate");
  git(cloneDir, "config", "user.email", "teammate@flow.local");
  git(cloneDir, "config", "commit.gpgSign", "false");
  git(cloneDir, "config", "core.autocrlf", "false");
  const sha = commitFile(cloneDir, fileName, content);
  git(cloneDir, "push", "origin", "main");
  return sha;
}

async function prepare(withServer = false, mockGithubApi?: GithubApi) {
  root = mkdtempSync(join(tmpdir(), "flow-epic-test-"));
  const main = join(root, "repo");
  mkdirSync(main);
  git(main, "init", "-b", "main");
  git(main, "config", "user.name", "Flow Test");
  git(main, "config", "user.email", "test@flow.local");
  git(main, "config", "commit.gpgSign", "false");
  git(main, "config", "core.autocrlf", "false");
  git(main, "config", "core.hooksPath", join(root, "no-hooks"));
  writeFileSync(join(main, file), "initial\n");
  git(main, "add", "-A");
  git(main, "commit", "-m", "initial");
  const initial = git(main, "rev-parse", "HEAD");
  const now = new Date().toISOString();
  const dates = { createdAt: now, updatedAt: now };
  const project: ProjectRecord = {
    id: target.projectId, name: "test", defaultBranch: "main", isGitRepo: true, repoPath: main, ...dates,
  };
  const base: WorktreeRecord = {
    projectId: project.id, id: "base", name: "main", branch: "main", baseRef: "main", path: main,
    isMainCheckout: true, status: "ready", baseCommit: initial, ...dates,
  };
  if (withServer) server = await createFlowServer({ port: 0, dataDir: root, githubApi: mockGithubApi });
  store = server?.store ?? new FlowSqliteStore(join(root, "test.sqlite"));
  store.upsertProjectWithMainWorktree(project, base);
  const manager = server?.worktrees ?? new GitWorktreeManager(join(root, "trees"));
  const wt = await manager.createIsolatedWorktree({ project, name: "epic-e-03", parentWorktreeId: base.id });
  store.insertWorktree(wt);
  store.replaceTickets(project.id, [{
    id: target.epicId, projectId: project.id, title: "母单", summary: "交付", createdBy: "me", ...dates,
  }], [{
    ...target, id: "E-03-T1", title: "代码", priority: "P0", status: "in_review", useCase: "交付",
    dependsOn: [], acceptance: [], worktreeId: wt.id, branch: wt.branch, ...dates,
  }], "test.setup");
  const service = new EpicDeliveryService(store, manager, new Set(), { githubApi: mockGithubApi });
  return { main, initial, wt, source: wt.path, manager, service, project };
}

afterEach(async () => {
  if (server) await server.close();
  else store?.close();
  vi.restoreAllMocks();
  server = undefined;
  store = undefined as unknown as FlowSqliteStore;
  if (root) {
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    root = "";
  }
});

describe("Epic delivery", () => {
  it("runs dependent tickets as atomic commits and gates a dirty main checkout before landing", async () => {
    const { project, main, initial, source, wt } = await prepare(true);
    const run = server!.executeCommand;
    const { ticketEpics, teamTickets: [first] } = store.getSnapshot();
    const tickets = [1, 2].map(n => ({
      ...first, id: `E-03-T${n}`, title: `part ${n}`, status: "open" as const,
      agentSpec: { providerId: "mock" as const }, dependsOn: n === 2 ? [first.id] : [],
      verifyCommand: `node -e "require('fs').accessSync('part-${n}.txt')"`,
    }));
    await new GitTicketRepository(root).save(project, { epics: [], tickets: [] }, { epics: ticketEpics, tickets });
    store.replaceTickets(project.id, ticketEpics, tickets, "test.setup");
    const turns = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementation(async (req, emit) => {
      expect(req.cwd).toBe(source);
      const n = req.prompt.includes("[E-03-T1") ? 1 : 2;
      writeFileSync(join(req.cwd, `part-${n}.txt`), `part ${n}\n`);
      const result = { outputText: "done", exitCode: 0, durationMs: 1 };
      emit({ type: "text_delta", text: result.outputText });
      emit({ type: "turn_done", ...result });
      return result;
    });
    writeFileSync(join(main, "local.txt"), "private");
    const before = snapshot(main);
    await run({ type: "ticket.epic.policy.set", ...target, policy: { autoLand: true, mode: "merge" } });
    const start = async () => {
      await run({ type: "ticket.epic.autorun", ...target, action: "start" });
      await vi.waitFor(() => expect(store.getSnapshot().epicAutoRuns?.[0]?.status).not.toBe("running"), { timeout: 45_000 });
      return store.getSnapshot().epicAutoRuns![0];
    };
    expect(await start()).toMatchObject({
      status: "paused", completedTicketIds: [first.id, tickets[1].id], delivery: { status: "base_dirty" },
    });
    const { teamTickets, decisionGates } = store.getSnapshot();
    expect(decisionGates).toMatchObject([{
      status: "needs_you", sourceType: "session", sourceId: teamTickets.find(t => t.id === tickets[1].id)?.sessionId,
      question: expect.stringContaining("未提交"),
    }]);
    expect(snapshot(main)).toMatchObject({ index: before.index, status: before.status, content: before.content });
    expect(git(main, "rev-parse", "HEAD")).toBe(initial);
    expect(readFileSync(join(main, "local.txt"), "utf8")).toBe("private");
    expect(git(source, "log", "--reverse", "--format=%s", `${initial}..HEAD`).split(/\r?\n/)).toEqual([
      "feat(E-03-T1): part 1", "feat(E-03-T2): part 2",
    ]);
    expect(git(source, "show", "--format=", "--name-only", "HEAD^")).toBe("part-1.txt");
    expect(git(source, "show", "--format=", "--name-only", "HEAD")).toBe("part-2.txt");
    const base = commitFile(main, "local.txt", "private");
    const finished = await start();
    expect(finished).toMatchObject({ status: "completed", delivery: { status: "landed", baseCommit: base } });
    expect(turns).toHaveBeenCalledTimes(2);
    expect(git(main, "rev-parse", "HEAD")).toBe(git(source, "rev-parse", "HEAD"));
    expect(git(main, "rev-parse", "HEAD~2")).toBe(base);
    expect(store.getWorktree(wt.id)).toBeDefined();
  }, 75_000);

  it("serializes concurrent land requests, rebases B onto landed A and fast-forwards to the verified tip", async () => {
    const { project, main, source, manager, initial } = await prepare(true);
    const run = server!.executeCommand;
    const other = { ...target, epicId: "E-04" };
    const b = await manager.createIsolatedWorktree({ project, name: "epic-b", parentWorktreeId: "base" });
    store.insertWorktree(b);
    expect(b.baseCommit).toBe(initial);
    const { ticketEpics: [epic], teamTickets: [ticket] } = store.getSnapshot();
    const check = `node -e "const fs=require('fs');fs.accessSync('a.txt');fs.accessSync('b.txt');fs.appendFileSync('../checked',require('child_process').execSync('git rev-parse HEAD'))"`;
    store.replaceTickets(project.id, [epic, { ...epic, id: other.epicId }], [
      { ...ticket, status: "done" },
      { ...ticket, ...other, id: "E-04-T1", status: "done", worktreeId: b.id, branch: b.branch, verifyCommand: check },
    ], "test.setup");
    await run({ type: "ticket.epic.policy.set", ...other, policy: {
      mode: "merge", verifyCommand: `node -e "require('fs').copyFileSync('../checked','../verified')"`,
    } });
    const aHead = commitFile(source, "a.txt", "A");
    const originalB = commitFile(b.path, "b.txt", "B");
    const [{ delivery: a }, { delivery: landed }] = await Promise.all([
      run({ type: "ticket.epic.land", ...target }), run({ type: "ticket.epic.land", ...other }),
    ]);
    expect(a).toMatchObject({ status: "landed", headCommit: aHead });
    expect(landed).toMatchObject({ status: "landed", mode: "merge", baseCommit: a.landedCommit });
    const head = git(b.path, "rev-parse", "HEAD");
    expect(head).not.toBe(originalB);
    expect(readFileSync(join(dirname(b.path), "verified"), "utf8").trim()).toBe(head);
    expect(git(main, "rev-parse", "HEAD")).toBe(head);
    expect(landed.landedCommit).toBe(head);
    expect(git(main, "show", "-s", "--format=%P")).toBe(a.landedCommit);
    expect(git(source, "rev-parse", "HEAD")).toBe(aHead);
    expect(git(main, "status", "--porcelain")).toBe("");
  }, 45_000);

  it("blocks failed verification even on a retry with the already rebased tip", async () => {
    const { main, source, wt, manager, service } = await prepare();
    const base = commitFile(main, "base.txt", "base");
    const original = commitFile(source, "feature.txt", "feature");
    service.setPolicy({ type: "ticket.epic.policy.set", ...target, policy: {
      verifyCommand: `node -e "process.exit(7)"`, cleanupWorktree: true,
    } });
    const failure = { status: "blocked", reason: expect.stringContaining("变基后验收失败 (exit 7)") };
    expect(await service.land(target)).toMatchObject(failure);
    const head = git(source, "rev-parse", "HEAD");
    expect(head).not.toBe(original);
    expect(git(source, "rev-parse", "HEAD^")).toBe(base);
    expect(await new EpicDeliveryService(store, manager).land(target)).toMatchObject({ ...failure, headCommit: head });
    expect(git(main, "rev-parse", "HEAD")).toBe(base);
    expect(existsSync(join(main, "feature.txt"))).toBe(false);
    expect(store.getWorktree(wt.id)).toBeDefined();
  });

  it("preserves late edits and refuses to fast-forward even when verification exits successfully", async () => {
    const { main, source, wt, service } = await prepare();
    const base = commitFile(main, "base.txt", "base");
    commitFile(source, "feature.txt", "feature");
    service.setPolicy({ type: "ticket.epic.policy.set", ...target, policy: {
      mode: "merge", cleanupWorktree: true,
      verifyCommand: `node -e "require('fs').writeFileSync('feature.txt','late edit')"`,
    } });
    expect(await service.land(target)).toMatchObject({ status: "blocked", reason: expect.stringContaining("变化") });
    expect(git(main, "rev-parse", "HEAD")).toBe(base);
    expect(git(main, "status", "--porcelain")).toBe("");
    expect(existsSync(join(main, "feature.txt"))).toBe(false);
    expect(readFileSync(join(source, "feature.txt"), "utf8")).toBe("late edit");
    expect(store.getWorktree(wt.id)).toBeDefined();
  });

  it("aborts an intermediate rebase conflict missed by the tip preview and retains the isolated resolution target", async () => {
    const { main, source, wt, service, manager } = await prepare();
    commitFile(main, file, "main\n");
    commitFile(source, file, "intermediate\n");
    writeFileSync(join(source, file), "initial\n");
    const head = commitFile(source, "final.txt", "independent");
    const before = snapshot(main);
    expect(await service.inspect(target)).toMatchObject({ status: "ready" });
    const conflict = {
      status: "conflict", reason: expect.stringContaining("已中止"), conflictFiles: [file], worktreeId: wt.id,
      branch: wt.branch, headCommit: head,
    };
    expect(await service.land({ ...target, cleanupWorktree: true })).toMatchObject(conflict);
    expect(await new EpicDeliveryService(store, manager).inspect(target)).toMatchObject(conflict);
    expect(snapshot(main)).toEqual(before);
    expect(git(source, "branch", "--show-current")).toBe(wt.branch);
    expect(git(source, "rev-parse", "HEAD")).toBe(head);
    expect(git(source, "status", "--porcelain")).toBe("");
    expect(existsSync(join(git(source, "rev-parse", "--absolute-git-dir"), "rebase-merge"))).toBe(false);
    expect(readFileSync(join(source, "final.txt"), "utf8")).toBe("independent");

    // An agent may have started resolving the same conflict. Neither a
    // refresh nor another delivery attempt should abort that existing work.
    expect(() => git(source, "-c", "rerere.enabled=false", "rebase", "--merge", "main")).toThrow();
    const resolving = snapshot(source);
    expect(await service.inspect(target)).toMatchObject({ status: "conflict", conflictFiles: [file] });
    expect(await service.land(target)).toMatchObject({ status: "conflict", worktreeId: wt.id });
    expect(snapshot(source)).toEqual(resolving);
    expect(snapshot(main)).toEqual(before);
  });

  it("previews mixed staged, unstaged and new files without mutations, then squashes once", async () => {
    const { main, source, service, manager } = await prepare();
    writeFileSync(join(main, "base.txt"), "independent");
    git(main, "add", "-A");
    git(main, "commit", "-m", "independent");
    const base = git(main, "rev-parse", "HEAD");
    writeFileSync(join(source, file), "staged");
    git(source, "add", "-A");
    writeFileSync(join(source, file), "latest");
    writeFileSync(join(source, "new.txt"), "untracked");
    const before = [snapshot(main), snapshot(source)];
    const objects = () => readdirSync(join(main, ".git", "objects"), { recursive: true }).sort();
    const files = objects();
    expect(await service.inspect(target)).toMatchObject({
      status: "ready", hasUncommittedChanges: true, baseCommit: base, conflictFiles: [],
      policy: { autoLand: false, mode: "squash", cleanupWorktree: false },
    });
    expect([snapshot(main), snapshot(source)]).toEqual(before);
    expect(objects()).toEqual(files);

    const pending = service.land(target);
    expect(await service.land(target)).toMatchObject({ status: "blocked" });
    const landed = await pending;
    expect(landed).toMatchObject({ status: "landed", mode: "squash", cleanedUp: false });
    expect(git(main, "show", "-s", "--format=%P")).toBe(base);
    expect(git(main, "rev-parse", "HEAD")).toBe(landed.landedCommit);
    expect(git(source, "rev-parse", "HEAD")).toBe(landed.headCommit);
    expect(readFileSync(join(main, file), "utf8")).toBe("latest");
    expect(readFileSync(join(main, "new.txt"), "utf8")).toBe("untracked");
    expect(readFileSync(join(main, "base.txt"), "utf8")).toBe("independent");
    expect(git(main, "status", "--porcelain")).toBe("");
    expect(git(source, "status", "--porcelain")).toBe("");
    expect(await new EpicDeliveryService(store, manager).land(target)).toEqual(landed);
  });

  it("persists local policy, merges clean commits with two parents and removes only the temporary checkout and branch", async () => {
    const { main, source, wt, initial, service } = await prepare(true);
    const run = server!.executeCommand;
    writeFileSync(join(source, file), "done");
    git(source, "commit", "-am", "子单");
    const head = git(source, "rev-parse", "HEAD");
    const { policy } = await run({
      ...target, type: "ticket.epic.policy.set", policy: { mode: "merge", cleanupWorktree: true },
    });
    expect(policy).toEqual({ mode: "merge", cleanupWorktree: true, autoLand: false });
    const { delivery } = await run({ ...target, type: "ticket.epic.delivery.inspect" });
    expect(delivery).toMatchObject({ status: "ready", hasUncommittedChanges: false, policy });
    const { delivery: landed } = await run({ ...target, type: "ticket.epic.land" });
    expect(landed).toMatchObject({ status: "landed", mode: "merge", cleanedUp: true });
    expect(git(main, "show", "-s", "--format=%P")).toBe(`${initial} ${head}`);
    expect(git(main, "branch", "--show-current")).toBe("main");
    expect(git(main, "branch", "--list", wt.branch)).toBe("");
    expect(existsSync(source)).toBe(false);
    expect(store.getWorktree(wt.id)).toBeUndefined();
    expect(store.getWorktree("base")).toBeDefined();
    expect(await service.inspect(target)).toEqual(landed);
  });

  it("rejects a dirty base before staging the epic, including hidden untracked status", async () => {
    const { main, source, service } = await prepare();
    writeFileSync(join(source, file), "pending");
    git(main, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(main, "local.txt"), "private");
    const before = [snapshot(main), snapshot(source)];
    expect(await service.inspect(target)).toMatchObject({ status: "ready" });
    expect(await service.land({ ...target, cleanupWorktree: true })).toMatchObject({ status: "base_dirty", reason: expect.stringContaining("未提交") });
    expect([snapshot(main), snapshot(source)]).toEqual(before);
    git(main, "add", "-A");
    expect(await service.land(target)).toMatchObject({ status: "base_dirty" });
    expect(git(main, "diff", "--cached", "--name-only")).toBe("local.txt");
  });

  it("reports literal conflict paths for committed and untracked changes without touching either index", async () => {
    const { main, source, service } = await prepare();
    for (const path of [main, source]) {
      writeFileSync(join(path, file), path === main ? "base" : "epic");
      git(path, "commit", "-am", "diverge");
    }
    writeFileSync(join(main, "new file.txt"), "base");
    git(main, "add", "-A");
    git(main, "commit", "-m", "add");
    writeFileSync(join(source, "new file.txt"), "epic");
    const before = [snapshot(main), snapshot(source)];
    const conflict = { status: "conflict", reason: expect.stringContaining("冲突"), conflictFiles: ["new file.txt", file] };
    expect(await service.inspect(target)).toMatchObject(conflict);
    expect(await service.land({ ...target, mode: "merge", cleanupWorktree: true })).toMatchObject(conflict);
    expect([snapshot(main), snapshot(source)]).toEqual(before);
    expect(existsSync(join(main, ".git", "MERGE_HEAD"))).toBe(false);
  });

  it("refuses stale branch records and avoids empty commits", async () => {
    const { service, initial, main, source } = await prepare();
    expect(await service.land(target)).toMatchObject({ status: "no_changes" });
    store.setCheckoutBranch("base", "other", initial);
    writeFileSync(join(source, file), "new");
    expect(await service.land(target)).toMatchObject({ status: "blocked", reason: expect.stringContaining("main") });
    expect(git(main, "rev-parse", "HEAD")).toBe(initial);
    expect(git(source, "rev-parse", "HEAD")).toBe(initial);
  });

  it("leaves the index alone when staging everything would erase the staged change", async () => {
    const { source, service } = await prepare();
    writeFileSync(join(source, file), "committed");
    git(source, "commit", "-am", "first");
    writeFileSync(join(source, file), "staged only");
    git(source, "add", "-A");
    writeFileSync(join(source, file), "committed");
    const before = snapshot(source);
    expect(await service.land(target)).toMatchObject({ status: "blocked", reason: expect.stringContaining("暂存区") });
    expect(snapshot(source)).toEqual(before);
    expect(git(source, "show", ":" + file)).toBe("staged only");
  });

  it("preserves a pre-existing unresolved merge and reports its unmerged paths", async () => {
    const { main, source, service, wt } = await prepare();
    for (const path of [main, source]) {
      writeFileSync(join(path, file), path === main ? "ours" : "theirs");
      git(path, "commit", "-am", "diverge");
    }
    expect(() => git(main, "merge", "--no-edit", wt.branch)).toThrow();
    const before = snapshot(main);
    expect(await service.land(target)).toMatchObject({ status: "conflict", conflictFiles: [file] });
    expect(snapshot(main)).toEqual(before);
    expect(existsSync(join(main, ".git", "MERGE_HEAD"))).toBe(true);
  });

  it("preserves new work arriving during cleanup and still reports the successful landing", async () => {
    const { manager, main, source, wt } = await prepare();
    writeFileSync(join(source, file), "ready");
    const service = new EpicDeliveryService(store, manager, new Set(), {
      beforeCleanup: async () => { writeFileSync(join(source, file), "late edit"); },
    });
    const result = await service.land({ ...target, cleanupWorktree: true });
    expect(result).toMatchObject({ status: "landed", cleanedUp: false, cleanupError: expect.stringContaining("新改动") });
    expect(readFileSync(join(main, file), "utf8")).toBe("ready");
    expect(readFileSync(join(source, file), "utf8")).toBe("late edit");
    expect(store.getWorktree(wt.id)).toBeDefined();
  });

  it("allows landing when the base branch was rewritten but the epic branch is already rebased onto it", async () => {
    const { main, source, service, wt, initial } = await prepare();
    // Simulate a local-only commit on main that the epic recorded as baseCommit,
    // followed by resetting main to a rewritten origin/main sharing the same root.
    writeFileSync(join(main, "local-before-sync.txt"), "before sync");
    git(main, "add", "-A");
    git(main, "commit", "-m", "local main commit");
    const staleBase = git(main, "rev-parse", "HEAD");
    store.db.prepare("UPDATE worktrees SET base_commit = ? WHERE id = ?").run(staleBase, wt.id);

    git(main, "reset", "--hard", initial);
    writeFileSync(join(main, "rewritten.txt"), "synced from origin/main");
    git(main, "add", "-A");
    git(main, "commit", "-m", "rewritten main");
    const rewrittenMain = git(main, "rev-parse", "HEAD");
    expect(rewrittenMain).not.toBe(staleBase);

    // Before rebasing the epic onto the rewritten main, delivery must still block
    writeFileSync(join(source, file), "epic change");
    git(source, "commit", "-am", "epic work");
    expect(await service.inspect(target)).toMatchObject({
      status: "blocked",
      reason: expect.stringContaining("基准分支历史已改写"),
    });

    // Once the epic branch is rebased onto the rewritten main, inspect and land must succeed
    git(source, "rebase", rewrittenMain);
    expect(await service.inspect(target)).toMatchObject({ status: "ready", baseCommit: rewrittenMain });
    const landed = await service.land({ ...target, mode: "squash" });
    expect(landed).toMatchObject({ status: "landed", baseCommit: rewrittenMain });
    expect(readFileSync(join(main, file), "utf8")).toBe("epic change");
    expect(readFileSync(join(main, "rewritten.txt"), "utf8")).toBe("synced from origin/main");
  });

  it("checkpoints dirty prior completed ticket changes via ticket.epic.autorun and seamlessly runs the next ticket, while rejecting conflict states", async () => {
    const { project, main, initial, source, wt } = await prepare(true);
    const run = server!.executeCommand;
    const { ticketEpics, teamTickets: [first] } = store.getSnapshot();
    const tickets = [
      {
        ...first,
        id: "E-03-T1",
        title: "前序有效改动",
        status: "done" as const,
        dependsOn: [],
        verifyCommand: `node -e "require('fs').accessSync('part-1.txt')"`,
      },
      {
        ...first,
        id: "E-03-T2",
        title: "后续待办子单",
        status: "open" as const,
        agentSpec: { providerId: "mock" as const },
        dependsOn: ["E-03-T1"],
        verifyCommand: `node -e "require('fs').accessSync('part-2.txt')"`,
      },
    ];
    await new GitTicketRepository(root).save(project, { epics: [], tickets: [] }, { epics: ticketEpics, tickets });
    store.replaceTickets(project.id, ticketEpics, tickets, "test.setup");

    const turns = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementation(async (req, emit) => {
      expect(req.cwd).toBe(source);
      expect(req.prompt).toContain("[E-03-T2");
      writeFileSync(join(req.cwd, "part-2.txt"), "part 2\n");
      const result = { outputText: "done", exitCode: 0, durationMs: 1 };
      emit({ type: "text_delta", text: result.outputText });
      emit({ type: "turn_done", ...result });
      return result;
    });

    // Leave uncommitted changes from E-03-T1 in the shared isolated worktree
    writeFileSync(join(source, "part-1.txt"), "part 1\n");

    await run({ type: "ticket.epic.autorun", ...target, action: "start", checkpointDirty: true });
    await vi.waitFor(() => expect(store.getSnapshot().epicAutoRuns?.[0]?.status).not.toBe("running"), { timeout: 45_000 });
    const finished = store.getSnapshot().epicAutoRuns![0];
    expect(finished).toMatchObject({
      status: "completed",
      completedTicketIds: ["E-03-T1", "E-03-T2"],
      verifiedHead: git(source, "rev-parse", "HEAD"),
    });
    expect(turns).toHaveBeenCalledTimes(1);
    expect(git(source, "log", "--reverse", "--format=%s", `${initial}..HEAD`).split(/\r?\n/)).toEqual([
      "feat(E-03-T1): 前序有效改动",
      "feat(E-03-T2): 后续待办子单",
    ]);
    expect(git(source, "status", "--porcelain")).toBe("");
    const committedEvents = store.db
      .prepare("SELECT payload_json FROM domain_events WHERE entity_id = ? AND type = 'worktree.committed' ORDER BY seq ASC")
      .all(wt.id)
      .map(row => JSON.parse(String(row.payload_json)));
    expect(committedEvents.map(e => e.ticketId)).toEqual(["E-03-T1", "E-03-T2"]);

    // Now create a real merge conflict in the isolated worktree and add E-03-T3; autorun must refuse blind commit
    commitFile(main, file, "main-conflict\n");
    commitFile(source, file, "epic-conflict\n");
    expect(() => git(source, "merge", "--no-edit", "main")).toThrow();
    const headBeforeConflict = git(source, "rev-parse", "HEAD");
    const updatedTickets = [
      ...store.getSnapshot().teamTickets.map(t => ({ ...t, status: "done" as const })),
      {
        ...first,
        id: "E-03-T3",
        title: "冲突拦截子单",
        status: "open" as const,
        agentSpec: { providerId: "mock" as const },
        dependsOn: ["E-03-T2"],
      },
    ];
    const repo = new GitTicketRepository(root);
    const prevData = await repo.load(project);
    await repo.save(project, prevData, { epics: ticketEpics, tickets: updatedTickets });
    store.replaceTickets(project.id, ticketEpics, updatedTickets, "test.setup");

    await run({ type: "ticket.epic.autorun", ...target, action: "start", checkpointDirty: true });
    await vi.waitFor(() => expect(store.getSnapshot().epicAutoRuns?.[0]?.status).not.toBe("running"), { timeout: 15_000 });
    const blocked = store.getSnapshot().epicAutoRuns![0];
    expect(blocked).toMatchObject({
      status: "failed",
      lastError: expect.stringMatching(/合并|冲突/),
    });
    expect(git(source, "rev-parse", "HEAD")).toBe(headBeforeConflict);
    expect(turns).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("enforces strict project-level FIFO merge train order and exposes queue positions and phases", async () => {
    const { project, main, source, manager } = await prepare(true);
    const run = server!.executeCommand;
    const wtB = await manager.createIsolatedWorktree({ project, name: "epic-e-04", parentWorktreeId: "base" });
    const wtC = await manager.createIsolatedWorktree({ project, name: "epic-e-05", parentWorktreeId: "base" });
    store.insertWorktree(wtB);
    store.insertWorktree(wtC);

    const { ticketEpics: [epicA], teamTickets: [ticketA] } = store.getSnapshot();
    const orderFile = join(root, "land-order.txt");
    const gateFlag = join(root, "release-a.flag");
    store.replaceTickets(project.id, [
      epicA,
      { ...epicA, id: "E-04", title: "母单 B" },
      { ...epicA, id: "E-05", title: "母单 C" },
    ], [
      { ...ticketA, status: "done" },
      { ...ticketA, epicId: "E-04", id: "E-04-T1", status: "done", worktreeId: wtB.id, branch: wtB.branch },
      { ...ticketA, epicId: "E-05", id: "E-05-T1", status: "done", worktreeId: wtC.id, branch: wtC.branch },
    ], "test.setup");

    // Advance main so E-03 enters rebasing -> verifying and pauses briefly while E-04 & E-05 queue behind it
    commitFile(main, "base-step.txt", "base\n");
    commitFile(source, "a.txt", "A\n");
    commitFile(wtB.path, "b.txt", "B\n");
    commitFile(wtC.path, "c.txt", "C\n");

    const toJs = (p: string) => `'${p.replace(/\\/g, "/")}'`;
    const waitAndRecord = (name: string, waitForFlag: boolean) =>
      `node -e "const fs=require('fs');${waitForFlag ? `const end=Date.now()+15000;while(!fs.existsSync(${toJs(gateFlag)})&&Date.now()<end){}` : ""}fs.appendFileSync(${toJs(orderFile)},'${name}\\n')"`;

    await run({
      type: "ticket.epic.policy.set",
      ...target,
      policy: { mode: "merge", verifyCommand: waitAndRecord("E-03", true) },
    });
    await run({
      type: "ticket.epic.policy.set",
      projectId: project.id,
      epicId: "E-04",
      policy: { mode: "merge", verifyCommand: waitAndRecord("E-04", false) },
    });
    await run({
      type: "ticket.epic.policy.set",
      projectId: project.id,
      epicId: "E-05",
      policy: { mode: "merge", verifyCommand: waitAndRecord("E-05", false) },
    });

    const pA = run({ type: "ticket.epic.land", ...target });
    // Wait until E-03 enters the verifying phase before enqueueing E-04 and E-05 in strict FIFO order
    await vi.waitFor(async () => {
      const { entries } = await run({ type: "ticket.epic.train.list", projectId: project.id });
      expect(entries).toMatchObject([{ epicId: "E-03", position: 1, phase: "verifying" }]);
    }, { timeout: 10_000 });

    const pB = run({ type: "ticket.epic.land", projectId: project.id, epicId: "E-04" });
    await vi.waitFor(async () => {
      const { entries } = await run({ type: "ticket.epic.train.list", projectId: project.id });
      expect(entries.map(e => [e.epicId, e.position, e.phase])).toEqual([
        ["E-03", 1, "verifying"],
        ["E-04", 2, "queued"],
      ]);
    }, { timeout: 5_000 });

    const pC = run({ type: "ticket.epic.land", projectId: project.id, epicId: "E-05" });
    await vi.waitFor(async () => {
      const { entries } = await run({ type: "ticket.epic.train.list", projectId: project.id });
      expect(entries.map(e => [e.epicId, e.position, e.phase])).toEqual([
        ["E-03", 1, "verifying"],
        ["E-04", 2, "queued"],
        ["E-05", 3, "queued"],
      ]);
    }, { timeout: 5_000 });

    // Snapshot & inspect also expose the live merge train state
    expect(store.getSnapshot().mergeTrains?.map(e => [e.epicId, e.position, e.phase])).toEqual([
      ["E-03", 1, "verifying"],
      ["E-04", 2, "queued"],
      ["E-05", 3, "queued"],
    ]);
    const inspectedB = await run({ type: "ticket.epic.delivery.inspect", projectId: project.id, epicId: "E-04" });
    expect(inspectedB.delivery.train).toMatchObject({ epicId: "E-04", position: 2, phase: "queued" });

    // Release E-03 and verify strict FIFO landing alignment: E-03 -> E-04 -> E-05
    writeFileSync(gateFlag, "go");
    const [resA, resB, resC] = await Promise.all([pA, pB, pC]);
    expect(resA.delivery).toMatchObject({ status: "landed", mode: "merge" });
    expect(resB.delivery).toMatchObject({ status: "landed", mode: "merge", baseCommit: resA.delivery.landedCommit });
    expect(resC.delivery).toMatchObject({ status: "landed", mode: "merge", baseCommit: resB.delivery.landedCommit });
    expect(readFileSync(orderFile, "utf8").trim().split(/\r?\n/)).toEqual(["E-03", "E-04", "E-05"]);
    expect((await run({ type: "ticket.epic.train.list", projectId: project.id })).entries).toEqual([]);
    expect(store.getSnapshot().mergeTrains).toBeUndefined();
    expect(existsSync(join(main, "a.txt"))).toBe(true);
    expect(existsSync(join(main, "b.txt"))).toBe(true);
    expect(existsSync(join(main, "c.txt"))).toBe(true);
  }, 60_000);

  it("auto-resolves rebase text conflict in 1 controlled AI turn and passes default npm run typecheck gate", async () => {
    const { project, main, source, wt } = await prepare(true);
    const run = server!.executeCommand;

    // Seed package.json with a typecheck script and shared registry.ts on main, then branch E-03 from it
    writeFileSync(
      join(main, "package.json"),
      JSON.stringify({
        name: "train-test",
        scripts: {
          typecheck: `node -e "const fs=require('fs');const c=fs.readFileSync('registry.ts','utf8');if(!c.includes('ENTRY_A')||!c.includes('ENTRY_B'))process.exit(1);"`,
        },
      }),
    );
    writeFileSync(join(main, "registry.ts"), "export const REGISTRY = [\n  'BASE',\n];\n");
    git(main, "add", "-A");
    git(main, "commit", "-m", "chore: seed registry and typecheck");
    const seededBase = git(main, "rev-parse", "HEAD");

    // Re-point epic worktree to seededBase cleanly before diverging
    git(source, "reset", "--hard", seededBase);
    store.db.prepare("UPDATE worktrees SET base_commit = ? WHERE id = ?").run(seededBase, wt.id);

    // Diverge both main and epic on registry.ts (classic registry text conflict)
    writeFileSync(join(main, "registry.ts"), "export const REGISTRY = [\n  'BASE',\n  'ENTRY_A',\n];\n");
    git(main, "add", "registry.ts");
    git(main, "commit", "-m", "feat(main): register ENTRY_A");
    const latestMain = git(main, "rev-parse", "HEAD");

    writeFileSync(join(source, "registry.ts"), "export const REGISTRY = [\n  'BASE',\n  'ENTRY_B',\n];\n");
    git(source, "add", "registry.ts");
    git(source, "commit", "-m", "feat(E-03-T1): register ENTRY_B");
    const origHead = git(source, "rev-parse", "HEAD");

    const { ticketEpics, teamTickets: [ticket] } = store.getSnapshot();
    store.replaceTickets(project.id, ticketEpics, [{
      ...ticket,
      status: "done",
      title: "注册 ENTRY_B",
      useCase: "在 registry.ts 中新增 ENTRY_B 条目",
      agentSpec: { providerId: "mock" },
    }], "test.setup");

    const { policy } = await run({
      type: "ticket.epic.policy.set",
      ...target,
      policy: { mode: "merge", autoResolveConflicts: true },
    });
    expect(policy.autoResolveConflicts).toBe(true);

    let observedTrainDuringAi: unknown;
    let capturedPrompt = "";
    const turns = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementation(async (req, emit) => {
      expect(req.cwd).toBe(source);
      capturedPrompt = req.prompt;
      observedTrainDuringAi = (await run({ type: "ticket.epic.train.list", projectId: project.id })).entries;
      // Resolve registry.ts semantically keeping BOTH ENTRY_A and ENTRY_B, then continue rebase
      writeFileSync(
        join(req.cwd, "registry.ts"),
        "export const REGISTRY = [\n  'BASE',\n  'ENTRY_A',\n  'ENTRY_B',\n];\n",
      );
      git(req.cwd, "add", "registry.ts");
      execFileSync("git", ["rebase", "--continue"], {
        cwd: req.cwd,
        env: { ...process.env, GIT_EDITOR: "true" },
        windowsHide: true,
        stdio: "pipe",
      });
      const result = { outputText: "resolved registry.ts conflict", exitCode: 0, durationMs: 5 };
      emit({ type: "text_delta", text: result.outputText });
      emit({ type: "turn_done", ...result });
      return result;
    });

    const { delivery } = await run({ type: "ticket.epic.land", ...target });
    expect(turns).toHaveBeenCalledTimes(1);
    expect(capturedPrompt).toContain("feat(main): register ENTRY_A");
    expect(capturedPrompt).toContain("E-03-T1");
    expect(capturedPrompt).toContain("registry.ts");
    expect(capturedPrompt).toContain("严禁触碰主工作区");
    expect(capturedPrompt).toContain("git push");
    expect(observedTrainDuringAi).toMatchObject([{
      epicId: "E-03",
      position: 1,
      phase: "ai_resolving",
      autoResolveConflicts: true,
      origHead,
      conflictFiles: ["registry.ts"],
      sessionId: expect.any(String),
    }]);

    expect(delivery).toMatchObject({
      status: "landed",
      mode: "merge",
      baseCommit: latestMain,
      aiConflictSessionId: expect.any(String),
    });
    expect(readFileSync(join(main, "registry.ts"), "utf8")).toContain("ENTRY_A");
    expect(readFileSync(join(main, "registry.ts"), "utf8")).toContain("ENTRY_B");
    expect(git(main, "status", "--porcelain")).toBe("");
    expect(store.getSnapshot().decisionGates).toHaveLength(0);
  }, 60_000);

  it.each([
    {
      name: "rebase left unfinished",
      expectedError: /中间态/,
      act: () => {
        // Leave rebase-merge in place without resolving
      },
    },
    {
      name: "leftover conflict markers committed",
      expectedError: /冲突标记|diff --check/,
      act: (cwd: string) => {
        writeFileSync(cwd + "/registry.ts", "<<<<<<< HEAD\nENTRY_A\n=======\nENTRY_B\n>>>>>>> epic\n");
        git(cwd, "add", "registry.ts");
        execFileSync("git", ["rebase", "--continue"], {
          cwd,
          env: { ...process.env, GIT_EDITOR: "true" },
          windowsHide: true,
          stdio: "pipe",
        });
      },
    },
    {
      name: "unclean working tree after rebase",
      expectedError: /clean/,
      act: (cwd: string) => {
        writeFileSync(
          cwd + "/registry.ts",
          "export const REGISTRY = [\n  'BASE',\n  'ENTRY_A',\n  'ENTRY_B',\n];\n",
        );
        git(cwd, "add", "registry.ts");
        execFileSync("git", ["rebase", "--continue"], {
          cwd,
          env: { ...process.env, GIT_EDITOR: "true" },
          windowsHide: true,
          stdio: "pipe",
        });
        writeFileSync(cwd + "/stray-untracked.txt", "leftover\n");
      },
    },
    {
      name: "verifyCommand fails",
      expectedError: /验收命令失败/,
      act: (cwd: string) => {
        // Syntactically clean rebase without markers, but drops ENTRY_A so typecheck fails
        writeFileSync(cwd + "/registry.ts", "export const REGISTRY = [\n  'BASE',\n  'ENTRY_B',\n];\n");
        git(cwd, "add", "registry.ts");
        execFileSync("git", ["rebase", "--continue"], {
          cwd,
          env: { ...process.env, GIT_EDITOR: "true" },
          windowsHide: true,
          stdio: "pipe",
        });
      },
    },
    {
      name: "AI aborts rebase so latest base is missing",
      expectedError: /未包含最新基准提交/,
      act: (cwd: string) => {
        git(cwd, "rebase", "--abort");
      },
    },
  ])("losslessly rolls back to origHead and creates DecisionGate when AI gate fails: $name", async ({ expectedError, act }) => {
    const { project, main, source, wt } = await prepare(true);
    const run = server!.executeCommand;

    writeFileSync(
      join(main, "package.json"),
      JSON.stringify({
        name: "train-rollback-test",
        scripts: {
          typecheck: `node -e "const fs=require('fs');const c=fs.readFileSync('registry.ts','utf8');if(!c.includes('ENTRY_A')||!c.includes('ENTRY_B'))process.exit(1);"`,
        },
      }),
    );
    writeFileSync(join(main, "registry.ts"), "export const REGISTRY = [\n  'BASE',\n];\n");
    git(main, "add", "-A");
    git(main, "commit", "-m", "chore: seed");
    const seededBase = git(main, "rev-parse", "HEAD");
    git(source, "reset", "--hard", seededBase);
    store.db.prepare("UPDATE worktrees SET base_commit = ? WHERE id = ?").run(seededBase, wt.id);

    writeFileSync(join(main, "registry.ts"), "export const REGISTRY = [\n  'BASE',\n  'ENTRY_A',\n];\n");
    git(main, "add", "registry.ts");
    git(main, "commit", "-m", "feat: ENTRY_A");

    writeFileSync(join(source, "registry.ts"), "export const REGISTRY = [\n  'BASE',\n  'ENTRY_B',\n];\n");
    git(source, "add", "registry.ts");
    git(source, "commit", "-m", "feat: ENTRY_B");
    const origHead = git(source, "rev-parse", "HEAD");
    const mainBefore = snapshot(main);

    const { ticketEpics, teamTickets: [ticket] } = store.getSnapshot();
    store.replaceTickets(project.id, ticketEpics, [{
      ...ticket,
      status: "done",
      agentSpec: { providerId: "mock" },
    }], "test.setup");

    await run({
      type: "ticket.epic.policy.set",
      ...target,
      policy: { mode: "merge", autoResolveConflicts: true },
    });

    vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementation(async (req, emit) => {
      act(req.cwd);
      const result = { outputText: "attempted", exitCode: 0, durationMs: 2 };
      emit({ type: "text_delta", text: result.outputText });
      emit({ type: "turn_done", ...result });
      return result;
    });

    const { delivery } = await run({ type: "ticket.epic.land", ...target });
    expect(delivery).toMatchObject({
      status: "conflict",
      headCommit: origHead,
      rolledBackTo: origHead,
      conflictFiles: ["registry.ts"],
      gateId: expect.any(String),
      reason: expect.stringMatching(expectedError),
    });

    // Lossless rollback verified: origHead restored, branch intact, clean, no rebase state, main untouched
    expect(git(source, "rev-parse", "HEAD")).toBe(origHead);
    expect(git(source, "branch", "--show-current")).toBe(wt.branch);
    expect(git(source, "status", "--porcelain")).toBe("");
    expect(existsSync(join(git(source, "rev-parse", "--absolute-git-dir"), "rebase-merge"))).toBe(false);
    expect(snapshot(main)).toEqual(mainBefore);

    // DecisionGate created and linked
    const gates = store.getSnapshot().decisionGates;
    expect(gates).toHaveLength(1);
    expect(gates[0]).toMatchObject({
      id: delivery.gateId,
      status: "needs_you",
      title: expect.stringContaining("E-03"),
      question: expect.stringContaining(origHead.slice(0, 8)),
      evidenceSummary: expect.stringContaining("registry.ts"),
    });
  }, 60_000);
});

describe("Epic remote upload and clean PR extraction (E-10-T3)", () => {
  it("pushes local default branch directly after E-03 land + cleanup in direct_main mode and refuses non-fast-forward", async () => {
    const { main, source, wt, project } = await prepare(true);
    const bareDir = attachBareRemote(main, root);
    const run = server!.executeCommand;
    const { ticketEpics, teamTickets } = store.getSnapshot();
    await new GitTicketRepository(root).save(project, { epics: [], tickets: [] }, { epics: ticketEpics, tickets: teamTickets });

    await run({
      type: "project.update",
      projectId: project.id,
      gitDeliveryPolicy: { uploadMode: "direct_main", remoteName: "origin" },
    });

    commitFile(source, "direct-feature.txt", "direct main feature\n");
    const { delivery: landed } = await run({
      type: "ticket.epic.land",
      ...target,
      mode: "squash",
      cleanupWorktree: true,
    });
    expect(landed).toMatchObject({ status: "landed", cleanedUp: true });
    expect(existsSync(source)).toBe(false);
    expect(store.getWorktree(wt.id)).toBeUndefined();

    const preflight = await run({ type: "ticket.epic.git.status", ...target });
    expect(preflight).toMatchObject({
      strategy: "direct_main",
      selectedRemote: "origin",
      targetBranch: "main",
      landedCommit: landed.landedCommit,
      ahead: 1,
      behind: 0,
      canPush: true,
    });

    const pushed = await run({
      type: "ticket.epic.git.push",
      ...target,
      revision: preflight.revision,
    });
    expect(pushed.strategy).toBe("direct_main");
    expect(pushed.rebased).toBe(false);
    expect(pushed.gitDelivery).toMatchObject({
      remote: "origin",
      branch: "main",
      commitSha: landed.landedCommit,
    });
    expect(pushed.delivery.gitDelivery).toEqual(pushed.gitDelivery);
    expect(git(bareDir, "rev-parse", "refs/heads/main")).toBe(landed.landedCommit);

    // Persisted receipt survives server restart.
    await server!.close();
    server = await createFlowServer({ port: 0, dataDir: root });
    const afterRestart = await server.executeCommand({ type: "ticket.epic.delivery.inspect", ...target });
    expect(afterRestart.delivery.gitDelivery).toEqual(pushed.gitDelivery);

    // Non-fast-forward protection when remote main advances independently.
    const remoteHead = pushFromOtherClone(bareDir, root, "teammate-direct", "remote-only.txt", "remote\n");
    commitFile(main, "local-diverge.txt", "local\n");
    const diverged = await server.executeCommand({ type: "ticket.epic.git.status", ...target });
    expect(diverged.canPush).toBe(false);
    expect(diverged.behind).toBe(1);
    expect(diverged.blockReason).toMatch(/非快进|强制推送|落后/);
    await expect(
      server.executeCommand({ type: "ticket.epic.git.push", ...target, revision: diverged.revision })
    ).rejects.toThrow(/非快进|强制推送|落后/);
    expect(git(bareDir, "rev-parse", "refs/heads/main")).toBe(remoteHead);
  }, 120_000);

  it("extracts a clean PR branch from origin/main + landedCommit in a temp worktree, pushes it, persists receipt, and cleans up", async () => {
    const { main, source, wt, project } = await prepare(true);
    const bareDir = attachBareRemote(main, root);
    const run = server!.executeCommand;
    const { ticketEpics, teamTickets } = store.getSnapshot();
    await new GitTicketRepository(root).save(project, { epics: [], tickets: [] }, { epics: ticketEpics, tickets: teamTickets });

    await run({
      type: "project.update",
      projectId: project.id,
      gitDeliveryPolicy: { uploadMode: "branch_pr", remoteName: "origin", branchPrefix: "feat/" },
    });

    // Advance remote origin/main independently AND add an unrelated local-only commit on local main.
    const remoteMainHead = pushFromOtherClone(bareDir, root, "teammate-pr", "remote-base.txt", "from origin/main\n");
    commitFile(main, "unrelated-local.txt", "must not leak into PR\n");
    commitFile(source, "epic-clean.txt", "only epic feature\n");

    const { delivery: landed } = await run({
      type: "ticket.epic.land",
      ...target,
      mode: "squash",
      cleanupWorktree: true,
    });
    expect(landed).toMatchObject({ status: "landed", cleanedUp: true });
    expect(existsSync(source)).toBe(false);
    expect(store.getWorktree(wt.id)).toBeUndefined();
    const localMainBefore = git(main, "rev-parse", "HEAD");

    const preflight = await run({ type: "ticket.epic.git.status", ...target });
    expect(preflight).toMatchObject({
      strategy: "cherry_pick_pr",
      selectedRemote: "origin",
      targetBranch: "feat/e-03",
      suggestedBranch: "feat/e-03",
      landedCommit: landed.landedCommit,
      remoteDefaultCommit: remoteMainHead,
      canPush: true,
    });

    // Policy intercepts pushing default branch or wrong prefix.
    const blockedMain = await run({ type: "ticket.epic.git.status", ...target, targetBranch: "main" });
    expect(blockedMain.canPush).toBe(false);
    expect(blockedMain.blockReason).toMatch(/branch_pr|主分支/);

    const worktreesBefore = git(main, "worktree", "list", "--porcelain");
    const pushed = await run({
      type: "ticket.epic.git.push",
      ...target,
      revision: preflight.revision,
    });
    expect(pushed.strategy).toBe("cherry_pick_pr");
    expect(pushed.gitDelivery).toMatchObject({
      remote: "origin",
      branch: "feat/e-03",
    });
    expect(pushed.delivery.gitDelivery).toEqual(pushed.gitDelivery);

    // Remote PR branch is cleanly based on latest origin/main and contains ONLY the epic commit.
    const prHead = git(bareDir, "rev-parse", "refs/heads/feat/e-03");
    expect(prHead).toBe(pushed.gitDelivery.commitSha);
    expect(git(bareDir, "rev-parse", `${prHead}^`)).toBe(remoteMainHead);
    expect(git(bareDir, "show", `${prHead}:epic-clean.txt`)).toBe("only epic feature");
    expect(git(bareDir, "show", `${prHead}:remote-base.txt`)).toBe("from origin/main");
    expect(() => git(bareDir, "show", `${prHead}:unrelated-local.txt`)).toThrow();

    // Local main is untouched and no temporary worktree remains registered.
    expect(git(main, "rev-parse", "HEAD")).toBe(localMainBefore);
    expect(git(main, "worktree", "list", "--porcelain")).toBe(worktreesBefore);

    // Persisted receipt survives server restart.
    await server!.close();
    server = await createFlowServer({ port: 0, dataDir: root });
    const afterRestart = await server.executeCommand({ type: "ticket.epic.delivery.inspect", ...target });
    expect(afterRestart.delivery.gitDelivery).toEqual(pushed.gitDelivery);

    // Verify compareUrl generation for hosted remote URLs in cherry_pick_pr preflight (without external network).
    git(main, "remote", "add", "hosted", "https://127.0.0.1:1/acme/flow.git");
    git(main, "update-ref", "refs/remotes/hosted/main", remoteMainHead);
    const hostedStatus = await server.executeCommand({
      type: "ticket.epic.git.status",
      ...target,
      remote: "hosted",
      targetBranch: "feat/e-03",
    });
    expect(hostedStatus.compareUrl).toBe("https://127.0.0.1:1/acme/flow/compare/main...feat/e-03");
  }, 120_000);

  it("handles 2-parent merge landedCommit and protects against cherry-pick conflicts without leaking temp worktrees", async () => {
    const { main, source, project } = await prepare(true);
    const bareDir = attachBareRemote(main, root);
    const run = server!.executeCommand;

    await run({
      type: "project.update",
      projectId: project.id,
      gitDeliveryPolicy: { uploadMode: "branch_pr", remoteName: "origin" },
    });

    // Land a 2-parent merge commit touching `file`.
    commitFile(source, file, "epic content\n");
    const { delivery: landed } = await run({
      type: "ticket.epic.land",
      ...target,
      mode: "merge",
      cleanupWorktree: true,
    });
    expect(landed).toMatchObject({ status: "landed", mode: "merge", cleanedUp: true });
    expect(git(main, "rev-list", "--parents", "-n", "1", landed.landedCommit!).split(/\s+/)).toHaveLength(3);

    // First: push cleanly while origin/main has no conflict (verifies -m 1 merge cherry-pick).
    const cleanStatus = await run({ type: "ticket.epic.git.status", ...target, targetBranch: "flow/e-03-clean" });
    expect(cleanStatus.canPush).toBe(true);
    const cleanPush = await run({
      type: "ticket.epic.git.push",
      ...target,
      targetBranch: "flow/e-03-clean",
      revision: cleanStatus.revision,
    });
    expect(git(bareDir, "show", `${cleanPush.gitDelivery.commitSha}:${file}`)).toBe("epic content");

    // Second: remote origin/main modifies the exact same file -> conflict protection!
    pushFromOtherClone(bareDir, root, "teammate-conflict", file, "conflicting origin/main content\n");
    const worktreesBefore = git(main, "worktree", "list", "--porcelain");
    const conflictStatus = await run({
      type: "ticket.epic.git.status",
      ...target,
      targetBranch: "flow/e-03-conflict",
    });
    expect(conflictStatus.canPush).toBe(false);
    expect(conflictStatus.conflictFiles).toEqual([file]);
    expect(conflictStatus.blockReason).toMatch(/冲突/);

    await expect(
      run({
        type: "ticket.epic.git.push",
        ...target,
        targetBranch: "flow/e-03-conflict",
      })
    ).rejects.toThrow(/冲突/);
    expect(() => git(bareDir, "rev-parse", "--verify", "refs/heads/flow/e-03-conflict")).toThrow();
    expect(git(main, "worktree", "list", "--porcelain")).toBe(worktreesBefore);
  }, 120_000);

  it("rebases an unlanded branch_pr worktree onto latest origin/main, runs verifyCommand, pushes PR branch without polluting local main, and blocks conflicts/verify failures", async () => {
    const { main, initial, source, project } = await prepare(true);
    const bareDir = attachBareRemote(main, root);
    const run = server!.executeCommand;

    await run({
      type: "project.update",
      projectId: project.id,
      gitDeliveryPolicy: { uploadMode: "branch_pr", remoteName: "origin", branchPrefix: "feat/" },
    });

    // Pollute local main working directory (must remain completely untouched by worktree_pr!).
    writeFileSync(join(main, "main-local-draft.txt"), "do not touch main\n");

    // Remote origin/main advances independently.
    const remoteMainHead = pushFromOtherClone(bareDir, root, "teammate-wt-pr", "remote-upstream.txt", "upstream\n");

    // Epic worktree commits its own feature + configures a verifyCommand requiring BOTH remote-upstream.txt and epic-wt.txt.
    commitFile(source, "epic-wt.txt", "epic worktree change\n");
    await run({
      type: "ticket.epic.policy.set",
      ...target,
      policy: {
        verifyCommand: `node -e "const fs=require('fs');fs.accessSync('remote-upstream.txt');fs.accessSync('epic-wt.txt')"`,
      },
    });

    const preflight = await run({ type: "ticket.epic.git.status", ...target });
    expect(preflight).toMatchObject({
      strategy: "worktree_pr",
      selectedRemote: "origin",
      targetBranch: "feat/e-03",
      needsRebase: true,
      remoteDefaultCommit: remoteMainHead,
      canPush: true,
    });
    expect(preflight.verifyCommands).toHaveLength(1);

    const pushed = await run({
      type: "ticket.epic.git.push",
      ...target,
      revision: preflight.revision,
    });
    expect(pushed.strategy).toBe("worktree_pr");
    expect(pushed.rebased).toBe(true);
    expect(pushed.gitDelivery).toMatchObject({
      remote: "origin",
      branch: "feat/e-03",
    });

    // Verify bare remote has the rebased commit on top of origin/main.
    const prHead = git(bareDir, "rev-parse", "refs/heads/feat/e-03");
    expect(prHead).toBe(pushed.gitDelivery.commitSha);
    expect(git(bareDir, "rev-parse", `${prHead}^`)).toBe(remoteMainHead);
    expect(git(bareDir, "show", `${prHead}:epic-wt.txt`)).toBe("epic worktree change");
    expect(git(bareDir, "show", `${prHead}:remote-upstream.txt`)).toBe("upstream");

    // Local main was NEVER touched or polluted!
    expect(git(main, "rev-parse", "HEAD")).toBe(initial);
    expect(readFileSync(join(main, "main-local-draft.txt"), "utf8")).toBe("do not touch main\n");
    expect(existsSync(join(main, "epic-wt.txt"))).toBe(false);

    // Verify failing verifyCommand after rebase blocks push even on retry.
    const remoteMainHead2 = pushFromOtherClone(bareDir, root, "teammate-wt-pr-2", "remote-upstream-2.txt", "v2\n");
    await run({
      type: "ticket.epic.policy.set",
      ...target,
      policy: { verifyCommand: `node -e "process.exit(9)"` },
    });
    const statusBeforeFail = await run({
      type: "ticket.epic.git.status",
      ...target,
      targetBranch: "feat/e-03-v2",
    });
    expect(statusBeforeFail.needsRebase).toBe(true);
    await expect(
      run({
        type: "ticket.epic.git.push",
        ...target,
        targetBranch: "feat/e-03-v2",
        revision: statusBeforeFail.revision,
      })
    ).rejects.toThrow(/变基后验收失败 \(exit 9\)/);
    // Even though rebase already moved HEAD onto remoteMainHead2, retrying push must STILL run verify and fail!
    expect(git(source, "rev-parse", "HEAD^")).toBe(remoteMainHead2);
    await expect(
      run({
        type: "ticket.epic.git.push",
        ...target,
        targetBranch: "feat/e-03-v2",
      })
    ).rejects.toThrow(/变基后验收失败 \(exit 9\)/);
    expect(() => git(bareDir, "rev-parse", "--verify", "refs/heads/feat/e-03-v2")).toThrow();

    // Verify rebase conflict against origin/main is blocked cleanly.
    commitFile(source, file, "local conflicting edit\n");
    pushFromOtherClone(bareDir, root, "teammate-wt-conflict", file, "remote conflicting edit\n");
    const conflictPreflight = await run({
      type: "ticket.epic.git.status",
      ...target,
      targetBranch: "feat/e-03-v3",
    });
    expect(conflictPreflight.canPush).toBe(false);
    expect(conflictPreflight.conflictFiles).toEqual([file]);
    expect(conflictPreflight.blockReason).toMatch(/冲突/);
  }, 120_000);
});

describe("Epic PR creation with Conventional Commits and remote PR detection (E-23-T1)", () => {
  function attachMockGithubRemote(main: string, rootDir: string, repo = "acme/flow") {
    const bareDir = join(rootDir, "github-remote.git");
    mkdirSync(bareDir, { recursive: true });
    git(bareDir, "init", "--bare", "--initial-branch=main", "--template=");
    const remoteUrl = `https://github.com/${repo}.git`;
    const bareUrl = bareDir.replace(/\\/g, "/");
    git(main, "remote", "add", "origin", remoteUrl);
    git(main, "config", `url.${bareUrl}.insteadOf`, remoteUrl);
    git(main, "push", "-u", "origin", "main");
    return bareDir;
  }

  it("generates fix(tickets) for all-bug epics and feat(tickets) for mixed epics with multi-commit body and special-char safety", async () => {
    const apiCalls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
    const createdPrs: Array<{
      number: number;
      state: "OPEN" | "MERGED" | "CLOSED";
      title: string;
      isDraft: boolean;
      headRefName: string;
      baseRefName: string;
      headRefOid: string;
      isCrossRepository: boolean;
      headRepository: { nameWithOwner: string };
      createdAt: string;
    }> = [];

    const mockApi: GithubApi = async req => {
      apiCalls.push(req);
      if (req.path === "graphql") {
        const vars = (req.body.variables ?? {}) as { source?: string; base?: string };
        return {
          data: {
            repository: {
              nameWithOwner: "acme/flow",
              pullRequests: {
                nodes: createdPrs.filter(p => p.headRefName === vars.source && p.baseRefName === vars.base),
              },
            },
          },
        };
      }
      if (req.method === "POST" && req.path === "repos/acme/flow/pulls") {
        const head = String(req.body.head ?? "");
        const base = String(req.body.base ?? "");
        const title = String(req.body.title ?? "");
        const draft = Boolean(req.body.draft);
        const headSha = git(bareDir, "rev-parse", `refs/heads/${head}`);
        const pr = {
          number: 84,
          state: "OPEN" as const,
          title,
          isDraft: draft,
          headRefName: head,
          baseRefName: base,
          headRefOid: headSha,
          isCrossRepository: false,
          headRepository: { nameWithOwner: "acme/flow" },
          createdAt: "2026-12-30T15:00:00.000Z",
        };
        createdPrs.push(pr);
        return {
          number: pr.number,
          title: pr.title,
          draft: pr.isDraft,
          head: { sha: headSha },
          base: { ref: base },
          created_at: pr.createdAt,
        };
      }
      throw new Error(`Unexpected GitHub API request: ${req.method} ${req.path}`);
    };

    const { main, source, wt, project } = await prepare(true, mockApi);
    const bareDir = attachMockGithubRemote(main, root);
    const run = server!.executeCommand;

    const maliciousTitle = '修复 $(touch /tmp/pwned) `whoami` "双引号" \'单引号\'; rm -rf /\n换行\0控制';
    const { ticketEpics: [epic], teamTickets: [first] } = store.getSnapshot();
    const bugTickets = [
      { ...first, id: "E-03-T1", title: "修复标题 $(id)", kind: "bug" as const, status: "done" as const },
      { ...first, id: "E-03-T2", title: "修复回显 `uname`", kind: "bug" as const, status: "done" as const },
    ];
    const updatedEpics = [{ ...epic, title: maliciousTitle, summary: "避免 shell 注入与分支名标题" }];
    await new GitTicketRepository(root).save(
      project,
      { epics: [], tickets: [] },
      { epics: updatedEpics, tickets: bugTickets },
    );
    store.replaceTickets(
      project.id,
      updatedEpics,
      bugTickets,
      "test.setup",
    );

    // Multi-commit epic branch (previously caused gh pr create --fill to use branch name as title)
    commitFile(source, "bug-1.txt", "fix 1\n");
    const headSha = commitFile(source, "bug-2.txt", "fix 2\n");

    const bugPreflight = await run({ type: "ticket.epic.git.status", ...target });
    expect(bugPreflight.githubRepo).toBe("acme/flow");
    expect(bugPreflight.pullRequest).toBeUndefined();
    expect(bugPreflight.suggestedPrTitle).toMatch(/^fix\(tickets\): /);
    expect(bugPreflight.suggestedPrTitle).toContain("(E-03)");
    expect(bugPreflight.suggestedPrTitle).not.toContain(wt.branch);
    expect(bugPreflight.suggestedPrTitle).not.toMatch(/[\r\n\0]/);
    expect(bugPreflight.suggestedPrBody).toContain("E-03-T1");
    expect(bugPreflight.suggestedPrBody).toContain("E-03-T2");
    expect(bugPreflight.suggestedPrBody).toContain("bug-1.txt");
    expect(bugPreflight.suggestedPrBody).toContain("bug-2.txt");

    // Verify mixed tickets switch prefix from fix -> feat
    expect(
      buildEpicPrTitle({ id: "E-21", title: "飞书单子体验升级" }, [{ kind: "bug" }, { kind: "feature" }]),
    ).toBe("feat(tickets): 飞书单子体验升级 (E-21)");
    expect(
      buildEpicPrTitle({ id: "E-23", title: "全部是缺陷修复" }, [{ kind: "bug" }, { kind: "bug" }]),
    ).toBe("fix(tickets): 全部是缺陷修复 (E-23)");
    expect(() => validatePullRequestDraft("line1\nline2", "body", false)).toThrow(/单行 PR 标题/);
    expect(() => validatePullRequestDraft("bad\0title", "body", false)).toThrow(/单行 PR 标题/);

    // Push & create PR safely via server GitHub API with special characters preserved verbatim in JSON body
    const pushed = await run({
      type: "ticket.epic.git.push",
      ...target,
      revision: bugPreflight.revision,
      createPr: true,
      prTitle: bugPreflight.suggestedPrTitle,
      prBody: bugPreflight.suggestedPrBody,
      prDraft: false,
    });
    expect(pushed.pullRequest).toMatchObject({
      number: 84,
      state: "OPEN",
      url: "https://github.com/acme/flow/pull/84",
      title: bugPreflight.suggestedPrTitle,
      headBranch: wt.branch,
      baseBranch: "main",
      headSha,
    });
    expect(pushed.delivery.pullRequest).toEqual(pushed.pullRequest);

    const postCall = apiCalls.find(c => c.method === "POST" && c.path === "repos/acme/flow/pulls");
    expect(postCall?.body).toMatchObject({
      title: bugPreflight.suggestedPrTitle,
      body: bugPreflight.suggestedPrBody,
      head: wt.branch,
      base: "main",
      draft: false,
    });

    // Persisted PR receipt survives restart and echoes on inspect & git.status
    await server!.close();
    server = await createFlowServer({ port: 0, dataDir: root, githubApi: mockApi });
    const inspected = await server.executeCommand({ type: "ticket.epic.delivery.inspect", ...target });
    expect(inspected.delivery.pullRequest).toMatchObject({
      number: 84,
      state: "OPEN",
      url: "https://github.com/acme/flow/pull/84",
    });

    const afterStatus = await server.executeCommand({ type: "ticket.epic.git.status", ...target });
    expect(afterStatus.pullRequest).toMatchObject({
      number: 84,
      state: "OPEN",
      url: "https://github.com/acme/flow/pull/84",
    });

    // Re-calling createPr when PR #84 already exists is idempotent and does NOT create a second PR
    const postCountBefore = apiCalls.filter(c => c.path === "repos/acme/flow/pulls").length;
    const retry = await server.executeCommand({
      type: "ticket.epic.git.push",
      ...target,
      revision: afterStatus.revision,
      createPr: true,
      prTitle: afterStatus.suggestedPrTitle,
      prBody: afterStatus.suggestedPrBody,
    });
    expect(retry.pullRequest?.number).toBe(84);
    expect(apiCalls.filter(c => c.path === "repos/acme/flow/pulls")).toHaveLength(postCountBefore);
  }, 90_000);

  it("detects an externally created remote PR during delivery preflight inspect", async () => {
    const existingPr = {
      number: 91,
      state: "OPEN" as const,
      title: "feat(tickets): 外部已建 PR (E-03)",
      isDraft: false,
      headRefName: "",
      baseRefName: "main",
      headRefOid: "",
      isCrossRepository: false,
      headRepository: { nameWithOwner: "acme/flow" },
      createdAt: "2026-12-30T16:00:00.000Z",
    };
    const mockApi: GithubApi = async req => {
      if (req.path === "graphql") {
        return {
          data: {
            repository: {
              nameWithOwner: "acme/flow",
              pullRequests: { nodes: [existingPr] },
            },
          },
        };
      }
      throw new Error(`Unexpected GitHub API call: ${req.method} ${req.path}`);
    };

    const { main, source, wt, service } = await prepare(false, mockApi);
    attachMockGithubRemote(main, root);
    const head = commitFile(source, "external-pr.txt", "already pushed\n");
    existingPr.headRefName = wt.branch;
    existingPr.headRefOid = head;

    const delivery = await service.inspect(target);
    expect(delivery.status).toBe("ready");
    expect(delivery.pullRequest).toMatchObject({
      number: 91,
      state: "OPEN",
      title: "feat(tickets): 外部已建 PR (E-03)",
      url: "https://github.com/acme/flow/pull/91",
      headBranch: wt.branch,
      baseBranch: "main",
      headSha: head,
    });
  }, 60_000);
});

describe("semantic epic branch guard (E-20-T1)", () => {
  it("allows archiving both legacy flow/epic-* and semantic flow/(feature|bug)-e-* branches while rejecting unmanaged branches", async () => {
    expect(isManagedEpicBranch("flow/feature-e-03-auth-login-a1b2c3")).toBe(true);
    expect(isManagedEpicBranch("flow/bug-e-05-a1b2c3")).toBe(true);
    expect(isManagedEpicBranch("flow/bug-e-05-t1-fix-crash-a1b2c3")).toBe(true);
    expect(isManagedEpicBranch("flow/epic-e-03-a1b2c3")).toBe(true);
    expect(isManagedEpicBranch("flow/epic-e-15")).toBe(true);

    expect(isManagedEpicBranch("main")).toBe(false);
    expect(isManagedEpicBranch("feature/e-03-login")).toBe(false);
    expect(isManagedEpicBranch("bug/e-05-fix")).toBe(false);
    expect(isManagedEpicBranch("flow-tickets")).toBe(false);
    expect(isManagedEpicBranch("flow/manual-branch")).toBe(false);
    expect(isManagedEpicBranch("flow/feature-custom-a1b2c3")).toBe(false);
    expect(isManagedEpicBranch("flow/bug-other-a1b2c3")).toBe(false);
    expect(isManagedEpicBranch("flow/epic-")).toBe(false);
    expect(isManagedEpicBranch("flow/feature-e-03--bad")).toBe(false);
    expect(isManagedEpicBranch("flow/feature-e-03/nested")).toBe(false);
    expect(isManagedEpicBranch("flow/epic-e-03..bad")).toBe(false);

    const memStore = new FlowSqliteStore(":memory:");
    try {
      const now = new Date().toISOString();
      const dates = { createdAt: now, updatedAt: now };
      const project: ProjectRecord = {
        id: "proj-guard",
        name: "guard-test",
        defaultBranch: "main",
        isGitRepo: true,
        repoPath: "/repo",
        ...dates,
      };
      const base: WorktreeRecord = {
        id: "base",
        projectId: project.id,
        name: "main",
        branch: "main",
        baseRef: "main",
        baseCommit: "base-sha",
        path: "/repo",
        isMainCheckout: true,
        status: "ready",
        ...dates,
      };
      memStore.upsertProjectWithMainWorktree(project, base);

      const makeWt = (id: string, name: string, branch: string): WorktreeRecord => ({
        id,
        projectId: project.id,
        name,
        branch,
        baseRef: "main",
        baseCommit: "base-sha",
        path: `/trees/${id}`,
        isMainCheckout: false,
        parentWorktreeId: base.id,
        status: "ready",
        ...dates,
      });

      const legacyWt = makeWt("wt-legacy", "epic-e-03", "flow/epic-e-03-a1b2c3");
      const featureWt = makeWt("wt-feature", "feature/E-04 · 鉴权重构", "flow/feature-e-04-auth-b2c3d4");
      const bugWt = makeWt("wt-bug", "bug/E-05-T1 · 修复白屏", "flow/bug-e-05-t1-c3d4e5");
      const unmanagedFlowWt = makeWt("wt-unmanaged", "manual-sandbox", "flow/manual-sandbox-d4e5f6");
      const nonFlowWt = makeWt("wt-nonflow", "external-feature", "feature/e-07-external");

      for (const item of [legacyWt, featureWt, bugWt, unmanagedFlowWt, nonFlowWt]) {
        memStore.insertWorktree(item);
      }

      const epicBase = { projectId: project.id, summary: "归档护栏", createdBy: "me", ...dates };
      const ticketBase = {
        projectId: project.id,
        title: "子单",
        priority: "P1" as const,
        status: "done" as const,
        useCase: "归档护栏",
        dependsOn: [] as string[],
        acceptance: [],
        ...dates,
      };
      memStore.replaceTickets(
        project.id,
        [
          { ...epicBase, id: "E-03", title: "历史母单" },
          { ...epicBase, id: "E-04", title: "鉴权重构" },
          { ...epicBase, id: "E-05", title: "修复白屏" },
          { ...epicBase, id: "E-06", title: "非托管流分支" },
          { ...epicBase, id: "E-07", title: "非 Flow 分支" },
        ],
        [
          { ...ticketBase, epicId: "E-03", id: "E-03-T1", worktreeId: legacyWt.id, branch: legacyWt.branch },
          { ...ticketBase, epicId: "E-04", id: "E-04-T1", worktreeId: featureWt.id, branch: featureWt.branch },
          { ...ticketBase, epicId: "E-05", id: "E-05-T1", worktreeId: bugWt.id, branch: bugWt.branch },
          { ...ticketBase, epicId: "E-06", id: "E-06-T1", worktreeId: unmanagedFlowWt.id, branch: unmanagedFlowWt.branch },
          { ...ticketBase, epicId: "E-07", id: "E-07-T1", worktreeId: nonFlowWt.id, branch: nonFlowWt.branch },
        ],
        "test.setup",
      );

      const removeIsolatedWorktree = vi.fn(async () => {});
      const deleteLandedBranch = vi.fn(async () => {});
      const mockManager = {
        assertManagedPath: vi.fn(),
        deliveryRef: vi.fn(async () => ({
          ref: "refs/heads/main",
          branch: "main",
          head: "main-head",
          tree: "main-tree",
          commonDir: "/repo/.git",
        })),
        deliveryCheckout: vi.fn(async (w: WorktreeRecord) => ({
          head: `${w.id}-head`,
          tree: `${w.id}-tree`,
          gitDir: `/repo/.git/worktrees/${w.id}`,
          commonDir: "/repo/.git",
          dirty: false,
        })),
        hasCommitsSinceBase: vi.fn(async () => true),
        arePatchesAbsorbed: vi.fn(async () => true),
        removeIsolatedWorktree,
        deleteLandedBranch,
      } as unknown as GitWorktreeManager;
      const guardService = new EpicDeliveryService(memStore, mockManager);

      const legacyArchived = await guardService.cleanupEpic({ projectId: project.id, epicId: "E-03" });
      expect(legacyArchived).toMatchObject({ status: "landed", cleanedUp: true, branch: legacyWt.branch });
      expect(memStore.getWorktree(legacyWt.id)).toBeUndefined();

      const featureArchived = await guardService.cleanupEpic({ projectId: project.id, epicId: "E-04" });
      expect(featureArchived).toMatchObject({ status: "landed", cleanedUp: true, branch: featureWt.branch });
      expect(memStore.getWorktree(featureWt.id)).toBeUndefined();

      const bugArchived = await guardService.cleanupEpic({ projectId: project.id, epicId: "E-05" });
      expect(bugArchived).toMatchObject({ status: "landed", cleanedUp: true, branch: bugWt.branch });
      expect(memStore.getWorktree(bugWt.id)).toBeUndefined();

      expect(removeIsolatedWorktree).toHaveBeenCalledTimes(3);
      expect(deleteLandedBranch).toHaveBeenCalledTimes(3);

      await expect(guardService.cleanupEpic({ projectId: project.id, epicId: "E-06" })).rejects.toThrow(
        /仅支持一键归档清理/,
      );
      expect(memStore.getWorktree(unmanagedFlowWt.id)).toBeDefined();

      await expect(guardService.cleanupEpic({ projectId: project.id, epicId: "E-07" })).rejects.toThrow(
        /仅支持一键归档清理/,
      );
      expect(memStore.getWorktree(nonFlowWt.id)).toBeDefined();

      // Force remote-PR archive MUST still reject unmanaged branches
      await expect(
        guardService.cleanupEpic({ projectId: project.id, epicId: "E-06", forceRemoteMerged: true }),
      ).rejects.toThrow(/仅支持一键归档清理/);
      await expect(
        guardService.cleanupEpic({ projectId: project.id, epicId: "E-07", forceRemoteMerged: true }),
      ).rejects.toThrow(/仅支持一键归档清理/);
      expect(memStore.getWorktree(unmanagedFlowWt.id)).toBeDefined();
      expect(memStore.getWorktree(nonFlowWt.id)).toBeDefined();

      expect(removeIsolatedWorktree).toHaveBeenCalledTimes(3);
      expect(deleteLandedBranch).toHaveBeenCalledTimes(3);
    } finally {
      memStore.close();
    }
  });

  it("force-archives a conflicted managed worktree after remote PR squash merge without modifying main checkout, while still refusing dirty trees", async () => {
    const { main, source, wt, service } = await prepare(true);
    const run = server!.executeCommand;

    // 1. Epic worktree commits its change
    commitFile(source, file, "epic pr version\n");
    // 2. Simulate remote PR squash merged into main AND a later main commit modifying the same file
    //    so local merge preview conflicts!
    const mainHead = commitFile(main, file, "squashed pr + follow-up main edit\n");
    const mainBefore = snapshot(main);

    expect(await service.inspect(target)).toMatchObject({
      status: "conflict",
      worktreeId: wt.id,
      branch: wt.branch,
      conflictFiles: [file],
    });

    // Normal cleanup (without forceRemoteMerged) MUST refuse
    await expect(run({ type: "ticket.epic.cleanup", ...target })).rejects.toThrow(/冲突|拒绝清理/);
    expect(existsSync(source)).toBe(true);
    expect(store.getWorktree(wt.id)).toBeDefined();

    // Dirty isolated worktree MUST still be refused even with forceRemoteMerged: true
    writeFileSync(join(source, "uncommitted.txt"), "local draft\n");
    await expect(
      run({ type: "ticket.epic.cleanup", ...target, forceRemoteMerged: true }),
    ).rejects.toThrow(/未提交/);
    expect(existsSync(source)).toBe(true);
    rmSync(join(source, "uncommitted.txt"));

    // Explicit forceRemoteMerged: true removes ONLY managed worktree & branch without touching main
    const { delivery: archived } = await run({
      type: "ticket.epic.cleanup",
      ...target,
      forceRemoteMerged: true,
    });
    expect(archived).toMatchObject({
      status: "landed",
      landedSource: "remote_pr_confirmed",
      landedCommit: mainHead,
      cleanedUp: true,
      branch: wt.branch,
    });
    expect(existsSync(source)).toBe(false);
    expect(store.getWorktree(wt.id)).toBeUndefined();
    expect(git(main, "branch", "--list", wt.branch)).toBe("");
    // Main checkout, index, status, content & HEAD are 100% untouched (only the managed epic branch ref was removed)
    expect(snapshot(main)).toMatchObject({
      index: mainBefore.index,
      status: mainBefore.status,
      content: mainBefore.content,
    });
    expect(git(main, "rev-parse", "HEAD")).toBe(mainHead);
    expect(git(main, "rev-parse", "refs/heads/main")).toBe(mainHead);
    // Future inspect reports landed & cleanedUp
    expect(await service.inspect(target)).toMatchObject({
      status: "landed",
      landedSource: "remote_pr_confirmed",
      cleanedUp: true,
    });
  });

  it("force-archives a managed worktree when source.baseRef was deleted locally by falling back to defaultBranch or skipping baseRef check (E-23)", async () => {
    const { main, source, wt, service, project } = await prepare(true);
    const run = server!.executeCommand;

    // Create a temporary base branch, point source.baseRef to it, commit epic work, then delete the base branch locally
    git(main, "branch", "flow/deleted-base-e-22");
    store.db.prepare("UPDATE worktrees SET base_ref = ? WHERE id = ?").run("flow/deleted-base-e-22", wt.id);
    commitFile(source, "e23-feature.txt", "remote pr merged content\n");
    git(main, "branch", "-D", "flow/deleted-base-e-22");

    const mainHead = git(main, "rev-parse", "HEAD");
    const mainBefore = snapshot(main);

    // Normal cleanup (without forceRemoteMerged) MUST fail due to missing baseRef
    await expect(run({ type: "ticket.epic.cleanup", ...target })).rejects.toThrow(/找不到目标分支引用/);
    expect(existsSync(source)).toBe(true);
    expect(store.getWorktree(wt.id)).toBeDefined();

    // Force remote-PR archive falls back to project.defaultBranch ("main"), removes worktree & managed branch
    const { delivery: archived } = await run({
      type: "ticket.epic.cleanup",
      ...target,
      forceRemoteMerged: true,
    });
    expect(archived).toMatchObject({
      status: "landed",
      landedSource: "remote_pr_confirmed",
      baseBranch: "main",
      baseCommit: mainHead,
      landedCommit: mainHead,
      cleanedUp: true,
      branch: wt.branch,
    });
    expect(existsSync(source)).toBe(false);
    expect(store.getWorktree(wt.id)).toBeUndefined();
    expect(git(main, "branch", "--list", wt.branch)).toBe("");
    expect(snapshot(main)).toMatchObject({
      index: mainBefore.index,
      status: mainBefore.status,
      content: mainBefore.content,
    });
    expect(await service.inspect(target)).toMatchObject({
      status: "landed",
      landedSource: "remote_pr_confirmed",
      cleanedUp: true,
    });

    // Edge case: even when defaultBranch ref is also absent locally, forceRemoteMerged skips strict baseRef check
    const wt2 = await server!.worktrees.createIsolatedWorktree({ project, name: "epic-e-24", parentWorktreeId: "base" });
    store.insertWorktree(wt2);
    store.db.prepare("UPDATE worktrees SET base_ref = ? WHERE id = ?").run("deleted-base-ref", wt2.id);
    store.db.prepare("UPDATE projects SET default_branch = ? WHERE id = ?").run("missing-default-branch", project.id);
    const prevSnap = store.getSnapshot();
    const now = new Date().toISOString();
    store.replaceTickets(
      project.id,
      [
        ...prevSnap.ticketEpics,
        { id: "E-24", projectId: project.id, title: "母单 24", summary: "无主干引用兜底", createdBy: "me", createdAt: now, updatedAt: now },
      ],
      [
        ...prevSnap.teamTickets,
        {
          id: "E-24-T1",
          epicId: "E-24",
          projectId: project.id,
          title: "子单 24",
          priority: "P1",
          status: "done",
          useCase: "跳过缺失 baseRef 校验",
          dependsOn: [],
          acceptance: [],
          worktreeId: wt2.id,
          branch: wt2.branch,
          createdAt: now,
          updatedAt: now,
        },
      ],
      "test.setup",
    );
    commitFile(wt2.path, "e24.txt", "e24\n");
    // Detach main so mainCheckout.branch fallback doesn't exist as refs/heads/(detached) either
    git(main, "checkout", "--detach", mainHead);
    store.setCheckoutBranch("base", "missing-default-branch", mainHead);

    const { delivery: archived2 } = await run({
      type: "ticket.epic.cleanup",
      projectId: project.id,
      epicId: "E-24",
      forceRemoteMerged: true,
    });
    expect(archived2).toMatchObject({
      status: "landed",
      landedSource: "remote_pr_confirmed",
      cleanedUp: true,
      branch: wt2.branch,
    });
    expect(existsSync(wt2.path)).toBe(false);
    expect(store.getWorktree(wt2.id)).toBeUndefined();
    expect(git(main, "branch", "--list", wt2.branch)).toBe("");
    expect(await service.inspect({ projectId: project.id, epicId: "E-24" })).toMatchObject({
      status: "landed",
      landedSource: "remote_pr_confirmed",
      cleanedUp: true,
    });
  });

  it("force-archives dangling worktrees when directory was deleted or is no longer a valid git repository (E-17)", async () => {
    const { main, source, wt, service, project } = await prepare(true);
    const run = server!.executeCommand;

    commitFile(source, "e17-work.txt", "already merged remotely\n");
    const mainHead = git(main, "rev-parse", "HEAD");
    const mainBefore = snapshot(main);

    // Case 1: Worktree directory was manually deleted from disk, leaving a dangling store record & local branch
    rmSync(source, { recursive: true, force: true });
    expect(existsSync(source)).toBe(false);
    expect(store.getWorktree(wt.id)).toBeDefined();
    expect(git(main, "branch", "--list", wt.branch)).toContain(wt.branch);

    // Normal cleanup (without forceRemoteMerged) MUST refuse
    await expect(run({ type: "ticket.epic.cleanup", ...target })).rejects.toThrow();
    expect(store.getWorktree(wt.id)).toBeDefined();

    // Force remote-PR archive skips deliveryCheckout, deletes store record, prunes & cleans local branch
    const { delivery: archivedMissing } = await run({
      type: "ticket.epic.cleanup",
      ...target,
      forceRemoteMerged: true,
    });
    expect(archivedMissing).toMatchObject({
      status: "landed",
      landedSource: "remote_pr_confirmed",
      landedCommit: mainHead,
      cleanedUp: true,
      branch: wt.branch,
    });
    expect(store.getWorktree(wt.id)).toBeUndefined();
    expect(git(main, "branch", "--list", wt.branch)).toBe("");
    expect(snapshot(main)).toMatchObject({
      index: mainBefore.index,
      status: mainBefore.status,
      content: mainBefore.content,
    });
    expect(await service.inspect(target)).toMatchObject({
      status: "landed",
      landedSource: "remote_pr_confirmed",
      cleanedUp: true,
    });

    // Case 2: Worktree directory still exists under managed root, but is no longer a valid git repo (broken/removed .git)
    const wtInvalid = await server!.worktrees.createIsolatedWorktree({
      project,
      name: "epic-e-18",
      parentWorktreeId: "base",
    });
    store.insertWorktree(wtInvalid);
    const prevSnap = store.getSnapshot();
    const now = new Date().toISOString();
    store.replaceTickets(
      project.id,
      [
        ...prevSnap.ticketEpics,
        { id: "E-18", projectId: project.id, title: "母单 18", summary: "损坏工作树目录", createdBy: "me", createdAt: now, updatedAt: now },
      ],
      [
        ...prevSnap.teamTickets,
        {
          id: "E-18-T1",
          epicId: "E-18",
          projectId: project.id,
          title: "子单 18",
          priority: "P1",
          status: "done",
          useCase: "非有效 git 仓库目录容错归档",
          dependsOn: [],
          acceptance: [],
          worktreeId: wtInvalid.id,
          branch: wtInvalid.branch,
          createdAt: now,
          updatedAt: now,
        },
      ],
      "test.setup",
    );
    rmSync(join(wtInvalid.path, ".git"), { recursive: true, force: true });
    expect(existsSync(wtInvalid.path)).toBe(true);
    expect(existsSync(join(wtInvalid.path, ".git"))).toBe(false);

    const { delivery: archivedInvalid } = await run({
      type: "ticket.epic.cleanup",
      projectId: project.id,
      epicId: "E-18",
      forceRemoteMerged: true,
    });
    expect(archivedInvalid).toMatchObject({
      status: "landed",
      landedSource: "remote_pr_confirmed",
      cleanedUp: true,
      branch: wtInvalid.branch,
    });
    expect(store.getWorktree(wtInvalid.id)).toBeUndefined();
    expect(git(main, "branch", "--list", wtInvalid.branch)).toBe("");
    expect(await service.inspect({ projectId: project.id, epicId: "E-18" })).toMatchObject({
      status: "landed",
      landedSource: "remote_pr_confirmed",
      cleanedUp: true,
    });
  });
});
