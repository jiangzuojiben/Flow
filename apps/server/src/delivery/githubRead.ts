import type { CheckDetails, CheckPhase, CiCheck, CiSummary, DeliveryContext, GithubSnapshot, MergeMethod,
  PrFeedback, PullRequest, TestBadge, WorktreeRecord } from "@flow/shared";
import { fingerprint, localGit, validOid } from "../git/integrationStatus.js";
import { branchesQuery, checkQuery, graph, reviewQuery, type GithubApi } from "./githubApi.js";

type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean } };
type Author = { login: string };
type Oid = { oid: string };
interface CheckNode {
  id?: string;
  __typename: "CheckRun" | "StatusContext"; name: string; context: string;
  status: string; conclusion?: string; state: string; isRequired?: boolean;
  permalink?: string; detailsUrl?: string; targetUrl?: string;
  startedAt?: string; completedAt?: string; createdAt?: string;
  checkSuite?: { workflowRun?: { resourcePath: string; workflow?: { name: string } } };
}
interface Rollup {
  state: string;
  contexts: Page<CheckNode> & { totalCount: number };
}
interface Identity {
  number: number; headRefName: string; baseRefName: string; headRefOid: string;
  headRepository?: { nameWithOwner: string }; isCrossRepository: boolean; state: PullRequest["state"];
}
interface Comment {
  bodyText: string; createdAt?: string; author?: Author; url: string;
  state?: string; submittedAt?: string; commit?: Oid;
}
interface Details extends Identity {
  id: string; title: string; bodyText: string; author?: Author; viewerDidAuthor: boolean; viewerCanUpdate: boolean;
  baseRefOid: string; isDraft: boolean; mergeable: string; mergeStateStatus: string; isInMergeQueue: boolean;
  isMergeQueueEnabled: boolean; autoMergeRequest?: unknown; reviewDecision?: string; changedFiles: number;
  mergedAt?: string; mergeCommit?: Oid & { statusCheckRollup: Rollup | null };
  statusCheckRollup: Rollup | null;
  reviewRequests?: Page<{ requestedReviewer?: { login?: string; slug?: string } }>;
  latestOpinionatedReviews: Page<{ state: string; commit?: Oid }>;
  reviews: Page<Comment>; comments: Page<Comment>;
  reviewThreads: Page<{ id: string; viewerCanReply: boolean; viewerCanResolve: boolean;
    path: string; line?: number; isResolved: boolean; isOutdated: boolean; comments: Page<Comment> }>;
}
interface Repo {
  nameWithOwner: string; isArchived: boolean; isDisabled: boolean; viewerPermission?: string;
  defaultBranchRef?: { name: string }; mergeCommitAllowed: boolean; squashMergeAllowed: boolean; rebaseMergeAllowed: boolean;
  sourceRef?: { target: Oid }; targetRef?: { target: Oid };
}
type Response<T> = { viewer: Author; repository: Repo & T };

function githubUrl(input?: string) {
  if (!input || input.length > 2048) return;
  try {
    const url = new URL(input);
    if (url.origin === "https://github.com" && !url.username && !url.password) {
      url.search = "";
      return url.href;
    }
  } catch { /* Only offer navigable GitHub links. */ }
}

function checkPhase(detail: string): CheckPhase {
  if (detail === "SUCCESS") return "passed";
  if (["FAILURE", "ERROR", "CANCELLED", "ACTION_REQUIRED", "TIMED_OUT", "STARTUP_FAILURE", "STALE"].includes(detail)) return "failed";
  if (["NEUTRAL", "SKIPPED"].includes(detail)) return "skipped";
  if (["PENDING", "EXPECTED", "IN_PROGRESS", "QUEUED", "REQUESTED", "WAITING"].includes(detail)) return "pending";
  return "unknown";
}

export function ciSummary(rollup: Rollup | null, repo: string): CiSummary {
  if (rollup === null) return { phase: "none", checks: [], total: 0, complete: true };
  if (!rollup?.contexts?.nodes) throw new Error("GitHub 检查信息缺失，请刷新。");
  const { nodes, pageInfo, totalCount: total } = rollup.contexts;
  let complete = pageInfo?.hasNextPage === false && total === nodes.length;
  const checks: CiCheck[] = [];
  for (const item of nodes) {
    if (!item || !["CheckRun", "StatusContext"].includes(item.__typename)) { complete = false; continue; }
    const check = item.__typename === "CheckRun";
    const detail = (check ? item.conclusion || item.status : item.state) || "UNKNOWN";
    const phase = checkPhase(detail);
    const run = item.checkSuite?.workflowRun;
    const runPath = run?.resourcePath;
    const prefix = "/" + repo.toLowerCase() + "/actions/runs/";
    const runId = runPath?.toLowerCase().startsWith(prefix) ?
      /^([1-9]\d{0,19})(?:\/attempts\/\d+)?\/?$/.exec(runPath.slice(prefix.length))?.[1] : undefined;
    checks.push({ id: check ? item.id : undefined,
      name: (check ? item.name : item.context).slice(0, 300), required: item.isRequired === true, phase, detail,
      workflow: run?.workflow?.name?.slice(0, 150), runId,
      url: githubUrl(item.detailsUrl || item.targetUrl) ?? githubUrl(item.permalink),
      startedAt: item.startedAt || item.createdAt, completedAt: item.completedAt });
  }
  const has = (phase: CheckPhase) => checks.some(c => c.phase === phase);
  const phase = has("failed") || ["ERROR", "FAILURE"].includes(rollup.state) ? "failed" :
    !complete || has("unknown") ? "unknown" : has("pending") || ["PENDING", "EXPECTED"].includes(rollup.state) ? "pending" :
    !total ? "none" : rollup.state !== "SUCCESS" ? "unknown" : !has("passed") ? "skipped" : "passed";
  const rank = { failed: 0, pending: 1, unknown: 2, passed: 3, skipped: 4 };
  checks.sort((a, b) => rank[a.phase] - rank[b.phase] || Number(b.required) - Number(a.required));
  return { checks, total, complete, phase };
}

