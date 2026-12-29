import type { TreeStatus } from "./integration.js";

export const testLimits = { steps: 12, command: 1600, minutes: 60, slots: 3, retained: 8 } as const;
export const whitespaceCheck = "git show --check --format= HEAD";
export const onlyWhitespaceCheck = (commands: string[]) =>
  commands.length > 0 && commands.every(c => c.trim().replace(/\s+/g, " ") === whitespaceCheck);
export type TestPhase = "queued" | "running" | "stopping" | "passed" | "failed" | "cancelled" | "interrupted" | "stale";
export type TestStep = {
  command: string; phase: TestPhase | "skipped"; startedAt?: number; endedAt?: number;
  exitCode?: number; stdout?: string; stderr?: string;
};
export interface TestBadge {
  id: string;
  worktreeId: string;
  branch: string;
  head: string;
  dirty: boolean;
  whitespaceOnly?: boolean;
  phase: TestPhase;
  passed: number;
  total: number;
  createdAt: number;
  endedAt?: number;
}
export interface TestRecord extends TestBadge {
  minutes: number;
  reason?: string;
  steps: TestStep[];
}
export interface TestPlan {
  commands: string[];
  minutes: number;
}

export interface DeliveryContext {
  tree: TreeStatus;
  revision: string;
  suggestions: { command: string; script?: string; selected: boolean }[];
  branches: string[];
  subject: string;
  template?: string;
  repo?: string;
  pushable: boolean;
  remoteReason?: string;
}

export type CheckPhase = "passed" | "failed" | "pending" | "skipped" | "unknown";
export interface CiCheck {
  id?: string;
  name: string;
  workflow?: string;
  runId?: string;
  phase: CheckPhase;
  required: boolean;
  detail: string;
  url?: string;
  startedAt?: string;
  completedAt?: string;
}
export interface CiSummary {
  phase: CheckPhase | "none";
  checks: CiCheck[];
  total: number;
  complete: boolean;
}

export interface CheckDetails {
  steps: { number: number; name: string; detail: string; phase: CheckPhase; seconds?: number }[];
  annotations: { path: string; line: number; level: string; message: string }[];
  partial: boolean;
}

export type ReviewVerdict = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
export const inlineLimits = { count: 20, body: 4000 } as const;
export interface InlineComment {
  path: string;
  side: "before" | "after";
  line: number;
  body: string;
}
export type MergeMethod = "squash" | "merge" | "rebase";
export interface PrFeedback {
  thread?: { id: string; canReply: boolean; canResolve: boolean };
  author: string;
  state: string;
  body: string;
  url?: string;
  head?: string;
  path?: string;
  line?: number;
  outdated?: boolean;
  at?: string;
}
export interface PullRequest {
  number: number;
  id: string;
  title: string;
  body: string;
  url: string;
  author: string;
  own: boolean;
  canUpdate: boolean;
  state: "OPEN" | "CLOSED" | "MERGED";
  draft: boolean;
  head: string;
  baseHead: string;
  mergeable: string;
  mergeState: string;
  queue: boolean;
  autoMerge: boolean;
  decision?: string;
  approvedCurrent: boolean;
  changesRequested: boolean;
  reviews: PrFeedback[];
  threads: PrFeedback[];
  threadsComplete: boolean;
  requested: string[];
  changed: number;
  ci: CiSummary;
  mergedAt?: string;
  mergedHead?: string;
  mergedCi?: CiSummary;
}

export interface GithubSnapshot {
  repo: string;
  viewer: string;
  permission: string;
  readOnly: boolean;
  defaultBranch: string;
  base: string;
  source: string;
  baseHead?: string;
  remoteHead?: string;
  canPush: boolean;
  methods: MergeMethod[];
  pushReason?: string;
  revision: string;
  fetchedAt: number;
  pr?: PullRequest;
}

