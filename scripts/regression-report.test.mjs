import { describe, expect, it, vi } from "vitest";
import {
  evaluateRegressionRun,
  findMatchingOpenIssues,
  parseRegressionMarker,
  reconcileRegressionIssues,
} from "./lib/regression-report.mjs";

function makeGreenNeeds(overrides = {}) {
  return {
    desktop_core: {
      result: "success",
      outputs: { install: "success", build: "success", startup: "success", suite: "success" },
    },
    desktop_editor_git: {
      result: "success",
      outputs: { install: "success", build: "success", suite: "success" },
    },
    desktop_collab_workspaces: {
      result: "success",
      outputs: { install: "success", build: "success", suite: "success" },
    },
    agents: {
      result: "success",
      outputs: { install: "success", build: "success", suite: "success" },
    },
    ...overrides,
  };
}

function createFakeGithub(initialIssues = [], initialComments = {}) {
  let nextNumber = 200;
  const issues = initialIssues.map((i) => ({ ...i }));
  const commentsByIssue = new Map(
    Object.entries(initialComments).map(([num, list]) => [Number(num), list.map((c) => ({ ...c }))])
  );
  const calls = {
    created: [],
    commented: [],
    updated: [],
    assigned: [],
  };

  const api = {
    listForRepo: vi.fn(async ({ state = "open" }) => {
      return issues.filter((i) => state === "all" || i.state === state);
    }),
    listComments: vi.fn(async ({ issue_number }) => {
      return commentsByIssue.get(issue_number) ?? [];
    }),
    create: vi.fn(async ({ title, body }) => {
      const number = nextNumber++;
      const created = {
        number,
        title,
        body,
        state: "open",
        user: { login: "github-actions[bot]" },
        assignees: [],
        html_url: `https://github.com/org/repo/issues/${number}`,
      };
      issues.push(created);
      calls.created.push(created);
      return { data: created };
    }),
    createComment: vi.fn(async ({ issue_number, body }) => {
      const list = commentsByIssue.get(issue_number) ?? [];
      const comment = { body };
      list.push(comment);
      commentsByIssue.set(issue_number, list);
      calls.commented.push({ issue_number, body });
      return { data: comment };
    }),
    update: vi.fn(async ({ issue_number, state, state_reason }) => {
      const target = issues.find((i) => i.number === issue_number);
      if (target) {
        target.state = state;
        target.state_reason = state_reason;
      }
      calls.updated.push({ issue_number, state, state_reason });
      return { data: target };
    }),
    addAssignees: vi.fn(async ({ issue_number, assignees }) => {
      const target = issues.find((i) => i.number === issue_number);
      const assigned = assignees.map((login) => ({ login }));
      if (target) target.assignees = assigned;
      calls.assigned.push({ issue_number, assignees });
      return { data: { assignees: assigned } };
    }),
  };

  const github = {
    rest: { issues: api },
    paginate: vi.fn(async (fn, params) => fn(params)),
  };

  return { github, issues, commentsByIssue, calls };
}

function createFakeCore() {
  const summaryLines = [];
  const summary = {
    addHeading: vi.fn((text) => {
      summaryLines.push(`# ${text}`);
      return summary;
    }),
    addRaw: vi.fn((text) => {
      summaryLines.push(text);
      return summary;
    }),
    addTable: vi.fn(() => summary),
    addLink: vi.fn(() => summary),
    addEOL: vi.fn(() => summary),
  };
  return {
    summary,
    summaryLines,
    warning: vi.fn(),
  };
}

