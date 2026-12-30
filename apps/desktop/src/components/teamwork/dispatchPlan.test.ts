import { describe, expect, it } from "vitest";
import {
  dispatchAttempt, dispatchChanges, dispatchReport, dispatchSessionPolicy, normalizeDispatch, supportsDispatchPolicy,
  type AppStateSnapshot, type DispatchTask, type TaskDispatch, type TicketSplitProposal, type WorktreeRecord,
} from "@flow/shared";
import {
  dispatchAgents, dispatchPreviewModel, dispatchProblem, duplicateDispatch, newDispatch, replaceTasks, reviewDraft,
  splitDispatch, taskSpec, withSummary,
} from "./dispatchPlan";

const wt = { id: "work", projectId: "project", name: "main", status: "ready" } as WorktreeRecord;
const snapshot = {
  projects: [{ id: wt.projectId, isGitRepo: true }], worktrees: [wt],
  installedAgents: [
    { providerId: "mock", installed: true, supportsStructuredChat: true },
    { providerId: "codex", enabled: false, installed: true, supportsStructuredChat: true },
    { providerId: "claude", installed: true, supportsStructuredChat: false },
    { providerId: "cursor", installed: true, supportsStructuredChat: true },
    { providerId: "gemini", installed: true, supportsStructuredChat: true },
  ],
  roleBots: [{ id: "writer", name: "实现", providerId: "mock", policy: "worktree_write" }],
} as unknown as AppStateSnapshot;

