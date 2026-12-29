import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_AGENTS, type AgentCliHealth, type RoleBotRecord } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import * as health from "../adapters/cliHealth.js";
import { CodexCliAdapter, MockAgentAdapter } from "../adapters/cliAdapters.js";
import { writeFlowFile } from "./files.js";
import { scanFlowFiles } from "./scan.js";
import { resolveBotRuntime } from "./botRuntime.js";

const codex: AgentCliHealth = {
  providerId: "codex", displayName: "Codex", installed: true, supportsStructuredChat: true,
  supportsInteractiveCli: true, supportsSessionResume: true, defaultModel: "local",
  models: [{ id: "first", label: "First", efforts: [] }, { id: "local", label: "Local", efforts: ["low"] }],
};
const mock = { ...codex, providerId: "mock", models: undefined, defaultModel: undefined } as const;
const recommendation = {
  name: "Project reviewer", role: "reviewer", providerId: "claude", model: "remote", effort: "ultra",
  policy: "plan_readonly", systemPrompt: "Review invoices.", memoryRules: ["Use cents."],
} as const satisfies Omit<RoleBotRecord, "id" | "createdAt" | "updatedAt" | "isBuiltin">;
const result = { outputText: '{"verdict":"approved","summary":"ok"}', exitCode: 0, durationMs: 1 };
const roots: string[] = [];
let active: FlowServerHandle | undefined;
function temp() {
  const dir = mkdtempSync(join(tmpdir(), "flow-bots-"));
  roots.push(dir);
  return dir;
}
async function setup(agents: AgentCliHealth[] = [mock, codex]) {
  vi.spyOn(health, "detectInstalledAgentClis").mockResolvedValue(agents);
  const server = active = await createFlowServer({ port: 0, dataDir: temp() });
  const run = server.executeCommand;
  const { project, mainWorktree } = await run({ type: "project.import", repoPath: temp() });
  const other = await run({ type: "project.import", repoPath: temp() });
  return { server, run, projectId: project.id, worktreeId: mainWorktree.id, mainWorktree, other };
}
afterEach(async () => {
  await active?.close();
  active = undefined;
  vi.restoreAllMocks();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("Bot runtime", () => {
  it("saves a private scope by default and requires explicit project bindings for sharing", async () => {
    const { server, run, projectId, other } = await setup([]);
    const save = { ...recommendation, type: "bot.save" } as const;
    const { bot } = await run(save);
    expect(bot).toMatchObject({ projectIds: [], shareState: "private" });
    await expect(run({ ...save, id: bot.id, shareState: "shared" })).rejects.toThrow(/全局/);
    await expect(run({ ...save, projectIds: [" "] })).rejects.toThrow(/范围/);
    await expect(run({ ...save, projectIds: ["missing"] })).rejects.toThrow(/不存在/);
    const ids = [projectId, other.project.id];
    const { bot: scoped } = await run({ ...save, projectIds: [...ids, " " + projectId] });
    expect(scoped).toMatchObject({ ...recommendation, projectIds: ids, shareState: "private" });
    await run({ ...save, id: scoped.id, shareState: "shared" });
    await expect(run({ ...save, id: scoped.id, projectIds: [] })).rejects.toThrow(/全局/);
    expect(server.store.getRoleBot(scoped.id, other.project.id)).toMatchObject({ projectIds: ids, shareState: "shared" });
    await expect(run({ type: "session.create", worktreeId: other.mainWorktree.id,
      providerId: "claude", botId: scoped.id })).rejects.toThrow(/可用本机智能体/);
  });

  it("prefers the requested provider, validates model efforts and requires a compatible permission", () => {
    const bot: RoleBotRecord = { ...recommendation, providerId: "codex", id: "x", createdAt: "", updatedAt: "", isBuiltin: false };
    const local = { agents: [mock, codex], settings: { ...DEFAULT_AGENTS, permission: "full-access" as const } };
    const resolved = resolveBotRuntime(bot, local, { fast: true });
    expect(resolved).toMatchObject({ providerId: "codex", model: "local", policy: "plan_readonly" });
    expect(resolved.effort).toBeUndefined();
    expect(resolved.fast).toBeUndefined();
    expect(resolved.warning).toMatch(/remote.*local.*推理强度/);
    expect(resolveBotRuntime(bot, local, { model: "local", effort: "low" })).toMatchObject({ effort: "low", warning: undefined });
    expect(resolveBotRuntime(bot, { ...local, agents: [{ ...codex, models: [] }] })).toMatchObject({ model: "remote" });
    expect(() => resolveBotRuntime(bot, local, { policy: "full-access" })).toThrow(/权限上限/);
    const unavailable: AgentCliHealth[] = [
      { ...codex, enabled: false }, { ...codex, providerId: "claude", installed: false },
      { ...codex, providerId: "gemini", supportsStructuredChat: false }, { ...codex, providerId: "kimi" }, mock,
    ];
    expect(() => resolveBotRuntime(bot, { ...local, agents: unavailable })).toThrow(/可用本机智能体/);
    const pi = { ...codex, providerId: "pi" as const };
    expect(resolveBotRuntime(bot, { ...local, agents: [...unavailable, pi] }).providerId).toBe("pi");
    expect(() => resolveBotRuntime({ ...bot, policy: "worktree_write" }, { ...local, agents: [pi] })).toThrow();
  });

  it("keeps imported recommendations, runs a local substitute and stops after revocation", async () => {
    const { server, run, projectId, worktreeId, mainWorktree, other } = await setup();
    writeFlowFile(mainWorktree.path, ".flow/bots/check.json", { kind: "bot", bot: recommendation });
    const [file] = scanFlowFiles(mainWorktree.path).files;
    if (file.kind !== "bot") throw new Error("Expected bot");
    const { bot } = await run({ type: "bot.save", ...file.bot, projectIds: [projectId] });
    const create = { type: "session.create", providerId: bot.providerId, worktreeId, botId: bot.id } as const;
    await expect(run({ ...create, worktreeId: other.mainWorktree.id })).rejects.toThrow(/当前项目/);
    await expect(run({ ...create, policy: "worktree_write" })).rejects.toThrow(/权限上限/);
    const { session, warning } = await run(create);
    expect(warning).toMatch(/claude.*codex/);
    expect(session).toMatchObject({ botId: bot.id, providerId: "codex", model: "local", policy: "plan_readonly" });
    expect(session.effort).toBeUndefined();
    const turn = vi.spyOn(CodexCliAdapter.prototype, "runTurn").mockResolvedValue(result);
    const send = { type: "session.send", sessionId: session.id, prompt: "Review" } as const;
    await run(send);
    await server.sessions.waitForTurnIdle(session.id);
    expect(turn.mock.calls[0][0].systemPrompt).toBe("Review invoices.\nUse cents.");
    expect(server.store.getRoleBot(bot.id)).toMatchObject(recommendation);
    await run({ ...bot, type: "bot.save", projectIds: [other.project.id] });
    await expect(run(send)).rejects.toThrow(/当前项目/);
    await expect(run({ type: "session.switchSurface", sessionId: session.id, targetSurface: "cli" })).rejects.toThrow(/当前项目/);
    expect(turn).toHaveBeenCalledTimes(1);
  });

  it("filters split prompt catalog by the worktree project without injecting chat ticket prompts and checks every room member", async () => {
    const { server, run, projectId, worktreeId, other } = await setup();
    const save = { ...recommendation, type: "bot.save" } as const;
    const { bot } = await run({ ...save, projectIds: [other.project.id] });
    await run({ ...save, name: "Allowed", projectIds: [projectId] });
    await run({ type: "project.update", projectId, memoryRules: ["Check totals"] });
    const mockTurn = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockResolvedValue(result);
    const { session } = await run({ type: "session.create", worktreeId, providerId: "mock" });
    await run({ type: "session.send", sessionId: session.id, prompt: "Split" });
    await server.sessions.waitForTurnIdle(session.id);
    await run({ type: "ticket.split.propose", projectId, worktreeId, providerId: "mock", prompt: "Split" });
    expect(mockTurn).toHaveBeenCalledTimes(2);
    expect(mockTurn.mock.calls[0][0].systemPrompt).toContain("Check totals");
    expect(mockTurn.mock.calls[0][0].systemPrompt).not.toContain("flow-tickets");
    expect(mockTurn.mock.calls[0][0].systemPrompt).not.toContain(bot.id);
    expect(mockTurn.mock.calls[1][0].systemPrompt).toContain("Allowed");
    expect(mockTurn.mock.calls[1][0].systemPrompt).not.toContain(bot.id);
    const create = { type: "team.room.create", projectId, worktreeId, name: "Check", topic: "Invoices",
      moderatorBotId: "bot-coordinator", maxRounds: 1, deliverableKind: "report" } as const;
    await expect(run({ ...create, memberBotIds: [bot.id] })).rejects.toThrow(/当前项目/);
    await expect(run({ ...create, moderatorBotId: bot.id, memberBotIds: ["bot-qa"] })).rejects.toThrow(/当前项目/);
    await run({ ...save, id: bot.id, projectIds: [projectId] });
    const { room } = await run({ ...create, memberBotIds: [bot.id] });
    const turn = vi.spyOn(CodexCliAdapter.prototype, "runTurn").mockResolvedValue(result);
    const send = { type: "team.room.send", roomId: room.id, message: "Go" } as const;
    const { messages } = await run(send);
    expect(messages.some(m => m.senderType === "system" && m.content.includes("回退"))).toBe(true);
    expect(turn.mock.calls[0][0]).toMatchObject({ policy: "plan_readonly", systemPrompt: "Review invoices.\nUse cents." });
    await run({ ...save, id: bot.id, projectIds: [other.project.id] });
    await expect(run(send)).rejects.toThrow(/当前项目/);
    expect(turn).toHaveBeenCalledTimes(1);
  });

  it("checks all review roles before checkout and rechecks the reviewer after the writer", async () => {
    const { server, run, projectId, worktreeId, mainWorktree, other } = await setup();
    server.store.db.prepare("UPDATE projects SET is_git_repo = 1 WHERE id = ?").run(projectId);
    const checkout = vi.spyOn(server.worktrees, "createIsolatedWorktree").mockResolvedValue({
      ...mainWorktree, id: "review", path: temp(), isMainCheckout: false, baseCommit: "NONE",
    });
    const save = { ...recommendation, type: "bot.save" } as const;
    const { bot } = await run({ ...save, projectIds: [other.project.id] });
    await run({ type: "project.update", projectId, defaultVerifyCommand: "node --version" });
    await run({ type: "project.update", projectId: other.project.id, defaultVerifyCommand: "other-project" });
    const start = { type: "team.pipeline.start", projectId, worktreeId, title: "Check", objective: "Review",
      coordinatorBotId: "bot-coordinator", writerBotId: "bot-implementer", reviewerBotId: "bot-reviewer",
      verifyCommand: "node -v" } as const;
    for (const key of ["coordinatorBotId", "writerBotId", "reviewerBotId"]) {
      await expect(run({ ...start, [key]: bot.id })).rejects.toThrow(/当前项目/);
    }
    expect(checkout).not.toHaveBeenCalled();
    await run({ ...save, id: bot.id, projectIds: [projectId] });
    vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementationOnce(async () => {
      await run({ ...save, id: bot.id, projectIds: [other.project.id] });
      return result;
    });
    const reviewer = vi.spyOn(CodexCliAdapter.prototype, "runTurn").mockResolvedValue(result);
    const { pipeline } = await run({ ...start, reviewerBotId: bot.id });
    expect(pipeline.verifyCommand).toBe("node -v");
    await vi.waitFor(() => expect(server.store.getTeamPipeline(pipeline.id)).toMatchObject({
      status: "failed", error: expect.stringContaining("当前项目"),
    }), { timeout: 5000 });
    expect(reviewer).not.toHaveBeenCalled();

    checkout.mockResolvedValueOnce({ ...mainWorktree, id: "retry", path: temp(), isMainCheckout: false, baseCommit: "NONE" });
    await run({ ...save, id: bot.id, projectIds: [projectId], policy: "worktree_write" });
    const { bot: writer } = await run({ ...save, name: "Writer", role: "implementer",
      projectIds: [projectId], policy: "worktree_write" });
    const { pipeline: retry } = await run({ ...start, verifyCommand: undefined, writerBotId: writer.id, reviewerBotId: bot.id });
    expect(retry.verifyCommand).toBe("node --version");
    expect(retry.warning).toContain("回退");
    await vi.waitFor(() => expect(server.store.getTeamPipeline(retry.id)?.status).toBe("approved"), { timeout: 5000 });
    expect(reviewer.mock.calls.map(([req]) => [req.policy, req.model])).toEqual([
      ["worktree_write", "local"], ["plan_readonly", "local"],
    ]);
    expect(reviewer.mock.calls[1][0].systemPrompt).toContain("Use cents.");
    expect(server.store.getTeamPipeline(retry.id)?.rounds[0].reviewerReport).toContain("回退");
    expect(server.store.getTeamPipeline(retry.id)?.rounds[0].verifyCommand).toBe("node --version");
  });

  it("keeps the assigned role and its ceiling in ticket claims and automatic runs", async () => {
    const { server, run, projectId, other } = await setup();
    const { bot } = await run({ ...recommendation, type: "bot.save", projectIds: [projectId] });
    const create = { type: "ticket.create", projectId, title: "Review", useCase: "Check invoices", priority: "P0",
      agentSpec: { botId: bot.id, providerId: bot.providerId, model: bot.model, effort: bot.effort } } as const;
    const { ticket } = await run({ ...create, acceptance: ["Reviewed"] });
    await expect(run({ type: "ticket.claim", projectId, ticketId: ticket.id, botId: "missing" })).rejects.toThrow(/当前项目/);
    const claimed = await run({ type: "ticket.claim", projectId, ticketId: ticket.id });
    expect(claimed.session).toMatchObject({ providerId: "codex", botId: bot.id, policy: "plan_readonly" });
    expect(claimed.warning).toContain("回退");
    const turn = vi.spyOn(CodexCliAdapter.prototype, "runTurn").mockResolvedValue(result);
    const { epic: autoEpic } = await run({ ...create, title: "Auto", acceptance: ["Checked"] });
    await run({ type: "ticket.epic.autorun", projectId, epicId: autoEpic.id, action: "start" });
    await vi.waitFor(() => expect(turn).toHaveBeenCalled(), { timeout: 5000 });
    const [request] = turn.mock.calls[0];
    expect(request).toMatchObject({ policy: "plan_readonly", model: "local" });
    expect(request.systemPrompt).toContain(recommendation.systemPrompt);
    expect(server.store.getAgentSession(request.sessionId)?.botId).toBe(bot.id);
    expect(server.sessions.listMessages(request.sessionId).some(m => m.role === "system" && m.content.includes("回退"))).toBe(true);
    expect(server.store.getRoleBot(bot.id, other.project.id)).toBeUndefined();
  });
});
