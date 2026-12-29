import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectRecord, WorktreeRecord } from "@flow/shared";
import { MockAgentAdapter } from "../adapters/cliAdapters.js";
import { FlowSqliteStore } from "../db/sqliteStore.js";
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

async function prepare(withServer = false) {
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
  if (withServer) server = await createFlowServer({ port: 0, dataDir: root });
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
  const service = new EpicDeliveryService(store, manager);
  return { main, initial, wt, source: wt.path, manager, service, project };
}

afterEach(async () => {
  if (server) await server.close();
  else store?.close();
  vi.restoreAllMocks();
  server = undefined;
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 4 });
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
});
