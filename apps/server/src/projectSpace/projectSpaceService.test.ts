import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectFlowPreview } from "@flow/shared";
import * as health from "../adapters/cliHealth.js";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import * as shell from "../workflow/runCommand.js";
import * as runner from "../workflow/tsWorkflowRunner.js";
import * as mirrors from "../workflow/workflowFile.js";
import * as scanner from "./scan.js";
import { readFlowFile, writeFlowFile } from "./files.js";
import { buildVisualVerifyEnv, runProjectVisualVerify } from "../uiReview/visualVerify.js";

const projectPath = ".flow/project.json";
const botPath = ".flow/bots/review.json";
const tsPath = ".flow/workflows/check.ts";
const dagPath = ".flow/workflows/check.dag.json";
const bot = {
  name: "Review", role: "reviewer", providerId: "mock", systemPrompt: "Review totals",
  policy: "plan_readonly", model: "sample", effort: "low",
} as const;
const config = {
  memoryRules: ["Use cents"], defaultVerifyCommand: "npm test", worktreeSetup: { commands: ["npm ci"] },
};
const tsSource = "process.env.FLOW_IMPORT_TEST = 'ran'; throw Error('factory ran')";
function seed(path: string) {
  writeFlowFile(path, projectPath, { kind: "project", config });
  writeFlowFile(path, botPath, { kind: "bot", bot: { ...bot, memoryRules: [] } });
  writeFlowFile(path, tsPath, { kind: "workflow", workflow: { kind: "ts_code", tsSource } });
  writeFlowFile(path, dagPath, { kind: "workflow", workflow: {
    kind: "json_dag", version: 1, name: "Check", description: "",
    nodes: [{ id: "a", title: "Check", kind: "shell_verify", config: {}, dependsOn: [] }],
  } });
}
function apply(preview: ProjectFlowPreview, allowExecution = false) {
  return {
    type: "project.flow.apply" as const, projectId: preview.projectId, scanId: preview.scanId,
    selections: preview.files.map(({ relativePath, contentHash }) => ({ relativePath, contentHash, allowExecution })),
  };
}

