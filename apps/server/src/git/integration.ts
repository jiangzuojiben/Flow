import type {
  IntegrationCommand, IntegrationResults, MergeAction, MergePreview, ProjectRecord, WorktreeRecord,
} from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import type { GitWorktreeManager } from "./worktreeManager.js";
import { readTreePatch } from "./history.js";
import {
  catalog, fingerprint, inspectTree, localGit, localGitEnv, obstacles, rootInfo, staleIntegration, validOid,
} from "./integrationStatus.js";
import { assertHeads, compareBranches, containingRemote, sourceTree, verifyCheckout, verifyCheckoutPaths, type Comparison } from "./mergePreview.js";
import { captureMerge, conflictContents, MergeJournal, stagedPatch, stageResolution, verifyRevision } from "./mergeConflicts.js";
import { runGit } from "./runGit.js";

export interface IntegrationHost {
  busy(id: string): string | undefined;
  terminalOpen(id: string): boolean;
  acquire(ids: string[]): () => void;
  drain(id: string): Promise<void> | undefined;
}
type Outcome = IntegrationResults["worktree.integrate"];
type Begin = Extract<MergeAction, { source: string }>;

function gitFailure(error: unknown) {
  const err = error as { stderr?: string; stdout?: string };
  const detail = (err.stderr || err.stdout || "").trim().slice(-1200);
  return new Error("Git 未能完成操作，请刷新后核对状态。" + (detail ? "\n" + detail : ""));
}

export class WorktreeIntegration {
  private journal: MergeJournal;
  private comparisons = new Map<string, Comparison & { id: string }>();

  constructor(private store: FlowSqliteStore, private manager: GitWorktreeManager, private host: IntegrationHost) {
    this.journal = new MergeJournal(store);
  }

  assertWritable(id: string) { this.journal.assertWritable(id); }

