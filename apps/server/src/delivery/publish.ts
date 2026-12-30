import { acceptance, mergeMethods, reviewProblem, type DeliveryContext, type DeliveryResults,
  type EpicPullRequestRecord, type GithubAction, type GithubSnapshot, type TestBadge, type WorktreeRecord } from "@flow/shared";
import { localGitEnv, validOid } from "../git/integrationStatus.js";
import { runGit } from "../git/runGit.js";
import { epicPullRequestsQuery, graph, readyQuery, replyQuery, resolveQuery, type GithubApi } from "./githubApi.js";
import { reviewComments } from "./reviewComments.js";

const checkText = (text: unknown, limit: number) =>
  typeof text === "string" && text.length <= limit && !text.includes("\0");
const uncertain = "无法确认远端结果。请先刷新 GitHub 状态，避免重复操作。";
const SAFE_REPO_RE = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;

function assertSafeRepo(repo: string): [string, string] {
  if (typeof repo !== "string" || !SAFE_REPO_RE.test(repo)) {
    throw new Error("无效的 GitHub 仓库标识。");
  }
  const [owner, name] = repo.split("/");
  if (!name || name === "." || name === "..") {
    throw new Error("无效的 GitHub 仓库标识。");
  }
  return [owner, name];
}

function assertSafeBranchName(branch: string, label: string): string {
  if (
    typeof branch !== "string" ||
    !branch.trim() ||
    branch !== branch.trim() ||
    branch.length > 255 ||
    branch.startsWith("-") ||
    branch.includes("\0") ||
    /[\r\n]/.test(branch)
  ) {
    throw new Error(`无效的${label}。`);
  }
  return branch;
}

export function validatePullRequestDraft(
  title: unknown,
  body: unknown,
  draft: unknown = false,
): { title: string; body: string; draft: boolean } {
  if (
    !checkText(title, 256) ||
    !(title as string).trim() ||
    /[\r\n]/.test(title as string) ||
    !checkText(body, 60000) ||
    typeof draft !== "boolean"
  ) {
    throw new Error("请填写单行 PR 标题，正文最多 60,000 字。");
  }
  return { title: (title as string).trim(), body: body as string, draft };
}

interface EpicPullRequestNode {
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  title?: string;
  isDraft?: boolean;
  headRefName: string;
  baseRefName: string;
  headRefOid?: string;
  isCrossRepository: boolean;
  headRepository?: { nameWithOwner?: string };
  createdAt?: string;
}

export async function findPullRequestForBranch(
  api: GithubApi,
  params: { repo: string; head: string; base: string; expectedHeadSha?: string },
): Promise<EpicPullRequestRecord | undefined> {
  const [owner, name] = assertSafeRepo(params.repo);
  const head = assertSafeBranchName(params.head, "来源分支");
  const base = assertSafeBranchName(params.base, "目标分支");
  if (head === base) return undefined;

  const data = await graph<{
    repository?: {
      nameWithOwner?: string;
      pullRequests?: { nodes?: EpicPullRequestNode[] };
    };
  }>(api, epicPullRequestsQuery, { owner, name, source: head, base });

  const repoInfo = data.repository;
  if (!repoInfo?.nameWithOwner || repoInfo.nameWithOwner.toLowerCase() !== params.repo.toLowerCase()) {
    throw new Error("GitHub 返回的仓库身份与远端配置不一致。");
  }
  const nodes = repoInfo.pullRequests?.nodes ?? [];
  const matches = nodes.filter(item =>
    item &&
    item.isCrossRepository === false &&
    item.headRepository?.nameWithOwner?.toLowerCase() === params.repo.toLowerCase() &&
    item.headRefName === head &&
    item.baseRefName === base &&
    Number.isSafeInteger(item.number) &&
    item.number > 0
  );
  const openPr = matches.find(p => p.state === "OPEN");
  const mergedPr = matches.find(
    p => p.state === "MERGED" && (!params.expectedHeadSha || p.headRefOid === params.expectedHeadSha),
  );
  const pick = openPr ?? mergedPr;
  if (!pick) return undefined;

  return {
    number: pick.number,
    url: `https://github.com/${params.repo}/pull/${pick.number}`,
    state: pick.state,
    ...(typeof pick.title === "string" && pick.title.trim() ? { title: pick.title.trim().slice(0, 256) } : {}),
    ...(typeof pick.isDraft === "boolean" ? { draft: pick.isDraft } : {}),
    headBranch: pick.headRefName,
    baseBranch: pick.baseRefName,
    ...(pick.headRefOid && validOid(pick.headRefOid) ? { headSha: pick.headRefOid } : {}),
    ...(typeof pick.createdAt === "string" ? { createdAt: pick.createdAt } : {}),
  };
}

