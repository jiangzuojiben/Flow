import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFlowServer, type FlowServerHandle } from "./server.js";
import { validateDagNodes } from "./workflow/workflowEngine.js";
import { validateTsWorkflowSource } from "./workflow/tsWorkflowRunner.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

async function waitForRunStatus(
  getServer: () => FlowServerHandle,
  runId: string,
  expected: string[],
  timeoutMs = 15_000
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = getServer().store.getWorkflowRun(runId);
    if (run && expected.includes(run.status)) {
      return run;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  const latest = getServer().store.getWorkflowRun(runId);
  throw new Error(
    `Timed out waiting for run ${runId} to reach [${expected.join(", ")}]. Current: ${latest?.status} (error=${latest?.error})`
  );
}

describe("Flow Step 4 Dual-Engine Workflows (JSON DAG + T3-style .ts DSL Replay & Checkpoints)", () => {
  const tempDirs: string[] = [];
  let server: FlowServerHandle | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    for (const dir of tempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore Windows transient cleanup lock
      }
    }
  });

  it("validates DAG cycles and TypeScript workflow syntax", () => {
    expect(
      validateDagNodes([
        { id: "a", title: "A", kind: "code_step", dependsOn: ["b"], config: {} },
        { id: "b", title: "B", kind: "code_step", dependsOn: ["a"], config: {} },
      ])
    ).toContain("Cycle");

    const badTs = validateTsWorkflowSource("const x = 1;");
    expect(badTs.ok).toBe(false);

    const goodTs = validateTsWorkflowSource(`
      const { workflow, step } = Flow;
      export default workflow("ok", { version: 1 }, async (input: { x?: number }) => {
        return await step("s1", () => (input.x ?? 1) + 1);
      });
    `);
    expect(goodTs.ok).toBe(true);
    expect(goodTs.definition?.name).toBe("ok");
  });

  it("executes parallel JSON DAG with isolated worktrees + Gate wakeup, and replays .ts workflow across a full server restart without re-running journaled steps", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "flow-step4-repo-"));
    const dataDir = mkdtempSync(join(tmpdir(), "flow-step4-data-"));
    tempDirs.push(repoDir, dataDir);

    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(
      join(repoDir, "package.json"),
      JSON.stringify({ name: "step4-sandbox", type: "module", scripts: { test: "node --test src/*.test.ts" } }),
      "utf8"
    );
    writeFileSync(
      join(repoDir, "src/basic.test.ts"),
      'import { it } from "node:test"; import assert from "node:assert/strict"; it("works", () => assert.equal(2 * 3, 6));\n',
      "utf8"
    );

    git(repoDir, ["init"]);
    git(repoDir, ["config", "user.email", "flow@test.local"]);
    git(repoDir, ["config", "user.name", "Flow Test"]);
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);

    server = await createFlowServer({ dataDir, port: 0 });
    const { project, mainWorktree } = await server.executeCommand({
      type: "project.import",
      repoPath: repoDir,
      name: "Step4Repo",
    });

    // 1. Seed starter templates (1 JSON DAG + 1 .ts DSL) and verify disk mirror under .flow/workflows/
    const seeded = await server.executeCommand({
      type: "workflow.seedTemplates",
      projectId: project.id,
    });
    expect(seeded.workflows).toHaveLength(2);
    const dagDef = seeded.workflows.find((w) => w.kind === "json_dag")!;
    expect(dagDef.filePath && existsSync(dagDef.filePath)).toBe(true);

    // 2. Run Declarative JSON DAG -> fans out 2 isolated child worktrees -> runs npm test -> suspends on Needs You gate
    const dagStart = await server.executeCommand({
      type: "workflow.run.start",
      workflowId: dagDef.id,
      worktreeId: mainWorktree.id,
    });
    const dagWaiting = await waitForRunStatus(() => server!, dagStart.run.id, ["waiting_gate"]);
    const workerA = dagWaiting.nodes.find((n) => n.nodeId === "impl_worker_a")!;
    const workerB = dagWaiting.nodes.find((n) => n.nodeId === "impl_worker_b")!;
    expect(workerA.status).toBe("completed");
    expect(workerB.status).toBe("completed");
    expect(workerA.worktreeId).toBeTruthy();
    expect(workerB.worktreeId).toBeTruthy();
    expect(workerA.worktreeId).not.toBe(workerB.worktreeId);
    expect(dagWaiting.nodes.find((n) => n.nodeId === "verify_tests")?.status).toBe("completed");

    const gateNode = dagWaiting.nodes.find((n) => n.nodeId === "merge_gate")!;
    expect(gateNode.gateId).toBeTruthy();

    // Resolve gate -> automatic zero-polling wakeup finishes DAG!
    await server.executeCommand({
      type: "gate.resolve",
      gateId: gateNode.gateId!,
      optionId: "Approve & Complete",
    });
    const dagCompleted = await waitForRunStatus(() => server!, dagStart.run.id, ["completed"]);
    expect(dagCompleted.nodes.every((n) => n.status === "completed")).toBe(true);

    // 3. Handwritten T3-style .ts Code Workflow with side-effect counter file to PROVE Replay-from-Top skips completed steps across server restart!
    const counterFile = join(dataDir, "step-exec-count.txt").replace(/\\/g, "/");
    const tsSource = `
      const { workflow, title, step, shell, ask } = Flow;
      export default workflow("durable-ts-check", { version: 1 }, async (input: { release?: string }) => {
        title("Durable TS " + (input.release || "v1"));
        const count = await step("once-only-step", async () => {
          const fs = await import("node:fs");
          const prev = fs.existsSync("${counterFile}") ? Number(fs.readFileSync("${counterFile}", "utf8")) : 0;
          const next = prev + 1;
          fs.writeFileSync("${counterFile}", String(next), "utf8");
          return next;
        });
        const tests = await shell("verify", { command: "npm test" });
        const decision = await ask("ship-gate", {
          title: "Ship durable release?",
          choices: ["ship", "hold"],
        });
        return { shipped: decision.optionId === "ship", onceCount: count, testsOk: tests.ok };
      });
    `;

    const savedTs = await server.executeCommand({
      type: "workflow.save",
      projectId: project.id,
      name: "durable-ts-check.ts",
      kind: "ts_code",
      tsSource,
    });
    expect(savedTs.workflow.validationError).toBeUndefined();

    const tsStart = await server.executeCommand({
      type: "workflow.run.start",
      workflowId: savedTs.workflow.id,
      worktreeId: mainWorktree.id,
      input: { release: "v2.5" },
    });

    const tsWaiting = await waitForRunStatus(() => server!, tsStart.run.id, ["waiting_gate"]);
    expect(tsWaiting.title).toBe("Durable TS v2.5");
    expect(tsWaiting.nodes.map((n) => n.nodeId)).toEqual(["once-only-step", "verify", "ship-gate"]);
    expect(readFileSync(counterFile, "utf8")).toBe("1");

    const tsGateId = tsWaiting.nodes.find((n) => n.nodeId === "ship-gate")!.gateId!;

    // SIMULATE FULL SERVER CRASH & RESTART on the exact same SQLite dataDir!
    await server.close();
    server = await createFlowServer({ dataDir, port: 0 });

    // Resolve gate on restarted server -> replays .ts from top, hits SQLite journal for once-only-step & verify, completes cleanly!
    await server.executeCommand({
      type: "gate.resolve",
      gateId: tsGateId,
      optionId: "ship",
    });

    const tsCompleted = await waitForRunStatus(() => server!, tsStart.run.id, ["completed"]);
    expect(tsCompleted.result).toEqual({
      shipped: true,
      onceCount: 1,
      testsOk: true,
    });
    // Proof: once-only-step executed EXACTLY ONCE across the server restart & replay!
    expect(readFileSync(counterFile, "utf8")).toBe("1");

    // 4. Plan -> Workflow compilation integration
    const arena = await server.executeCommand({
      type: "plan.arena.generate",
      projectId: project.id,
      worktreeId: mainWorktree.id,
      prompt: "Add feature",
      candidates: [{ providerId: "mock", strategyLabel: "Minimal Fix" }],
    });
    const compiledWf = await server.executeCommand({
      type: "workflow.fromPlan",
      planId: arena.plans[0].id,
    });
    expect(compiledWf.workflow.kind).toBe("json_dag");
    expect(compiledWf.workflow.nodes.length).toBeGreaterThanOrEqual(3);
  });
});