  async execute(cmd: IntegrationCommand): Promise<IntegrationResults[keyof IntegrationResults]> {
    const wt = this.store.getWorktree(cmd.worktreeId);
    const project = wt && this.store.getProject(wt.projectId);
    if (!wt || wt.status === "archived" || !project?.isGitRepo) throw new Error("请选择项目中可用的 Git 工作树。");
    const trees = this.store.listWorktreesForProject(project.id).filter(w => w.status !== "archived");
    const main = trees.find(w => w.isMainCheckout);
    if (!main) throw new Error("项目主工作树不可用。");
    // Reserve every affected checkout before yielding, including a checked-out source.
    if (cmd.type === "worktree.integrate") {
      const { change } = cmd;
      if (!change || typeof change !== "object") throw new Error("请选择有效的合并操作。");
      const origin = "source" in change && sourceTree(trees, change.source);
      const ids = origin && origin.id !== wt.id ? [wt.id, origin.id] : [wt.id];
      const release = this.host.acquire(ids);
      try {
        await Promise.all(ids.map(id => this.host.drain(id)));
        const { common } = await rootInfo(main);
        const result = "source" in change ? await this.begin(wt, project, trees, common, change)
          : await this.continue(wt, common, change);
        this.store.appendEvent("worktree.merge." + change.action, wt.id, {
          ...result, sourceId: origin ? origin.id : undefined, source: "source" in change ? change.source : undefined,
        });
        return result;
      } finally { release(); }
    }

    const { common } = await rootInfo(main);
    switch (cmd.type) {
      case "worktree.catalog": {
        const list = await catalog(wt, trees, common, this.host.busy);
        if (cmd.cleanup !== true) return list;
        // Only examine already included branches. Don't run a merge simulation or
        // populate/evict entries from the interactive comparison cache.
        for (const status of list.trees) {
          const origin = trees.find(w => w.id === status.worktreeId);
          if (!origin || origin.isMainCheckout || status.ahead !== 0 || obstacles(status, "来源").length) continue;
          try {
            this.checkRetirement(project, origin);
            await verifyCheckoutPaths(origin, "remove");
            const remote = await containingRemote(wt, status.head);
            status.cleanup = remote ? { remote } : { blocker: "未推送或本地远程跟踪引用无法确认推送状态" };
          } catch (err) {
            status.cleanup = { blocker: err instanceof Error ? err.message : staleIntegration };
          }
        }
        return list;
      }
      case "worktree.localChanges": {
        await rootInfo(wt, common);
        return this.manager.getDiffSnapshot(wt, "uncommitted");
      }
      case "worktree.compare": {
        const comparison = await compareBranches(wt, trees, common, cmd.source, this.host.busy);
        const { preview } = comparison;
        if (preview.relation !== "included" && !preview.blockers.length) {
          try { await verifyCheckout(wt, preview); }
          catch (e) { preview.blockers.push(e instanceof Error ? e.message : staleIntegration); }
        } else if (preview.relation === "included" && !preview.blockers.length) {
          const origin = trees.find(t => t.id === preview.sourceId);
          if (origin && !origin.isMainCheckout) {
            try {
              await this.bindRetirement(wt, preview, origin);
              this.checkRetirement(project, origin);
              await verifyCheckoutPaths(origin, "remove");
            } catch (err) {
              preview.retirementBlocker = err instanceof Error ? err.message : staleIntegration;
            }
          }
        }
        this.comparisons.set(preview.revision, { ...comparison, id: wt.id });
        if (this.comparisons.size > 12) this.comparisons.delete(this.comparisons.keys().next().value!);
        return preview;
      }
      case "worktree.mergePatch": {
        const entry = this.comparisons.get(cmd.revision);
        if (!entry || entry.id !== wt.id || entry.preview.source !== cmd.source ||
            (cmd.range !== "incoming" && cmd.range !== "result")) throw new Error(staleIntegration);
        const { preview, resultTree } = entry;
        if (!preview[cmd.range].some(f => f.path === cmd.path)) throw new Error("请选择预览中的变更文件。");
        const range = cmd.range === "incoming" ? { baseCommit: preview.base, headCommit: preview.sourceHead }
          : { baseCommit: preview.targetHead, headCommit: resultTree! };
        await rootInfo(wt, common);
        const diff = await readTreePatch(wt, range, cmd.path);
        await assertHeads(wt, preview);
        return diff;
      }
      case "worktree.mergeState":
      case "worktree.conflictFile":
      case "worktree.stagedPatch": {
        const state = await captureMerge(await inspectTree(wt, common));
        if (cmd.type === "worktree.mergeState") return this.journal.review(state);
        verifyRevision(state, cmd.revision);
        if (cmd.type === "worktree.stagedPatch") return stagedPatch(state, cmd.path);
        const contents = await conflictContents(state, cmd.path);
        verifyRevision(await captureMerge(await inspectTree(wt, common)), cmd.revision);
        return contents;
      }
    }
  }