export async function createPullRequest(
  api: GithubApi,
  params: {
    repo: string;
    head: string;
    base: string;
    title: string;
    body: string;
    draft?: boolean;
    expectedHeadSha?: string;
  },
): Promise<EpicPullRequestRecord> {
  assertSafeRepo(params.repo);
  const head = assertSafeBranchName(params.head, "来源分支");
  const base = assertSafeBranchName(params.base, "目标分支");
  if (head === base) throw new Error("来源分支与目标分支不能相同。");
  const validated = validatePullRequestDraft(params.title, params.body, params.draft ?? false);

  const value = await api({
    method: "POST",
    path: `repos/${params.repo}/pulls`,
    body: {
      title: validated.title,
      body: validated.body,
      head,
      base,
      draft: validated.draft,
    },
  }) as {
    number?: number;
    title?: string;
    draft?: boolean;
    head?: { sha?: string };
    base?: { ref?: string };
    created_at?: string;
  };

  if (
    !value?.number ||
    !Number.isSafeInteger(value.number) ||
    value.number <= 0 ||
    (params.expectedHeadSha && value.head?.sha !== params.expectedHeadSha) ||
    value.base?.ref !== base
  ) {
    throw new Error(uncertain);
  }

  return {
    number: value.number,
    url: `https://github.com/${params.repo}/pull/${value.number}`,
    state: "OPEN",
    title: typeof value.title === "string" && value.title.trim() ? value.title.trim().slice(0, 256) : validated.title,
    draft: typeof value.draft === "boolean" ? value.draft : validated.draft,
    headBranch: head,
    baseBranch: base,
    ...(value.head?.sha && validOid(value.head.sha)
      ? { headSha: value.head.sha }
      : params.expectedHeadSha && validOid(params.expectedHeadSha)
        ? { headSha: params.expectedHeadSha }
        : {}),
    createdAt: typeof value.created_at === "string" ? value.created_at : new Date().toISOString(),
  };
}

