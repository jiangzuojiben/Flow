import { describe, expect, it } from "vitest";
import { githubRepo, testSuggestions } from "./context.js";
import { ciSummary } from "./githubRead.js";
import { graph } from "./githubApi.js";

type Rollup = NonNullable<Parameters<typeof ciSummary>[0]>;
type Check = Rollup["contexts"]["nodes"][number];
const repo = "flow-demo/queue";
const run = (detail: string, patch: Partial<Check> = {}): Check => ({
  __typename: "CheckRun", name: "Windows", context: "", state: "", conclusion: detail, status: "COMPLETED", ...patch,
});
const summary = (nodes: Check[], state = "SUCCESS", partial = false) =>
  ciSummary({ state, contexts: { nodes, pageInfo: { hasNextPage: partial }, totalCount: nodes.length } }, repo);

describe("delivery context", () => {
  it.each(["https://github.com/", "git@github.com:", "ssh://git@github.com/"])("parses a single origin for %s", prefix => {
    expect(githubRepo(prefix + repo + ".git")).toBe(repo);
  });
  it("rejects credentials, ambiguous origins, traversal, and lookalike hosts", () => {
    for (const host of ["http://github.com/a/b", "https://github.com.evil.invalid/a/b", "https://token@github.com/a/b",
      "git@github.com:a/b\nhttps://github.com/a/b", "https://github.com/a/..", "https://github.com/a/../foo", "file:///a/b",
      "ssh://github.com/org/repo", "https://github.com/a/b?other", "https://github.com/a/%00"]) expect(githubRepo(host)).toBeUndefined();
  });
  it("presents only known test scripts as suggestions, keeping arbitrary manifest keys out of shell commands", () => {
    const suggestions = testSuggestions(JSON.stringify({ scripts: {
      "test && publish": "deploy", "test:unit": "node unit.cjs", "postinstall": "install", "build": "node build.js",
    } }), "pnpm");
    expect(suggestions.map(s => s.command)).toEqual(["pnpm run test:unit", "pnpm run build", "git show --check --format= HEAD"]);
    expect(suggestions.filter(s => s.selected)).toHaveLength(1);
    expect(testSuggestions("invalid")).toEqual([{ command: "git show --check --format= HEAD", selected: true }]);
  });
});

describe("CI rollup", () => {
  it("does not count missing, skipped, pending or truncated results as green", () => {
    expect(ciSummary(null, repo).phase).toBe("none");
    expect(summary([]).phase).toBe("none");
    expect(summary([run("NEUTRAL"), run("SKIPPED")]).phase).toBe("skipped");
    expect(summary([run("SUCCESS")], "PENDING").phase).toBe("pending");
    expect(summary([run("SUCCESS")], "SUCCESS", true)).toMatchObject({ phase: "unknown", complete: false });
    expect(summary([run("SUCCESS")], "ERROR").phase).toBe("failed");
    expect(summary([run("UNKNOWN")]).phase).toBe("unknown");
    expect(summary([run("SUCCESS"), run("SKIPPED")]).phase).toBe("passed");
  });
  it("unifies legacy status and Actions checks and sorts failures first", () => {
    const checks = summary([run("SUCCESS"), run("TIMED_OUT"), run("", { status: "IN_PROGRESS" }),
      run("", { __typename: "StatusContext", context: "external", state: "FAILURE", isRequired: true })]);
    expect(checks.phase).toBe("failed");
    expect(checks.checks.map(c => c.phase)).toEqual(["failed", "failed", "pending", "passed"]);
    expect(checks.checks[0]).toMatchObject({ name: "external", required: true });
  });
  it("does not authorize retries based on a details URL or a different workflow repository", () => {
    const detailsUrl = "https://github.com/" + repo + "/actions/runs/123?token=private";
    const check = (resourcePath: string, url = detailsUrl) => summary([run("FAILURE", {
      detailsUrl: url, checkSuite: { workflowRun: { resourcePath } },
    })]).checks[0];
    expect(check("/" + repo + "/actions/runs/321")).toMatchObject({ url: detailsUrl.split("?")[0], runId: "321" });
    expect(check("/external/fork/actions/runs/123").runId).toBeUndefined();
    expect(check("/other", "https://github.com.evil.invalid/a").url).toBeUndefined();
    expect(check("/other", "javascript:alert(1)").url).toBeUndefined();
  });
  it("rejects GraphQL errors even when a partial response includes data", async () => {
    await expect(graph(async () => ({ data: {}, errors: [{ message: "sensitive" }] }), "query", {}))
      .rejects.toThrow(/不完整/);
  });
});