function feedback(row: Comment): PrFeedback {
  return { author: row.author?.login || "已注销用户", body: row.bodyText.slice(0, 2500), state: row.state ?? "COMMENTED",
    at: row.submittedAt || row.createdAt, head: row.commit?.oid, url: githubUrl(row.url) };
}
function matches(item: Identity, repo: string, source: string, base: string) {
  return item && item.isCrossRepository === false && item.headRepository?.nameWithOwner?.toLowerCase() === repo.toLowerCase() &&
    item.headRefName === source && item.baseRefName === base && validOid(item.headRefOid) &&
    Number.isSafeInteger(item.number) && item.number > 0;
}
function pullRequest(pr: Details, repo: string): PullRequest {
  const reviews = pr.latestOpinionatedReviews;
  if (!pr.id || !validOid(pr.baseRefOid) || !reviews?.nodes || !pr.reviewThreads?.nodes ||
      typeof pr.isDraft !== "boolean" || typeof pr.viewerDidAuthor !== "boolean") throw new Error("GitHub 评审字段缺失。");
  const discussions = pr.reviewThreads.nodes.filter(t => !t.isResolved);
  return { id: pr.id, number: pr.number, state: pr.state, author: pr.author?.login || "已注销用户", own: pr.viewerDidAuthor,
    canUpdate: pr.viewerCanUpdate, title: pr.title, body: pr.bodyText.slice(0, 12000),
    url: "https://github.com/" + repo + "/pull/" + pr.number,
    head: pr.headRefOid, baseHead: pr.baseRefOid, draft: pr.isDraft, changed: pr.changedFiles,
    mergeable: pr.mergeable, mergeState: pr.mergeStateStatus, queue: pr.isInMergeQueue || pr.isMergeQueueEnabled,
    autoMerge: !!pr.autoMergeRequest, decision: pr.reviewDecision,
    changesRequested: reviews.nodes.some(r => r.state === "CHANGES_REQUESTED"),
    approvedCurrent: reviews.nodes.some(r => r.state === "APPROVED" && r.commit?.oid === pr.headRefOid),
    requested: (pr.reviewRequests?.nodes ?? []).flatMap(r => r.requestedReviewer?.login || r.requestedReviewer?.slug || []),
    reviews: [...pr.reviews.nodes, ...pr.comments.nodes].map(feedback).sort((a, b) => (b.at || "").localeCompare(a.at || "")),
    threads: discussions.map(t => ({
      ...feedback(t.comments.nodes[0] ?? { bodyText: "请在 GitHub 核对这条讨论。", url: "" }),
      thread: t.id ? { id: t.id, canReply: t.viewerCanReply === true, canResolve: t.viewerCanResolve === true } : undefined,
      path: t.path, line: t.line, outdated: t.isOutdated,
    })),
    threadsComplete: pr.reviewThreads.pageInfo?.hasNextPage === false && reviews.pageInfo?.hasNextPage === false,
    ci: ciSummary(pr.statusCheckRollup, repo), mergedAt: pr.mergedAt, mergedHead: pr.mergeCommit?.oid,
    mergedCi: pr.mergeCommit ? ciSummary(pr.mergeCommit.statusCheckRollup, repo) : undefined };
}