describe("regression-report marker parsing and evaluation", () => {
  it("parses suite, manual PR, and legacy SHA markers accurately", () => {
    expect(parseRegressionMarker("<!-- flow-regression:suite:desktop -->\nbody")).toEqual({
      scope: "suite",
      key: "desktop",
    });
    expect(parseRegressionMarker("<!-- flow-regression:pr:108:agents -->\nbody")).toEqual({
      scope: "pr",
      pr: "108",
      key: "agents",
    });
    expect(
      parseRegressionMarker("<!-- flow-regression:0a889261220c85a1fc61501b61e2e903993ddd5f:desktop -->\nmain · #90")
    ).toEqual({
      scope: "sha",
      sha: "0a889261220c85a1fc61501b61e2e903993ddd5f",
      key: "desktop",
    });
    expect(parseRegressionMarker("plain issue without marker")).toBeNull();
  });

  it("evaluates desktop slice failures, flaky retries, and runner failures", () => {
    const failedDesktop = evaluateRegressionRun(
      makeGreenNeeds({
        desktop_core: {
          result: "failure",
          outputs: { install: "success", build: "success", startup: "success", suite: "failure" },
        },
        desktop_collab_workspaces: {
          result: "success",
          outputs: { install: "success", build: "success", suite: "flaky" },
        },
      })
    );
    expect(failedDesktop.results.desktop).toBe("failure");
    expect(failedDesktop.failedDesktopNames).toEqual(["core"]);
    expect(failedDesktop.flakyItems).toEqual(["desktop (collab-workspaces)"]);
    expect(failedDesktop.results.runner).toBe("unknown");

    const runnerOnlyFailure = evaluateRegressionRun(
      makeGreenNeeds({
        agents: {
          result: "failure",
          outputs: { install: "skipped", build: "skipped", suite: "skipped" },
        },
      })
    );
    expect(runnerOnlyFailure.results.runner).toBe("failure");
    expect(runnerOnlyFailure.summaryRows.some(([name]) => name === "回归运行环境")).toBe(true);
  });

  it("keeps manual PR issues isolated from main suite matching", () => {
    const issues = [
      {
        number: 10,
        state: "open",
        title: "[回归失败] 桌面交互（自 PR #90 起）",
        body: "<!-- flow-regression:suite:desktop -->\nmain · #90",
        user: { login: "github-actions[bot]" },
      },
      {
        number: 11,
        state: "open",
        title: "[回归失败] 桌面交互 · 手动 PR #105",
        body: "<!-- flow-regression:pr:105:desktop -->\n手动 PR · #105",
        user: { login: "github-actions[bot]" },
      },
      {
        number: 12,
        state: "open",
        title: "[回归失败] 桌面交互 · PR #86",
        body: "<!-- flow-regression:fabb1efcd53588090b0b8dd9e7fd8d909fa99a7d:desktop -->\nmain · #86",
        user: { login: "github-actions[bot]" },
      },
    ];

    expect(
      findMatchingOpenIssues(issues, { key: "desktop", isPr: false, pr: "106", sha: "abc1234" }).map((i) => i.number)
    ).toEqual([10, 12]);
    expect(
      findMatchingOpenIssues(issues, { key: "desktop", isPr: true, pr: "105", sha: "abc1234" }).map((i) => i.number)
    ).toEqual([11]);
  });
});

