// Deterministic, in-process fixture. No gh executable or network calls.
import assert from "node:assert/strict";
const page = nodes => ({ nodes, pageInfo: { hasNextPage: false } });
const who = login => ({ login });
const link = "https://github.com/flow-demo/queue";
const time = "2026-12-28T09:21:00Z";
export function checkRun(name, conclusion, id, required = true) {
  return { __typename: "CheckRun", id: "check-" + id, name, isRequired: required, conclusion,
    status: conclusion ? "COMPLETED" : "IN_PROGRESS", startedAt: time,
    completedAt: conclusion ? "2026-12-28T09:23:43Z" : null,
    detailsUrl: link + "/actions/runs/" + id, checkSuite: { workflowRun: {
      resourcePath: "/flow-demo/queue/actions/runs/" + id, workflow: { name: "PR 验证" },
    } } };
}
export function rollup(...nodes) {
  const state = nodes.some(n => n.conclusion === "FAILURE") ? "FAILURE" :
    nodes.some(n => n.status === "IN_PROGRESS") ? "PENDING" : "SUCCESS";
  return { state, contexts: { ...page(nodes), totalCount: nodes.length } };
}
export function mockGithub() {
  const calls = [], writes = [];
  const repo = {
    nameWithOwner: "flow-demo/queue", isArchived: false, isDisabled: false, defaultBranchRef: { name: "main" },
    viewerPermission: "WRITE", squashMergeAllowed: true, mergeCommitAllowed: false, rebaseMergeAllowed: false,
  };
  const fixture = {
    calls, writes, repo, viewer: who("lin"), pr: undefined, others: [], source: "", base: "main",
    seed(branch, head, baseHead) {
      fixture.source = branch;
      repo.sourceRef = { target: { oid: head } };
      repo.targetRef = { target: { oid: baseHead } };
    },
    create(title = "feat(queue): 支持优先队列", draft = false, body = "使用工作树中的提交，保持普通任务顺序。") {
      const pr = fixture.pr = {
        id: "PR_demo", number: 42, state: "OPEN", isCrossRepository: false, headRepository: { nameWithOwner: repo.nameWithOwner },
        headRefName: fixture.source, baseRefName: fixture.base, headRefOid: repo.sourceRef.target.oid, baseRefOid: repo.targetRef.target.oid,
        title, author: who("ming"), bodyText: body, viewerDidAuthor: false, viewerCanUpdate: true,
        isDraft: draft, reviewDecision: "REVIEW_REQUIRED", changedFiles: 2, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED",
        isMergeQueueEnabled: false, isInMergeQueue: false, autoMergeRequest: null, mergeCommit: null,
        latestOpinionatedReviews: page([]), reviews: page([]), comments: page([]), reviewThreads: page([]),
        reviewRequests: page([{ requestedReviewer: who("lin") }]),
        statusCheckRollup: rollup(checkRun("Flow PR Title", "SUCCESS", 41001),
          checkRun("Flow PR Windows", "FAILURE", 41002), checkRun("类型检查", "SUCCESS", 41003),
          checkRun("桌面端冒烟测试", "SKIPPED", 41004, false)),
      };
      return pr;
    },
    green() {
      fixture.pr.mergeStateStatus = "CLEAN";
      fixture.pr.statusCheckRollup = rollup(checkRun("Flow PR Title", "SUCCESS", 41001),
        checkRun("Flow PR Windows", "SUCCESS", 41002), checkRun("类型检查", "SUCCESS", 41003),
        checkRun("桌面端冒烟测试", "SUCCESS", 41004, false));
    },
    discussion() {
      fixture.pr.reviewThreads = page([{ id: "thread-demo", viewerCanReply: true, viewerCanResolve: true,
        path: "src/queue.ts", line: 4, isOutdated: false, isResolved: false,
        comments: page([{ author: who("chen"), bodyText: "多个任务优先级相同时，是否仍按入队时间排序？",
          createdAt: time, url: link + "/pull/42#discussion_r12" }]) }]);
    },
    async api(request) {
      calls.push(structuredClone(request));
      const { path, body, method } = request;
      const pr = fixture.pr;
      const wrap = plus => structuredClone({ data: { viewer: fixture.viewer, repository: { ...repo, ...plus } } });
      if (path === "graphql" && body.query.includes("query FlowCheck")) {
        assert.equal(body.variables.id, "check-41002");
        return { data: { viewer: fixture.viewer, node: {
          id: body.variables.id, repository: { nameWithOwner: repo.nameWithOwner },
          steps: page([
            { number: 1, name: "安装依赖", conclusion: "SUCCESS", secondsToCompletion: 19 },
            { number: 2, name: "TypeScript 类型检查", conclusion: "SUCCESS", secondsToCompletion: 8 },
            { number: 3, name: "Windows 并行队列回归", conclusion: "FAILURE", secondsToCompletion: 32 },
            { number: 4, name: "打包桌面应用", conclusion: "SKIPPED" },
          ]),
          annotations: page([{ path: "src/queue.test.ts", location: { start: { line: 34 } }, annotationLevel: "FAILURE",
            message: "两个紧急任务同优先级时，第二个任务提前执行。请核对队列排序的稳定性。" }]),
        } } };
      }
      if (path === "graphql" && body.query.includes("query Flow")) {
        assert.equal(body.variables.owner + "/" + body.variables.name, repo.nameWithOwner);
        assert.equal(body.variables.baseRef, "refs/heads/" + fixture.base);
        assert.equal(body.variables.headRef, "refs/heads/" + fixture.source);
        if (body.query.includes("query FlowBranches"))
          return wrap({ pullRequests: page([...fixture.others, ...pr ? [pr] : []]) });
        assert.equal(body.variables.number, pr.number);
        return wrap({ pullRequest: pr });
      }
      writes.push(structuredClone(request));
      if (path === "graphql" && body.query.includes("mutation FlowReply")) {
        assert.equal(body.variables.id, "thread-demo");
        pr.reviewThreads.nodes[0].comments = page([{ author: fixture.viewer, bodyText: body.variables.body,
          createdAt: time, url: link + "/pull/42#discussion_r13" }]);
        return { data: { addPullRequestReviewThreadReply: { comment: { id: "reply-demo" } } } };
      }
      if (path === "graphql" && body.query.includes("mutation FlowResolve")) {
        assert.equal(body.variables.id, "thread-demo");
        const thread = pr.reviewThreads.nodes[0];
        thread.isResolved = true;
        return { data: { resolveReviewThread: { thread: { id: thread.id, isResolved: true } } } };
      }
      if (path === "repos/flow-demo/queue/pulls" && method === "POST") {
        assert.equal(body.head, fixture.source);
        assert.equal(body.base, fixture.base);
        const made = fixture.create(body.title, body.draft, body.body);
        made.viewerDidAuthor = true;
        made.author = fixture.viewer;
        return { number: made.number, head: { sha: made.headRefOid }, base: { ref: made.baseRefName } };
      }
      if (path === "graphql" && body.query.includes("mutation FlowReady")) {
        assert.equal(body.variables.id, pr.id);
        pr.isDraft = false;
        return { data: { markPullRequestReadyForReview: { pullRequest: { number: pr.number, isDraft: false } } } };
      }
      if (path === "repos/flow-demo/queue/pulls/42/reviews" && method === "POST") {
        assert.equal(body.commit_id, pr.headRefOid);
        const review = { author: fixture.viewer, state: { APPROVE: "APPROVED", COMMENT: "COMMENTED",
          REQUEST_CHANGES: "CHANGES_REQUESTED" }[body.event], bodyText: body.body, commit: { oid: pr.headRefOid },
          url: link + "/pull/42#pullrequestreview-12", submittedAt: time };
        pr.reviews.nodes.push(review);
        if (body.event !== "COMMENT") {
          pr.latestOpinionatedReviews = page([review]);
          pr.reviewDecision = review.state;
          pr.reviewRequests = page([]);
        }
        return { id: 12, state: review.state, commit_id: pr.headRefOid };
      }
      if (path === "repos/flow-demo/queue/actions/runs/41002/rerun-failed-jobs" && method === "POST") {
        pr.statusCheckRollup = rollup(checkRun("Flow PR Title", "SUCCESS", 41001), checkRun("Flow PR Windows", null, 41002));
        return {};
      }
      if (path === "repos/flow-demo/queue/pulls/42/merge" && method === "PUT") {
        assert.equal(body.sha, pr.headRefOid);
        assert.equal(body.merge_method, "squash");
        assert.equal(body.commit_title, pr.title);
        pr.state = "MERGED";
        pr.mergedAt = time;
        pr.mergeCommit = { oid: "d".repeat(40), statusCheckRollup: rollup(checkRun("主分支回归", null, 91002)) };
        repo.sourceRef = null;
        repo.targetRef = { target: { oid: pr.mergeCommit.oid } };
        return { merged: true, sha: pr.mergeCommit.oid };
      }
      throw Error("Unexpected server request " + method + " " + path);
    },
  };
  return fixture;
}
