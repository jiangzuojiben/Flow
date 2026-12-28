import { describe, expect, it } from "vitest";
import { normalizeDispatch, type AppStateSnapshot, type MergePreview, type MergeState, type WorktreeRecord } from "@flow/shared";
import { branchDraft, conflictDraft } from "./reviewRequests";

const target = { id: "target", name: "main", projectId: "p", branch: "main" } as WorktreeRecord;
const source = { ...target, id: "source", name: "worker", branch: "flow/incoming" };
const snap = { roleBots: [], installedAgents: [], worktrees: [target, source] } as unknown as AppStateSnapshot;
const preview = { base: "a".repeat(40), sourceHead: "b".repeat(40), targetHead: "c".repeat(40),
  source: source.branch, target: target.branch, conflicts: ["queue.ts"] } as MergePreview;

describe("review drafts", () => {
  it("preserves immutable revisions, separates uncommitted edits and schedules a read-only synthesis", () => {
    const draft = branchDraft(source, target, preview, true, snap);
    const plan = normalizeDispatch(draft.plan);
    expect(plan.worktreeId).toBe(source.id);
    expect(plan.tasks.every(t => t.policy === "plan_readonly")).toBe(true);
    expect(plan.tasks[2].dependsOn).toEqual(plan.tasks.slice(0, 2).map(t => t.id));
    for (const phrase of [preview.base, preview.sourceHead, preview.targetHead, "未提交", "不要修改"])
      expect(plan.goal).toContain(phrase);
    expect(draft.mergeSource).toMatchObject({ worktreeId: target.id, source: source.branch });
  });

  it("analyzes conflicts on the target with bounded quoted paths and no file bodies", () => {
    const conflicts = Array.from({ length: 400 }, (_, n) => ({ path: "branch file\n" + n, base: true, ours: true, theirs: false }));
    const state = { operation: "merge", head: preview.targetHead, incoming: preview.sourceHead, conflicts,
      staged: [], pending: [], source: source.branch } as unknown as MergeState;
    const draft = conflictDraft(target, state, snap);
    const plan = normalizeDispatch(draft.plan);
    expect(plan.worktreeId).toBe(target.id);
    expect(plan.goal).toContain('"branch file\\n0"');
    expect(plan.goal).toContain("清单已截断");
    expect(plan.tasks.every(t => t.policy === "plan_readonly")).toBe(true);
    expect(draft.mergeSource?.source).toBe(source.branch);
  });
});