let root: string;
let repo: string;
let other: string;
let dataDir: string;
let server: FlowServerHandle;
let run: FlowServerHandle["executeCommand"];
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "flow-import-"));
  repo = join(root, "repo");
  other = join(root, "other");
  dataDir = join(root, "data");
  mkdirSync(repo);
  mkdirSync(other);
  vi.spyOn(health, "detectInstalledAgentClis").mockResolvedValue([]);
  server = await createFlowServer({ port: 0, dataDir });
  run = server.executeCommand;
});
afterEach(async () => {
  await server.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe("two-phase .flow import", () => {
  it("rebinds shared Bots to each consumer project, keeps local data private and substitutes a missing model only at claim", async () => {
    const published = [];
    for (const [repoPath, label] of [[repo, "A"], [other, "B"]]) {
      const { project } = await run({ type: "project.import", repoPath });
      const projectId = project.id;
      await run({ type: "project.update", projectId, shareConfig: true,
        memoryRules: [label], defaultVerifyCommand: "verify-" + label });
      const save = { type: "bot.save" as const, ...bot, projectIds: [projectId], providerId: "codex" as const };
      await run({ ...save, systemPrompt: "Personal" });
      const shared = await run({ ...save, shareState: "shared", systemPrompt: label });
      expect(shared.warning).toBeUndefined();
      expect(readdirSync(join(repoPath, ".flow/bots"))).toEqual(["review.json"]);
      published.push({ repoPath, label, projectId, botId: shared.bot.id });
    }
    await server.close();
    vi.mocked(health.detectInstalledAgentClis).mockResolvedValue([{
      providerId: "codex", displayName: "Codex", installed: true, supportsStructuredChat: true,
      supportsInteractiveCli: true, supportsSessionResume: true, defaultModel: "local",
      models: [{ id: "local", label: "Local", efforts: [] }],
    }]);
    server = await createFlowServer({ port: 0, dataDir: join(root, "consumer") });
    run = server.executeCommand;
    for (const source of published) {
      const { preview } = await run({ type: "project.import", repoPath: source.repoPath });
      const { projectId } = preview;
      expect(projectId).not.toBe(source.projectId);
      expect(preview.files.every(f => f.status === "new" && !f.trusted && !f.writeBackAllowed)).toBe(true);
      const { project } = await run(apply(preview, true));
      expect(project).toMatchObject({ memoryRules: [source.label], configSync: "private" });
      const { preview: again } = await run({ type: "project.flow.scan", projectId });
      await run(apply(again, true));
      const matches = server.store.listRoleBots(projectId).filter(b => b.name === bot.name);
      expect(matches).toHaveLength(1);
      const [imported] = matches;
      expect(imported.id).not.toBe(source.botId);
      expect(imported).toMatchObject({ projectIds: [projectId], systemPrompt: source.label, shareState: "private" });
      const { ticket } = await run({ type: "ticket.create", projectId, title: "Review", priority: "P1",
        useCase: "Review", acceptance: ["OK"], agentSpec: { providerId: "codex", botId: imported.id } });
      expect(ticket.verifyCommand).toBe("verify-" + source.label);
      const { session, warning } = await run({ type: "ticket.claim", projectId, ticketId: ticket.id });
      expect(session).toMatchObject({ botId: imported.id, model: "local", policy: "plan_readonly", effort: undefined });
      expect(warning).toMatch(/sample.*local/);
      expect(server.store.getRoleBot(imported.id)?.model).toBe("sample");
      expect(readFlowFile(source.repoPath, botPath)).toMatchObject({ bot: { model: "sample", systemPrompt: source.label } });
      expect(server.store.listFlowConfigFiles(projectId).every(f => !f.writeBackAllowed && f.source === "repository")).toBe(true);
    }
  });

  it("round-trips real workflow mirrors across data directories and runs only explicitly approved revisions", async () => {
    const { project } = await run({ type: "project.import", repoPath: repo });
    const save = { type: "workflow.save", projectId: project.id, name: "Check" } as const;
    const command = `node -e "require('fs').appendFileSync('dag-mark','one')"`;
    const source = `
      const marker = process.env.FLOW_TS_MARK;
      if (marker) require('node:fs').appendFileSync(marker, 'one');
      export default Flow.workflow("Check", async () => "ok");
    `;
    vi.stubEnv("FLOW_TS_MARK", undefined);
    await run({ ...save, kind: "json_dag",
      nodes: [{ id: "a", title: "Check", kind: "shell_verify", config: { command }, dependsOn: [] }] });
    await run({ ...save, kind: "ts_code", tsSource: source });
    const marker = join(root, "ts-mark");
    vi.stubEnv("FLOW_TS_MARK", marker);
    const execute = vi.spyOn(shell, "runCommand");
    const validate = vi.spyOn(runner, "validateTsWorkflowSource");
    await server.close();
    server = await createFlowServer({ port: 0, dataDir: join(root, "consumer") });
    run = server.executeCommand;
    const { preview, mainWorktree } = await run({ type: "project.import", repoPath: repo });
    const { projectId } = preview;
    const foreign = await run({ type: "project.import", repoPath: other });
    expect((await run(apply(preview))).skippedExecution).toEqual([dagPath, tsPath]);
    expect(server.store.listWorkflowDefsForProject(projectId)).toEqual([]);
    await run(apply(preview, true));
    const original = server.store.listWorkflowDefsForProject(projectId);
    expect(original).toHaveLength(2);
    for (const wf of original) {
      await expect(run({ type: "workflow.run.start", workflowId: wf.id, worktreeId: foreign.mainWorktree.id }))
        .rejects.toThrow(/项目/);
    }
    for (const path of [dagPath, tsPath]) {
      const file = join(repo, path);
      writeFileSync(file, readFileSync(file, "utf8").replace("'one'", "'two'"));
    }
    await expect(run(apply(preview, true))).rejects.toThrow(/重新扫描/);
    const { preview: changed } = await run({ type: "project.flow.scan", projectId });
    expect(changed.files.every(f => f.status === "changed" && !f.trusted)).toBe(true);
    expect((await run(apply(changed))).skippedExecution).toEqual([dagPath, tsPath]);
    expect(server.store.listWorkflowDefsForProject(projectId)).toEqual(original);
    await run(apply(changed, true));
    await run(apply((await run({ type: "project.flow.scan", projectId })).preview, true));
    expect(server.store.listWorkflowDefsForProject(projectId)).toHaveLength(2);
    expect(execute).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(repo, "dag-mark"))).toBe(false);
    for (const wf of original) {
      const start = { type: "workflow.run.start", workflowId: wf.id, worktreeId: mainWorktree.id } as const;
      await expect(run({ ...start, expectedVersion: 1 })).rejects.toThrow(/更新/);
      const started = await run({ ...start, expectedVersion: 2 });
      await vi.waitFor(() => expect(server.store.getWorkflowRun(started.run.id)?.status).toBe("completed"), { timeout: 5000 });
    }
    expect(execute).toHaveBeenCalledOnce();
    expect(readFileSync(join(repo, "dag-mark"), "utf8")).toBe("two");
    expect(readFileSync(marker, "utf8")).toBe("two");
    expect(readdirSync(join(repo, ".flow/workflows")).sort()).toEqual(["check.dag.json", "check.ts"]);
  });

  it("keeps the base import even when discovery fails, then rescans without writing", async () => {
    seed(repo);
    vi.spyOn(scanner, "scanFlowFiles").mockImplementationOnce(() => { throw new Error("unreadable"); });
    const { project, mainWorktree, preview } = await run({ type: "project.import", repoPath: repo });
    expect(preview.skipped).toEqual([".flow"]);
    expect(server.store.getWorktree(mainWorktree.id)?.projectId).toBe(project.id);
    writeFileSync(join(repo, botPath), "{");
    const scan = await run({ type: "project.flow.scan", projectId: project.id });
    expect(scan.preview.skipped).toEqual([botPath]);
    expect(scan.preview.files).toHaveLength(3);
    expect(server.store.listFlowConfigFiles(project.id)).toEqual([]);
    expect(server.store.listWorkflowDefsForProject(project.id)).toEqual([]);
    expect(server.store.getProject(project.id)?.memoryRules).toBeUndefined();
  });

  it("binds confirmation to the project, exact preview, unique selection and disk bytes", async () => {
    seed(repo);
    seed(other);
    const { preview } = await run({ type: "project.import", repoPath: repo });
    const second = await run({ type: "project.import", repoPath: other });
    const cmd = apply(preview, true);
    const first = cmd.selections[0];
    await expect(run({ ...cmd, projectId: second.project.id })).rejects.toThrow(/重新扫描/);
    await expect(run({ ...cmd, projectId: "missing" })).rejects.toThrow(/找不到/);
    await expect(run({ ...cmd, selections: [first, first] })).rejects.toThrow();
    await expect(run({ ...cmd, selections: [{ ...first, relativePath: "../outside" }] })).rejects.toThrow();
    await expect(run({ ...cmd, selections: [{ ...first, contentHash: "wrong" }] })).rejects.toThrow();
    await expect(run({ ...cmd, selections: [{ ...first, allowExecution: "yes" as never }] })).rejects.toThrow();
    writeFileSync(join(repo, tsPath), tsSource + "\n");
    await expect(run(cmd)).rejects.toThrow(/重新扫描/);
    const newHash = readFlowFile(repo, tsPath).contentHash;
    cmd.selections.find(s => s.relativePath === tsPath)!.contentHash = newHash;
    await expect(run(cmd)).rejects.toThrow(/重新扫描/);
    expect(server.store.listFlowConfigFiles(preview.projectId)).toEqual([]);
    expect(server.store.listWorkflowDefsForProject(preview.projectId)).toEqual([]);
  });

  it("uses the server's file content and classification, with separate execution consent per selection", async () => {
    seed(repo);
    const { preview } = await run({ type: "project.import", repoPath: repo });
    const cmd = apply(preview);
    const selections = cmd.selections.filter(s => s.relativePath !== botPath).map(item => ({
      ...item, allowExecution: item.relativePath === dagPath,
      executable: false, trusted: true, writeBackAllowed: true, config: { memoryRules: ["client"] },
    }));
    const result = await run({ ...cmd, selections });
    expect(result.skippedExecution).toEqual([projectPath, tsPath]);
    expect(result.project.memoryRules).toEqual(config.memoryRules);
    expect(result.project.defaultVerifyCommand).toBeUndefined();
    expect(server.store.listWorkflowDefsForProject(preview.projectId).map(w => w.kind)).toEqual(["json_dag"]);
    expect(server.store.getFlowConfigFile(preview.projectId, botPath)).toBeUndefined();
    expect(server.store.getFlowConfigFile(preview.projectId, tsPath)).toBeUndefined();
    expect(server.store.getFlowConfigFile(preview.projectId, projectPath)).toMatchObject({
      trustedHash: undefined, writeBackAllowed: false,
    });
  });

  it("imports only confirmed content, never evaluates TS, and reuses entities across restarts", async () => {
    const validate = vi.spyOn(runner, "validateTsWorkflowSource");
    const mirror = vi.spyOn(mirrors, "mirrorWorkflow");
    vi.stubEnv("FLOW_IMPORT_TEST", "untouched");
    seed(repo);
    const { preview } = await run({ type: "project.import", repoPath: repo });
    const { projectId } = preview;
    const passive = await run(apply(preview));
    expect(passive.applied).toEqual([botPath, projectPath]);
    expect(passive.skippedExecution).toEqual([projectPath, dagPath, tsPath]);
    expect(passive.project.memoryRules).toEqual(config.memoryRules);
    expect(passive.project.worktreeSetup).toBeUndefined();
    expect(passive.project.defaultVerifyCommand).toBeUndefined();
    expect(server.store.listWorkflowDefsForProject(projectId)).toEqual([]);
    const botId = server.store.getFlowConfigFile(projectId, botPath)!.entityId!;
    expect(server.store.getRoleBot(botId)).toMatchObject({ projectIds: [projectId], shareState: "private" });
    const confirmed = await run(apply(preview, true));
    expect(confirmed.project).toMatchObject({ ...config, configSync: "private" });
    const workflows = server.store.listWorkflowDefsForProject(projectId);
    expect(workflows).toHaveLength(2);
    expect(workflows.every(w => !w.filePath && w.version === 1 && !w.validationError)).toBe(true);
    expect(workflows.find(w => w.kind === "ts_code")?.tsSource).toBe(tsSource);
    expect(process.env.FLOW_IMPORT_TEST).toBe("untouched");
    expect(readdirSync(join(repo, ".flow/workflows")).sort()).toEqual(["check.dag.json", "check.ts"]);
    expect(server.store.listFlowConfigFiles(projectId).every(f => !f.writeBackAllowed)).toBe(true);
    await server.close();
    server = await createFlowServer({ port: 0, dataDir });
    run = server.executeCommand;
    const { preview: again } = await run({ type: "project.import", repoPath: repo });
    expect(again.files.every(f => f.status === "unchanged" && f.trusted === f.executable)).toBe(true);
    await run(apply(again, true));
    expect(server.store.listWorkflowDefsForProject(projectId)).toEqual(workflows);
    expect(server.store.listRoleBots(projectId).filter(b => b.name === bot.name)).toHaveLength(1);
    writeFileSync(join(repo, tsPath), "throw Error('new')");
    writeFileSync(join(repo, botPath), JSON.stringify({
      ...bot, name: "Revised", memoryRules: [], projectIds: [], shareState: "shared",
    }));
    const changed = (await run({ type: "project.flow.scan", projectId })).preview;
    expect(changed.files.find(f => f.relativePath === tsPath)).toMatchObject({ status: "changed", trusted: false });
    await run(apply(changed));
    expect(server.store.getRoleBot(botId)).toMatchObject({ name: "Revised", projectIds: [projectId], shareState: "private" });
    expect(server.store.listWorkflowDefsForProject(projectId)).toEqual(workflows);
    await run(apply(changed, true));
    expect(server.store.listWorkflowDefsForProject(projectId)).toHaveLength(2);
    expect(server.store.getWorkflowDef(workflows.find(w => w.kind === "ts_code")!.id))
      .toMatchObject({ version: 2, tsSource: "throw Error('new')" });
    expect(validate).not.toHaveBeenCalled();
    expect(mirror).not.toHaveBeenCalled();
  });

  it("recognizes a local workflow mirror without renaming, versioning or publishing it again", async () => {
    const { project } = await run({ type: "project.import", repoPath: repo });
    const { workflow } = await run({
      type: "workflow.save", projectId: project.id, kind: "json_dag", name: "Local check",
      nodes: [{ id: "review", kind: "decision_gate", title: "Ready?", config: {}, dependsOn: [] }],
    });
    const { preview } = await run({ type: "project.flow.scan", projectId: project.id });
    expect(preview.files).toHaveLength(1);
    expect(preview.files[0].executable).toBe(false);
    await run(apply(preview));
    expect(server.store.listWorkflowDefsForProject(project.id)).toEqual([workflow]);
    expect(readdirSync(join(repo, ".flow/workflows"))).toEqual(["local-check.dag.json"]);
  });

  it("rolls back projections, permissions and events if a later selection fails", async () => {
    seed(repo);
    const { preview } = await run({ type: "project.import", repoPath: repo });
    const events = vi.fn();
    server.store.subscribe(events);
    vi.spyOn(server.store, "upsertWorkflowDef").mockImplementationOnce(() => { throw new Error("storage failed"); });
    await expect(run(apply(preview, true))).rejects.toThrow("storage failed");
    expect(events).not.toHaveBeenCalled();
    expect(server.store.getProject(preview.projectId)?.worktreeSetup).toBeUndefined();
    expect(server.store.listRoleBots().some(b => b.name === bot.name)).toBe(false);
    expect(server.store.listFlowConfigFiles(preview.projectId)).toEqual([]);
    expect(server.store.listWorkflowDefsForProject(preview.projectId)).toEqual([]);
  });
});

