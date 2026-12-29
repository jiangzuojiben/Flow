import { realpathSync } from "node:fs";
import type { MergePreview, WorktreeRecord } from "@flow/shared";
import { gitLog, readTreeDiff } from "./history.js";
import {
  counts, fingerprint, inspectTree, localGit, localGitResult, obstacles, readBranches, staleIntegration, validOid,
} from "./integrationStatus.js";

export interface Comparison {
  preview: MergePreview;
  resultTree?: string;
}

// Only use locally cached remote-tracking refs. Never contact a remote for a preview.
export async function containingRemote(wt: WorktreeRecord, head: string) {
  if (!validOid(head)) throw new Error(staleIntegration);
  const refs = await localGit(wt, ["for-each-ref", "--contains=" + head, "--format=%(refname)%00%(symref)", "refs/remotes/"]);
  return refs.split(/\r?\n/).find(row => row.endsWith("\0"))?.slice("refs/remotes/".length, -1);
}

export function sourceTree(trees: WorktreeRecord[], branch: string) {
  if (typeof branch !== "string" || !branch || branch === "flow-tickets" || branch.startsWith("-") || branch.includes("\0"))
    throw new Error("请从当前项目选择本地分支。");
  const matches = trees.filter(w => w.branch === branch);
  if (matches.length > 1) throw new Error("多个工作树指向同一分支，请先核对实际检出位置。");
  return matches[0];
}

export async function assertHeads(wt: WorktreeRecord, preview: MergePreview, origin?: WorktreeRecord) {
  const actual = (await localGit(wt, ["symbolic-ref", "--quiet", "HEAD"])).trim();
  const refs = await readBranches(wt);
  const source = refs.find(r => r.branch === preview.source);
  if (actual !== "refs/heads/" + preview.target || refs.find(r => r.branch === preview.target)?.head !== preview.targetHead ||
      source?.head !== preview.sourceHead || !preview.sourceId && source.path ||
      origin && (!source.path || realpathSync.native(source.path) !== realpathSync.native(origin.path))) throw new Error(staleIntegration);
}

async function predict(wt: WorktreeRecord, target: string, source: string) {
  // Exit 1 is a merge with conflicts. Other failures are not evidence that
  // either branch could be integrated. Never fall back to a two-tree diff.
  if ((await localGit(wt, ["config", "--get-regexp", "^merge\\..*\\.driver$"], true)).trim())
    throw new Error("仓库配置了外部合并驱动，请在终端核对并合并。");
  const { code, stdout } = await localGitResult(wt, ["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", target, source], true);
  const [tree, ...paths] = stdout.split("\0");
  if (!validOid(tree)) throw new Error("当前 Git 无法预检，请使用支持 merge-tree --write-tree 的 Git。");
  const conflicts = paths.filter(Boolean);
  if ((code === 1) !== (conflicts.length > 0))
    throw new Error("Git 无法将预检结果定位到具体冲突文件，请在终端核对。");
  return { tree, conflicts };
}