describe("reconcileRegressionIssues lifecycle", () => {
  const baseEnv = {
    repo: { owner: "org", repo: "repo" },
    serverUrl: "https://github.com",
    repository: "org/repo",
    runId: "5001",
    runAttempt: "1",
  };

  it("creates one suite issue on first failure, reuses it on subsequent failures, and deduplicates same SHA+attempt", async () => {
    const fake = createFakeGithub();
    const core = createFakeCore();
    const desktopFail = makeGreenNeeds({
      desktop_core: {
        result: "failure",
        outputs: { install: "success", build: "success", startup: "success", suite: "failure" },
      },
    });

    // First failure creates issue #200
    const first = await reconcileRegressionIssues({
      ...baseEnv,
      github: fake.github,
      sha: "1111111111111111111111111111111111111111",
      pr: "101",
      author: "alice",
      isPr: false,
      needs: desktopFail,
      core,
    });
    expect(first.actions).toEqual([
      { key: "desktop", action: "created", issueNumber: 200, url: "https://github.com/org/repo/issues/200" },
    ]);
    expect(fake.calls.created).toHaveLength(1);
    expect(fake.calls.created[0].title).toBe("[回归失败] 桌面交互（自 PR #101 起）");
    expect(fake.calls.created[0].body).toContain("<!-- flow-regression:suite:desktop -->");
    expect(fake.calls.assigned).toEqual([{ issue_number: 200, assignees: ["alice"] }]);

    // Subsequent main commit still failing desktop reuses #200 without creating a duplicate issue
    const second = await reconcileRegressionIssues({
      ...baseEnv,
      runId: "5002",
      github: fake.github,
      sha: "2222222222222222222222222222222222222222",
      pr: "102",
      author: "bob",
      isPr: false,
      needs: desktopFail,
      core,
    });
    expect(second.actions).toEqual([
      { key: "desktop", action: "reused", issueNumber: 200, url: "https://github.com/org/repo/issues/200" },
    ]);
    expect(fake.calls.created).toHaveLength(1);
    expect(fake.calls.commented).toHaveLength(1);
    expect(fake.calls.commented[0].body).toContain("持续失败");

    // Re-running report for exact same SHA + attempt does not spam another comment
    const dedup = await reconcileRegressionIssues({
      ...baseEnv,
      runId: "5002",
      github: fake.github,
      sha: "2222222222222222222222222222222222222222",
      pr: "102",
      author: "bob",
      isPr: false,
      needs: desktopFail,
      core,
    });
    expect(dedup.actions[0].action).toBe("deduped");
    expect(fake.calls.commented).toHaveLength(1);
  });

  it("auto-closes both suite-scoped and legacy SHA open issues when main passes cleanly, but keeps open on flaky retry", async () => {
    const fake = createFakeGithub([
      {
        number: 93,
        state: "open",
        title: "[回归失败] 桌面交互 · PR #90",
        body: "<!-- flow-regression:0a889261220c85a1fc61501b61e2e903993ddd5f:desktop -->\nmain · #90",
        user: { login: "github-actions[bot]" },
        assignees: [{ login: "alice" }],
        html_url: "https://github.com/org/repo/issues/93",
      },
      {
        number: 120,
        state: "open",
        title: "[回归失败] 桌面交互（自 PR #110 起）",
        body: "<!-- flow-regression:suite:desktop -->\nmain · #110",
        user: { login: "github-actions[bot]" },
        assignees: [{ login: "alice" }],
        html_url: "https://github.com/org/repo/issues/120",
      },
      {
        number: 121,
        state: "open",
        title: "[回归失败] 智能体交互（自 PR #110 起）",
        body: "<!-- flow-regression:suite:agents -->\nmain · #110",
        user: { login: "github-actions[bot]" },
        assignees: [{ login: "alice" }],
        html_url: "https://github.com/org/repo/issues/121",
      },
    ]);
    const core = createFakeCore();

    // Desktop passes cleanly, agents passes only on retry (flaky)
    const partialRecovery = await reconcileRegressionIssues({
      ...baseEnv,
      runId: "5010",
      github: fake.github,
      sha: "3333333333333333333333333333333333333333",
      pr: "115",
      author: "carol",
      isPr: false,
      needs: makeGreenNeeds({
        agents: {
          result: "success",
          outputs: { install: "success", build: "success", suite: "flaky" },
        },
      }),
      core,
    });

    expect(partialRecovery.actions).toEqual([
      { key: "desktop", action: "closed", issueNumber: 93, url: "https://github.com/org/repo/issues/93" },
      { key: "desktop", action: "closed", issueNumber: 120, url: "https://github.com/org/repo/issues/120" },
      { key: "agents", action: "flaky_noted", issueNumber: 121, url: "https://github.com/org/repo/issues/121" },
    ]);
    expect(fake.issues.find((i) => i.number === 93).state).toBe("closed");
    expect(fake.issues.find((i) => i.number === 120).state).toBe("closed");
    expect(fake.issues.find((i) => i.number === 121).state).toBe("open");
    expect(fake.calls.updated).toEqual([
      { issue_number: 93, state: "closed", state_reason: "completed" },
      { issue_number: 120, state: "closed", state_reason: "completed" },
    ]);

    // Next main run passes agents cleanly -> auto-closes #121
    const fullRecovery = await reconcileRegressionIssues({
      ...baseEnv,
      runId: "5011",
      github: fake.github,
      sha: "4444444444444444444444444444444444444444",
      pr: "116",
      author: "carol",
      isPr: false,
      needs: makeGreenNeeds(),
      core,
    });
    expect(fullRecovery.actions).toEqual([
      { key: "agents", action: "closed", issueNumber: 121, url: "https://github.com/org/repo/issues/121" },
    ]);
    expect(fake.issues.find((i) => i.number === 121).state).toBe("closed");
  });

  it("never closes main regression issues from a manual PR run and handles runner failure recovery", async () => {
    const fake = createFakeGithub([
      {
        number: 130,
        state: "open",
        title: "[回归失败] 桌面交互（自 PR #120 起）",
        body: "<!-- flow-regression:suite:desktop -->\nmain · #120",
        user: { login: "github-actions[bot]" },
        assignees: [],
        html_url: "https://github.com/org/repo/issues/130",
      },
      {
        number: 131,
        state: "open",
        title: "[回归失败] 回归运行环境（自 PR #120 起）",
        body: "<!-- flow-regression:suite:runner -->\nmain · #120",
        user: { login: "github-actions[bot]" },
        assignees: [],
        html_url: "https://github.com/org/repo/issues/131",
      },
    ]);
    const core = createFakeCore();

    // Manual PR passing green must NOT touch main issues #130 or #131
    const prRun = await reconcileRegressionIssues({
      ...baseEnv,
      github: fake.github,
      sha: "5555555555555555555555555555555555555555",
      pr: "125",
      author: "dave",
      isPr: true,
      needs: makeGreenNeeds(),
      core,
    });
    expect(prRun.actions).toEqual([]);
    expect(fake.issues.find((i) => i.number === 130).state).toBe("open");
    expect(fake.issues.find((i) => i.number === 131).state).toBe("open");

    // Main run where desktop is skipped/unknown still closes runner issue #131 without closing desktop #130
    const mainPartial = await reconcileRegressionIssues({
      ...baseEnv,
      github: fake.github,
      sha: "6666666666666666666666666666666666666666",
      pr: "126",
      author: "dave",
      isPr: false,
      needs: makeGreenNeeds({
        desktop_core: {
          result: "success",
          outputs: { install: "success", build: "success", startup: "success", suite: "skipped" },
        },
      }),
      core,
    });
    expect(mainPartial.actions).toEqual([
      { key: "runner", action: "closed", issueNumber: 131, url: "https://github.com/org/repo/issues/131" },
    ]);
    expect(fake.issues.find((i) => i.number === 130).state).toBe("open");
    expect(fake.issues.find((i) => i.number === 131).state).toBe("closed");
  });
});
