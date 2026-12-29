import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EpicLandPolicy,
  GitRemoteInfo,
  ProjectGitDeliveryPolicy,
  ProjectRecord,
  TeamTicketRecord,
  TicketGitDeliveryRecord,
  TicketGitStatusSnapshot,
  WorktreeRecord,
} from "@flow/shared";
import { assertWorktreeGitRoot, readWorktreeStatus } from "./indexActions.js";
import { runGit } from "./runGit.js";
import { DeliveryConflictError, mergeTree } from "./worktreeManager.js";

export const NON_INTERACTIVE_GIT_ENV: NodeJS.ProcessEnv = {
  LC_ALL: "C",
  GCM_INTERACTIVE: "never",
};

const MAX_FINGERPRINT_BYTES = 2 * 1024 * 1024;
const REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const INVALID_BRANCH_CHAR_RE = /[\x00-\x1f\x7f\s~^:?*[\]\\+:]|\.\.|@\{/;

export function sanitizeGitUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  if (trimmed.includes("://")) {
    const parsed = URL.parse(trimmed);
    if (parsed) {
      parsed.username = "";
      parsed.password = "";
      if (parsed.protocol !== "file:") {
        parsed.search = "";
        parsed.hash = "";
        return parsed.toString().replace(/\/+$/, "");
      }
      return parsed.toString();
    }
  }
  const strippedScheme = trimmed.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, "$1");
  return strippedScheme.replace(/^([^:/@\s]+):([^@\s]+)@([^:/\s]+:)/, "$1@$3");
}