describe("explicit project and Bot sharing", () => {
  it("publishes only portable settings, stops syncing on opt-out, and cleans up only on confirmation", async () => {
    const { project } = await run({ type: "project.import", repoPath: repo });
    const projectId = project.id;
    const update = { type: "project.update", projectId } as const;
    await run({ ...update, ...config });
    expect(existsSync(join(repo, ".flow"))).toBe(false);
    const enabled = await run({ ...update, shareConfig: true });
    expect(enabled.project.configSync).toBe("synced");
    const file = join(repo, projectPath);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(config);
    const { preview } = await run({ type: "project.flow.scan", projectId });
    expect((await run(apply(preview, true))).project.configSync).toBe("synced");
    expect(server.store.getFlowConfigFile(projectId, projectPath))
      .toMatchObject({ source: "local", entityId: projectId, writeBackAllowed: true });
    await run({ ...update, defaultVerifyCommand: null, worktreeSetup: null });
    const saved = readFileSync(file, "utf8");
    expect(JSON.parse(saved)).toEqual({ memoryRules: config.memoryRules });
    await run({ ...update, shareConfig: false });
    expect(server.store.getFlowConfigFile(projectId, projectPath)?.writeBackAllowed).toBe(false);
    await run({ ...update, memoryRules: ["personal"] });
    expect(readFileSync(file, "utf8")).toEqual(saved);
    await run({ ...update, shareConfig: false, confirmDeleteMirror: true });
    expect(existsSync(file)).toBe(false);
    expect(server.store.getFlowConfigFile(projectId, projectPath)).toBeUndefined();
    expect(server.store.getProject(projectId)).toMatchObject({ configSync: "private", memoryRules: ["personal"] });
  });

  it("does not overwrite or remove external content, including after rescan or failed write", async () => {
    const { preview } = await run({ type: "project.import", repoPath: repo });
    const update = { type: "project.update", projectId: preview.projectId } as const;
    await run({ ...update, shareConfig: true, ...config });
    const file = join(repo, projectPath);
    const external = JSON.stringify({ memoryRules: ["external"] });
    writeFileSync(file, external);
    const changed = await run({ ...update, memoryRules: ["local"] });
    expect(changed.warning).toBeTruthy();
    expect(changed.project).toMatchObject({ memoryRules: ["local"], configSync: "conflict" });
    await run({ type: "project.flow.scan", projectId: preview.projectId });
    const disable = { ...update, shareConfig: false, confirmDeleteMirror: true };
    expect((await run(disable)).warning).toBeTruthy();
    expect(readFileSync(file, "utf8")).toBe(external);
    const { preview: current } = await run({ type: "project.flow.scan", projectId: preview.projectId });
    await run(apply(current));
    expect(server.store.getFlowConfigFile(preview.projectId, projectPath)?.source).toBe("repository");
    await run(disable);
    expect(readFileSync(file, "utf8")).toBe(external);
    const sensitive = await run({ ...update, shareConfig: true, memoryRules: ["password=private"] });
    expect(sensitive.project.configSync).toBe("error");
    expect(sensitive.warning).not.toContain("password");
    expect(readFileSync(file, "utf8")).toBe(external);
  });

  it("keeps repository files private on import, and never takes ownership during explicit sync", async () => {
    seed(repo);
    const { preview } = await run({ type: "project.import", repoPath: repo });
    const { projectId } = preview;
    const update = { type: "project.update", projectId } as const;
    expect((await run({ ...update, shareConfig: true })).project.configSync).toBe("conflict");
    await run(apply(preview, true));
    const original = readFileSync(join(repo, projectPath), "utf8");
    await run({ ...update, memoryRules: ["local"] });
    expect(readFileSync(join(repo, projectPath), "utf8")).toEqual(original);
    const id = server.store.getFlowConfigFile(projectId, botPath)!.entityId;
    const save = { type: "bot.save", ...bot, id, name: "Renamed" } as const;
    await run(save);
    expect(readFlowFile(repo, botPath)).toMatchObject({ bot: { name: bot.name } });
    await run({ ...save, shareState: "shared" });
    expect(readFlowFile(repo, botPath)).toMatchObject({ bot: { name: "Renamed" } });
    await run({ ...save, shareState: "private", confirmDeleteMirror: true });
    expect(existsSync(join(repo, botPath))).toBe(true);
    await run({ ...update, shareConfig: true });
    await run({ ...update, shareConfig: false, confirmDeleteMirror: true });
    expect(existsSync(join(repo, projectPath))).toBe(true);
  });

  it("does not clean up a retained mirror in a newly selected private project", async () => {
    const a = (await run({ type: "project.import", repoPath: repo })).project.id;
    const b = (await run({ type: "project.import", repoPath: other })).project.id;
    const save = { type: "bot.save", ...bot, shareState: "shared" } as const;
    const { bot: { id } } = await run({ ...save, projectIds: [a, b] });
    await run({ ...save, id, projectIds: [a] });
    await run({ ...save, id, projectIds: [b], shareState: "private", confirmDeleteMirror: true });
    expect(existsSync(join(repo, botPath))).toBe(false);
    expect(existsSync(join(other, botPath))).toBe(true);
  });

  it("scopes Bot writes per project, avoids name collisions and preserves externally changed copies", async () => {
    const one = (await run({ type: "project.import", repoPath: repo })).project.id;
    const two = (await run({ type: "project.import", repoPath: other })).project.id;
    const save = { type: "bot.save" as const, ...bot, memoryRules: [] };
    const { bot: local } = await run({ ...save, projectIds: [one] });
    expect(existsSync(join(repo, ".flow"))).toBe(false);
    writeFlowFile(repo, botPath, { kind: "bot", bot: { ...bot, memoryRules: ["original"] } });
    const id = local.id;
    await run({ ...save, id, shareState: "shared" });
    const ownPath = ".flow/bots/review-2.json";
    expect(readFlowFile(repo, ownPath)).toMatchObject({ bot: { memoryRules: [] } });
    expect(readFlowFile(repo, botPath)).toMatchObject({ bot: { memoryRules: ["original"] } });
    await run({ ...save, id, projectIds: [one, two] });
    expect(existsSync(join(other, ".flow"))).toBe(false);
    await run({ ...save, id, shareState: "shared" });
    expect(readFlowFile(other, botPath)).toMatchObject({ bot: { name: bot.name } });
    await run({ ...save, id, name: "Rename", projectIds: [one], shareState: "shared" });
    expect(readFlowFile(repo, ownPath)).toMatchObject({ bot: { name: "Rename" } });
    expect(server.store.getFlowConfigFile(two, botPath)?.writeBackAllowed).toBe(false);
    expect(readFlowFile(other, botPath)).toMatchObject({ bot: { name: bot.name } });
    await run({ ...save, id, projectIds: [one, two], shareState: "shared" });
    await run({ ...save, id, shareState: "private" });
    expect(existsSync(join(repo, ownPath))).toBe(true);
    writeFileSync(join(other, botPath), "external");
    const result = await run({ ...save, id, shareState: "private", confirmDeleteMirror: true });
    expect(result.warning).toBeTruthy();
    expect(existsSync(join(repo, ownPath))).toBe(false);
    expect(existsSync(join(repo, botPath))).toBe(true);
    expect(readFileSync(join(other, botPath), "utf8")).toBe("external");
  });
});

