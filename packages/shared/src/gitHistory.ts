import type { ChangedFileEntry } from "./domain.js";

export interface GitHistoryCommit {
  sha: string;
  parents: string[];
  subject: string;
  author: string;
  date: string;
}

export interface GitHistoryPage {
  headCommit: string | null;
  branch: string | null;
  branches: { ref: string; sha: string }[];
  commits: GitHistoryCommit[];
  hasMore: boolean;
}

export type GitComparison =
  // A null ref uses the immutable starting commit of an isolated worktree.
  | { kind: "branch"; baseRef: string | null; expected?: { head: string; target: string } }
  | { kind: "commit"; sha: string };

export interface GitHistoryDiff {
  baseCommit: string | null;
  headCommit: string;
  commit?: GitHistoryCommit;
  changedFiles: (ChangedFileEntry & { binary: boolean })[];
}