export type GithubAction =
  | { kind: "push" }
  | { kind: "create"; title: string; body: string; draft: boolean }
  | { kind: "ready" }
  | { kind: "review"; verdict: ReviewVerdict; body: string; comments?: InlineComment[] }
  | { kind: "reply"; threadId: string; body: string }
  | { kind: "resolve"; threadId: string }
  | { kind: "rerun"; runId: string }
  | { kind: "merge"; method: MergeMethod; acceptWarnings: boolean };

export type DeliveryCommand =
  | { type: "delivery.activity" }
  | ({ worktreeId: string } & (
    | { type: "delivery.context" }
    | { type: "delivery.tests" }
    | { type: "delivery.start"; revision: string; plan: TestPlan }
    | { type: "delivery.stop"; runId: string }
    | { type: "delivery.github"; revision: string; base: string }
    | { type: "delivery.check"; revision: string; base: string; checkId: string; pr: number; head: string }
    | { type: "delivery.publish"; revision: string; base: string; githubRevision: string; action: GithubAction }
  ));
export interface DeliveryResults {
  "delivery.activity": TestBadge[];
  "delivery.context": DeliveryContext;
  "delivery.tests": TestRecord[];
  "delivery.start": TestRecord;
  "delivery.stop": TestRecord;
  "delivery.github": GithubSnapshot;
  "delivery.check": CheckDetails;
  "delivery.publish": { message: string; number?: number; url?: string; commit?: string };
}

export const testPhaseNames: Record<TestStep["phase"], string> = {
  queued: "排队中", running: "运行中", stopping: "停止中", passed: "通过", failed: "失败", cancelled: "已取消",
  interrupted: "已中断", stale: "版本变化", skipped: "已跳过",
};
export const checkPhaseNames: Record<CiSummary["phase"], string> = {
  passed: "通过", failed: "失败", pending: "进行中", skipped: "跳过", unknown: "待核对", none: "暂无检查",
};
export function checkSummary(ci: CiSummary) {
  if (!ci.checks.length) return checkPhaseNames[ci.phase];
  const counts = (["failed", "pending", "unknown", "passed", "skipped"] as const).flatMap(phase => {
    const count = ci.checks.filter(c => c.phase === phase).length;
    return count ? [count + " " + checkPhaseNames[phase]] : [];
  });
  if (ci.phase === "passed" && counts.length === 1) return "通过 · " + ci.total + " / " + ci.total;
  if (!ci.complete) counts.push("仅显示 " + ci.checks.length + " / " + ci.total);
  if (ci.phase !== "none" && !ci.checks.some(c => c.phase === ci.phase))
    counts.unshift("汇总" + checkPhaseNames[ci.phase]);
  return counts.join(" · ");
}
export const mergeMethods: Record<MergeMethod, string> = { squash: "压缩合并", merge: "创建合并提交", rebase: "变基合并" };
export const testActive = (phase?: TestPhase) => phase === "queued" || phase === "running" || phase === "stopping";
export const currentTest = (tree: TreeStatus, test?: TestBadge) =>
  !!test && tree.worktreeId === test.worktreeId && tree.head === test.head && tree.branch === test.branch &&
  !tree.dirty && !tree.operation && !tree.error && !test.dirty;

export function reviewProblem(pr: PullRequest, verdict: ReviewVerdict, body: string) {
  if (pr.state !== "OPEN") return "只能评审打开的 PR。";
  if (pr.own && verdict !== "COMMENT") return "不能批准自己的 PR 或对它请求修改。";
  if (verdict !== "APPROVE" && !body.trim()) return "请填写评审意见。";
  if (body.length > 16000) return "评审意见不能超过 16,000 字。";
}

