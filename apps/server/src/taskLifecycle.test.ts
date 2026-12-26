import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { WorkflowDefinitionRecord, WorkflowKind, WorkflowNodeDef, WorkflowRunStatus } from "@flow/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFlowServer, type FlowServerHandle } from "./server.js";

let root: string;
let repo: string;
let dataDir: string;
let server: FlowServerHandle;
let projectId: string;
let worktreeId: string;

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "flow-lifecycle-"));
  repo = join(root, "repo");
  dataDir = join(root, "data");
  mkdirSync(repo);
  server = await createFlowServer({ dataDir, port: 0 });
});

afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

async function openProject(useGit = false) {
  if (useGit) {
    git("init", "-b", "main", "--template=");
    git("config", "user.name", "Flow Test");
    git("config", "user.email", "flow@test.local");
    writeFileSync(join(repo, ".gitignore"), ".flow/\n");
    git("add", ".");
    git("-c", "commit.gpgSign=false", "commit", "-m", "init");
  }
  const result = await server.executeCommand({ type: "project.import", repoPath: repo });
  projectId = result.project.id;
  worktreeId = result.mainWorktree.id;
}

async function restart(prepare?: (db: DatabaseSync) => void) {
  await server.close();
  if (prepare) {
    const db = new DatabaseSync(join(dataDir, "state.sqlite"));
    try { prepare(db); } finally { db.close(); }
  }
  server = await createFlowServer({ dataDir, port: 0 });
}

const wait = { interval: 25, timeout: 10_000 };
const gate = (id: string) => server.store.getSnapshot().decisionGates.find(g => g.id === id);
const decide = (gateId: string, optionId: string, note?: string) =>
  server.executeCommand({ type: "gate.resolve", gateId, optionId, note });
const cancel = (runId: string) => server.executeCommand({ type: "workflow.run.cancel", runId });
const resume = (runId: string) => server.executeCommand({ type: "workflow.run.resume", runId });

async function settled(id: string, status: WorkflowRunStatus) {
  return vi.waitFor(() => {
    const current = server.store.getWorkflowRun(id)!;
    expect(current?.status, current?.error).toBe(status);
    return current;
  }, wait);
}

function shell(id: string, command: string, ...dependsOn: string[]): WorkflowNodeDef {
  return { id, title: id, kind: "shell_verify", config: { command }, dependsOn };
}

const decision: WorkflowNodeDef = {
  id: "approve", title: "Approve?", kind: "decision_gate", config: { choices: ["yes", "no"] }, dependsOn: [],
};

async function save(name: string, source: WorkflowNodeDef[] | string, previous?: WorkflowDefinitionRecord) {
  const { workflow } = await server.executeCommand({
    type: "workflow.save", projectId, name, id: previous?.id, expectedVersion: previous?.version,
    ...typeof source === "string" ? {
      kind: "ts_code" as const,
      tsSource: `const { workflow, shell, ask, step } = Flow;
        export default workflow("test", async () => { ${source} });`,
    } : { kind: "json_dag" as const, nodes: source },
  });
  expect(workflow.validationError).toBeFalsy();
  return workflow;
}

async function start(def: WorkflowDefinitionRecord) {
  return (await server.executeCommand({
    type: "workflow.run.start", workflowId: def.id, expectedVersion: def.version, worktreeId,
  })).run.id;
}

function gated(kind: WorkflowKind, command: string, previous?: WorkflowDefinitionRecord) {
  return save("approval", kind === "json_dag" ? [decision, shell("write", command, "approve")] :
    `await ask("approve", { title: "Approve?", choices: ["yes","no"] });
     return await shell("write", ${JSON.stringify(command)});`, previous);
}

