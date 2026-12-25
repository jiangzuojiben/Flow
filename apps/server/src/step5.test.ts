import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFlowServer, type FlowServerHandle } from "./server.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

async function waitForPipeline(
  server: FlowServerHandle,
  pipelineId: string,
  expected: string[],
  timeoutMs = 15_000
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const p = server.store.getTeamPipeline(pipelineId);
    if (p && expected.includes(p.status)) return p;
    await new Promise((r) => setTimeout(r, 60));
  }
  const latest = server.store.getTeamPipeline(pipelineId);
  throw new Error(
    `Timed out waiting for pipeline ${pipelineId}. Latest status=${latest?.status} err=${latest?.error}`
  );
}

describe("Flow Step 5 TeamWork Engine (Role Bots, Writer/Reviewer Loop, Tamper Guard, Circuit Breaker & Group Room)", () => {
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
        // Ignore transient Windows file lock
      }
    }
  });

  it("enforces Writer/Reviewer rework loop, circuit breaker, read-only tamper guard, and moderated Group Room Plan convergence", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "flow-step5-repo-"));
    const dataDir = mkdtempSync(join(tmpdir(), "flow-step5-data-"));
    tempDirs.push(repoDir, dataDir);

    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(
      join(repoDir, "package.json"),
      JSON.stringify({ name: "step5-sandbox", type: "module", scripts: { test: "node --test src/*.test.ts" } }),
      "utf8"
    );
    writeFileSync(
      join(repoDir, "src/ok.test.ts"),
      'import { it } from "node:test"; import assert from "node:assert/strict"; it("ok", () => assert.equal(1, 1));\n',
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
      name: "Step5Repo",
    });

    // 1. Built-in Role Bots seeded + custom bot save/delete
    const snap = server.store.getSnapshot();
    expect(snap.roleBots.length).toBeGreaterThanOrEqual(5);
    const custom = await server.executeCommand({
      type: "bot.save",
      name: "Security Auditor",
      role: "custom",
      providerId: "mock",
      policy: "plan_readonly",
      systemPrompt: "Audit security boundaries",
      memoryRules: ["No hardcoded secrets"],
    });
    expect(custom.bot.memoryRules).toEqual(["No hardcoded secrets"]);
    await server.executeCommand({ type: "bot.delete", botId: custom.bot.id });

    // 2. Topology A — Normal 2-round rework loop (Round 1 changes_requested -> Round 2 approved)
    const pipe1 = await server.executeCommand({
      type: "team.pipeline.start",
      projectId: project.id,
      worktreeId: mainWorktree.id,
      title: "CSV Rework Loop",
      objective: "Fix CSV export [REQUEST_ONE_REWORK]",
      verifyCommand: "npm test",
      coordinatorBotId: "bot-coordinator",
      writerBotId: "bot-implementer",
      reviewerBotId: "bot-reviewer",
      maxReworkRounds: 2,
    });

    const settled1 = await waitForPipeline(server, pipe1.pipeline.id, ["approved"]);
    expect(settled1.rounds).toHaveLength(2);
    expect(settled1.rounds[0].reviewerVerdict).toBe("changes_requested");
    expect(settled1.rounds[1].reviewerVerdict).toBe("approved");
    expect(settled1.finalReport).toContain("PASSED on Round 2/2");

    // 3. Topology A — Rework Circuit Breaker trips at maxReworkRounds = 2 and posts Needs You Gate
    const pipe2 = await server.executeCommand({
      type: "team.pipeline.start",
      projectId: project.id,
      worktreeId: mainWorktree.id,
      title: "Circuit Breaker Check",
      objective: "Complex change [FORCE_BLOCKER]",
      verifyCommand: "npm test",
      coordinatorBotId: "bot-coordinator",
      writerBotId: "bot-implementer",
      reviewerBotId: "bot-reviewer",
      maxReworkRounds: 2,
    });
    const settled2 = await waitForPipeline(server, pipe2.pipeline.id, ["escalated_gate"]);
    expect(settled2.rounds).toHaveLength(2);
    expect(settled2.gateId).toBeTruthy();
    const cbGate = server.store.getSnapshot().decisionGates.find((g) => g.id === settled2.gateId);
    expect(cbGate?.status).toBe("needs_you");
    expect(cbGate?.title).toContain("返工熔断升级");

    // 4. Topology A — Hard Read-Only Reviewer File-Tamper Guard catches unauthorized edit immediately
    const pipe3 = await server.executeCommand({
      type: "team.pipeline.start",
      projectId: project.id,
      worktreeId: mainWorktree.id,
      title: "Tamper Guard Check",
      objective: "Test tamper detection [SIMULATE_RO_VIOLATION]",
      verifyCommand: "npm test",
      coordinatorBotId: "bot-coordinator",
      writerBotId: "bot-implementer",
      reviewerBotId: "bot-reviewer",
      maxReworkRounds: 2,
    });
    const settled3 = await waitForPipeline(server, pipe3.pipeline.id, ["escalated_gate"]);
    expect(settled3.rounds).toHaveLength(1);
    expect(settled3.rounds[0].reviewerVerdict).toBe("policy_violation");
    const secGate = server.store.getSnapshot().decisionGates.find((g) => g.id === settled3.gateId);
    expect(secGate?.title).toContain("安全拦截");

    // Main checkout stays 100% clean across all 3 isolated TeamWork pipelines!
    const mainDiff = await server.worktrees.getDiffSnapshot(mainWorktree);
    expect(mainDiff.isClean).toBe(true);

    // 5. Topology B — Moderated Group Room converges after maxRounds into a real PlanRecord in Multi-Plan Arena
    const createdRoom = await server.executeCommand({
      type: "team.room.create",
      projectId: project.id,
      worktreeId: mainWorktree.id,
      name: "CSV Architecture Council",
      topic: "Decide empty CSV export contract and test scope",
      moderatorBotId: "bot-coordinator",
      memberBotIds: ["bot-architect", "bot-implementer", "bot-reviewer"],
      maxRounds: 2,
      deliverableKind: "plan",
    });

    // Round 1: @architect targeted mention
    const turn1 = await server.executeCommand({
      type: "team.room.send",
      roomId: createdRoom.room.id,
      message: "@architect 请先给出接口边界建议",
      triggerRounds: true,
    });
    expect(turn1.room.currentRound).toBe(1);
    expect(turn1.room.status).toBe("idle");

    // Round 2: full room round -> reaches maxRounds=2 -> Moderator synthesizes single deliverable Plan!
    const turn2 = await server.executeCommand({
      type: "team.room.send",
      roomId: createdRoom.room.id,
      message: "请各位专家补充并由主持者收敛输出最终方案",
      triggerRounds: true,
    });
    expect(turn2.room.currentRound).toBe(2);
    expect(turn2.room.status).toBe("converged");
    expect(turn2.room.deliverablePlanId).toBeTruthy();

    const generatedPlan = server.store.getPlan(turn2.room.deliverablePlanId!);
    expect(generatedPlan).toBeDefined();
    expect(generatedPlan!.steps.length).toBeGreaterThanOrEqual(2);
  });
});