describe("visualVerifyCommand config, trust guardrails, env injection and auto-capture", () => {
  const TINY_PNG_B64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  it("enforces two-phase trust on visualVerifyCommand, injects FLOW_TICKET_ID/FLOW_VISUAL_DIR, and auto-mounts outputs", async () => {
    const scriptPath = join(repo, "capture-fixture.mjs");
    writeFileSync(
      scriptPath,
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        `const png = Buffer.from(${JSON.stringify(TINY_PNG_B64)}, "base64");`,
        'const outDir = process.env.FLOW_VISUAL_DIR;',
        'if (!outDir) throw new Error("missing FLOW_VISUAL_DIR");',
        'mkdirSync(outDir, { recursive: true });',
        'writeFileSync(join(outDir, "env.json"), JSON.stringify({',
        '  FLOW_PROJECT_ID: process.env.FLOW_PROJECT_ID,',
        '  FLOW_TICKET_ID: process.env.FLOW_TICKET_ID,',
        '  FLOW_EPIC_ID: process.env.FLOW_EPIC_ID,',
        '  FLOW_WORKTREE_ID: process.env.FLOW_WORKTREE_ID,',
        '  FLOW_WORKTREE_PATH: process.env.FLOW_WORKTREE_PATH,',
        '  FLOW_VISUAL_DIR: process.env.FLOW_VISUAL_DIR,',
        '  FLOW_VISUAL_REL_DIR: process.env.FLOW_VISUAL_REL_DIR,',
        '  FLOW_VISUAL_ROUTES: process.env.FLOW_VISUAL_ROUTES,',
        '}, null, 2));',
        'writeFileSync(join(outDir, "panel-before.png"), png);',
        'writeFileSync(join(outDir, "panel-after.png"), png);',
        'writeFileSync(join(outDir, "overview.png"), png);',
        'console.log("captured:" + process.env.FLOW_TICKET_ID);',
      ].join("\n"),
      "utf8",
    );

    const visualCmd = "node capture-fixture.mjs";
    writeFlowFile(repo, projectPath, {
      kind: "project",
      config: { memoryRules: ["Keep contrast"], visualVerifyCommand: visualCmd },
    });

    // 1. Scan classifies visualVerifyCommand as executable and never auto-trusts it.
    const { project, mainWorktree, preview } = await run({ type: "project.import", repoPath: repo });
    const projectFile = preview.files.find(f => f.relativePath === projectPath);
    expect(projectFile).toMatchObject({
      kind: "project",
      executable: true,
      executionReasons: ["visualVerifyCommand"],
      trusted: false,
    });
    expect(project.visualVerifyCommand).toBeUndefined();

    const { ticket } = await run({
      type: "ticket.create",
      projectId: project.id,
      title: "验证视觉采集命令",
      priority: "P1",
      useCase: "执行项目视觉采集并自动挂载到视觉验收",
      acceptance: ["生成前后对比图与画廊图"],
    });

    // 2. Passive import (allowExecution: false) imports memoryRules only and blocks visualVerifyCommand.
    const passive = await run(apply(preview, false));
    expect(passive.skippedExecution).toEqual([projectPath]);
    expect(passive.project.memoryRules).toEqual(["Keep contrast"]);
    expect(passive.project.visualVerifyCommand).toBeUndefined();

    await expect(
      run({ type: "uiReview.visualVerify.run", projectId: project.id, ticketId: ticket.id }),
    ).rejects.toThrow(/visualVerifyCommand/);

    // 3. Explicit authorization (allowExecution: true) stores visualVerifyCommand.
    const approved = await run(apply(preview, true));
    expect(approved.project.visualVerifyCommand).toBe(visualCmd);
    expect(server.store.getFlowConfigFile(project.id, projectPath)?.trustedHash).toBe(projectFile?.contentHash);

    // 4. External unapproved edit on disk must NEVER be executed without re-approval.
    writeFileSync(
      join(repo, projectPath),
      JSON.stringify({ memoryRules: ["Keep contrast"], visualVerifyCommand: "node -e \"process.exit(9)\"" }),
    );

    // 5. Execute uiReview.visualVerify.run: runs approved command, passes env vars, and auto-mounts artifacts.
    const first = await run({
      type: "uiReview.visualVerify.run",
      projectId: project.id,
      ticketId: ticket.id,
      worktreeId: mainWorktree.id,
      routes: ["/", "/review"],
    });
    expect(first.ok).toBe(true);
    expect(first.exitCode).toBe(0);
    expect(first.command).toBe(visualCmd);
    expect(first.visualDir).toBe(`.flow/visual-review/${ticket.id}`);
    expect(first.stdout).toContain(`captured:${ticket.id}`);
    expect(first.capturedCount).toBe(3);
    expect(first.skippedCount).toBe(0);
    expect(first.createdItems).toHaveLength(2);

    const envDumpPath = join(repo, ".flow", "visual-review", ticket.id, "env.json");
    const envDump = JSON.parse(readFileSync(envDumpPath, "utf8")) as Record<string, string>;
    expect(envDump).toMatchObject({
      FLOW_PROJECT_ID: project.id,
      FLOW_TICKET_ID: ticket.id,
      FLOW_EPIC_ID: ticket.epicId,
      FLOW_WORKTREE_ID: mainWorktree.id,
      FLOW_VISUAL_REL_DIR: `.flow/visual-review/${ticket.id}`,
      FLOW_VISUAL_ROUTES: "/,/review",
    });
    expect(envDump.FLOW_VISUAL_DIR.replaceAll("\\", "/")).toMatch(
      new RegExp(`/\\.flow/visual-review/${ticket.id}$`),
    );

    const reviews = server.store.getSnapshot().uiReviewItems.filter(item => item.ticketId === ticket.id);
    expect(reviews).toHaveLength(2);
    const compare = reviews.find(item => item.kind === "compare");
    const gallery = reviews.find(item => item.kind === "gallery");
    expect(compare?.frames.map(f => f.sourcePath)).toEqual([
      `.flow/visual-review/${ticket.id}/panel-before.png`,
      `.flow/visual-review/${ticket.id}/panel-after.png`,
    ]);
    expect(gallery?.frames.map(f => f.sourcePath)).toEqual([
      `.flow/visual-review/${ticket.id}/overview.png`,
    ]);

    // 6. Re-running is idempotent: no duplicate compare or gallery frames created.
    const second = await run({
      type: "uiReview.visualVerify.run",
      projectId: project.id,
      ticketId: ticket.id,
    });
    expect(second.ok).toBe(true);
    expect(second.capturedCount).toBe(0);
    expect(second.skippedCount).toBe(3);
    expect(server.store.getSnapshot().uiReviewItems.filter(item => item.ticketId === ticket.id)).toHaveLength(2);

    // 7. Non-zero exit returns structured failure without throwing RPC error.
    const failed = await run({
      type: "uiReview.visualVerify.run",
      projectId: project.id,
      ticketId: ticket.id,
      command: "node -e \"console.error('capture-boom'); process.exit(2)\"",
    });
    expect(failed.ok).toBe(false);
    expect(failed.exitCode).toBe(2);
    expect(failed.stderr).toContain("capture-boom");
  });

  it("shares and clears visualVerifyCommand via project.update while blocking sensitive values", async () => {
    const { project } = await run({ type: "project.import", repoPath: repo });
    const shared = await run({
      type: "project.update",
      projectId: project.id,
      visualVerifyCommand: "node scripts/visual-capture.mjs",
      shareConfig: true,
    });
    expect(shared.project.visualVerifyCommand).toBe("node scripts/visual-capture.mjs");
    expect(shared.project.configSync).toBe("synced");
    expect(JSON.parse(readFileSync(join(repo, projectPath), "utf8"))).toEqual({
      visualVerifyCommand: "node scripts/visual-capture.mjs",
    });

    const cleared = await run({
      type: "project.update",
      projectId: project.id,
      visualVerifyCommand: null,
    });
    expect(cleared.project.visualVerifyCommand).toBeUndefined();
    expect(JSON.parse(readFileSync(join(repo, projectPath), "utf8"))).toEqual({});

    const sensitive = await run({
      type: "project.update",
      projectId: project.id,
      visualVerifyCommand: "API_KEY=secret node scripts/visual-capture.mjs",
      shareConfig: true,
    });
    expect(sensitive.project.configSync).toBe("error");
    expect(sensitive.warning).toBeTruthy();
  });

  it("supports phase=before/after and skipMount without creating a premature gallery, and pairs before+after into compare", async () => {
    const TINY_WEBP_B64 = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
    const scriptPath = join(repo, "phase-capture-fixture.mjs");
    writeFileSync(
      scriptPath,
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        `const png = Buffer.from(${JSON.stringify(TINY_PNG_B64)}, "base64");`,
        `const webp = Buffer.from(${JSON.stringify(TINY_WEBP_B64)}, "base64");`,
        'const outDir = process.env.FLOW_VISUAL_DIR;',
        'const phase = process.env.FLOW_VISUAL_PHASE || "manual";',
        'mkdirSync(outDir, { recursive: true });',
        'if (phase === "before") {',
        '  writeFileSync(join(outDir, "home-before.png"), png);',
        '} else if (phase === "after") {',
        '  writeFileSync(join(outDir, "home-after.webp"), webp);',
        '} else {',
        '  writeFileSync(join(outDir, "home.png"), png);',
        '}',
      ].join("\n"),
      "utf8",
    );

    const { project, mainWorktree } = await run({ type: "project.import", repoPath: repo });
    await run({
      type: "project.update",
      projectId: project.id,
      visualVerifyCommand: "node phase-capture-fixture.mjs",
    });
    const { ticket } = await run({
      type: "ticket.create",
      projectId: project.id,
      title: "双阶段对比采图验证",
      priority: "P1",
      useCase: "改前拍基线不提前挂载，改后拍效果图自动配对 compare",
      acceptance: ["生成 compare 对比项"],
    });

    // 1. buildVisualVerifyEnv injects FLOW_VISUAL_PHASE only for valid before/after phases
    const envBefore = buildVisualVerifyEnv({
      project,
      ticket,
      worktree: mainWorktree,
      visualDirRel: `.flow/visual-review/${ticket.id}`,
      visualDirAbs: join(repo, ".flow", "visual-review", ticket.id),
      phase: "before",
      baseEnv: {},
    });
    expect(envBefore.FLOW_VISUAL_PHASE).toBe("before");
    const envAfter = buildVisualVerifyEnv({
      project,
      ticket,
      worktree: mainWorktree,
      visualDirRel: `.flow/visual-review/${ticket.id}`,
      visualDirAbs: join(repo, ".flow", "visual-review", ticket.id),
      phase: "after",
      baseEnv: {},
    });
    expect(envAfter.FLOW_VISUAL_PHASE).toBe("after");
    const envPlain = buildVisualVerifyEnv({
      project,
      ticket,
      worktree: mainWorktree,
      visualDirRel: `.flow/visual-review/${ticket.id}`,
      visualDirAbs: join(repo, ".flow", "visual-review", ticket.id),
      baseEnv: {},
    });
    expect(envPlain.FLOW_VISUAL_PHASE).toBeUndefined();

    // 2. phase=before writes baseline file on disk without mounting a premature isolated gallery
    const beforeRes = await runProjectVisualVerify(
      server.store,
      {
        type: "uiReview.visualVerify.run",
        projectId: project.id,
        ticketId: ticket.id,
        worktreeId: mainWorktree.id,
      },
      { phase: "before" },
    );
    expect(beforeRes.ok).toBe(true);
    expect(beforeRes.capturedCount).toBe(0);
    expect(beforeRes.createdItems).toEqual([]);
    expect(existsSync(join(repo, ".flow", "visual-review", ticket.id, "home-before.png"))).toBe(true);
    expect(server.store.getSnapshot().uiReviewItems.filter(item => item.ticketId === ticket.id)).toEqual([]);

    // 3. Explicit skipMount=true on phase=after writes after file without mounting yet
    const afterSkippedRes = await runProjectVisualVerify(
      server.store,
      {
        type: "uiReview.visualVerify.run",
        projectId: project.id,
        ticketId: ticket.id,
        worktreeId: mainWorktree.id,
      },
      { phase: "after", skipMount: true },
    );
    expect(afterSkippedRes.ok).toBe(true);
    expect(afterSkippedRes.capturedCount).toBe(0);
    expect(existsSync(join(repo, ".flow", "visual-review", ticket.id, "home-after.webp"))).toBe(true);
    expect(server.store.getSnapshot().uiReviewItems.filter(item => item.ticketId === ticket.id)).toEqual([]);

    // 4. phase=after (default skipMount=false) pairs before + after into a single compare item with no stray gallery
    const afterRes = await runProjectVisualVerify(
      server.store,
      {
        type: "uiReview.visualVerify.run",
        projectId: project.id,
        ticketId: ticket.id,
        worktreeId: mainWorktree.id,
      },
      { phase: "after" },
    );
    expect(afterRes.ok).toBe(true);
    expect(afterRes.capturedCount).toBe(2);
    expect(afterRes.createdItems).toHaveLength(1);
    const reviews = server.store.getSnapshot().uiReviewItems.filter(item => item.ticketId === ticket.id);
    expect(reviews).toHaveLength(1);
    expect(reviews[0].kind).toBe("compare");
    expect(reviews[0].before?.name).toBe("home-before.png");
    expect(reviews[0].after?.name).toBe("home-after.webp");
    expect(reviews[0].frames.map(f => ({ label: f.label, sourcePath: f.sourcePath }))).toEqual([
      { label: "Before", sourcePath: `.flow/visual-review/${ticket.id}/home-before.png` },
      { label: "After", sourcePath: `.flow/visual-review/${ticket.id}/home-after.webp` },
    ]);
  });

  it("reads valid FLOW_VISUAL_PHASE as default suffix in scripts/visual-capture.mjs unless --suffix is passed", () => {
    const captureUrl = new URL("../../../../scripts/visual-capture.mjs", import.meta.url).href;
    const raw = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          `import { parseCaptureArgs, buildOutputFilename } from ${JSON.stringify(captureUrl)};`,
          `const cwd = ${JSON.stringify(repo)};`,
          `const cases = [`,
          `  { name: "before", opts: parseCaptureArgs([], { FLOW_VISUAL_PHASE: "before" }, cwd) },`,
          `  { name: "after", opts: parseCaptureArgs([], { FLOW_VISUAL_PHASE: " AFTER " }, cwd) },`,
          `  { name: "invalid", opts: parseCaptureArgs([], { FLOW_VISUAL_PHASE: "invalid-phase" }, cwd) },`,
          `  { name: "override", opts: parseCaptureArgs(["--suffix=custom"], { FLOW_VISUAL_PHASE: "before" }, cwd) },`,
          `  { name: "cleared", opts: parseCaptureArgs(["--suffix="], { FLOW_VISUAL_PHASE: "before" }, cwd) },`,
          `];`,
          `console.log(JSON.stringify(cases.map(c => ({`,
          `  name: c.name,`,
          `  suffix: c.opts.suffix,`,
          `  file: buildOutputFilename("home", c.opts.suffix, new Set()),`,
          `}))));`,
        ].join("\n"),
      ],
      { encoding: "utf8", windowsHide: true },
    );
    expect(JSON.parse(raw)).toEqual([
      { name: "before", suffix: "before", file: "home-before.png" },
      { name: "after", suffix: "after", file: "home-after.png" },
      { name: "invalid", suffix: "", file: "home.png" },
      { name: "override", suffix: "custom", file: "home-custom.png" },
      { name: "cleared", suffix: "", file: "home.png" },
    ]);
  });
});