export type AcceptanceLine = { name: string; state: "ok" | "block" | "warn"; detail: string };
export function acceptance(tree: TreeStatus, test?: TestBadge, gh?: GithubSnapshot): AcceptanceLine[] {
  const lines: AcceptanceLine[] = [];
  const row = (name: string, state: AcceptanceLine["state"], detail: string) => lines.push({ name, state, detail });
  const busy = tree.error || tree.busy || (tree.operation ? "存在进行中的 Git 操作" : tree.dirty ? "仍有 " + tree.dirty + " 个未提交文件" : "");
  row("来源工作树", busy ? "block" : "ok", busy || "干净 · " + tree.head.slice(0, 8));
  if (test && testActive(test.phase)) row("自动化测试", "block", testPhaseNames[test.phase]);
  else if (!test || !currentTest(tree, test))
    row("自动化测试", "warn", test ? "记录与当前提交不符或包含未提交改动" : "尚未运行");
  else if (test.whitespaceOnly && test.phase === "passed")
    row("自动化测试", "warn", "仅检查了 Git 空白错误，尚未运行项目测试");
  else row("自动化测试", test.phase === "passed" ? "ok" : "block",
    testPhaseNames[test.phase] + " · " + test.passed + " / " + test.total);
  const pr = gh?.pr;
  if (!gh || !pr) {
    row("GitHub PR", "warn", gh ? "未找到对应 PR" : "尚未读取远端状态");
    return lines;
  }
  if (pr.state === "MERGED") {
    row("远端合并", pr.head === tree.head ? "ok" : "warn",
      (pr.head === tree.head ? "已合并" : "已合并其他版本") + (pr.mergedHead ? " · " + pr.mergedHead.slice(0, 8) : ""));
    const post = pr.mergedCi;
    row("合并后回归", post?.phase === "passed" ? "ok" : post?.phase === "failed" ? "block" : "warn",
      !post || post.phase === "none" ? "尚未收到合并提交的检查" : checkPhaseNames[post.phase]);
    return lines;
  }
  const exact = pr.head === tree.head && pr.head === gh.remoteHead && gh.source === tree.branch &&
    !!gh.baseHead && pr.baseHead === gh.baseHead;
  row("提交一致", exact ? "ok" : "block", exact ? "PR 来源与本地提交一致，目标未变化" : "来源或目标提交不匹配，请同步后刷新");
  const open = pr.state === "OPEN" && !pr.draft;
  row("PR 状态", open ? "ok" : "block", pr.state !== "OPEN" ? "已关闭" : pr.draft ? "仍是草稿" : "已提交评审");
  const review = pr.decision === "CHANGES_REQUESTED" || pr.changesRequested;
  const missing = pr.decision === "REVIEW_REQUIRED";
  const approved = pr.approvedCurrent;
  const pending = !pr.threadsComplete || pr.threads.length || missing || review;
  row("代码评审", pending ? "block" : approved ? "ok" : "warn",
    review ? "有评审要求修改" : !pr.threadsComplete ? "讨论未读取完整" : pr.threads.length ? pr.threads.length + " 条讨论未解决" :
      missing ? "仍需批准" : approved ? "当前提交已获批准" : "未看到对当前提交的批准");
  const ci = pr.ci;
  row("CI 检查", !ci.complete ? "block" : ci.phase === "passed" ? "ok" : ci.phase === "none" || ci.phase === "skipped" ? "warn" : "block",
    !ci.complete ? "检查列表不完整，请到 GitHub 核对" : ci.phase === "none" ? "未收到检查，无法证实通过" :
    checkSummary(ci));
  const reason = pr.queue ? "请在 GitHub 合并队列中处理" : pr.autoMerge ? "GitHub 已开启自动合并" :
    pr.mergeable === "CONFLICTING" || pr.mergeState === "DIRTY" ? "存在合并冲突" :
    pr.mergeState === "BEHIND" ? "目标已更新，请先同步分支" :
    pr.mergeState === "BLOCKED" ? "分支保护或仓库规则尚未满足" :
    pr.mergeable !== "MERGEABLE" || pr.mergeState !== "CLEAN" ? "合并条件尚未确认 · " + pr.mergeState :
    !gh.methods.length ? "当前账号或仓库不允许直接合并" : "";
  row("仓库规则", reason ? "block" : "ok", reason || "GitHub 报告可合并");
  return lines;
}