export async function publishBranch(wt: WorktreeRecord, sha: string, branch: string) {
  // An explicit object and a single destination. No force, upstream changes,
  // tags, recursive submodule pushes or implicit push.default refspecs.
  await runGit(wt.path, ["-c", "push.followTags=false", "-c", "push.autoSetupRemote=false",
    "push", "--porcelain", "--recurse-submodules=no", "origin", sha + ":refs/heads/" + branch],
  { ...localGitEnv, GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" }, { timeout: 60000 })
    .catch(() => { throw new Error("推送未能确认。请刷新远端分支，检查 Git 凭据、钩子及分支保护。"); });
}

export async function publish(api: GithubApi, wt: WorktreeRecord, local: DeliveryContext, gh: GithubSnapshot,
  action: GithubAction, test?: TestBadge): Promise<DeliveryResults["delivery.publish"]> {
  const { tree } = local;
  const { pr, repo, base, source } = gh;
  if (!action || typeof action !== "object" || gh.repo !== local.repo || source !== tree.branch)
    throw new Error("操作或来源无效。");
  if (gh.readOnly) throw new Error("仓库已归档或不可写。");
  if (tree.dirty || tree.operation || tree.error || tree.busy)
    throw new Error("请先处理未提交改动或工作树占用，刷新后再操作。");
  const prefix = "repos/" + repo;
  if (action.kind === "push") {
    if (!gh.canPush || !local.pushable || !validOid(tree.head)) throw new Error(gh.pushReason || "请核对推送权限。");
    await publishBranch(wt, tree.head, source);
    return { message: "已推送 " + source + " · " + tree.head.slice(0, 8) };
  }
  if (!gh.baseHead || gh.remoteHead !== tree.head) throw new Error("请先将当前提交同步到 GitHub 的来源分支，并核对目标分支。");
  if (action.kind === "create") {
    if (pr && pr.state !== "CLOSED") throw new Error("该分支已有对应 PR，请刷新。");
    if (!["WRITE", "ADMIN", "MAINTAIN"].includes(gh.permission))
      throw new Error("当前账号没有在此仓库中提交同仓库 PR 的权限。");
    if (gh.baseHead === tree.head) throw new Error("来源与目标没有差异。");
    const created = await createPullRequest(api, {
      repo,
      head: source,
      base,
      title: action.title,
      body: action.body,
      draft: action.draft,
      expectedHeadSha: tree.head,
    });
    return { message: "已创建 " + (action.draft ? "草稿 " : "") + "PR #" + created.number, number: created.number,
      url: created.url };
  }
  if (!pr || pr.state !== "OPEN" || pr.head !== tree.head || pr.baseHead !== gh.baseHead)
    throw new Error("PR 状态或提交已变化，请刷新核对。");
  const path = prefix + "/pulls/" + pr.number;
  const link = { number: pr.number, url: pr.url };
  switch (action.kind) {
    case "ready": {
      if (!pr.draft || !pr.canUpdate) throw new Error("没有可提交评审的草稿。");
      const value = await graph<{ markPullRequestReadyForReview: { pullRequest: { number: number; isDraft: boolean } } }>(
        api, readyQuery, { id: pr.id });
      const result = value.markPullRequestReadyForReview?.pullRequest;
      if (!result || result.number !== pr.number || result.isDraft !== false) throw new Error(uncertain);
      return { message: "PR #" + pr.number + " 已转为正式评审", ...link };
    }
    case "review": {
      if (!checkText(action.body, 16000) || !["APPROVE", "REQUEST_CHANGES", "COMMENT"].includes(action.verdict))
        throw new Error("评审内容或结论无效。");
      const reason = reviewProblem(pr, action.verdict, action.body);
      if (reason) throw new Error(reason);
      const comments = await reviewComments(wt, base, pr, action.comments);
      const value = await api({ method: "POST", path: path + "/reviews", body: {
        commit_id: tree.head, event: action.verdict, body: action.body.trim(),
        ...(comments ? { comments } : {}),
      } }) as { id?: number; commit_id?: string; state?: string };
      if (!value?.id || value.commit_id !== tree.head ||
          value.state !== ({ COMMENT: "COMMENTED", APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED" })[action.verdict])
        throw new Error(uncertain);
      return { message: "已向 PR #" + pr.number + " 提交评审", ...link };
    }
    case "resolve":
    case "reply": {
      const thread = pr.threads.find(r => r.thread?.id === action.threadId)?.thread;
      if (!thread) throw new Error("该讨论已解决或不属于当前 PR，请刷新。");
      if (action.kind === "reply") {
        if (!thread.canReply || !checkText(action.body, 16000) || !action.body.trim())
          throw new Error("请确认回复权限并填写 1 至 16,000 字的内容。");
        const value = await graph<{ addPullRequestReviewThreadReply?: { comment?: { id: string } } }>(
          api, replyQuery, { id: thread.id, body: action.body.trim() });
        if (!value.addPullRequestReviewThreadReply?.comment?.id) throw new Error(uncertain);
        return { ...link, message: "已回复 PR #" + pr.number + " 的讨论" };
      }
      if (!thread.canResolve) throw new Error("当前账号无法解决该讨论。");
      const value = await graph<{ resolveReviewThread?: { thread?: { id: string; isResolved: boolean } } }>(
        api, resolveQuery, { id: thread.id });
      const result = value.resolveReviewThread?.thread;
      if (result?.id !== thread.id || result.isResolved !== true) throw new Error(uncertain);
      return { ...link, message: "已将讨论标为已解决" };
    }
    case "rerun": {
      if (typeof action.runId !== "string" || !/^[1-9]\d{0,19}$/.test(action.runId) ||
          !pr.ci.checks.some(c => c.runId === action.runId && c.phase === "failed") ||
          pr.ci.checks.some(c => c.runId === action.runId && c.phase === "pending"))
        throw new Error("请选择当前 PR 中已结束且有失败任务的 GitHub Actions 运行记录。");
      await api({ method: "POST", path: prefix + "/actions/runs/" + action.runId + "/rerun-failed-jobs", body: {} });
      return { message: "已请求重跑失败任务，GitHub 更新状态可能需要一点时间。", ...link };
    }
    case "merge": {
      const report = acceptance(tree, test, gh);
      const blocker = report.find(line => line.state === "block");
      if (blocker) throw new Error(blocker.name + " · " + blocker.detail);
      if (report.some(line => line.state === "warn") && action.acceptWarnings !== true)
        throw new Error("请先确认仍待核对的事项。");
      if (!gh.methods.includes(action.method)) throw new Error("此仓库不支持该合并方式。");
      const value = await api({ method: "PUT", path: path + "/merge", body: {
        sha: tree.head, merge_method: action.method,
        ...(action.method === "squash" ? { commit_title: pr.title, commit_message: "" } : {}),
      } }) as { sha?: string; merged?: boolean };
      if (!value?.merged || !value.sha || !validOid(value.sha)) throw new Error(uncertain);
      return { message: "PR #" + pr.number + " 已" + mergeMethods[action.method] + " · " + value.sha.slice(0, 8) +
        "。请在本地同步目标分支。", ...link, commit: value.sha };
    }
    default: throw new Error("未知的 GitHub 操作。");
  }
}
