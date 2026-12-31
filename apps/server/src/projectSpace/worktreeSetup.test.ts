import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexCliAdapter, MockAgentAdapter } from "../adapters/cliAdapters.js";
import * as health from "../adapters/cliHealth.js";
import { runGit } from "../git/runGit.js";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { GitTicketRepository } from "../tickets/ticketRepository.js";
import * as shell from "../workflow/runCommand.js";
import { writeFlowFile } from "./files.js";

let root: string;
let repo: string;
let server: FlowServerHandle;
let run: FlowServerHandle["executeCommand"];
const fields = { title: "Invoice", useCase: "Calculate totals", priority: "P1" as const, acceptance: ["Totals match"] };
const first = `node -e "require('fs').writeFileSync('steps','a')"`;
const second = `node -e "const fs=require('fs');fs.writeFileSync('steps',fs.readFileSync('steps','utf8')+'b')"`;
const fail = 'node -e "process.exit(7)"';
const long = 'node -e "setTimeout(()=>{}, 30000)"';
const git = async (...args: string[]) => (await runGit(repo, args)).stdout.trim();

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "flow-setup-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  vi.spyOn(health, "detectInstalledAgentClis").mockResolvedValue([{
    providerId: "mock", displayName: "Mock", installed: true, supportsStructuredChat: true,
    supportsInteractiveCli: true, supportsSessionResume: true,
  }]);
  server = await createFlowServer({ port: 0, dataDir: join(root, "data") });
  run = server.executeCommand;
});

