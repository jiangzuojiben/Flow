import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFlowServer, type FlowServerHandle } from "./server.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

describe("Flow Step 3 Multi-Plan Arena, Batch Review, Synthesis & Parallel Worktree Race", () => {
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

  it("runs Arena generation, Take/Skip/NeedsWork review, v2 revision, cross-plan synthesis, DAG compilation, and dual Worktree Race", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "flow-step3-repo-"));
    const dataDir = mkdtempSync(join(tmpdir(), "flow-step3-data-"));
    tempDirs.push(repoDir, dataDir);

    // Seed mini sandbox repo with real node --test script
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(
      join(repoDir, "package.json"),
      JSON.stringify({ name: "step3-sandbox", type: "module", scripts: { test: "node --test src/*.test.ts" } }),
      "utf8"
    );
    writeFileSync(join(repoDir, "src/csvExporter.ts"), "export const ok = true;\n", "utf8");
    writeFileSync(
      join(repoDir, "src/csv.test.ts"),
      'import { it } from "node:test"; import assert from "node:assert/strict"; it("passes", () => assert.equal(1 + 1, 2));\n',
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
      name: "Step3Sandbox",
    });

    // 1. Generate 2 competing candidate plans concurrently in plan_readonly mode
    const arena = await server.executeCommand({
      type: "plan.arena.generate",
      projectId: project.id,
      worktreeId: mainWorktree.id,
      prompt: "Fix CSV export empty list handling and add RFC-4180 escaping.",
      candidates: [
        { providerId: "mock", strategyLabel: "Minimal Safe Fix" },
        { providerId: "mock", strategyLabel: "Modular Refactor Strategy B" },
      ],
    });
    expect(arena.plans).toHaveLength(2);
    expect(arena.plans[0].arenaGroupId).toBe(arena.arenaGroupId);
    expect(arena.plans[1].arenaGroupId).toBe(arena.arenaGroupId);
    expect(arena.plans[0].title).not.toBe(arena.plans[1].title);

    const [planA, planB] = arena.plans;

    // 2. Orca-style Batch Review: mark Take / Skip / Needs work + notes
    await server.executeCommand({
      type: "plan.step.decide",
      planId: planA.id,
      stepId: planA.steps[0].id,
      decision: "take",
      reviewerNote: "Header-only empty CSV is preferred",
    });
    await server.executeCommand({
      type: "plan.step.decide",
      planId: planA.id,
      stepId: planA.steps[1].id,
      decision: "needs_work",
      reviewerNote: "Also escape CRLF newlines",
    });
    await server.executeCommand({
      type: "plan.step.decide",
      planId: planA.id,
      stepId: planA.steps[2].id,
      decision: "skip",
    });

    // Export decisions.json via HTTP endpoint
    const exportRes = await fetch(
      `http://127.0.0.1:${server.port}/api/plans/${encodeURIComponent(planA.id)}/decisions`
    );
    const exportJson = (await exportRes.json()) as {
      ok: boolean;
      exportData: { summary: { take: number; skip: number; needsWork: number; reviewed: number } };
    };
    expect(exportJson.ok).toBe(true);
    expect(exportJson.exportData.summary).toMatchObject({
      take: 1,
      skip: 1,
      needsWork: 1,
      reviewed: 3,
    });

    // 3. Targeted revision creates v2 and marks v1 superseded
    const revised = await server.executeCommand({
      type: "plan.revise",
      planId: planA.id,
      additionalGuidance: "Keep changes minimal",
    });
    expect(revised.plan.version).toBe(2);
    expect(revised.plan.parentPlanId).toBe(planA.id);
    expect(revised.previousPlan.status).toBe("superseded");

    // 4. Cross-plan synthesis combining Take steps from Plan A v2 and Plan B
    await server.executeCommand({
      type: "plan.step.decide",
      planId: planB.id,
      stepId: planB.steps[0].id,
      decision: "take",
    });
    const synthesized = await server.executeCommand({
      type: "plan.synthesize",
      projectId: project.id,
      worktreeId: mainWorktree.id,
      sourcePlanIds: [revised.plan.id, planB.id],
      title: "Hybrid Plan A+B",
    });
    expect(synthesized.plan.steps.length).toBeGreaterThanOrEqual(2);
    expect(synthesized.plan.steps.every((s) => s.decision === "take")).toBe(true);

    // 5. Approve and compile into Step-4-ready Workflow DAG JSON
    const approved = await server.executeCommand({
      type: "plan.approve",
      planId: synthesized.plan.id,
    });
    expect(approved.plan.status).toBe("approved");
    expect(approved.plan.compiledDagJson).toContain("shell_verify");
    expect(approved.plan.compiledDagJson).toContain("decision_gate");

    // 6. Parallel Worktree Race on 2 competing plans with real `npm test` verification
    const race = await server.executeCommand({
      type: "plan.race.start",
      planIds: [revised.plan.id, planB.id],
      verifyCommand: "npm test",
    });
    expect(race.plans).toHaveLength(2);
    expect(race.plans[0].raceStatus).toBe("passed");
    expect(race.plans[1].raceStatus).toBe("passed");
    expect(race.plans[0].raceWorktreeId).not.toBe(race.plans[1].raceWorktreeId);
    expect(race.plans[0].raceDiffSummary).toContain("1 file(s) changed");

    // Main checkout stays completely clean!
    const mainDiff = await server.worktrees.getDiffSnapshot(mainWorktree);
    expect(mainDiff.isClean).toBe(true);

    // Comparative Decision Gate posted to Needs You Inbox and resolvable
    expect(race.gate).toBeDefined();
    expect(race.gate!.status).toBe("needs_you");
    const resolvedGate = await server.executeCommand({
      type: "gate.resolve",
      gateId: race.gate!.id,
      optionId: `pick:${revised.plan.id}`,
      note: "Cleaner diff",
    });
    expect(resolvedGate.gate.status).toBe("resolved");
  });
});
