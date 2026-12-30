import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";

export type GithubRequest = { method: "POST" | "PUT"; path: string; body: Record<string, unknown> };
export type GithubApi = (request: GithubRequest) => Promise<unknown>;
const exec = promisify(execFile);

function apiError(error: { code?: number | string; stderr?: string; stdout?: string; killed?: boolean }) {
  // Never forward the raw CLI error. It may contain private resource names,
  // authorization headers, URLs with credentials or the user's review text.
  const text = (error.stderr ?? "") + (error.stdout ?? "").slice(0, 300);
  if (error.code === "ENOENT") return new Error("找不到 GitHub CLI。请安装 gh，并在终端执行 gh auth login。");
  if (error.killed) return new Error("GitHub 响应超时，请刷新核对远端结果。");
  if (/rate limit/i.test(text)) return new Error("GitHub 请求已达限额，请稍后刷新。");
  if (/401|auth login|credentials|authentication token/i.test(text))
    return new Error("GitHub CLI 尚未登录或授权已失效，请在终端执行 gh auth login。");
  if (/403|forbidden|not accessible/i.test(text)) return new Error("GitHub 拒绝了请求，请核对账号权限和仓库规则。");
  if (/404|not found|could not resolve/i.test(text)) return new Error("GitHub 找不到对应仓库或 PR，请核对 origin 和账号权限。");
  if (/409|422|already exists|405|not mergeable/i.test(text))
    return new Error("GitHub 未接受操作。请刷新核对分支、已有 PR 和仓库保护规则。");
  return new Error("无法确认 GitHub 请求结果。请检查网络、gh 登录和仓库权限，刷新后再试。");
}

// Fixed host and argv. Keep titles, repository selectors, review bodies and
// credentials out of command lines. No shell, checkout-local CLI or git alias.
export const githubApi: GithubApi = async request => {
  const call = exec("gh", ["api", "--hostname", "github.com", "--method", request.method,
    request.path, "--input", "-", "-H", "Accept: application/vnd.github+json"],
    { cwd: homedir(), windowsHide: true, encoding: "utf8", timeout: 25000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1",
        GH_PAGER: "cat", GH_DEBUG: "", NO_COLOR: "1" } });
  call.child.stdin?.on("error", () => {}).end(JSON.stringify(request.body));
  let response: unknown;
  try {
    const { stdout } = await call;
    response = stdout.trim() ? JSON.parse(stdout) : {};
  } catch (e) { throw apiError(e as Parameters<typeof apiError>[0]); }
  if (!response || typeof response !== "object" || "errors" in response) throw apiError({});
  return response;
};

export async function graph<T>(api: GithubApi, query: string, variables: Record<string, unknown>): Promise<T> {
  const value = await api({ method: "POST", path: "graphql", body: { query, variables } });
  if (!value || typeof value !== "object" || "errors" in value || !("data" in value) || !value.data)
    throw new Error("GitHub 返回了不完整的结果，请重新读取。");
  return value.data as T;
}

const repoFields = `
  nameWithOwner isArchived isDisabled viewerPermission defaultBranchRef { name }
  mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed
  sourceRef: ref(qualifiedName: $headRef) { target { oid } }
  targetRef: ref(qualifiedName: $baseRef) { target { oid } }
`;
const identity = `number state headRefName baseRefName headRefOid isCrossRepository headRepository { nameWithOwner }`;

export const branchesQuery = `query FlowBranches($owner:String!, $name:String!, $source:String!, $base:String!, $headRef:String!, $baseRef:String!) {
  viewer { login }
  repository(owner:$owner, name:$name) {
    ${repoFields}
    pullRequests(first:30, headRefName:$source, baseRefName:$base, orderBy:{field:CREATED_AT,direction:DESC}) {
      nodes { ${identity} }
      pageInfo { hasNextPage }
    }
  }
}`;

export const epicPullRequestsQuery = `query FlowEpicPullRequests($owner:String!, $name:String!, $source:String!, $base:String!) {
  repository(owner:$owner, name:$name) {
    nameWithOwner
    pullRequests(first:20, headRefName:$source, baseRefName:$base, orderBy:{field:CREATED_AT,direction:DESC}) {
      nodes {
        ${identity}
        title
        isDraft
        createdAt
      }
    }
  }
}`;

function rollup(required: boolean) {
  const isRequired = required ? "isRequired(pullRequestNumber:$number)" : "";
  return `statusCheckRollup {
    state contexts(first:100) {
      totalCount pageInfo { hasNextPage }
      nodes {
        __typename
        ... on CheckRun {
          id name status conclusion detailsUrl permalink startedAt completedAt ${isRequired}
          checkSuite { workflowRun { resourcePath workflow { name } } }
        }
        ... on StatusContext { context state targetUrl createdAt ${isRequired} }
      }
    }
  }`;
}

export const reviewQuery = `query FlowReview($owner:String!, $name:String!, $number:Int!, $headRef:String!, $baseRef:String!) {
  viewer { login }
  repository(owner:$owner, name:$name) {
    ${repoFields}
    pullRequest(number:$number) {
      ${identity}
      id title bodyText author { login } viewerDidAuthor viewerCanUpdate baseRefOid isDraft
      mergeable mergeStateStatus isInMergeQueue isMergeQueueEnabled autoMergeRequest { enabledAt }
      reviewDecision changedFiles mergedAt mergeCommit { oid ${rollup(false)} }
      ${rollup(true)}
      reviewRequests(first:25) { nodes { requestedReviewer { ... on User { login } ... on Team { slug } } } }
      latestOpinionatedReviews(first:50) { nodes { state commit { oid } } pageInfo { hasNextPage } }
      reviews(last:20) { nodes { state bodyText author { login } submittedAt url commit { oid } } }
      comments(last:10) { nodes { bodyText author { login } createdAt url } }
      reviewThreads(first:100) {
        pageInfo { hasNextPage }
        nodes { id path line isResolved isOutdated viewerCanReply viewerCanResolve
          comments(last:1) { nodes { bodyText author { login } createdAt url } } }
      }
    }
  }
}`;

export const readyQuery = `mutation FlowReady($id:ID!) {
  markPullRequestReadyForReview(input:{pullRequestId:$id}) { pullRequest { number isDraft } }
}`;

export const checkQuery = `query FlowCheck($id:ID!) {
  viewer { login }
  node(id:$id) {
    ... on CheckRun {
      id repository { nameWithOwner }
      steps(first:100) { pageInfo { hasNextPage } nodes { number name status conclusion secondsToCompletion } }
      annotations(first:20) { pageInfo { hasNextPage } nodes {
        annotationLevel message path location { start { line } }
      } }
    }
  }
}`;

export const replyQuery = `mutation FlowReply($id:ID!, $body:String!) {
  addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}) {
    comment { id }
  }
}`;

export const resolveQuery = `mutation FlowResolve($id:ID!) {
  resolveReviewThread(input:{threadId:$id}) { thread { id isResolved } }
}`;