describe("task planning and result handoff", () => {
  it("keeps synthesis last, updates prerequisites and never lets another task wait on the summary", () => {
    const start = reviewDraft(wt, snapshot);
    const [a, b, summary] = start.plan.tasks;
    const c = { ...taskSpec("第三项", "要求"), dependsOn: [a.id, b.id, summary.id] };
    const updated = replaceTasks(start, [b, summary, c]);
    expect(updated.plan.tasks.map(t => t.id)).toEqual([b.id, c.id, summary.id]);
    expect(updated.plan.tasks.at(-1)?.dependsOn).toEqual([b.id, c.id]);
    expect(updated.plan.tasks[1].dependsOn).toEqual([b.id]);
    expect(start.plan.tasks.at(-1)?.dependsOn).toEqual([a.id, b.id]);
    const plan = { ...updated.plan, goal: "测试" };
    expect(normalizeDispatch(plan).summaryId).toBe(summary.id);
    expect(() => normalizeDispatch({ ...plan, summaryId: c.id })).toThrow(/汇总任务/);
    const removed = replaceTasks(updated, updated.plan.tasks.slice(0, 2));
    expect(removed.plan.summaryId).toBeUndefined();
    expect(withSummary(removed, snapshot).plan.tasks).toHaveLength(3);
  });

  it("respects customized read-only roles without using a different provider solely for synthesis", () => {
    const role = snapshot.roleBots[0];
    const custom: AppStateSnapshot = { ...snapshot, roleBots: [
      { ...role, id: "bot-architect", policy: "plan_readonly", providerId: "gemini", model: "custom" },
      { ...role, id: "bot-qa", policy: "worktree_write" },
      { ...role, id: "bot-coordinator", policy: "plan_readonly", providerId: "gemini" },
    ] };
    const tasks = reviewDraft(wt, custom).plan.tasks;
    expect(tasks.map(t => t.botId)).toEqual(["bot-architect", undefined, "bot-coordinator"]);
    expect(tasks.every(t => t.policy === "plan_readonly")).toBe(true);
    expect(dispatchPreviewModel(tasks[0], custom).model).toBe("custom");
    const offline = withSummary(newDispatch(wt, [taskSpec("测试", "回归")]), custom);
    expect(offline.plan.tasks.every(t => !t.botId && t.providerId === "mock")).toBe(true);
  });

  it("imports split briefs and role policies without publishing or inheriting CLI defaults", () => {
    const proposal: TicketSplitProposal = {
      epicTitle: "主任务", epicSummary: "共同目标", tickets: [
        { tempKey: "T1", title: "实现", priority: "P0", useCase: "完善主路径", assignee: "Alice",
          acceptance: ["通过回归"], verifyCommand: "npm test", targetPaths: ["src/main.ts"], dependsOn: [],
          agentSpec: { providerId: "mock", botId: "writer", model: "local" } },
        { tempKey: "T2", title: "验证", priority: "P1", useCase: "检查证据", dependsOn: ["T1"], acceptance: ["不漏用例"] },
      ],
    };
    const draft = splitDispatch(wt, proposal, snapshot);
    expect(draft.plan.tasks[0]).toMatchObject({ providerId: "mock", model: "local", policy: "worktree_write" });
    expect(draft.plan.tasks[0].prompt).toMatch(/src\/main\.ts\n验收 · 通过回归\n验证 · npm test/);
    expect(draft.plan.tasks[1]).toMatchObject({ dependsOn: ["T1"], policy: "plan_readonly" });
    expect(JSON.stringify(draft)).not.toContain("Alice");
    expect(dispatchProblem(draft, snapshot)).toBeUndefined();
    expect(dispatchProblem(draft, { ...snapshot, roleBots: [] })).toMatch(/Bot/);
    expect(dispatchProblem(draft, { ...snapshot, projects: [] })).toMatch(/只读/);
    expect(dispatchProblem(draft, { ...snapshot, worktrees: [] })).toMatch(/重新选择/);
    expect(dispatchAgents(snapshot).map(a => a.providerId)).toEqual(["mock", "gemini"]);
    draft.plan.tasks[1].dependsOn.length = 0;
    expect(proposal.tickets[1].dependsOn).toEqual(["T1"]);
  });

  it("separates old attempts from the current evidence, flags overlapping paths and preserves only the brief on reuse", () => {
    const now = new Date().toISOString();
    const draft = withSummary(newDispatch(wt, [taskSpec("提交表单", "界面"), taskSpec("错误提示", "反馈")], "表单", "表单校验"), snapshot);
    const tasks: DispatchTask[] = draft.plan.tasks.map((t, i) => ({
      ...t, policy: i < 2 ? "worktree_write" : "plan_readonly", state: "succeeded",
      attempts: [{ id: "attempt-" + i, state: "succeeded", startedAt: now, endedAt: now,
        output: i === 2 ? "最终结论" : "实现记录", branch: i < 2 ? "branch-" + i : undefined,
        diff: i < 2 ? { total: 2, files: ["form.ts", i + ".ts"], additions: 1, deletions: 0 } : undefined }],
    }));
    tasks[0].attempts.unshift({ id: "prior", state: "failed", startedAt: now, output: "历史失败" });
    const run: TaskDispatch = { ...draft.plan, tasks, id: "run", projectId: wt.projectId, sourceName: wt.name, createdAt: now,
      updatedAt: now, controlVersion: 0, revision: 1, state: "completed" };
    const text = dispatchReport(run);
    expect(text).toContain("form.ts · 任务 1、2");
    expect(text.indexOf("最终结论")).toBeLessThan(text.indexOf("实现记录"));
    expect(text).not.toContain("历史失败");
    expect(dispatchChanges(run)).toMatchObject({ files: 3, branches: 2, partial: false });
    const copy = duplicateDispatch(run, wt);
    expect(copy.plan.requestId).not.toBe(run.requestId);
    expect(copy.plan.summaryId).toBe(run.summaryId);
    expect(copy.plan.tasks[0]).not.toHaveProperty("attempts");
    tasks[0].state = "queued";
    expect(dispatchAttempt(tasks[0])).toBeUndefined();
    tasks[0].state = "canceled";
    tasks[0].stoppedBeforeStart = true;
    expect(dispatchChanges(run).overlaps).toHaveLength(0);
    expect(dispatchReport(run)).not.toContain("branch-0");
  });

  it("maps ACP providers with controlled automation modes (e.g. Antigravity) for task dispatch while excluding ask-only ACP agents", () => {
    expect(dispatchSessionPolicy("antigravity", "worktree_write")).toBe("auto");
    expect(dispatchSessionPolicy("antigravity", "plan_readonly")).toBe("ask");
    expect(dispatchSessionPolicy("hermes", "worktree_write")).toBe("accept-edits");
    expect(dispatchSessionPolicy("hermes", "plan_readonly")).toBe("ask");
    expect(dispatchSessionPolicy("cursor", "worktree_write")).toBeUndefined();
    expect(dispatchSessionPolicy("cursor", "plan_readonly")).toBeUndefined();
    expect(dispatchSessionPolicy("pi", "plan_readonly")).toBe("plan_readonly");
    expect(dispatchSessionPolicy("pi", "worktree_write")).toBeUndefined();
    expect(supportsDispatchPolicy("antigravity", "worktree_write")).toBe(true);
    expect(supportsDispatchPolicy("cursor", "plan_readonly")).toBe(false);

    const withAgy = {
      ...snapshot,
      installedAgents: [
        ...snapshot.installedAgents,
        { providerId: "antigravity", installed: true, supportsStructuredChat: true },
      ],
    } as unknown as AppStateSnapshot;
    expect(dispatchAgents(withAgy).map(a => a.providerId)).toEqual(["mock", "gemini", "antigravity"]);
    const draft = newDispatch(wt, [
      { ...taskSpec("实现", "修改代码", "antigravity"), policy: "worktree_write", model: "gemini-4-neon", effort: "high" },
      { ...taskSpec("复核", "检查改动", "antigravity"), policy: "plan_readonly", model: "gemini-4-neon", effort: "high" },
    ], "AGY 编排", "测试 ACP 编排");
    expect(dispatchProblem(draft, withAgy)).toBeUndefined();
  });
});