describe.each(["json_dag", "ts_code"] as const)("%s approval and cancellation", kind => {
  beforeEach(() => openProject());

  it("pins the starting definition across edits and restarts and accepts only the first valid choice", async () => {
    const v1 = await gated(kind, 'node -e "console.log(11111)"');
    const id = await start(v1);
    const gateId = (await settled(id, "waiting_gate")).nodes[0].gateId!;
    const v2 = await gated(kind, 'node -e "console.log(22222)"', v1);
    await restart();
    expect(server.store.getWorkflowRun(id)?.workflowVersion).toBe(v1.version);
    expect(server.store.getWorkflowDef(v1.id)?.version).toBe(v2.version);
    await expect(decide(gateId, "old-choice")).rejects.toThrow(/选项/);
    expect(gate(gateId)?.status).toBe("needs_you");
    expect(server.store.getJournalEntry(id, "approve")).toBeUndefined();
    const snapshots: string[] = [];
    const unsubscribe = server.store.subscribe((event, snapshot) => {
      if (event.type !== "gate.resolved") return;
      const run = snapshot.workflowRuns.find(r => r.id === id)!;
      snapshots.push(`${run.status}/${run.nodes[0].status}`);
    });
    const results = await Promise.allSettled([decide(gateId, "yes", "first"), decide(gateId, "no", "second")]);
    unsubscribe();
    expect(results.map(r => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(snapshots).toEqual(["running/completed"]);
    const completed = await settled(id, "completed");
    expect(completed.nodes[1].output).toMatchObject({ stdout: "11111" });
    const resolution = gate(gateId)?.resolution;
    expect(resolution).toMatchObject({ optionId: "yes", note: "first" });
    expect(completed.nodes[0].output).toEqual(resolution);
    expect(server.store.getJournalEntry(id, "approve")?.output).toEqual(resolution);
    const next = await start(v2);
    await decide((await settled(next, "waiting_gate")).nodes[0].gateId!, "yes");
    expect((await settled(next, "completed")).nodes[1].output).toMatchObject({ stdout: "22222" });
  });

  it("withdraws a pending decision with its run and disallows any late execution", async () => {
    const def = await gated(kind, "node -v");
    const id = await start(def);
    const gateId = (await settled(id, "waiting_gate")).nodes[0].gateId!;
    await expect(server.executeCommand({ type: "workflow.delete", workflowId: def.id })).rejects.toThrow(/取消/);
    await cancel(id);
    await restart();
    expect(gate(gateId)?.status).toBe("canceled");
    await expect(decide(gateId, "yes")).rejects.toThrow(/撤回/);
    expect((await resume(id)).run.status).toBe("canceled");
    expect(server.store.getJournalEntry(id, "write")).toBeUndefined();
    await server.executeCommand({ type: "workflow.delete", workflowId: def.id });
  });

  it("stops the real shell process tree before returning from cancel", async () => {
    writeFileSync(join(repo, "writer.cjs"), `
      const fs = require("node:fs");
      fs.writeFileSync("started", "");
      setTimeout(() => fs.writeFileSync("late", ""), 1000);
    `);
    const cmd = "node writer.cjs";
    const def = await save("write", kind === "json_dag" ? [shell("write", cmd)] : `await shell("write", "${cmd}");`);
    const id = await start(def);
    await vi.waitFor(() => expect(existsSync(join(repo, "started"))).toBe(true), wait);
    expect((await cancel(id)).run.status).toBe("canceled");
    await delay(1150);
    expect(existsSync(join(repo, "late"))).toBe(false);
    expect((await resume(id)).run.nodes[0].status).toBe("skipped");
    expect(server.store.getJournalEntry(id, "write")).toBeUndefined();
  });
});

describe("workflow recovery", () => {
  it("keeps pending runs accessible beyond the history limit and cancels orphaned decisions", async () => {
    await openProject();
    const def = await save("history", [decision]);
    const id = await start(def);
    const pending = await settled(id, "waiting_gate");
    const gateId = pending.nodes[0].gateId!;
    const oldGate = gate(gateId)!;
    server.store.runInTx(() => {
      for (let i = 0; i < 50; i++) {
        server.store.insertWorkflowRun({
          ...pending, id: `history-${i}`, status: "completed", nodes: [],
          createdAt: new Date(Date.parse(pending.createdAt) + i + 1).toISOString(),
        }, def);
      }
      server.store.insertDecisionGate({ ...oldGate, id: "orphan", sourceId: "missing" });
    });
    await restart();
    expect(server.store.getSnapshot().workflowRuns.some(r => r.id === id)).toBe(true);
    expect(gate(gateId)?.status).toBe("needs_you");
    expect(gate("orphan")?.status).toBe("canceled");
    await cancel(id);
    expect(gate(gateId)?.status).toBe("canceled");
  });

  it("does not wake a workflow while Git is removing its checkout", async () => {
    await openProject(true);
    const { worktree } = await server.executeCommand({ type: "worktree.create", projectId, name: "disposable" });
    const workflow = await save("removing", [decision]);
    const { run } = await server.executeCommand({ type: "workflow.run.start", workflowId: workflow.id, worktreeId: worktree.id });
    const gateId = (await settled(run.id, "waiting_gate")).nodes[0].gateId!;
    const removal = server.executeCommand({ type: "worktree.remove", worktreeId: worktree.id });
    await expect(decide(gateId, "yes")).rejects.toThrow(/Git/);
    expect(gate(gateId)?.resolution).toBeUndefined();
    await removal;
    expect(gate(gateId)?.status).toBe("canceled");
    expect(server.store.getWorkflowRun(run.id)).toBeUndefined();
  });

  it("rolls back a decision, its journal and all emitted events if the run update fails", async () => {
    await openProject();
    const id = await start(await save("atomic", [decision]));
    const gateId = (await settled(id, "waiting_gate")).nodes[0].gateId!;
    const events: string[] = [];
    const unsubscribe = server.store.subscribe(event => events.push(event.type));
    server.store.db.exec(`CREATE TEMP TRIGGER reject_run BEFORE UPDATE ON workflow_runs
      BEGIN SELECT RAISE(ABORT, 'simulated database failure'); END`);
    await expect(decide(gateId, "yes")).rejects.toThrow(/simulated/);
    server.store.db.exec("DROP TRIGGER reject_run");
    unsubscribe();
    expect(events).not.toContain("gate.resolved");
    expect(gate(gateId)?.status).toBe("needs_you");
    expect(server.store.getJournalEntry(id, "approve")).toBeUndefined();
    expect(server.store.getWorkflowRun(id)?.status).toBe("waiting_gate");
    await decide(gateId, "no");
    await settled(id, "completed");
  });

  it("interrupts a TypeScript callback itself and ignores late success and failure", async () => {
    await openProject();
    const late = join(repo, "unexpected.txt");
    const id = await start(await save("timer", `return await step("wait", async () => {
      await new Promise(resolve => setTimeout(resolve, 850));
      require("node:fs").writeFileSync(${JSON.stringify(late)}, "too late");
      return "done";
    });`));
    await vi.waitFor(() => expect(server.store.getWorkflowRun(id)?.nodes[0]?.status).toBe("running"), wait);
    await cancel(id);
    await delay(1000);
    expect(existsSync(late)).toBe(false);
    expect(server.store.getJournalEntry(id, "wait")).toBeUndefined();
    for (const status of ["completed", "paused"] as const) {
      expect(server.store.updateWorkflowRun(id, { status }).status).toBe("canceled");
    }
    expect((await resume(id)).run.status).toBe("canceled");
  });

  it("cancels unbounded TypeScript steps without waiting for the user's promise", async () => {
    await openProject();
    const id = await start(await save("pending", `await step("wait", () => new Promise(() => {}));`));
    await vi.waitFor(() => expect(server.store.getWorkflowRun(id)?.nodes[0]?.status).toBe("running"), wait);
    expect((await cancel(id)).run.status).toBe("canceled");
    expect(server.store.hasRunningTasks(worktreeId)).toBe(false);
  });

  it("keeps a nested TypeScript approval actionable across restart without a phantom running step", async () => {
    await openProject();
    const id = await start(await save("nested", `
      const receipt = await step("review", () => ask("decision", { title: "OK?", choices: ["yes", "no"] }));
      return receipt.optionId;
    `));
    const waiting = await settled(id, "waiting_gate");
    expect(waiting.nodes.map(n => n.status)).toEqual(["pending", "waiting_gate"]);
    await restart();
    expect(server.store.getWorkflowRun(id)?.status).toBe("waiting_gate");
    await decide(waiting.nodes[1].gateId!, "yes");
    expect((await settled(id, "completed")).result).toBe("yes");
  });

  it("also stops descendants spawned by a TypeScript step outside Flow.shell", async () => {
    await openProject();
    writeFileSync(join(repo, "nested.cjs"), `
      const fs = require("node:fs");
      fs.writeFileSync("nested-ready", "");
      setTimeout(() => fs.writeFileSync("escaped", ""), 900);
    `);
    const id = await start(await save("child", `
      await step("spawn", () => new Promise(resolve => {
        const child = require("node:child_process").spawn(process.execPath, ["nested.cjs"], {
          cwd: ${JSON.stringify(repo)}, stdio: "ignore", windowsHide: true
        });
        child.on("exit", resolve);
      }));
    `));
    await vi.waitFor(() => expect(existsSync(join(repo, "nested-ready"))).toBe(true), wait);
    await cancel(id);
    await delay(1050);
    expect(existsSync(join(repo, "escaped"))).toBe(false);
    expect(server.store.getWorkflowRun(id)?.status).toBe("canceled");
  });

  it("migrates legacy waiting runs only when the starting definition is recoverable", async () => {
    await openProject();
    const stable = await start(await save("stable", [decision]));
    const stableGate = (await settled(stable, "waiting_gate")).nodes[0].gateId!;
    const v1 = await gated("json_dag", "node -v");
    const changed = await start(v1);
    const staleGate = (await settled(changed, "waiting_gate")).nodes[0].gateId!;
    await gated("json_dag", "node -v", v1);
    await restart(db => db.exec("ALTER TABLE workflow_runs DROP COLUMN definition_json"));
    expect(server.store.getWorkflowRun(stable)?.workflowVersion).toBe(1);
    await decide(stableGate, "yes");
    await settled(stable, "completed");
    expect(server.store.getWorkflowRun(changed)).toMatchObject({ status: "failed", error: expect.stringContaining("版本") });
    expect(gate(staleGate)?.status).toBe("canceled");
    await expect(decide(staleGate, "yes")).rejects.toThrow();
    await restart();
    expect(server.store.getWorkflowRun(changed)?.status).toBe("failed");
  });

  it("restores old cancellations overwritten by late script callbacks without guessing from stop text", async () => {
    await openProject();
    const def = await gated("ts_code", "node -v");
    const paused = await start(def);
    const finished = await start(def);
    for (const id of [paused, finished]) {
      await settled(id, "waiting_gate");
      await cancel(id);
    }
    const stopped = await start(await save("stopped", 'Flow.stop("Canceled by user");'));
    await settled(stopped, "stopped");
    await restart(db => {
      db.prepare("UPDATE workflow_runs SET status = 'paused', error = 'late' WHERE id = ?").run(paused);
      db.prepare("UPDATE workflow_runs SET status = 'completed', result_json = '1' WHERE id = ?").run(finished);
      db.exec("ALTER TABLE workflow_runs DROP COLUMN definition_json");
    });
    for (const id of [paused, finished]) {
      expect((await resume(id)).run.status).toBe("canceled");
      expect(server.store.getWorkflowRun(id)?.result).toBeUndefined();
    }
    expect(server.store.getWorkflowRun(stopped)?.status).toBe("stopped");
    await restart();
    const count = server.store.db.prepare(
      "SELECT count(*) AS n FROM domain_events WHERE type = 'workflow.run.cancellation_restored'"
    ).get();
    expect(count?.n).toBe(2);
  });

  it("reconciles a duplicated legacy approval with the actual journal without deleting the audit trail", async () => {
    await openProject();
    const id = await start(await save("legacy", [decision]));
    const gateId = (await settled(id, "waiting_gate")).nodes[0].gateId!;
    await decide(gateId, "yes", "first");
    const original = (await settled(id, "completed")).nodes[0].output;
    const late = { optionId: "no", note: "late", resolvedAt: new Date().toISOString() };
    server.store.appendEvent("gate.resolved", gateId, late);
    await restart(db => {
      db.prepare("UPDATE decision_gates SET resolution_json = ? WHERE id = ?").run(JSON.stringify(late), gateId);
      db.exec("ALTER TABLE workflow_runs DROP COLUMN definition_json");
    });
    expect(gate(gateId)?.resolution).toEqual(original);
    await restart();
    const events = server.store.db.prepare("SELECT type FROM domain_events WHERE entity_id = ? ORDER BY seq")
      .all(gateId).map(e => e.type);
    expect(events).toEqual(["gate.created", "gate.resolved", "gate.resolved", "gate.resolution_restored"]);
  });

  it("blocks legacy retries after an invalid option was accepted by the previous runtime", async () => {
    await openProject();
    const id = await start(await gated("json_dag", "node -v"));
    const pending = await settled(id, "waiting_gate");
    const answer = { optionId: "removed", resolvedAt: new Date().toISOString() };
    server.store.upsertJournalEntry(id, "approve", "completed", answer);
    await restart(db => {
      db.exec("ALTER TABLE workflow_runs DROP COLUMN definition_json");
      db.prepare("UPDATE decision_gates SET status = 'resolved', resolution_json = ? WHERE source_id = ?")
        .run(JSON.stringify(answer), id);
      const nodes = [{ ...pending.nodes[0], status: "completed", output: answer }, pending.nodes[1]];
      db.prepare("UPDATE workflow_runs SET status = 'paused', nodes_json = ? WHERE id = ?")
        .run(JSON.stringify(nodes), id);
    });
    expect((await resume(id)).run).toMatchObject({ status: "failed", error: expect.stringContaining("审批") });
    expect(server.store.getJournalEntry(id, "write")).toBeUndefined();
  });

  it("releases a clean checkout after interruption and only retries unfinished steps on explicit resume", async () => {
    await openProject(true);
    git("branch", "other");
    const trace = join(repo, ".flow", "trace");
    const id = await start(await save("interrupted", [
      shell("once", `node -e "require('fs').appendFileSync('.flow/trace','A')"`),
      shell("retry", `node -e "require('fs').appendFileSync('.flow/trace','B')"`, "once"),
    ]));
    // Simulate an abrupt exit between the first durable checkpoint and the second command.
    const finished = await settled(id, "completed");
    writeFileSync(trace, "A");
    await restart(db => {
      const nodes = [finished.nodes[0], { ...finished.nodes[1], status: "running", output: undefined }];
      db.prepare("DELETE FROM workflow_step_journal WHERE run_id = ? AND step_key = 'retry'").run(id);
      db.prepare("UPDATE workflow_runs SET status = 'running', nodes_json = ? WHERE id = ?").run(JSON.stringify(nodes), id);
    });
    const paused = await settled(id, "paused");
    expect(paused.nodes.map(node => node.status)).toEqual(["completed", "failed"]);
    expect(readFileSync(trace, "utf8")).toBe("A");
    for (const branch of ["other", "main"]) {
      await server.executeCommand({ type: "worktree.switchBranch", worktreeId, branch });
      expect(git("branch", "--show-current")).toBe(branch);
    }
    await resume(id);
    await settled(id, "completed");
    expect(readFileSync(trace, "utf8")).toBe("AB");
  });
});

function review(options: { objective?: string; projectId?: string; writerBotId?: string } = {}) {
  return server.executeCommand({
    type: "team.pipeline.start", projectId, worktreeId, title: "Review", objective: "Inspect [FORCE_BLOCKER]",
    coordinatorBotId: "bot-coordinator", writerBotId: "bot-implementer", reviewerBotId: "bot-reviewer",
    maxReworkRounds: 1, verifyCommand: "node -v", ...options,
  });
}

describe("team review and room lifecycle", () => {
  it("refuses in-place, cross-project and read-only deliveries before provisioning a checkout", async () => {
    const plain = join(root, "plain");
    mkdirSync(plain);
    const marker = join(plain, "team-impl-delivery.ts");
    writeFileSync(marker, "keep this file");
    const imported = await server.executeCommand({ type: "project.import", repoPath: plain });
    projectId = imported.project.id;
    worktreeId = imported.mainWorktree.id;
    await expect(review()).rejects.toThrow(/Git/);
    expect(readFileSync(marker, "utf8")).toBe("keep this file");
    await openProject(true);
    await expect(review({ projectId: imported.project.id })).rejects.toThrow(/当前项目/);
    const { bot } = await server.executeCommand({
      type: "bot.save", role: "custom", name: "Read only", providerId: "mock",
      policy: "plan_readonly", systemPrompt: "Inspect only",
    });
    await expect(review({ writerBotId: bot.id })).rejects.toThrow(/可写/);
    expect(server.store.listWorktreesForProject(projectId)).toHaveLength(1);
    expect(server.store.getSnapshot().teamPipelines).toHaveLength(0);
    expect(git("status", "--porcelain")).toBe("");
  });

  it.each([
    ["accept_with_risk", "approved", "人工接受"],
    ["take_over_cli", "handed_off", "接管"],
    ["discard_worktree", "canceled", "手动清理"],
    ["inspect_and_revert", "handed_off", "手动回退"],
    ["abort_pipeline", "canceled", "手动清理"],
  ])("applies %s once and preserves unmerged changes across restart", async (choice, status, explanation) => {
    await openProject(true);
    const violation = choice === "inspect_and_revert" || choice === "abort_pipeline";
    const { pipeline } = await review({ objective: violation ? "[SIMULATE_RO_VIOLATION]" : "[FORCE_BLOCKER]" });
    const id = pipeline.id;
    const get = () => server.store.getTeamPipeline(id)!;
    await vi.waitFor(() => expect(get().status, get().error).toBe("escalated_gate"), wait);
    const gateId = get().gateId!;
    const wt = server.store.getWorktree(get().worktreeId)!;
    expect(wt.id).not.toBe(worktreeId);
    const file = join(wt.path, "team-impl-delivery.ts");
    const original = readFileSync(file, "utf8");
    await decide(gateId, choice, "review note");
    expect(get().status).toBe(status);
    await expect(decide(gateId, choice, "replace")).rejects.toThrow(/已处理/);
    // Also cover databases from versions which updated only the gate.
    await restart(choice === "accept_with_risk" ? db => {
      db.prepare("UPDATE team_pipelines SET status = 'escalated_gate', final_report = NULL WHERE id = ?").run(id);
    } : undefined);
    expect(get().status).toBe(status);
    expect(get().finalReport).toContain(explanation);
    expect(get().finalReport).toContain("review note");
    expect(gate(gateId)?.resolution).toMatchObject({ optionId: choice, note: "review note" });
    expect(readFileSync(file, "utf8")).toBe(original);
    if (status === "canceled") {
      await expect(server.executeCommand({ type: "worktree.remove", worktreeId: wt.id })).rejects.toThrow();
      expect(existsSync(file)).toBe(true);
    }
    expect(git("status", "--porcelain")).toBe("");
  });

  it("retires a room's pending gate when the room is removed", async () => {
    await openProject();
    const { room } = await server.executeCommand({
      type: "team.room.create", projectId, worktreeId, name: "Decide", topic: "Review options",
      moderatorBotId: "bot-coordinator", memberBotIds: ["bot-qa", "bot-reviewer"],
      maxRounds: 1, deliverableKind: "decision_gate",
    });
    const { room: pending } = await server.executeCommand({
      type: "team.room.send", roomId: room.id, message: "What next?", triggerRounds: true,
    });
    const gateId = pending.deliverableGateId!;
    expect(gate(gateId)?.status).toBe("needs_you");
    await server.executeCommand({ type: "team.room.delete", roomId: room.id });
    expect(gate(gateId)?.status).toBe("canceled");
    await restart();
    await expect(decide(gateId, "approve_consensus")).rejects.toThrow(/撤回/);
    expect(server.store.getTeamRoom(room.id)).toBeUndefined();
  });

  it("marks abandoned running reviews as interrupted and releases their worktrees", async () => {
    await openProject(true);
    const starting = review();
    await expect(server.executeCommand({ type: "project.remove", projectId })).rejects.toThrow(/任务/);
    const { pipeline } = await starting;
    await restart(db => {
      db.prepare("UPDATE team_pipelines SET status = 'running' WHERE id = ?").run(pipeline.id);
    });
    expect(server.store.getTeamPipeline(pipeline.id)).toMatchObject({
      status: "failed", error: expect.stringContaining("中断"),
    });
    expect(server.store.hasRunningTasks(pipeline.worktreeId)).toBe(false);
    await server.executeCommand({ type: "project.remove", projectId });
    expect(server.store.getProject(projectId)).toBeUndefined();
  });
});
