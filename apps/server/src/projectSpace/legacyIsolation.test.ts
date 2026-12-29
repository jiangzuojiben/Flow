import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import * as health from "../adapters/cliHealth.js";
import { createFlowServer, type FlowServerHandle } from "../server.js";

// Start with the schema before project scopes and file tracking existed.
function legacyDatabase(dataDir: string, repo: string) {
  const db = new DatabaseSync(join(dataDir, "state.sqlite"));
  try {
    db.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL UNIQUE,
        default_branch TEXT NOT NULL, is_git_repo INTEGER NOT NULL DEFAULT 1,
        memory_rules_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE role_bots (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, provider_id TEXT NOT NULL,
        model TEXT, policy TEXT NOT NULL, system_prompt TEXT NOT NULL,
        memory_rules_json TEXT NOT NULL DEFAULT '[]', is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO role_bots VALUES ('legacy', 'Existing', 'reviewer', 'mock', NULL, 'plan_readonly',
        'Check totals', '["Legacy rule"]', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    `);
    db.prepare(`INSERT INTO projects VALUES ('a', 'A', ?, 'main', 0, '["Keep UTC"]',
      CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run(repo);
  } finally {
    db.close();
  }
}

let server: FlowServerHandle | undefined;
let root: string;
afterEach(async () => {
  await server?.close();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

it("migrates legacy rows and keeps same-name Bots and identical Team Ticket numbers separate after restart", async () => {
  root = mkdtempSync(join(tmpdir(), "flow-legacy-"));
  const dataDir = join(root, "data");
  const paths = [join(root, "a"), join(root, "b")];
  for (const dir of [dataDir, ...paths]) mkdirSync(dir);
  legacyDatabase(dataDir, paths[0]);
  vi.spyOn(health, "detectInstalledAgentClis").mockResolvedValue([{
    providerId: "mock", displayName: "Mock", installed: true, supportsStructuredChat: true,
    supportsInteractiveCli: true, supportsSessionResume: true,
  }]);
  server = await createFlowServer({ port: 0, dataDir });
  const run = server.executeCommand;
  expect(server.store.getProject("a")).toMatchObject({
    memoryRules: ["Keep UTC"], configSync: "private", worktreeSetup: undefined, defaultVerifyCommand: undefined,
  });
  expect(server.store.getRoleBot("legacy")).toMatchObject({
    projectIds: [], shareState: "private", memoryRules: ["Legacy rule"], systemPrompt: "Check totals",
  });

  const records = [];
  for (const repoPath of paths) {
    const { project, mainWorktree, preview } = await run({ type: "project.import", repoPath });
    const projectId = project.id;
    expect(preview.files).toEqual([]);
    const defaultVerifyCommand = "check-" + project.name;
    const worktreeSetup = { commands: ["setup-" + project.name] };
    await run({ type: "project.update", projectId, defaultVerifyCommand, worktreeSetup });
    const { bot } = await run({ type: "bot.save", projectIds: [projectId], name: "Review", role: "reviewer",
      providerId: "mock", policy: "plan_readonly", systemPrompt: project.name, effort: "low" });
    const { ticket } = await run({ type: "ticket.create", projectId, title: project.name, priority: "P1",
      useCase: "Review", acceptance: ["OK"], agentSpec: { providerId: "mock", botId: bot.id } });
    expect(ticket.verifyCommand).toBe(defaultVerifyCommand);
    records.push({ projectId, bot, ticket, mainWorktree, defaultVerifyCommand, worktreeSetup });
  }
  const [a, b] = records;
  expect(a.projectId).toBe("a");
  expect(b.projectId).not.toBe(a.projectId);
  expect(a.ticket.id).toBe(b.ticket.id);
  expect(a.bot.id).not.toBe(b.bot.id);

  await server.close();
  server = await createFlowServer({ port: 0, dataDir });
  const { store, executeCommand } = server;
  expect(store.getProject(a.projectId)?.memoryRules).toEqual(["Keep UTC"]);
  expect(store.getProject(b.projectId)?.memoryRules).toBeUndefined();
  for (const { projectId, bot, ticket, defaultVerifyCommand, worktreeSetup } of records) {
    await executeCommand({ type: "ticket.sync", projectId });
    expect(store.getProject(projectId)).toMatchObject({ defaultVerifyCommand, worktreeSetup, configSync: "private" });
    expect(store.listRoleBots(projectId).map(b => b.id).sort()).toEqual(["legacy", bot.id].sort());
    expect(store.getRoleBot(bot.id, projectId)).toEqual(bot);
    expect(store.hydrateTicketAgents(projectId, [{ ...ticket, agentSpec: undefined }])[0].agentSpec).toEqual(ticket.agentSpec);
    expect(store.listFlowConfigFiles(projectId)).toEqual([]);
  }
  const claim = { type: "ticket.claim", projectId: b.projectId, ticketId: b.ticket.id } as const;
  await expect(executeCommand({ ...claim, botId: a.bot.id })).rejects.toThrow(/当前项目/);
  await expect(executeCommand({ ...claim, baseWorktreeId: a.mainWorktree.id })).rejects.toThrow(/当前项目/);
  const { session } = await executeCommand(claim);
  expect(session).toMatchObject({ botId: b.bot.id, worktreeId: b.mainWorktree.id, policy: "plan_readonly" });
  const snapshot = store.getSnapshot();
  expect(snapshot.teamTickets).toHaveLength(2);
  expect(snapshot.teamTickets.find(t => t.projectId === a.projectId)).toMatchObject({ status: "open", agentSpec: a.ticket.agentSpec });
  expect(snapshot.teamTickets.find(t => t.projectId === b.projectId)).toMatchObject({ status: "in_progress", sessionId: session!.id });
  const update = { type: "ticket.update", projectId: b.projectId, ticketId: b.ticket.id } as const;
  await executeCommand({ ...update, expectedStatus: "in_progress", status: "in_review",
    toggleAcceptance: { id: b.ticket.acceptance[0].id, checked: true } });
  await executeCommand({ ...update, expectedStatus: "in_review", status: "done" });
  await executeCommand({ type: "ticket.sync", projectId: b.projectId });
  const final = store.getSnapshot().teamTickets;
  expect(final.find(t => t.projectId === b.projectId)).toMatchObject({ status: "done", acceptance: [{ checked: true }] });
  expect(final.find(t => t.projectId === a.projectId)).toMatchObject({ status: "open", acceptance: [{ checked: false }] });
  for (const dir of paths) expect(readdirSync(dir)).toEqual([]);
});