  private async begin(wt: WorktreeRecord, project: ProjectRecord, trees: WorktreeRecord[], common: string, change: Begin): Promise<Outcome> {
    const { action, revision, source } = change;
    if (!["advance", "prepare", "retire", "mount"].includes(action)) throw new Error("未知合并操作。");
    // Never use the preview cache to authorize a write.
    const { preview } = await compareBranches(wt, trees, common, source, () => undefined);
    const origin = sourceTree(trees, source);
    if (action === "retire" && origin && !origin.isMainCheckout && preview.relation === "included") {
      await this.bindRetirement(wt, preview, origin);
    }
    if (preview.revision !== revision) throw new Error(staleIntegration);
    if (action === "mount") {
      if (origin) throw new Error("此分支已在工作树中检出。");
      const ref = await localGit(wt, ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", source]);
      if (ref.trim() !== "refs/heads/" + source) throw new Error("此分支名称有歧义，请在终端核对。");
      await assertHeads(wt, preview);
      const child = await this.manager.createIsolatedWorktree({
        project, name: source.slice(0, 100), existingBranch: source, baseRef: preview.target, parentWorktreeId: wt.id,
      });
      child.baseCommit = preview.base;
      this.store.insertWorktree(child);
      return { action, head: preview.sourceHead, createdId: child.id };
    }
    if (preview.blockers.length) throw new Error(preview.blockers.join(" · "));
    if (action === "retire") {
      if (!origin || origin.isMainCheckout || preview.relation !== "included") throw new Error("只能移除已完整合入的独立工作树。");
      return this.retire(project, wt, origin, preview);
    }
    if (preview.relation === "included") throw new Error("目标已包含此分支，无需再次合并。");
    if (action === "advance" && preview.relation !== "fast-forward") throw new Error("分支已经分叉，无法快进。");
    await verifyCheckout(wt, preview);
    await Promise.all([wt, ...(origin ? [origin] : [])].map(async tree => {
      const { info } = await inspectTree(tree, common);
      if (obstacles(info, tree === wt ? "目标" : "来源").length ||
          info.head !== (tree === wt ? preview.targetHead : preview.sourceHead)) throw new Error(staleIntegration);
    }));
    await assertHeads(wt, preview, origin);
    const mode = action === "advance" ? ["--ff-only"] : ["--no-ff", "--no-commit"];
    let failure: unknown;
    try {
      await runGit(wt.path, ["-c", "rerere.enabled=false", "-c", "merge.autoStash=false",
        "merge", "--no-stat", "--no-edit", "--no-autostash", "--no-overwrite-ignore", "--no-squash", ...mode,
        preview.sourceHead], localGitEnv);
    } catch (err) { failure = err; }
    const post = await inspectTree(wt, common);
    if (failure && !(action === "prepare" && (failure as { code?: number }).code === 1 && post.info.conflicts))
      throw gitFailure(failure);
    if (post.info.error || post.info.branch !== preview.target) throw new Error(staleIntegration);
    if (action === "advance") {
      if (post.info.head !== preview.sourceHead || post.info.operation) throw new Error(staleIntegration);
      this.journal.forget(wt.id);
      return { action, head: post.info.head };
    }
    if (post.info.operation !== "merge" || post.incoming !== preview.sourceHead || post.info.head !== preview.targetHead)
      throw new Error(staleIntegration);
    const state = await captureMerge(post);
    this.journal.remember(state, source);
    return { action, head: post.info.head, remaining: state.files.size };
  }

  private async continue(wt: WorktreeRecord, common: string, change: Exclude<MergeAction, Begin>): Promise<Outcome> {
    const state = await captureMerge(await inspectTree(wt, common));
    verifyRevision(state, change.revision);
    const view = change.action === "resolve" ? this.journal.describe(state) : await this.journal.review(state);
    const { action } = change;
    if (action === "resolve") {
      await stageResolution(state, change);
      const next = await captureMerge(await inspectTree(wt, common));
      if (next.status.identity !== state.status.identity || next.files.has(change.path)) throw new Error(staleIntegration);
      if (view.canAbort && view.source && sameOtherFiles(state, next, change.path))
        this.journal.remember(next, view.source);
      return { action, head: next.status.info.head, remaining: next.files.size };
    }
    if (!view.managed) throw new Error("此操作并非由 Flow 发起，请回到终端完成或中止。");
    if (action === "abort") {
      if (!view.canAbort) throw new Error(view.abortReason || "文件或暂存区可能已在外部修改，为保留内容请在终端处理。");
      verifyRevision(await captureMerge(await inspectTree(wt, common)), change.revision);
      await runGit(wt.path, ["merge", "--abort"], localGitEnv).catch(err => { throw gitFailure(err); });
    } else if (action === "finish") {
      if (!view.canCommit) throw new Error(view.commitReason || "请先处理所有冲突，核对并暂存余下更改。");
      const message = typeof change.message === "string" ? change.message.trim() : "";
      if (!message || message.length > 4000 || message.includes("\0")) throw new Error("请填写 1 至 4000 字符的合并说明。");
      verifyRevision(await captureMerge(await inspectTree(wt, common)), change.revision);
      await runGit(wt.path, ["commit", "-m", message], localGitEnv).catch(err => { throw gitFailure(err); });
    } else throw new Error("未知合并操作。");
    const { info } = await inspectTree(wt, common);
    if (info.operation || info.error || info.branch !== view.branch || action === "abort" && info.head !== view.head)
      throw new Error(staleIntegration);
    if (action === "finish") {
      const parents = await localGit(wt, ["show", "-s", "--format=%P", info.head]);
      if (parents.trim() !== view.head + " " + view.incoming) throw new Error(staleIntegration);
    }
    this.journal.forget(wt.id);
    return { action, head: info.head };
  }

  private async bindRetirement(target: WorktreeRecord, preview: MergePreview, origin: WorktreeRecord) {
    // A confirmed removal also loses session history. Invalidate the confirmation
    // when the set of sessions or their activity changed, even with identical HEADs.
    preview.remoteContainingSource = await containingRemote(target, preview.sourceHead);
    const sessions = this.store.db.prepare("SELECT id, status, updated_at FROM agent_sessions WHERE worktree_id = ? ORDER BY id")
      .all(origin.id);
    preview.revision = fingerprint(preview.revision, origin.path, sessions, preview.remoteContainingSource);
  }

  private checkRetirement(project: ProjectRecord, origin: WorktreeRecord) {
    this.store.composition.assertTreeFree(origin.id);
    this.manager.assertManagedPath(origin);
    if (this.host.terminalOpen(origin.id)) throw new Error("请先关闭来源工作树中的终端和 CLI。");
    if (this.store.listWorktreesForProject(project.id).some(w => w.parentWorktreeId === origin.id))
      throw new Error("这棵工作树还有下游工作树，请先检查它们的来源关系。");
    if (this.store.db.prepare(`SELECT 1 FROM queued_prompts q JOIN agent_sessions s ON q.session_id = s.id WHERE s.worktree_id = ?
        UNION ALL SELECT 1 FROM review_notes WHERE worktree_id = ? LIMIT 1`).get(origin.id, origin.id))
      throw new Error("请先处理来源工作树中的排队消息或评审批注。");
    if (this.store.db.prepare(`SELECT 1 FROM team_pipelines WHERE worktree_id = ? AND status = 'escalated_gate'
        UNION ALL SELECT 1 FROM workflow_runs WHERE worktree_id = ? AND status IN ('waiting_gate', 'paused')
        UNION ALL SELECT 1 FROM team_tickets WHERE json_extract(record_json, '$.worktreeId') = ?
          AND json_extract(record_json, '$.status') != 'done'
        UNION ALL SELECT 1 FROM local_temp_tickets WHERE json_extract(record_json, '$.worktreeId') = ?
          AND coalesce(json_extract(record_json, '$.status'), '') != 'done' LIMIT 1`).get(origin.id, origin.id, origin.id, origin.id))
      throw new Error("工作树仍关联待处理的评审、工作流或单子。");
  }

  private async retire(project: ProjectRecord, wt: WorktreeRecord, origin: WorktreeRecord, preview: MergePreview): Promise<Outcome> {
    this.checkRetirement(project, origin);
    await this.manager.assertRemovable(origin);
    if (!validOid(preview.sourceHead) || !validOid(preview.targetHead)) throw new Error(staleIntegration);
    await localGit(wt, ["merge-base", "--is-ancestor", preview.sourceHead, preview.targetHead]);
    await assertHeads(wt, preview, origin);
    this.checkRetirement(project, origin);
    await this.store.composition.whileRemoving(origin.id, () => this.manager.removeIsolatedWorktree(project, origin, false));
    this.store.deleteWorktree(origin.id);
    return { action: "retire", removedId: origin.id, head: preview.targetHead };
  }
}

type Captured = Awaited<ReturnType<typeof captureMerge>>;

function sameOtherFiles(before: Captured, after: Captured, path: string) {
  const signature = (state: Captured) => JSON.stringify([
    state.status.raw.split("\0").filter(row => {
      const fields = row.startsWith("1 ") ? 8 : row.startsWith("u ") ? 10 : 0;
      return !fields || row.split(" ").slice(fields).join(" ") !== path;
    }),
    [...state.files].filter(([name]) => name !== path).map(([name, file]) => [name, file.stamp]),
  ]);
  return signature(before) === signature(after);
}