export async function compareBranches(wt: WorktreeRecord, trees: WorktreeRecord[], common: string, branch: string,
  busy: (id: string) => string | undefined): Promise<Comparison> {
  const source = sourceTree(trees, branch);
  const [target, origin, refs] = await Promise.all([
    inspectTree(wt, common), source && inspectTree(source, common), readBranches(wt),
  ]);
  if (target.info.error || origin?.info.error) throw new Error(target.info.error ?? origin?.info.error);
  if (branch === target.info.branch) throw new Error("请选择其他来源分支。");
  const ref = refs.find(r => r.branch === branch);
  if (!ref || (ref.path ? !origin || !source || realpathSync.native(ref.path) !== realpathSync.native(source.path) : !!origin) ||
      origin && origin.info.head !== ref.head)
    throw new Error("来源分支或检出位置已变更，请刷新并重新选择。");
  const targetHead = target.info.head, sourceHead = ref.head;
  const [baseOut, distance] = await Promise.all([
    localGit(wt, ["merge-base", "--all", targetHead, sourceHead], true),
    counts(wt, targetHead, sourceHead),
  ]);
  const base = baseOut.trim();
  if (!validOid(base)) throw new Error(base ? "存在多个合并基准，请在终端核对历史。" : "两条分支没有共同祖先或历史不完整，请在终端核对。");
  const relation = !distance.ahead ? "included" : !distance.behind ? "fast-forward" : "diverged";
  const [left, right, commits] = await Promise.all([
    distance.behind ? readTreeDiff(wt, { baseCommit: base, headCommit: targetHead }) : undefined,
    distance.ahead ? readTreeDiff(wt, { baseCommit: base, headCommit: sourceHead }) : undefined,
    distance.ahead ? gitLog(wt, targetHead + ".." + sourceHead, 30) : [],
  ]);
  const incoming = right?.changedFiles ?? [];
  const touched = new Set(left?.changedFiles.map(f => f.path));
  const overlaps = incoming.filter(f => touched.has(f.path)).map(f => f.path);
  const blockers = obstacles({ ...target.info, busy: busy(wt.id) }, "目标");
  if (origin) blockers.push(...obstacles({ ...origin.info, busy: busy(origin.wt.id) }, "来源"));
  let resultTree: string | undefined, warning: string | undefined;
  let conflicts: string[] = [];
  if (relation === "fast-forward") resultTree = sourceHead;
  if (relation === "diverged") {
    try {
      const check = await predict(wt, targetHead, sourceHead);
      resultTree = check.tree;
      conflicts = check.conflicts;
    } catch (e) {
      warning = (e instanceof Error ? e.message : "当前无法预检。") + " 未执行合并。";
      blockers.push(warning);
    }
  }
  const result = resultTree && relation === "diverged" && !conflicts.length
    ? (await readTreeDiff(wt, { baseCommit: targetHead, headCommit: resultTree })).changedFiles
    : relation === "fast-forward" ? incoming : [];
  const revision = fingerprint(wt.id, target.info.branch, targetHead, branch, source?.id, sourceHead, base, resultTree, conflicts);
  const preview: MergePreview = {
    source: branch, sourceId: source?.id, sourceHead, target: target.info.branch, targetHead, base, relation, ...distance,
    revision, incoming, commits, result, overlaps, conflicts, blockers, warning,
  };
  await assertHeads(wt, preview, source);
  return { preview, resultTree };
}

// Prevent a merge from writing through an ignored directory or silently
// replacing an ignored file. A broad ignored directory elsewhere is harmless.
export async function verifyCheckout(wt: WorktreeRecord, preview: MergePreview) {
  const options = await localGit(wt, ["config", "--get-all", "branch." + preview.target + ".mergeOptions"], true);
  if (options.trim()) throw new Error("目标分支配置了额外的合并参数，请在终端核对。");
  await verifyCheckoutPaths(wt, [...preview.incoming.map(f => f.path), ...preview.result.map(f => f.path), ...preview.conflicts]);
}

export async function verifyCheckoutPaths(wt: WorktreeRecord, changes: string[] | "remove") {
  const [tracked, ignored, sparse] = await Promise.all([
    localGit(wt, ["ls-files", "-v", "-z"]),
    changes.length ? localGit(wt, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]) : "",
    localGit(wt, ["config", "--bool", "--get", "core.sparseCheckout"], true),
  ]);
  if (sparse.trim() === "true" || tracked.split("\0").some(row => /^[a-zS] /.test(row)))
    throw new Error("工作树使用稀疏检出或隐藏了部分改动，请在终端核对。");
  if (changes === "remove") {
    if (ignored) throw new Error("此工作树中有被 Git 忽略的文件，请先移出或在终端核对 · " + ignored.split("\0")[0]);
    return;
  }
  const norm = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const paths = new Set(changes.map(norm));
  const ancestors = (path: string) => path.split("/").map((_, i, all) => all.slice(0, i + 1).join("/"));
  const parents = new Set([...paths].flatMap(ancestors));
  for (const row of ignored.split("\0")) {
    if (!row) continue;
    const path = norm(row.replace(/\/$/, ""));
    if (parents.has(path) || ancestors(path).some(part => paths.has(part)))
      throw new Error("合并可能覆盖目标中被忽略的文件，请先移开或备份 · " + row);
  }
}