afterEach(async () => {
  await server.close();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function gitProject() {
  await git("init", "-b", "main");
  await git("config", "user.name", "Flow Test");
  await git("config", "user.email", "flow-test@example.com");
  const imported = await run({ type: "project.import", repoPath: repo });
  // Use an empty ticket snapshot as the temporary repository's initial tree.
  const empty = { epics: [], tickets: [] };
  await new GitTicketRepository(root).save(imported.project, empty, empty);
  await git("update-ref", "refs/heads/main", "refs/heads/flow-tickets");
  return { ...imported, projectId: imported.project.id };
}

describe("formal ticket presets", () => {
  it("uses the preferred local agent without carrying over a missing provider's model and checks split session scope", async () => {
    const { project: { id: projectId }, mainWorktree: { id: worktreeId } } = await run({ type: "project.import", repoPath: repo });
    const agent = { displayName: "Local", installed: true, supportsStructuredChat: true,
      supportsInteractiveCli: true, supportsSessionResume: true };
    vi.mocked(health.detectInstalledAgentClis).mockResolvedValue([
      { ...agent, providerId: "mock" }, { ...agent, providerId: "codex" },
    ]);
    await run({ type: "agents.refresh" });
    const request = { providerId: "claude", model: "remote", effort: "high" } as const;
    const { ticket } = await run({ type: "ticket.create", projectId, ...fields, agentSpec: request });
    const { session } = await run({ type: "ticket.claim", projectId, ticketId: ticket.id });
    expect(session).toMatchObject({ providerId: "codex", model: undefined, effort: undefined });
    const { bot } = await run({ type: "bot.save", ...request, projectIds: [projectId], role: "reviewer",
      name: "Reviewer", policy: "plan_readonly", memoryRules: [], systemPrompt: "Review" });
    const created = await run({ type: "session.create", worktreeId, botId: bot.id, ...request });
    const turn = vi.spyOn(CodexCliAdapter.prototype, "runTurn").mockResolvedValue({ exitCode: 0, durationMs: 1, outputText: "" });
    const split = { type: "ticket.split.propose", projectId, worktreeId, sessionId: created.session.id, prompt: "Plan", ...request } as const;
    await run(split);
    expect(turn.mock.calls[0][0]).toMatchObject({ providerId: "codex", model: undefined, policy: "plan_readonly" });
    const other = join(root, "other");
    mkdirSync(other);
    const { project } = await run({ type: "project.import", repoPath: other });
    await run({ ...bot, type: "bot.save", projectIds: [project.id] });
    await expect(run(split)).rejects.toThrow(/当前项目/);
    expect(turn).toHaveBeenCalledOnce();
  });

  it("applies each project's defaults only at creation, including handoffs and individual split items", async () => {
    const { project: { id: projectId } } = await run({ type: "project.import", repoPath: repo });
    const other = join(root, "other");
    mkdirSync(other);
    const { project } = await run({ type: "project.import", repoPath: other });
    const create = { type: "ticket.create" as const, projectId, ...fields };
    expect((await run(create)).ticket.verifyCommand).toBeUndefined();
    await run({ type: "project.update", projectId, defaultVerifyCommand: "  test A ", worktreeSetup: { commands: [fail] } });
    await run({ type: "project.update", projectId: project.id, defaultVerifyCommand: "test B" });
    const { ticket } = await run({ ...create, verifyCommand: "  " });
    expect(ticket.verifyCommand).toBe("test A");
    expect((await run({ ...create, projectId: project.id })).ticket.verifyCommand).toBe("test B");
    expect((await run({ ...create, verifyCommand: " manual " })).ticket.verifyCommand).toBe("manual");
    for (const verifyCommand of [undefined, " manual "]) {
      const { tempTicket } = await run({ type: "ticket.temp.create", projectId, title: "Bug", summary: "Wrong total" });
      const { formalTicket } = await run({ type: "ticket.temp.spawnFormal", projectId, tempTicketId: tempTicket.id,
        ...fields, assignee: "local", verifyCommand });
      expect(formalTicket.verifyCommand).toBe(verifyCommand ? "manual" : "test A");
    }
    const { tickets } = await run({ type: "ticket.split.publish", projectId, epicTitle: "Tasks", epicSummary: "Totals",
      tickets: [{ ...fields, tempKey: "T1", dependsOn: [] },
        { ...fields, tempKey: "T2", dependsOn: ["T1"], verifyCommand: " manual " }] });
    expect(tickets.map(t => t.verifyCommand)).toEqual(["test A", "manual"]);
    await run({ type: "project.update", projectId, defaultVerifyCommand: "changed" });
    const execute = vi.spyOn(shell, "runCommand");
    const claimed = await run({ type: "ticket.claim", projectId, ticketId: ticket.id });
    expect(claimed.ticket.verifyCommand).toBe("test A");
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("new formal worktrees", () => {
  it("runs only approved steps in order before a session, never on reuse, temporary fixes or ordinary checkouts", async () => {
    const config = { worktreeSetup: { commands: [first, "  ", second] } };
    writeFlowFile(repo, ".flow/project.json", { kind: "project", config });
    const { projectId, preview } = await gitProject();
    const apply = (allowExecution: boolean, scan = preview) => run({ type: "project.flow.apply", projectId, scanId: scan.scanId,
      selections: scan.files.map(({ relativePath, contentHash }) => ({ relativePath, contentHash, allowExecution })) });
    const execute = vi.spyOn(shell, "runCommand");
    await apply(false);
    const create = { type: "ticket.create" as const, projectId, ...fields };
    const before = await run(create);
    await run({ type: "ticket.claim", projectId, ticketId: before.ticket.id, startChat: false });
    await apply(true);
    writeFileSync(join(repo, ".flow/project.json"), JSON.stringify({ worktreeSetup: { commands: [fail] } }));
    await expect(apply(true)).rejects.toThrow(/重新扫描/);
    const { preview: changed } = await run({ type: "project.flow.scan", projectId });
    expect(changed.files[0]).toMatchObject({ status: "changed", trusted: false });
    expect((await apply(false, changed)).skippedExecution).toEqual([".flow/project.json"]);
    await run({ type: "worktree.create", projectId, name: "ordinary" });
    await run({ type: "ticket.temp.create", projectId, title: "Fix", summary: "Fix totals", startLocalFix: true });
    const { ticket } = await run(create);
    const claim = { type: "ticket.claim" as const, projectId, ticketId: ticket.id };
    await expect(run({ ...claim, botId: "missing" })).rejects.toThrow(/当前项目/);
    expect(execute).not.toHaveBeenCalled();
    const sessions = vi.spyOn(server.sessions, "createSession");
    const { worktree, session } = await run(claim);
    expect(readFileSync(join(worktree!.path, "steps"), "utf8")).toBe("ab");
    expect(existsSync(join(repo, "steps"))).toBe(false);
    expect(execute.mock.calls.map(([cwd, cmd]) => [cwd, cmd])).toEqual([[worktree!.path, first], [worktree!.path, second]]);
    expect(execute.mock.invocationCallOrder[1]).toBeLessThan(sessions.mock.invocationCallOrder[0]);
    const again = await run(claim);
    expect(again.worktree?.id).toBe(worktree!.id);
    expect(again.session?.id).toBe(session!.id);
    vi.spyOn(GitTicketRepository.prototype, "save").mockRejectedValueOnce(new Error("conflict"));
    await expect(run(claim)).rejects.toThrow("conflict");
    expect(server.store.getAgentSession(session!.id)?.worktreeId).toBe(worktree!.id);
    expect(readFileSync(join(worktree!.path, "steps"), "utf8")).toBe("ab");
    expect(execute).toHaveBeenCalledTimes(2);

    await apply(true, changed);
    const next = await run(create);
    await expect(run({ ...claim, ticketId: next.ticket.id })).rejects.toThrow(/初始化.*exit 7/);
    expect(execute.mock.calls.map(([, cmd]) => cmd)).toEqual([first, second, fail]);
    expect(sessions).toHaveBeenCalledOnce();
    expect(server.store.getSnapshot().teamTickets.find(t => t.id === next.ticket.id)?.status).toBe("open");
  }, 120_000);

  it("stops on error, rolls back a clean new branch, and preserves ignored files and existing worktrees", async () => {
    const { projectId } = await gitProject();
    const { ticket } = await run({ type: "ticket.create", projectId, ...fields });
    const claim = { type: "ticket.claim" as const, projectId, ticketId: ticket.id };
    const existing = (await run({ type: "worktree.create", projectId, name: "existing" })).worktree;
    writeFileSync(join(existing.path, "mine"), "keep");
    const events: string[] = [];
    server.store.subscribe(event => events.push(event.type));
    const execute = vi.spyOn(shell, "runCommand");
    const sessions = vi.spyOn(server.sessions, "createSession");
    const save = vi.spyOn(GitTicketRepository.prototype, "save");
    const branches = await git("branch", "--list");
    await run({ type: "project.update", projectId, worktreeSetup: { commands: [fail, first] } });
    await expect(run(claim)).rejects.toThrow(/初始化.*exit 7/);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(existsSync(execute.mock.calls[0][0])).toBe(false);
    expect(await git("branch", "--list")).toBe(branches);
    writeFileSync(join(repo, ".git/info/exclude"), "steps\n");
    await run({ type: "project.update", projectId, worktreeSetup: { commands: [first, fail, second] } });
    await expect(run(claim)).rejects.toThrow(/未自动清理/);
    expect(readFileSync(join(execute.mock.calls[1][0], "steps"), "utf8")).toBe("a");
    expect(readFileSync(join(existing.path, "mine"), "utf8")).toBe("keep");
    expect(server.store.listWorktreesForProject(projectId)).toHaveLength(2);
    expect(server.store.getSnapshot().teamTickets[0]).toMatchObject({ status: "open" });
    expect(sessions).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(events).not.toContain("ticket.claimed");
  });

  it("stops before later steps after a command timeout or a local setup revocation", async () => {
    const { projectId } = await gitProject();
    const { ticket } = await run({ type: "ticket.create", projectId, ...fields });
    const claim = { type: "ticket.claim" as const, projectId, ticketId: ticket.id };
    await run({ type: "project.update", projectId, worktreeSetup: { commands: [long, first] } });
    const original = shell.runCommand;
    const execute = vi.spyOn(shell, "runCommand")
      .mockImplementationOnce((cwd, command, signal) => original(cwd, command, signal, 100))
      .mockImplementationOnce(async () => {
        await run({ type: "project.update", projectId, worktreeSetup: null });
        return { ok: true, exitCode: 0, stdout: "", stderr: "" };
      });
    await expect(run(claim)).rejects.toThrow(/初始化.*超时/);
    await expect(run(claim)).rejects.toThrow(/配置已变更/);
    expect(execute.mock.calls.map(([, cmd]) => cmd)).toEqual([long, long]);
    expect(server.store.listWorktreesForProject(projectId)).toHaveLength(1);
    expect(server.store.getSnapshot().agentSessions).toHaveLength(0);
    expect(server.store.getSnapshot().teamTickets[0].status).toBe("open");
  });

  it("stops manual setup on HTTP disconnect before creating a session or publishing the claim", async () => {
    const { projectId } = await gitProject();
    const { ticket } = await run({ type: "ticket.create", projectId, ...fields });
    await run({ type: "project.update", projectId, worktreeSetup: { commands: [long, first] } });
    const execute = vi.spyOn(shell, "runCommand");
    const controller = new AbortController();
    const response = fetch(`http://${server.host}:${server.port}/api/command`, {
      method: "POST", signal: controller.signal, body: JSON.stringify({ type: "ticket.claim", projectId, ticketId: ticket.id }),
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce(), { timeout: 15000 });
    controller.abort();
    await expect(response).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(execute.mock.calls[0][2].aborted).toBe(true), { timeout: 15000 });
    await server.tickets.drain();
    expect(existsSync(execute.mock.calls[0][0])).toBe(false);
    expect(execute).toHaveBeenCalledOnce();
    expect(server.store.getSnapshot().agentSessions).toHaveLength(0);
    expect(server.store.getSnapshot().teamTickets[0].status).toBe("open");
  });

  it("cancels an in-flight epic setup and initializes the shared checkout once on retry", async () => {
    const { projectId } = await gitProject();
    const { epic } = await run({ type: "ticket.create", projectId, ...fields });
    await run({ type: "ticket.create", projectId, epicId: epic.id, ...fields });
    const auto = { type: "ticket.epic.autorun" as const, projectId, epicId: epic.id };
    await run({ type: "project.update", projectId, worktreeSetup: { commands: [long, fail] } });
    const execute = vi.spyOn(shell, "runCommand");
    const sessions = vi.spyOn(server.sessions, "createSession");
    vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockResolvedValue({ exitCode: 0, durationMs: 1, outputText: "ok" });
    await run({ ...auto, action: "start" });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce(), { timeout: 15000 });
    const [path, , signal] = execute.mock.calls[0];
    await run({ ...auto, action: "stop" });
    expect(signal.aborted).toBe(true);
    await vi.waitFor(() => expect(existsSync(path)).toBe(false), { timeout: 15000 });
    expect(sessions).not.toHaveBeenCalled();
    expect(server.store.getSnapshot().teamTickets.every(t => t.status === "open")).toBe(true);
    await run({ type: "project.update", projectId, worktreeSetup: { commands: [first] } });
    await run({ ...auto, action: "start" });
    await vi.waitFor(() => expect(server.store.getSnapshot().epicAutoRuns?.[0]?.status).not.toBe("running"), { timeout: 30000 });
    const completedRun = server.store.getSnapshot().epicAutoRuns?.[0];
    expect(completedRun?.lastError).toBeUndefined();
    expect(completedRun?.status).toBe("completed");
    expect(execute.mock.calls.map(([, cmd]) => cmd)).toEqual([long, first]);
    expect(sessions).toHaveBeenCalledTimes(2);
    expect(server.store.listWorktreesForProject(projectId)).toHaveLength(2);
  }, 120_000);
});
