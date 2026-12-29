import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_AGENTS, type TeamTicketRecord, type WorktreeRecord } from "@flow/shared";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import { FlowSqliteStore } from "../db/sqliteStore.js";
import { runGit } from "../git/runGit.js";
import { DeliveryConflictError, GitWorktreeManager } from "../git/worktreeManager.js";
import type { AgentSessionService } from "../sessions/agentSessionService.js";
import { runCommand } from "../workflow/runCommand.js";
import { EpicAutoRunner } from "./epicAutoRunner.js";
import { EpicDeliveryService } from "./epicDeliveryService.js";
import { TicketService } from "./ticketService.js";

vi.mock("../git/runGit.js", () => ({ runGit: vi.fn() }));
vi.mock("../workflow/runCommand.js", () => ({ runCommand: vi.fn() }));

const target = { projectId: "project", epicId: "E-03" };
const pass = { ok: true, exitCode: 0, stdout: "", stderr: "" };
const fail = { ...pass, ok: false, exitCode: 1, stderr: "\x1b[31mFAIL\x1b[0m test.ts\nAssertionError: broken" };

// Exercise the real runner, ticket persistence, policy, locks and gates. Git
// and the agent are simulated so no checkout or user identity is needed.
function setup(items: Partial<TeamTicketRecord>[] = [{}], git = true) {
  const root = mkdtempSync(join(tmpdir(), "flow-runner-"));
  const source = join(root, "isolated");
  mkdirSync(join(source, ".git"), { recursive: true });
  const store = new FlowSqliteStore(":memory:");
  const dates = { createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  const main: WorktreeRecord = {
    ...dates, id: "base", projectId: target.projectId, path: root, name: "main", branch: "main",
    baseRef: "main", baseCommit: "base", isMainCheckout: true, status: "ready",
  };
  const wt = { ...main, id: "epic", path: source, branch: "flow/epic", isMainCheckout: false, parentWorktreeId: main.id };
  store.upsertProjectWithMainWorktree({
    ...dates, name: "project", id: target.projectId, repoPath: root, defaultBranch: "main", isGitRepo: git,
  }, main);
  if (git) store.insertWorktree(wt);
  store.replaceTickets(target.projectId, [{
    ...dates, id: target.epicId, projectId: target.projectId, title: "自动合入", summary: "test", createdBy: "local",
  }], items.map((item, i) => ({
    ...target, ...dates, id: "E-03-T" + (i + 1), title: "任务 " + (i + 1), status: "open", priority: "P1",
    dependsOn: [], acceptance: [{ id: "check", text: "test", checked: false }], useCase: "test",
    worktreeId: git ? wt.id : undefined, verifyCommand: "test " + (i + 1), ...item,
  })), "test.setup");
  const log: string[] = [];
  const state = { dirty: false, baseDirty: false, head: "base", edits: true };
  const worktrees = {
    deliveryCheckout: vi.fn(async (w: WorktreeRecord) => {
      const head = w.isMainCheckout ? "base" : state.head;
      return { head, tree: head, dirty: w.isMainCheckout ? state.baseDirty : state.dirty };
    }),
    previewDelivery: vi.fn(async () => ({ sourceTree: state.head, tree: state.head })),
    landDelivery: vi.fn<GitWorktreeManager["landDelivery"]>(async () => ({ head: state.head, commit: "merged" })),
    removeIsolatedWorktree: vi.fn(),
    deleteLandedBranch: vi.fn(),
  };
  const manager = worktrees as unknown as GitWorktreeManager;
  vi.mocked(runGit).mockReset().mockImplementation(async (cwd, args) => {
    expect(cwd).toBe(source);
    log.push(args.join(" "));
    if (args[0] === "commit") {
      state.dirty = false;
      state.head += "+1";
    }
    return { stdout: "", stderr: "" };
  });
  vi.mocked(runCommand).mockReset().mockImplementation(async (cwd, command) => {
    expect(cwd).toBe(git ? source : root);
    log.push(command);
    return pass;
  });
  let sessionNumber = 0;
  const sessions = {
    createSession: async () => ({ session: { id: "session-" + ++sessionNumber } }),
    sendMessage: vi.fn(async () => { state.dirty = state.edits; }),
    waitForTurnIdle: async () => ({ status: "idle" }),
    listMessages: () => [{ role: "assistant", status: "completed" }],
    abortTurn: vi.fn(),
  };
  const agents = { settings: { settings: DEFAULT_AGENTS, agents: [] } } as unknown as AgentAdapterRegistry;
  const chat = sessions as unknown as AgentSessionService;
  const tickets = new TicketService(store, {
    load: async () => {
      const snap = store.getSnapshot();
      return { epics: snap.ticketEpics, tickets: snap.teamTickets };
    },
    save: vi.fn(), sync: vi.fn(),
  }, manager, chat, agents);
  const locks = new Set<string>();
  const delivery = new EpicDeliveryService(store, manager, locks, {
    ensureIdle(id, owner) {
      if (runner.isWorktreeBusy(id, owner)) throw new Error("busy");
    },
  });
  const runner = new EpicAutoRunner(store, tickets, manager, chat, agents, { onStateChanged: vi.fn() }, { delivery, maxVerifyRetries: 0 });
  store.setEpicAutoRunsProvider(() => runner.list());
  onTestFinished(async () => {
    await runner.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const start = async (options?: { checkpointDirty?: boolean }) => {
    runner.start({ ...target, ...options });
    await vi.waitFor(() => {
      expect(runner.list()[0].status).not.toBe("running");
      expect(runner.isWorktreeBusy(git ? wt.id : main.id)).toBe(false);
    }, { interval: 5 });
    expect(locks.size).toBe(0);
    return runner.list()[0];
  };
  const auto = () => delivery.setPolicy({
    ...target, type: "ticket.epic.policy.set", policy: { mode: "auto_merge", verifyCommand: "full test" },
  });
  return { store, runner, delivery, worktrees, sessions, state, log, start, auto, wt, locks };
}

describe("EpicAutoRunner", () => {
  it("commits verified tickets in dependency order, then verifies and lands the exact tip once", async () => {
    const { store, worktrees, start, auto, log, wt, locks } = setup([{}, { dependsOn: ["E-03-T1"] }]);
    auto();
    worktrees.landDelivery.mockImplementationOnce(async () => {
      expect(locks).toEqual(new Set(["base", wt.id]));
      return { head: "base+1+1", commit: "merged" };
    });
    expect(await start()).toMatchObject({
      status: "completed", completedTicketIds: ["E-03-T1", "E-03-T2"],
      delivery: { status: "landed", headCommit: "base+1+1", landedCommit: "merged", mode: "merge", cleanedUp: true },
    });
    expect(log).toEqual([
      "test 1", "add -A", "commit -m feat(E-03-T1): 任务 1",
      "test 2", "add -A", "commit -m feat(E-03-T2): 任务 2", "full test",
    ]);
    expect(store.getSnapshot().teamTickets.map(t => t.status)).toEqual(["done", "in_review"]);
    expect(worktrees.landDelivery).toHaveBeenCalledTimes(1);
    expect(worktrees.removeIsolatedWorktree).toHaveBeenCalledTimes(1);
    expect(worktrees.deleteLandedBranch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining(wt), "base+1+1");
    expect(store.getWorktree(wt.id)).toBeUndefined();
    expect(store.getWorktree("base")).toBeDefined();
  });

  it("refreshes the delivery preview without opting in by default", async () => {
    const { start, worktrees, delivery } = setup();
    delivery.setPolicy({ ...target, type: "ticket.epic.policy.set", policy: { verifyCommand: "full test" } });
    expect(await start()).toMatchObject({ status: "completed", delivery: { status: "ready" } });
    expect(runCommand).toHaveBeenCalledTimes(2);
    expect(worktrees.landDelivery).not.toHaveBeenCalled();
  });

  it.each(["base_dirty", "conflict"])("opens one session gate for %s and never writes the base", async status => {
    const { start, auto, state, worktrees, store, wt } = setup();
    auto();
    if (status === "base_dirty") state.baseDirty = true;
    else worktrees.previewDelivery.mockRejectedValue(new DeliveryConflictError("代码冲突", ["a.ts"]));
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await start()).toMatchObject({ status: "paused", delivery: { status } });
    }
    expect(store.getSnapshot().decisionGates).toMatchObject([{
      status: "needs_you", sourceType: "session", sourceId: "session-1", title: expect.stringContaining("E-03"),
      evidenceSummary: expect.stringContaining(status === "conflict" ? "a.ts" : "main"),
    }]);
    expect(worktrees.landDelivery).not.toHaveBeenCalled();
    expect(worktrees.removeIsolatedWorktree).not.toHaveBeenCalled();
    expect(store.getWorktree(wt.id)).toBeDefined();
  });

  it("leaves a failed child in progress and resumes in its dirty checkout", async () => {
    const { start, store, state } = setup();
    vi.mocked(runCommand).mockResolvedValueOnce(fail);
    expect(await start()).toMatchObject({
      status: "failed", lastError: "E-03-T1 验收命令失败 (exit 1): FAIL test.ts | AssertionError: broken",
    });
    expect(state.dirty).toBe(true);
    expect(runGit).not.toHaveBeenCalled();
    expect(store.getSnapshot().teamTickets[0].status).toBe("in_progress");
    expect((await start()).status).toBe("completed");
    expect(runGit).toHaveBeenCalledTimes(2);
  });

  it("does not advance or land after a commit failure", async () => {
    const { auto, start, store, worktrees } = setup();
    auto();
    vi.mocked(runGit).mockResolvedValueOnce({ stdout: "", stderr: "" }).mockRejectedValueOnce(new Error("hook failed"));
    expect(await start()).toMatchObject({ status: "failed", lastError: "hook failed", completedTicketIds: [] });
    expect(store.getSnapshot().teamTickets[0].status).toBe("in_progress");
    expect(worktrees.previewDelivery).not.toHaveBeenCalled();
  });

  it("retries a failed final check without rerunning a child or making another commit", async () => {
    const { auto, start, sessions, worktrees } = setup();
    auto();
    vi.mocked(runCommand).mockResolvedValueOnce(pass).mockResolvedValueOnce(fail);
    expect(await start()).toMatchObject({
      status: "failed", lastError: expect.stringContaining("母单总检失败"), delivery: { status: "ready" },
    });
    expect(worktrees.landDelivery).not.toHaveBeenCalled();
    expect((await start()).delivery?.status).toBe("landed");
    expect(sessions.sendMessage).toHaveBeenCalledTimes(1);
    expect(runGit).toHaveBeenCalledTimes(2);
  });

  it("honors a pause during preflight, then resumes delivery with the same verified commit", async () => {
    const { auto, start, runner, worktrees, delivery } = setup();
    auto();
    worktrees.previewDelivery.mockImplementationOnce(async () => {
      expect((await delivery.land(target)).status).toBe("blocked");
      runner.stop(target.projectId, target.epicId);
      return { sourceTree: "base+1", tree: "base+1" };
    });
    expect((await start()).status).toBe("paused");
    expect(worktrees.landDelivery).not.toHaveBeenCalled();
    expect((await start()).delivery?.status).toBe("landed");
    expect(runGit).toHaveBeenCalledTimes(2);
  });

  it("refuses unverified edits arriving during final verification", async () => {
    const { auto, start, state, worktrees } = setup();
    auto();
    vi.mocked(runCommand).mockResolvedValueOnce(pass).mockImplementationOnce(async () => {
      state.dirty = true;
      return pass;
    });
    expect(await start()).toMatchObject({ status: "paused", delivery: { status: "blocked" } });
    expect(worktrees.landDelivery).not.toHaveBeenCalled();
  });

  it("does not land a ticket revision that changed during the final check", async () => {
    const { auto, start, store, worktrees } = setup();
    auto();
    vi.mocked(runCommand).mockResolvedValueOnce(pass).mockImplementationOnce(async () => {
      const { ticketEpics, teamTickets } = store.getSnapshot();
      store.replaceTickets(target.projectId, ticketEpics, [
        { ...teamTickets[0], verifyCommand: "different test", updatedAt: "changed" },
      ], "ticket.updated");
      return pass;
    });
    expect(await start()).toMatchObject({ status: "paused", delivery: { status: "blocked" } });
    expect(worktrees.landDelivery).not.toHaveBeenCalled();
  });

  it("blocks automatic delivery to a non-default branch even when the checkout is clean", async () => {
    const { auto, start, store, worktrees } = setup();
    const { projects, worktrees: [main] } = store.getSnapshot();
    store.upsertProjectWithMainWorktree({ ...projects[0], defaultBranch: "stable" }, main);
    auto();
    expect(await start()).toMatchObject({ status: "paused", lastError: expect.stringContaining("stable") });
    expect(worktrees.landDelivery).not.toHaveBeenCalled();
  });

  it("stops during child verification before staging or completing the child", async () => {
    const { start, runner, store } = setup();
    vi.mocked(runCommand).mockImplementationOnce(async () => {
      runner.stop(target.projectId, target.epicId);
      return pass;
    });
    expect(await start()).toMatchObject({ status: "paused", completedTicketIds: [] });
    expect(store.getSnapshot().teamTickets[0].status).toBe("in_progress");
    expect(runGit).not.toHaveBeenCalled();
  });

  it.each(["pause", "disable"])("checks for %s immediately before advancing the base", async action => {
    const { auto, start, runner, worktrees, delivery, state } = setup();
    auto();
    worktrees.landDelivery.mockImplementationOnce(GitWorktreeManager.prototype.landDelivery);
    const childGit = vi.mocked(runGit).getMockImplementation()!;
    vi.mocked(runGit).mockImplementation(async (cwd, args) => {
      if (args[0] === "merge-tree") return { stdout: state.head, stderr: "" };
      if (args[0] === "commit-tree") {
        if (action === "pause") runner.stop(target.projectId, target.epicId);
        else delivery.setPolicy({ ...target, type: "ticket.epic.policy.set", policy: { autoLand: false } });
        return { stdout: "prepared", stderr: "" };
      }
      return childGit(cwd, args);
    });
    expect((await start()).status).toBe("paused");
    const operations = vi.mocked(runGit).mock.calls.map(([, args]) => args[0]);
    expect(operations).toContain("commit-tree");
    expect(operations).not.toContain("merge");
    expect(worktrees.removeIsolatedWorktree).not.toHaveBeenCalled();
  });

  it("keeps a dirty checkout out of a new ticket's commit", async () => {
    const { state, start, sessions } = setup();
    state.dirty = true;
    expect(await start()).toMatchObject({ status: "failed", lastError: expect.stringContaining("已有未提交") });
    expect(sessions.sendMessage).not.toHaveBeenCalled();
    expect(runGit).not.toHaveBeenCalled();
  });

  it("keeps the landing receipt when cleanup fails", async () => {
    const { start, auto, store, worktrees, wt } = setup();
    auto();
    worktrees.removeIsolatedWorktree.mockRejectedValueOnce(new Error("busy"));
    expect(await start()).toMatchObject({
      status: "paused", delivery: { status: "landed", cleanedUp: false, cleanupError: expect.stringContaining("busy") },
    });
    expect(store.getSnapshot().decisionGates[0].title).toContain("清理");
    expect(store.getWorktree(wt.id)).toBeDefined();
    expect(worktrees.deleteLandedBranch).not.toHaveBeenCalled();
  });

  it("runs the final check for my tickets but waits to land if another member has work", async () => {
    const { auto, start, worktrees, log } = setup([{}, { assignee: "other" }]);
    auto();
    expect(await start()).toMatchObject({ status: "completed", delivery: { status: "ready" } });
    expect(log.at(-1)).toBe("full test");
    expect(worktrees.landDelivery).not.toHaveBeenCalled();
  });

  it("pauses at an unmet dependency without verification or Git writes", async () => {
    const { auto, start } = setup([{ assignee: "other" }, { dependsOn: ["E-03-T1"] }]);
    auto();
    expect(await start()).toMatchObject({ status: "paused", lastError: expect.stringContaining("E-03-T1") });
    expect(runCommand).not.toHaveBeenCalled();
    expect(runGit).not.toHaveBeenCalled();
  });

  it("skips empty commits and keeps plain folders out of Git", async () => {
    const empty = setup();
    empty.state.edits = false;
    expect((await empty.start()).delivery?.status).toBe("no_changes");
    expect(runGit).not.toHaveBeenCalled();
    const folder = setup([{}], false);
    expect(await folder.start()).toMatchObject({ status: "completed", delivery: { status: "unavailable" } });
    expect(runGit).not.toHaveBeenCalled();
    expect(folder.worktrees.deliveryCheckout).not.toHaveBeenCalled();
  });

  it("verifies and checkpoints dirty changes from the latest completed uncommitted prior ticket before seamlessly starting the next ticket", async () => {
    const { store, state, log, start, wt } = setup([
      { status: "done", title: "前序子单", verifyCommand: "test 1" },
      { status: "open", title: "续跑子单", dependsOn: ["E-03-T1"], verifyCommand: "test 2" },
    ]);
    state.dirty = true;
    const result = await start();
    expect(result).toMatchObject({
      status: "completed",
      completedTicketIds: ["E-03-T1", "E-03-T2"],
      verifiedHead: "base+1+1",
    });
    expect(log).toEqual([
      "test 1",
      "add -A",
      "commit -m feat(E-03-T1): 前序子单",
      "test 2",
      "add -A",
      "commit -m feat(E-03-T2): 续跑子单",
    ]);
    const commitEvents = store.db
      .prepare("SELECT payload_json FROM domain_events WHERE entity_id = ? AND type = 'worktree.committed' ORDER BY seq ASC")
      .all(wt.id)
      .map(row => JSON.parse(String(row.payload_json)));
    expect(commitEvents).toEqual([
      { branch: wt.branch, commitSha: "base+1", epicId: "E-03", ticketId: "E-03-T1" },
      { branch: wt.branch, commitSha: "base+1+1", epicId: "E-03", ticketId: "E-03-T2" },
    ]);
    expect(store.getSnapshot().teamTickets.map(t => t.status)).toEqual(["done", "in_review"]);
  });

  it("rejects unexplained dirty changes after a committed prior ticket unless checkpointDirty is explicitly enabled", async () => {
    const { store, state, log, start, sessions, wt } = setup([
      { status: "done", title: "已提交前序", verifyCommand: "test 1" },
      { status: "open", title: "下一张", dependsOn: ["E-03-T1"], verifyCommand: "test 2" },
    ]);
    store.appendEvent("worktree.committed", wt.id, {
      branch: wt.branch, commitSha: "base", epicId: "E-03", ticketId: "E-03-T1",
    });
    state.dirty = true;

    expect(await start()).toMatchObject({ status: "failed", lastError: expect.stringContaining("已有未提交") });
    expect(sessions.sendMessage).not.toHaveBeenCalled();
    expect(runGit).not.toHaveBeenCalled();

    expect(await start({ checkpointDirty: true })).toMatchObject({
      status: "completed",
      completedTicketIds: ["E-03-T1", "E-03-T2"],
      verifiedHead: "base+1+1",
    });
    expect(log).toEqual([
      "test 1",
      "add -A",
      "commit -m feat(E-03-T1): 已提交前序",
      "test 2",
      "add -A",
      "commit -m feat(E-03-T2): 下一张",
    ]);
  });

  it("refuses to commit dirty prior changes when the prior ticket verifyCommand fails", async () => {
    const { store, state, start, sessions, wt } = setup([
      { status: "done", title: "前序子单", verifyCommand: "test 1" },
      { status: "open", title: "下一张", dependsOn: ["E-03-T1"], verifyCommand: "test 2" },
    ]);
    state.dirty = true;
    vi.mocked(runCommand).mockResolvedValueOnce(fail);

    const result = await start({ checkpointDirty: true });
    expect(result).toMatchObject({
      status: "failed",
      lastError: expect.stringContaining("E-03-T1 收口前校验失败"),
    });
    expect(result.verifiedHead).toBeUndefined();
    expect(runGit).not.toHaveBeenCalled();
    expect(sessions.sendMessage).not.toHaveBeenCalled();
    const commitEvents = store.db
      .prepare("SELECT payload_json FROM domain_events WHERE entity_id = ? AND type = 'worktree.committed'")
      .all(wt.id);
    expect(commitEvents).toHaveLength(0);
    expect(store.getSnapshot().teamTickets[1].status).toBe("open");
  });

  it.each(["rebase", "merge"] as const)("refuses blind dirty checkpointing when worktree has an unfinished %s operation", async op => {
    const { store, state, start, sessions, wt } = setup([
      { status: "done", title: "前序子单", verifyCommand: "test 1" },
      { status: "open", title: "下一张", dependsOn: ["E-03-T1"], verifyCommand: "test 2" },
    ]);
    state.dirty = true;
    if (op === "rebase") {
      mkdirSync(join(wt.path, ".git", "rebase-merge"), { recursive: true });
    } else {
      writeFileSync(join(wt.path, ".git", "MERGE_HEAD"), "deadbeef\n");
    }

    const result = await start({ checkpointDirty: true });
    expect(result).toMatchObject({
      status: "failed",
      lastError: expect.stringContaining(op === "rebase" ? "变基" : "合并"),
    });
    expect(runCommand).not.toHaveBeenCalled();
    expect(runGit).not.toHaveBeenCalled();
    expect(sessions.sendMessage).not.toHaveBeenCalled();
    expect(store.getSnapshot().teamTickets[1].status).toBe("open");
  });
});