export async function githubStatus(api: GithubApi, wt: WorktreeRecord, ctx: DeliveryContext, base: string, test?: TestBadge): Promise<GithubSnapshot> {
  const { repo, tree } = ctx;
  if (!repo) throw new Error(ctx.remoteReason || "请先检查 origin。");
  const source = tree.branch;
  if (typeof base !== "string" || !base || base === source || base === "flow-tickets" || base.startsWith("-") ||
    base.length > 255 || base.includes("\0")) throw new Error("请选择不同的目标分支。");
  await localGit(wt, ["check-ref-format", "refs/heads/" + base]).catch(() => { throw new Error("目标分支名无效。"); });
  const [owner, name] = repo.split("/");
  const args = { owner, name, headRef: "refs/heads/" + source, baseRef: "refs/heads/" + base };
  const found = await graph<Response<{ pullRequests: Page<Identity> }>>(api, branchesQuery, { ...args, base, source });
  const list = found.repository?.pullRequests;
  if (!list?.nodes || list.pageInfo?.hasNextPage !== false) throw new Error("无法完整定位当前分支的 PR，请到 GitHub 核对。");
  const candidates = list.nodes.filter(item => matches(item, repo, source, base));
  const opened = candidates.filter(p => p.state === "OPEN");
  if (opened.length > 1) throw new Error("找到多个打开的 PR，请到 GitHub 核对。");
  const pick = opened[0] ?? candidates.find(p => p.headRefOid === tree.head);
  let { repository: info, viewer } = found as Response<object>;
  let pr: PullRequest | undefined;
  if (pick) {
    const full = await graph<Response<{ pullRequest: Details }>>(api, reviewQuery, { ...args, number: pick.number });
    const details = full.repository?.pullRequest;
    if (!details || details.number !== pick.number || !matches(details, repo, source, base) ||
        details.state !== pick.state || details.headRefOid !== pick.headRefOid || full.viewer.login !== viewer.login)
      throw new Error("PR 已发生变化，请刷新后核对。");
    info = full.repository;
    pr = pullRequest(details, repo);
  }
  if (!viewer.login || repo.toLowerCase() !== info.nameWithOwner.toLowerCase())
    throw new Error("origin 指向的仓库与 GitHub 返回的身份不一致，请核对地址。");
  const permission = info.viewerPermission || "UNKNOWN";
  const readOnly = info.isArchived !== false || info.isDisabled !== false;
  const writable = !readOnly && ["ADMIN", "MAINTAIN", "WRITE"].includes(permission);
  const methods: MergeMethod[] = [];
  if (writable) {
    if (info.squashMergeAllowed) methods.push("squash");
    if (info.mergeCommitAllowed) methods.push("merge");
    if (info.rebaseMergeAllowed) methods.push("rebase");
  }
  const remoteHead = info.sourceRef?.target.oid;
  const baseHead = info.targetRef?.target.oid;
  if (remoteHead && !validOid(remoteHead) || baseHead && !validOid(baseHead)) throw new Error("远端提交格式异常，请核对。");
  const defaultBranch = info.defaultBranchRef?.name || "";
  let pushReason = !ctx.pushable ? ctx.remoteReason : !writable ? "当前账号或仓库不允许推送" :
    !defaultBranch || defaultBranch === source ? "Flow 不会向默认分支推送" :
      remoteHead === tree.head ? "远端已同步" : undefined;
  if (!pushReason && remoteHead) {
    try { await localGit(wt, ["merge-base", "--is-ancestor", remoteHead, tree.head]); }
    catch { pushReason = "远端有本地未包含的提交，请在终端同步。不会强制推送。"; }
  }
  const result = { repo, source, base, defaultBranch, permission, readOnly, viewer: viewer.login,
    baseHead, remoteHead, methods, pushReason, canPush: !pushReason, pr };
  return { ...result, revision: fingerprint(result, test), fetchedAt: Date.now() };
}

interface CheckResponse {
  viewer: Author;
  node?: {
    id: string;
    repository: { nameWithOwner: string };
    steps?: Page<{ number: number; name: string; status: string; conclusion?: string; secondsToCompletion?: number }>;
    annotations?: Page<{ path: string; annotationLevel?: string; message: string; location: { start: { line: number } } }>;
  };
}
export async function checkDetails(api: GithubApi, gh: GithubSnapshot, number: number, head: string, id: string): Promise<CheckDetails> {
  const pr = gh.pr;
  const ci = pr && (head === pr.head ? pr.ci : head === pr.mergedHead ? pr.mergedCi : undefined);
  if (!pr || pr.number !== number || !validOid(head) || !id || !ci?.checks.some(c => c.id === id))
    throw new Error("该项检查不属于当前 PR 或已被替换，请刷新。");
  const { viewer, node } = await graph<CheckResponse>(api, checkQuery, { id });
  if (!node || viewer.login !== gh.viewer || node.id !== id || node.repository.nameWithOwner.toLowerCase() !== gh.repo.toLowerCase())
    throw new Error("检查来源已变化或当前账号无权读取。");
  return {
    steps: (node.steps?.nodes ?? []).filter(Boolean).map(s => {
      const detail = s.conclusion || s.status;
      return { name: s.name.slice(0, 300), number: s.number, phase: checkPhase(detail), detail, seconds: s.secondsToCompletion };
    }),
    annotations: (node.annotations?.nodes ?? []).filter(Boolean).map(a => ({
      path: a.path.slice(0, 1024), line: a.location.start.line, level: a.annotationLevel ?? "", message: a.message.slice(0, 1500),
    })),
    partial: !!(node.steps?.pageInfo.hasNextPage || node.annotations?.pageInfo.hasNextPage),
  };
}