export function sanitizeGitText(text: string): string {
  return text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^@\s/'"]+)@/gi, "$1")
    .replace(/([A-Za-z0-9._-]+):([^@\s/'"]+)@([A-Za-z0-9.-]+:)/g, "$1@$3");
}

export function normalizeBranchPrefix(raw?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  if (
    trimmed.length > 64 ||
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    INVALID_BRANCH_CHAR_RE.test(trimmed)
  ) {
    throw new Error("无效的特性分支前缀，请使用合法的 Git 分支前缀（如 flow/ 或 feat/）。");
  }
  return `${trimmed}/`;
}

export function cleanProjectGitDeliveryPolicy(
  policy: ProjectGitDeliveryPolicy | null | undefined
): ProjectGitDeliveryPolicy | undefined {
  if (policy == null) return undefined;
  if (typeof policy !== "object") throw new Error("无效的项目 Git 交付规范。");
  if (policy.uploadMode !== "direct_main" && policy.uploadMode !== "branch_pr") {
    throw new Error("无效的项目 Git 交付模式，仅支持 direct_main 或 branch_pr。");
  }
  let remoteName: string | undefined;
  if (policy.remoteName !== undefined) {
    if (typeof policy.remoteName !== "string") throw new Error("远端名称必须是文本。");
    const trimmed = policy.remoteName.trim();
    if (trimmed) {
      if (!REMOTE_NAME_RE.test(trimmed)) {
        throw new Error("无效的远端名称，仅支持字母、数字、点、下划线和连字符。");
      }
      remoteName = trimmed;
    }
  }
  const branchPrefix = normalizeBranchPrefix(policy.branchPrefix);
  return {
    uploadMode: policy.uploadMode,
    ...(remoteName ? { remoteName } : {}),
    ...(branchPrefix ? { branchPrefix } : {}),
  };
}

export function resolveProjectGitPolicy(project: ProjectRecord): ProjectGitDeliveryPolicy {
  const raw = project.gitDeliveryPolicy;
  if (!raw) return { uploadMode: "branch_pr" };
  let branchPrefix: string | undefined;
  try {
    branchPrefix = normalizeBranchPrefix(raw.branchPrefix);
  } catch {
    branchPrefix = undefined;
  }
  const remoteName = raw.remoteName?.trim() || undefined;
  return {
    uploadMode: raw.uploadMode === "direct_main" ? "direct_main" : "branch_pr",
    ...(remoteName ? { remoteName } : {}),
    ...(branchPrefix ? { branchPrefix } : {}),
  };
}

function encodeBranchPath(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

export function buildCompareUrl(
  sanitizedRemoteUrl: string,
  baseBranch: string,
  headBranch: string
): string | undefined {
  if (!sanitizedRemoteUrl || !baseBranch || !headBranch || baseBranch === headBranch) {
    return undefined;
  }
  const remote = sanitizeGitUrl(sanitizedRemoteUrl);
  let protocol = "https:";
  let host = "";
  let repoPath = "";

  if (remote.includes("://")) {
    const parsed = URL.parse(remote);
    if (!parsed || !parsed.hostname || parsed.protocol === "file:") return undefined;
    if (parsed.protocol === "http:") protocol = "http:";
    else if (parsed.protocol !== "https:" && parsed.protocol !== "ssh:" && parsed.protocol !== "git:") {
      return undefined;
    }
    const defaultPort = ({ "http:": "80", "https:": "443", "ssh:": "22", "git:": "9418" } as Record<string, string>)[
      parsed.protocol
    ];
    host = !parsed.port || parsed.port === defaultPort ? parsed.hostname : parsed.host;
    repoPath = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  } else {
    const scp = /^(?:[^@/]+@)?([^/:]+):(.+)$/.exec(remote);
    if (!scp || /^[a-z]:[\\/]/i.test(remote)) return undefined;
    host = scp[1];
    repoPath = scp[2].replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  }

  if (!host || !repoPath) return undefined;

  const lowerHost = host.toLowerCase();
  const base = encodeBranchPath(baseBranch);
  const head = encodeBranchPath(headBranch);
  let candidate: string;
  if (lowerHost === "github.com" || lowerHost.endsWith(".github.com")) {
    candidate = `${protocol}//${host}/${repoPath}/compare/${base}...${head}?expand=1`;
  } else if (lowerHost === "gitlab.com" || lowerHost.includes("gitlab")) {
    candidate = `${protocol}//${host}/${repoPath}/-/compare/${base}...${head}`;
  } else if (lowerHost === "bitbucket.org") {
    candidate = `${protocol}//${host}/${repoPath}/branches/compare/${head}%0D${base}`;
  } else {
    candidate = `${protocol}//${host}/${repoPath}/compare/${base}...${head}`;
  }

  const verified = URL.parse(candidate);
  if (!verified || !["http:", "https:"].includes(verified.protocol) || verified.username || verified.password) {
    return undefined;
  }
  return verified.toString();
}

export async function listRemotes(cwd: string): Promise<GitRemoteInfo[]> {
  const { stdout } = await runGit(cwd, ["remote"]);
  const names = stdout
    .split(/\r?\n/)
    .map(name => name.trim())
    .filter(Boolean);
  const remotes: GitRemoteInfo[] = [];
  for (const name of names) {
    let rawUrl = "";
    try {
      rawUrl = (await runGit(cwd, ["remote", "get-url", "--push", "--", name])).stdout.trim();
    } catch {
      rawUrl = (await runGit(cwd, ["remote", "get-url", "--", name]).catch(() => ({ stdout: "" }))).stdout.trim();
    }
    remotes.push({ name, url: sanitizeGitUrl(rawUrl) });
  }
  return remotes;
}

export async function selectProjectRemote(
  cwd: string,
  policy: ProjectGitDeliveryPolicy,
  requestedRemote?: string
): Promise<{
  remotes: GitRemoteInfo[];
  selectedRemoteInfo?: GitRemoteInfo;
  blockReason?: string;
}> {
  const remotes = await listRemotes(cwd);
  const trimmed = requestedRemote?.trim();
  if (trimmed) {
    const selectedRemoteInfo = remotes.find(r => r.name === trimmed);
    if (!selectedRemoteInfo) {
      throw new Error(`找不到指定的 Git 远端 "${trimmed}"。`);
    }
    return { remotes, selectedRemoteInfo };
  }
  if (remotes.length === 0) {
    return {
      remotes,
      blockReason: "当前仓库尚未配置 Git 远端（remote），请先添加远端仓库后再上传。",
    };
  }
  if (policy.remoteName) {
    const selectedRemoteInfo = remotes.find(r => r.name === policy.remoteName);
    if (!selectedRemoteInfo) {
      return {
        remotes,
        blockReason: `项目交付规范指定的远端 "${policy.remoteName}" 不存在，请先配置该远端或更新项目交付规范。`,
      };
    }
    return { remotes, selectedRemoteInfo };
  }
  return {
    remotes,
    selectedRemoteInfo: remotes.find(r => r.name === "origin") ?? remotes[0],
  };
}

export async function validateTargetBranch(cwd: string, rawBranch: string): Promise<string> {
  const branch = rawBranch.trim();
  if (
    !branch ||
    branch.length > 200 ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch === "HEAD" ||
    branch === "flow-tickets" ||
    INVALID_BRANCH_CHAR_RE.test(branch)
  ) {
    throw new Error(`无效的目标分支名 "${rawBranch}"。`);
  }
  try {
    await runGit(cwd, ["check-ref-format", "--branch", branch]);
  } catch {
    throw new Error(`无效的目标分支名 "${branch}"。`);
  }
  return branch;
}

export function suggestEpicPrBranch(
  epicId: string,
  policy: ProjectGitDeliveryPolicy,
  currentBranch?: string,
  defaultBranch?: string
): string {
  const prefix = policy.branchPrefix;
  if (
    currentBranch &&
    currentBranch !== defaultBranch &&
    currentBranch !== "flow-tickets" &&
    (!prefix || currentBranch.startsWith(prefix))
  ) {
    return currentBranch;
  }
  return `${prefix ?? "flow/"}${epicId.toLowerCase()}`;
}

export async function fetchRemoteBranch(
  cwd: string,
  remoteName: string,
  branchName: string
): Promise<{ exists: boolean; commit?: string; trackingRef: string; fetchError?: string }> {
  const trackingRef = `refs/remotes/${remoteName}/${branchName}`;
  try {
    await runGit(
      cwd,
      [
        "fetch",
        "--no-tags",
        "--no-prune",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        "--",
        remoteName,
        `+refs/heads/${branchName}:${trackingRef}`,
      ],
      NON_INTERACTIVE_GIT_ENV,
      { timeout: 15_000 }
    );
    const exists = await refExists(cwd, trackingRef);
    const commit = exists ? (await runGit(cwd, ["rev-parse", trackingRef])).stdout.trim() : undefined;
    return { exists, commit, trackingRef };
  } catch (error) {
    const result = error as { stderr?: string; stdout?: string; message?: string };
    const text = [result.stderr, result.stdout, result.message].filter(Boolean).join("\n");
    if (/couldn't find remote ref/i.test(text)) {
      return { exists: false, trackingRef };
    }
    const exists = await refExists(cwd, trackingRef);
    const commit = exists ? (await runGit(cwd, ["rev-parse", trackingRef])).stdout.trim() : undefined;
    return {
      exists,
      commit,
      trackingRef,
      fetchError: sanitizeGitText(text).trim().slice(-600) || "无法连接远端仓库。",
    };
  }
}

export async function pushRefNonForce(
  cwd: string,
  remoteName: string,
  refspec: string,
  options?: { setUpstream?: boolean }
): Promise<void> {
  if (!refspec || refspec.startsWith("+") || refspec.startsWith("-")) {
    throw new Error("禁止使用强制推送或无效的 Git refspec。");
  }
  const pushArgs = ["push", ...(options?.setUpstream ? ["-u"] : []), "--", remoteName, refspec];
  try {
    await runGit(cwd, pushArgs, NON_INTERACTIVE_GIT_ENV, { timeout: 60_000 });
  } catch (error) {
    const result = error as { stderr?: string; stdout?: string; message?: string };
    const raw = [result.stderr, result.stdout, result.message].filter(Boolean).join("\n");
    const clean = sanitizeGitText(raw).trim().slice(-1400);
    if (/non-fast-forward|fetch first|\[rejected\]/i.test(raw)) {
      throw new Error(
        "远端分支存在未同步的新提交（非快进更新），Flow 已拒绝强制推送。请先拉取合并远端更新或更换目标分支名后再重试。" +
          (clean ? "\n" + clean : "")
      );
    }
    throw new Error("Git 推送失败，请检查远端权限与网络连接。" + (clean ? "\n" + clean : ""));
  }
}

function computePushRevision(
  worktreePath: string,
  statusRevision: string,
  files: Array<{ path: string; staged: boolean; unstaged: boolean; status: string }>
): string {
  const hash = createHash("sha256").update(statusRevision);
  for (const file of files) {
    if (!file.unstaged) continue;
    hash.update("\0").update(file.path).update("\0");
    const fullPath = join(worktreePath, file.path);
    const stat = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!stat) {
      hash.update("MISSING");
    } else if (stat.isFile() && stat.size <= MAX_FINGERPRINT_BYTES) {
      hash.update("FILE:").update(readFileSync(fullPath));
    } else {
      hash.update(`META:${stat.mode}:${stat.size}:${stat.mtimeMs}`);
    }
  }
  return hash.digest("hex");
}

export async function countRevList(cwd: string, args: string[]): Promise<number> {
  try {
    const { stdout } = await runGit(cwd, ["rev-list", "--count", ...args]);
    const parsed = Number.parseInt(stdout.trim(), 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export async function refExists(cwd: string, ref: string): Promise<boolean> {
  try {
    await runGit(cwd, ["rev-parse", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

export async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await runGit(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false;
    throw error;
  }
}

export interface LandedCommitSpec {
  kind: "single" | "merge" | "range" | "root";
  startBase?: string;
  tipCommit: string;
}

export async function resolveLandedCommitSpec(
  repoPath: string,
  landedCommit: string,
  deliveryMode?: EpicLandPolicy["mode"],
  baseCommit?: string
): Promise<LandedCommitSpec> {
  const { stdout } = await runGit(repoPath, ["rev-list", "--parents", "-n", "1", landedCommit]);
  const [, ...parents] = stdout.trim().split(/\s+/).filter(Boolean);
  if (parents.length >= 2) {
    return { kind: "merge", startBase: parents[0], tipCommit: landedCommit };
  }
  if (
    deliveryMode === "merge" &&
    baseCommit &&
    baseCommit !== landedCommit &&
    (await refExists(repoPath, baseCommit)) &&
    (await isAncestor(repoPath, baseCommit, landedCommit))
  ) {
    const count = await countRevList(repoPath, [`${baseCommit}..${landedCommit}`]);
    if (count > 1) {
      return { kind: "range", startBase: baseCommit, tipCommit: landedCommit };
    }
  }
  if (parents.length === 1) {
    return { kind: "single", startBase: parents[0], tipCommit: landedCommit };
  }
  return { kind: "root", tipCommit: landedCommit };
}

export async function previewMergeAgainstCommit(params: {
  repoPath: string;
  baseCommit: string;
  headCommit: string;
  mergeBase?: string;
}): Promise<{ tree: string; empty: boolean }> {
  const { repoPath, baseCommit, headCommit, mergeBase } = params;
  const commonDir = (
    await runGit(repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  ).stdout.trim();
  const baseTree = (await runGit(repoPath, ["rev-parse", `${baseCommit}^{tree}`])).stdout.trim();
  const dir = mkdtempSync(join(tmpdir(), "flow-remote-preview-"));
  try {
    const objects = join(dir, "objects");
    mkdirSync(objects);
    const env: NodeJS.ProcessEnv = {
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(commonDir, "objects"),
      GIT_INDEX_FILE: join(dir, "index"),
    };
    const tree = await mergeTree(repoPath, baseCommit, headCommit, env, mergeBase);
    return { tree, empty: tree === baseTree };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function pushDirectDefaultBranch(params: {
  repoPath: string;
  remoteName: string;
  remoteUrl: string;
  defaultBranch: string;
  targetBranch: string;
  expectedHead: string;
  landedCommit: string;
  pushedBy: string;
}): Promise<TicketGitDeliveryRecord> {
  const { repoPath, remoteName, remoteUrl, defaultBranch, targetBranch, expectedHead, landedCommit, pushedBy } = params;
  const currentHead = (await runGit(repoPath, ["rev-parse", `refs/heads/${defaultBranch}`])).stdout.trim();
  if (currentHead !== expectedHead) {
    throw new Error("本地默认分支提交已变化，请重新预检后再推送。");
  }
  if (!(await isAncestor(repoPath, landedCommit, currentHead))) {
    throw new Error("本地默认分支已不再包含该母单的合入提交，请先核对。");
  }
  await pushRefNonForce(
    repoPath,
    remoteName,
    `refs/heads/${defaultBranch}:refs/heads/${targetBranch}`,
    { setUpstream: targetBranch === defaultBranch }
  );
  const compareUrl =
    targetBranch !== defaultBranch ? buildCompareUrl(remoteUrl, defaultBranch, targetBranch) : undefined;
  return {
    remote: remoteName,
    branch: targetBranch,
    commitSha: currentHead,
    pushedAt: new Date().toISOString(),
    pushedBy: pushedBy.trim() || "local",
    ...(compareUrl ? { compareUrl } : {}),
  };
}

export async function pushLandedCommitAsPrBranch(params: {
  repoPath: string;
  remoteName: string;
  remoteUrl: string;
  defaultBranch: string;
  remoteBaseCommit: string;
  targetBranch: string;
  landedCommit: string;
  deliveryMode?: EpicLandPolicy["mode"];
  baseCommit?: string;
  pushedBy: string;
}): Promise<TicketGitDeliveryRecord> {
  const {
    repoPath,
    remoteName,
    remoteUrl,
    defaultBranch,
    remoteBaseCommit,
    targetBranch,
    landedCommit,
    deliveryMode,
    baseCommit,
    pushedBy,
  } = params;

  const spec = await resolveLandedCommitSpec(repoPath, landedCommit, deliveryMode, baseCommit);
  const baseTree = (await runGit(repoPath, ["rev-parse", `${remoteBaseCommit}^{tree}`])).stdout.trim();
  const tempRoot = mkdtempSync(join(tmpdir(), "flow-pr-extract-"));
  const tempWorktree = join(tempRoot, "wt");
  let worktreeCreated = false;

  try {
    await runGit(repoPath, ["worktree", "add", "--detach", tempWorktree, remoteBaseCommit]);
    worktreeCreated = true;

    const cherryPickArgs =
      spec.kind === "merge"
        ? ["-c", "rerere.enabled=false", "cherry-pick", "-m", "1", spec.tipCommit]
        : spec.kind === "range" && spec.startBase
          ? ["-c", "rerere.enabled=false", "cherry-pick", `${spec.startBase}..${spec.tipCommit}`]
          : ["-c", "rerere.enabled=false", "cherry-pick", spec.tipCommit];

    try {
      await runGit(tempWorktree, cherryPickArgs, NON_INTERACTIVE_GIT_ENV);
    } catch (error) {
      const result = error as { stderr?: string; stdout?: string; message?: string };
      const raw = [result.stderr, result.stdout, result.message].filter(Boolean).join("\n");
      const conflictFiles = await runGit(tempWorktree, ["diff", "--name-only", "--diff-filter=U", "-z", "--"])
        .then(({ stdout }) => stdout.split("\0").filter(Boolean), () => []);
      await runGit(tempWorktree, ["cherry-pick", "--abort"]).catch(() => {});
      if (conflictFiles.length > 0) {
        throw new DeliveryConflictError(
          "将已合入提交 cherry-pick 到最新远端默认分支时发生冲突，已取消推送并清理临时工作树。",
          conflictFiles
        );
      }
      if (/previous cherry-pick is now empty|nothing to commit|empty/i.test(raw)) {
        throw new Error("远端默认分支已包含该母单的全部代码变更，无需重复创建 PR 分支。");
      }
      const clean = sanitizeGitText(raw).trim().slice(-1000);
      throw new Error("在临时隔离工作树中 cherry-pick 失败。" + (clean ? "\n" + clean : ""));
    }

    const pickedHead = (await runGit(tempWorktree, ["rev-parse", "HEAD"])).stdout.trim();
    const pickedTree = (await runGit(tempWorktree, ["rev-parse", "HEAD^{tree}"])).stdout.trim();
    if (pickedHead === remoteBaseCommit || pickedTree === baseTree) {
      throw new Error("远端默认分支已包含该母单的全部代码变更，无需重复创建 PR 分支。");
    }

    await pushRefNonForce(tempWorktree, remoteName, `HEAD:refs/heads/${targetBranch}`);

    const compareUrl = buildCompareUrl(remoteUrl, defaultBranch, targetBranch);
    return {
      remote: remoteName,
      branch: targetBranch,
      commitSha: pickedHead,
      pushedAt: new Date().toISOString(),
      pushedBy: pushedBy.trim() || "local",
      ...(compareUrl ? { compareUrl } : {}),
    };
  } finally {
    if (worktreeCreated) {
      await runGit(tempWorktree, ["cherry-pick", "--abort"]).catch(() => {});
      await runGit(repoPath, ["worktree", "remove", "--force", tempWorktree]).catch(() => {});
    }
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5 });
    if (worktreeCreated) {
      await runGit(repoPath, ["worktree", "prune"]).catch(() => {});
    }
  }
}

async function inspectAheadBehind(params: {
  cwd: string;
  remoteName?: string;
  targetBranch: string;
  defaultBranch: string;
  headCommit: string;
  baseCommit: string;
}): Promise<{ ahead: number; behind: number; remoteBranchExists: boolean }> {
  const { cwd, remoteName, targetBranch, defaultBranch, headCommit, baseCommit } = params;
  let remoteBranchExists = false;

  if (remoteName) {
    const trackingRef = `refs/remotes/${remoteName}/${targetBranch}`;
    try {
      await runGit(
        cwd,
        [
          "fetch",
          "--no-tags",
          "--no-prune",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          "--",
          remoteName,
          `+refs/heads/${targetBranch}:${trackingRef}`,
        ],
        NON_INTERACTIVE_GIT_ENV,
        { timeout: 10_000 }
      );
      remoteBranchExists = await refExists(cwd, trackingRef);
    } catch (error) {
      const result = error as { stderr?: string; message?: string };
      const text = `${result.stderr || ""}\n${result.message || ""}`;
      if (/couldn't find remote ref/i.test(text)) {
        remoteBranchExists = false;
      } else {
        remoteBranchExists = await refExists(cwd, trackingRef);
      }
    }

    if (remoteBranchExists) {
      if (headCommit === "UNBORN") {
        return {
          ahead: 0,
          behind: await countRevList(cwd, [trackingRef]),
          remoteBranchExists: true,
        };
      }
      try {
        const { stdout } = await runGit(cwd, ["rev-list", "--left-right", "--count", `HEAD...${trackingRef}`]);
        const [aheadRaw, behindRaw] = stdout.trim().split(/\s+/);
        return {
          ahead: Number.parseInt(aheadRaw || "0", 10) || 0,
          behind: Number.parseInt(behindRaw || "0", 10) || 0,
          remoteBranchExists: true,
        };
      } catch {
        return { ahead: 0, behind: 0, remoteBranchExists: true };
      }
    }
  }

  if (headCommit === "UNBORN") {
    return { ahead: 0, behind: 0, remoteBranchExists: false };
  }

  if (remoteName) {
    const defaultTrackingRef = `refs/remotes/${remoteName}/${defaultBranch}`;
    if (await refExists(cwd, defaultTrackingRef)) {
      return {
        ahead: await countRevList(cwd, [`${defaultTrackingRef}..HEAD`]),
        behind: 0,
        remoteBranchExists: false,
      };
    }
  }

  if (baseCommit && baseCommit !== "UNBORN" && baseCommit !== "NONE" && (await refExists(cwd, baseCommit))) {
    return {
      ahead: await countRevList(cwd, [`${baseCommit}..HEAD`]),
      behind: 0,
      remoteBranchExists: false,
    };
  }

  return {
    ahead: await countRevList(cwd, ["HEAD"]),
    behind: 0,
    remoteBranchExists: false,
  };
}

export interface InspectTicketGitOptions {
  project: ProjectRecord;
  ticket: TeamTicketRecord;
  worktree: WorktreeRecord;
  remote?: string;
  targetBranch?: string;
}

export async function inspectTicketGitStatus(
  options: InspectTicketGitOptions
): Promise<TicketGitStatusSnapshot> {
  const { project, ticket, worktree } = options;
  if (!project.isGitRepo) throw new Error("普通文件夹项目不支持 Git 上传。");
  if (ticket.status !== "done") {
    throw new Error(`仅已验收结单（done）的单子可发起 Git 上传，当前状态为 ${ticket.status}。`);
  }
  if (ticket.branch && worktree.branch !== ticket.branch) {
    throw new Error(`单子绑定分支（${ticket.branch}）与工作区当前分支（${worktree.branch}）不一致，请先核对分支。`);
  }

  await assertWorktreeGitRoot(worktree);
  const status = await readWorktreeStatus(worktree);
  const revision = computePushRevision(worktree.path, status.revision, status.files);
  const policy = resolveProjectGitPolicy(project);
  const defaultBranch = project.defaultBranch || "main";
  const { remotes, selectedRemoteInfo, blockReason: remoteBlockReason } = await selectProjectRemote(
    worktree.path,
    policy,
    options.remote
  );
  let blockReason = remoteBlockReason;

  const prefix = policy.branchPrefix;
  let suggestedBranch: string | undefined;
  if (policy.uploadMode === "branch_pr") {
    if (status.branch !== defaultBranch && (!prefix || status.branch.startsWith(prefix))) {
      suggestedBranch = status.branch;
    } else {
      suggestedBranch = `${prefix ?? "flow/"}${ticket.id.toLowerCase()}`;
    }
  }

  const targetBranch = options.targetBranch?.trim()
    ? await validateTargetBranch(worktree.path, options.targetBranch)
    : status.branch;

  if (targetBranch === "flow-tickets") {
    blockReason ??= "禁止推送到单子元数据保留分支 flow-tickets。";
  } else if (policy.uploadMode === "branch_pr") {
    if (targetBranch === defaultBranch) {
      blockReason ??= `当前项目交付规范为 branch_pr，禁止直接推送默认主分支 "${defaultBranch}"，请使用特性分支（建议：${suggestedBranch}）推送。`;
    } else if (prefix && !targetBranch.startsWith(prefix)) {
      blockReason ??= `当前项目交付规范要求特性分支以前缀 "${prefix}" 开头（建议：${suggestedBranch}）。`;
    }
  }

  if (status.headCommit === "UNBORN" && status.files.length === 0) {
    blockReason ??= "当前分支尚无任何提交记录，也没有可提交的改动。";
  }

  const { ahead, behind, remoteBranchExists } = await inspectAheadBehind({
    cwd: worktree.path,
    remoteName: selectedRemoteInfo?.name,
    targetBranch,
    defaultBranch,
    headCommit: status.headCommit,
    baseCommit: worktree.baseCommit,
  });

  const compareUrl =
    selectedRemoteInfo && targetBranch !== defaultBranch
      ? buildCompareUrl(selectedRemoteInfo.url, defaultBranch, targetBranch)
      : undefined;

  const latestDelivery = ticket.gitDelivery;
  const upToDateWithDelivery = Boolean(
    latestDelivery &&
      status.files.length === 0 &&
      status.headCommit !== "UNBORN" &&
      latestDelivery.commitSha === status.headCommit &&
      latestDelivery.branch === targetBranch &&
      (!selectedRemoteInfo || latestDelivery.remote === selectedRemoteInfo.name)
  );

  return {
    ticketId: ticket.id,
    projectId: project.id,
    worktreeId: worktree.id,
    revision,
    branch: status.branch,
    defaultBranch,
    headCommit: status.headCommit,
    policy,
    remotes,
    ...(selectedRemoteInfo ? { selectedRemote: selectedRemoteInfo.name } : {}),
    targetBranch,
    ...(suggestedBranch ? { suggestedBranch } : {}),
    uncommittedFiles: status.files,
    hasUncommittedChanges: status.files.length > 0,
    ahead,
    behind,
    remoteBranchExists,
    ...(compareUrl ? { compareUrl } : {}),
    ...(latestDelivery ? { latestDelivery } : {}),
    upToDateWithDelivery,
    canPush: !blockReason,
    ...(blockReason ? { blockReason } : {}),
    ...(status.files.length > 0 ? { defaultCommitMessage: `[${ticket.id}] ${ticket.title}` } : {}),
  };
}

export interface PushTicketGitOptions {
  project: ProjectRecord;
  ticket: TeamTicketRecord;
  worktree: WorktreeRecord;
  revision: string;
  remote?: string;
  targetBranch?: string;
  commitMessage?: string;
  commitUncommitted?: boolean;
  pushedBy: string;
}

export async function pushTicketChanges(
  options: PushTicketGitOptions
): Promise<{ delivery: TicketGitDeliveryRecord; committed: boolean }> {
  if (typeof options.revision !== "string" || !options.revision.trim()) {
    throw new Error("缺少预检修订号，请先完成 Git 上传预检。");
  }

  const preflight = await inspectTicketGitStatus({
    project: options.project,
    ticket: options.ticket,
    worktree: options.worktree,
    remote: options.remote,
    targetBranch: options.targetBranch,
  });

  if (preflight.revision !== options.revision) {
    throw new Error("工作区、暂存区或分支状态已变化，请重新预检后再推送。");
  }

  if (!preflight.canPush || !preflight.selectedRemote) {
    throw new Error(preflight.blockReason || "当前不满足 Git 上传条件，请先处理阻塞项。");
  }

  let committed = false;
  let commitSha = preflight.headCommit;

  if (preflight.hasUncommittedChanges) {
    if (options.commitUncommitted === false) {
      throw new Error("工作区存在未提交改动，请先提交改动或勾选提交后推送。");
    }
    const message = options.commitMessage;
    if (typeof message !== "string" || !message.trim() || message.length > 4000 || message.includes("\0")) {
      throw new Error("工作区存在未提交改动，请输入 1 到 4,000 个字符的提交说明。");
    }

    await runGit(options.worktree.path, ["add", "-A", "--"]);
    try {
      await runGit(options.worktree.path, ["commit", "-m", message.trim()]);
    } catch (error) {
      const result = error as { stderr?: string; stdout?: string; message?: string };
      const details = sanitizeGitText((result.stderr || result.stdout || result.message || "").trim()).slice(-1400);
      throw new Error("Git 提交失败，请检查身份、签名和仓库钩子。" + (details ? "\n" + details : ""));
    }
    commitSha = (await runGit(options.worktree.path, ["rev-parse", "HEAD"])).stdout.trim();
    committed = true;
  } else if (commitSha === "UNBORN") {
    throw new Error("当前分支尚无任何提交记录，无法推送。");
  }

  const refspec =
    preflight.targetBranch === preflight.branch
      ? `refs/heads/${preflight.branch}:refs/heads/${preflight.targetBranch}`
      : `HEAD:refs/heads/${preflight.targetBranch}`;
  await pushRefNonForce(options.worktree.path, preflight.selectedRemote, refspec, {
    setUpstream: preflight.targetBranch === preflight.branch,
  });

  const delivery: TicketGitDeliveryRecord = {
    remote: preflight.selectedRemote,
    branch: preflight.targetBranch,
    commitSha,
    pushedAt: new Date().toISOString(),
    pushedBy: options.pushedBy.trim() || "local",
    ...(preflight.compareUrl ? { compareUrl: preflight.compareUrl } : {}),
  };

  return { delivery, committed };
}
