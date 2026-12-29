import type { WorktreeDiffSnapshot, WorkspaceFile } from "./domain.js";
import type { GitHistoryCommit, GitHistoryDiff } from "./gitHistory.js";

export type IntegrationOperation = "merge" | "rebase" | "am" | "cherry-pick" | "revert" | "bisect" | "unmerged" | "other";

export interface TreeStatus {
  worktreeId: string;
  branch: string;
  head: string;
  dirty: number;
  staged: number;
  untracked: number;
  conflicts: number;
  ahead?: number;
  behind?: number;
  operation?: IntegrationOperation;
  busy?: string;
  cleanup?: { blocker?: string; remote?: string };
  error?: string;
}

export interface IntegrationCatalog {
  target: TreeStatus;
  trees: TreeStatus[];
  local: { branch: string; head: string }[];
}

export type IntegrationFiles = GitHistoryDiff["changedFiles"];

export interface MergePreview {
  source: string;
  sourceId?: string;
  sourceHead: string;
  target: string;
  targetHead: string;
  base: string;
  revision: string;
  relation: "included" | "fast-forward" | "diverged";
  ahead: number;
  behind: number;
  commits: GitHistoryCommit[];
  incoming: IntegrationFiles;
  result: IntegrationFiles;
  overlaps: string[];
  conflicts: string[];
  blockers: string[];
  retirementBlocker?: string;
  remoteContainingSource?: string;
  warning?: string;
}

export interface ConflictEntry {
  path: string;
  ours: boolean;
  theirs: boolean;
  base: boolean;
  editable: boolean;
}

export interface MergeState {
  operation: IntegrationOperation;
  branch: string;
  head: string;
  incoming?: string;
  source?: string;
  revision: string;
  conflicts: ConflictEntry[];
  staged: string[];
  pending: string[];
  managed: boolean;
  canAbort: boolean;
  canCommit: boolean;
  abortReason?: string;
  commitReason?: string;
}

export interface ConflictContents {
  path: string;
  base?: string;
  ours?: string;
  theirs?: string;
  working: WorkspaceFile;
  markerSize: number;
}

export type MergeAction =
  | { action: "advance" | "prepare" | "retire" | "mount"; source: string; revision: string }
  | { action: "resolve"; revision: string; path: string; version: string; text: string }
  | { action: "finish"; revision: string; message: string }
  | { action: "abort"; revision: string };

export type IntegrationCommand = { worktreeId: string } & (
  | { type: "worktree.catalog"; cleanup?: boolean }
  | { type: "worktree.compare"; source: string }
  | { type: "worktree.mergePatch"; source: string; revision: string; path: string; range: "incoming" | "result" }
  | { type: "worktree.localChanges" }
  | { type: "worktree.mergeState" }
  | { type: "worktree.stagedPatch"; revision: string; path: string }
  | { type: "worktree.conflictFile"; revision: string; path: string }
  | { type: "worktree.integrate"; change: MergeAction }
);

export interface IntegrationResults {
  "worktree.catalog": IntegrationCatalog;
  "worktree.compare": MergePreview;
  "worktree.mergePatch": { patch: string; truncated: boolean };
  "worktree.localChanges": WorktreeDiffSnapshot;
  "worktree.mergeState": MergeState;
  "worktree.stagedPatch": { patch: string; truncated: boolean };
  "worktree.conflictFile": ConflictContents;
  "worktree.integrate": { action: MergeAction["action"]; head: string; remaining?: number; removedId?: string; createdId?: string };
}

export const operationNames: Record<IntegrationOperation, string> = {
  merge: "合并", rebase: "变基", am: "应用邮件补丁", "cherry-pick": "拣选提交", revert: "还原提交",
  bisect: "二分查找", unmerged: "未解决冲突", other: "其他 Git 操作",
};

export function unresolvedMarkers(text: string, size = 7): boolean {
  if (!Number.isInteger(size) || size < 1 || size > 1000) return true;
  const marks = ["<", ">", "|", "="].map(c => c.repeat(size));
  return text.replace(/^\uFEFF/, "").split(/\r?\n/).some(line => /^(?:<{7,}|>{7,}|\|{7,})(?:\s|$)/.test(line) ||
    marks.some(m => line === m || line.startsWith(m + " ") || line.startsWith(m + "\t")));
}
