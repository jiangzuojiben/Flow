import { describe, expect, it } from "vitest";
import { acceptance, checkSummary, type AppStateSnapshot, type DeliveryContext, type GithubSnapshot,
  type PullRequest, type TestRecord, type WorktreeRecord } from "@flow/shared";
import { batchReport, branchGroup, initialBase, investigation, localAcceptance, planError, prBody, refreshDelay, reportText } from "./model";

const head = "b".repeat(40), target = "a".repeat(40);
const tree = { worktreeId: "one", head, branch: "feature", dirty: 0, staged: 0, conflicts: 0, untracked: 0 };
const context: DeliveryContext = {
  tree, subject: "feat: support queues", branches: ["main", "other"], pushable: true, suggestions: [], revision: "v1",
  template: "## Changes\r\n\r\n<!-- internal note -->\r\n\r\n## Tests\r\n\r\n## Risk",
};
const wt = { id: "one", projectId: "p", name: "Worker", branch: "feature", baseRef: "origin/main" } as WorktreeRecord;
const passed: TestRecord = {
  id: "run", worktreeId: "one", branch: "feature", head, dirty: false, phase: "passed", createdAt: 20, passed: 1, total: 1,
  minutes: 1, steps: [{ command: "private command", phase: "passed", stdout: "sensitive data" }],
};
const pr: PullRequest = {
  id: "pr", number: 42, state: "OPEN", changed: 4, canUpdate: true, threads: [], threadsComplete: true, requested: [],
  url: "https://github.com/org/repo/pull/42", author: "u", own: false, title: "Add a queue", body: "private body",
  mergeable: "MERGEABLE", mergeState: "CLEAN", baseHead: target, head, draft: false, autoMerge: false, queue: false,
  reviews: [], approvedCurrent: true, changesRequested: false,
  ci: { checks: [{ name: "test", required: true, phase: "passed", detail: "SUCCESS" }], total: 1, complete: true, phase: "passed" },
};
const gh: GithubSnapshot = {
  repo: "org/repo", source: tree.branch, base: "main", defaultBranch: "main", viewer: "v", permission: "WRITE", readOnly: false,
  methods: ["squash"], canPush: false, remoteHead: head, baseHead: target, revision: "g", fetchedAt: 100, pr,
};
const remote = (patch: Partial<PullRequest>): GithubSnapshot => ({ ...gh, pr: { ...pr, ...patch } });
describe("test and PR evidence", () => {
  it("prefers the task target and never guesses an unrelated branch from the default checkout", () => {
    expect(initialBase(wt, context)).toBe("main");
    expect(initialBase(wt, context, "other")).toBe("other");
    expect(initialBase({ ...wt, branch: "main" }, context, "main")).toBe("");
    expect(initialBase(wt, { ...context, branches: ["unrelated"] })).toBe("");
  });
  it("validates editable steps before confirmation", () => {
    expect(planError({ commands: "\n", minutes: 1 })).toBeTruthy();
    expect(planError({ commands: "git status\n".repeat(13), minutes: 1 })).toBeTruthy();
    expect(planError({ commands: "node test.cjs", minutes: 61 })).toBeTruthy();
    expect(planError({ commands: "node test.cjs", minutes: 2 })).toBeUndefined();
  });
  it("uses current evidence in templates without leaking commands, logs or hidden comments", () => {
    const body = prBody(context, passed);
    expect(body).toContain("## Changes\n\n## Tests\n\n- 本地测试 · bbbbbbbb · 通过 · 1 / 1 步");
    expect(body).not.toMatch(/internal note|private command|sensitive data/);
    expect(prBody(context, { ...passed, dirty: true })).not.toContain("通过");
    expect(prBody(context, { ...passed, head: target })).not.toContain("通过");
    expect(reportText(context, "main", passed, gh)).not.toMatch(/private|sensitive/);
  });
  it("drafts two read-only tasks and a dependent summary with no raw review or test content", () => {
    const snap = { roleBots: [], installedAgents: [] } as unknown as AppStateSnapshot;
    const draft = investigation(wt, context, snap, { type: "delivery", worktreeId: wt.id, tab: "ci" }, passed, gh);
    expect(draft.plan.tasks.map(t => t.policy)).toEqual(["plan_readonly", "plan_readonly", "plan_readonly"]);
    expect(draft.plan.tasks[2].dependsOn).toEqual(draft.plan.tasks.slice(0, 2).map(t => t.id));
    expect(draft.plan.goal).toContain(head);
    expect(draft.plan.goal).not.toMatch(/private|sensitive/);
  });
  it("distinguishes a partial or failed run from the count of successful jobs", () => {
    expect(checkSummary({ ...pr.ci, total: 2, phase: "failed", checks: [...pr.ci.checks, {
      name: "build", required: true, phase: "failed", detail: "FAILURE",
    }] })).toBe("1 失败 · 1 通过");
    expect(checkSummary({ ...pr.ci, total: 100, phase: "unknown", complete: false })).toContain("仅显示 1 / 100");
  });
  it("slows polling on settled pull requests and stops after a final post-merge result", () => {
    expect(refreshDelay(gh)).toBe(300000);
    expect(refreshDelay(remote({ ci: { ...pr.ci, phase: "pending" } }))).toBe(30000);
    expect(refreshDelay(remote({ state: "MERGED" }))).toBe(30000);
    expect(refreshDelay(remote({ state: "MERGED", mergedCi: pr.ci }))).toBe(0);
    expect(refreshDelay(remote({ state: "CLOSED" }))).toBe(0);
    expect(refreshDelay({ ...gh, pr: undefined })).toBe(0);
  });
  it("prioritizes local failures over a remote pass and reports outstanding reviews", () => {
    expect(branchGroup(passed, gh)).toBe("green");
    expect(branchGroup({ ...passed, phase: "failed" }, gh)).toBe("attention");
    expect(branchGroup(passed, remote({ changesRequested: true }))).toBe("attention");
    expect(branchGroup(passed, remote({ decision: "REVIEW_REQUIRED" }))).toBe("waiting");
    expect(branchGroup(passed, remote({ state: "MERGED", mergedCi: pr.ci }))).toBe("merged");
  });
  it("distinguishes the current local merge result from a different target commit", () => {
    const merged = { head, source: "worker" };
    expect(localAcceptance(context, merged, passed).every(l => l.state === "ok")).toBe(true);
    expect(localAcceptance(context, { ...merged, head: target }, passed)[0].state).toBe("block");
    expect(localAcceptance(context, merged, { ...passed, worktreeId: "worker" })[2].state).toBe("warn");
    expect(reportText(context, "", passed, undefined, merged)).toContain("目标提交 " + head);
  });
  it("does not represent whitespace checks as a passing project test", () => {
    const check = { ...passed, whitespaceOnly: true };
    expect(prBody(context, check)).toContain("未运行项目测试");
    expect(localAcceptance(context, { head, source: "worker" }, check)[2].state).toBe("warn");
    expect(reportText(context, "main", check, gh)).toContain("尚未运行项目测试");
    expect(batchReport({ title: "本批", branches: { feature: "任务" } }, [wt], [check], {})).toContain("仅 Git 空白检查");
    expect(localAcceptance(context, { head, source: "worker" }, { ...check, phase: "failed" })[2].state).toBe("block");
  });
  it("labels incomplete batch evidence and omits private content, stale snapshots and raw errors", () => {
    const batch = { title: "批次", branches: { feature: "实现", deleted: "评审" } };
    const failed = batchReport(batch, [wt], [passed], { one: { error: "secret error", data: gh } });
    expect(failed).toContain("工作树不可用");
    expect(failed).toContain("读取失败");
    expect(failed).not.toMatch(/secret|github.com|sensitive|private/);
    const valid = batchReport(batch, [wt], [{ ...passed, head: target }], { one: { data: gh } });
    expect(valid).toContain(pr.url);
    expect(valid).toContain("本地测试与 PR 提交不同");
    expect(valid).not.toMatch(/private|sensitive/);
  });
  it("holds the merge for stale, incomplete and repository-blocked results", () => {
    const checks: Partial<PullRequest>[] = [
      { mergeState: "BLOCKED" }, { mergeState: "BEHIND" }, { mergeable: "CONFLICTING" }, { draft: true }, { queue: true },
      { autoMerge: true }, { baseHead: head }, { changesRequested: true }, { threadsComplete: false },
      { decision: "REVIEW_REQUIRED" }, { ci: { ...pr.ci, complete: false } }, { ci: { ...pr.ci, phase: "pending" } },
    ];
    for (const patch of checks) expect(acceptance(tree, passed, remote(patch)).some(row => row.state === "block")).toBe(true);
    expect(acceptance(tree, passed, gh).every(row => row.state === "ok")).toBe(true);
    expect(acceptance(tree, undefined, remote({ approvedCurrent: false, ci: { ...pr.ci, phase: "none", checks: [], total: 0 } }))
      .filter(row => row.state === "warn").map(row => row.name)).toEqual(["自动化测试", "代码评审", "CI 检查"]);
  });
});
