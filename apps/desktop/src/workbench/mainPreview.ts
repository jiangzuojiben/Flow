import type {
  AppStateSnapshot,
  MainPreviewRecord,
  MainPreviewRefreshResult,
  MainPreviewStartResult,
  MainPreviewStopResult,
  TeamTicketRecord,
  WorktreeRecord,
} from "@flow/shared";
import { flow, notice, show } from "./actions";
import { worktreeName } from "./tabs";

export function findProjectPreview(
  snap: AppStateSnapshot,
  projectId: string
): MainPreviewRecord | undefined {
  return snap.mainPreviews?.find(p => p.projectId === projectId);
}

export function previewRestoreTargetLabel(
  preview: Pick<MainPreviewRecord, "originalBranch" | "originalHead">
): string {
  return preview.originalBranch || preview.originalHead.slice(0, 7) || "main";
}

export function previewSourceInfo(snap: AppStateSnapshot, preview: MainPreviewRecord) {
  const worktree = snap.worktrees.find(
    w => w.id === preview.sourceWorktreeId && w.status !== "archived"
  );
  const label = worktree ? worktreeName(worktree) : preview.sourceBranch;
  const branch = worktree?.branch || preview.sourceBranch;
  const shortSha = preview.snapshotCommit.slice(0, 7);
  return { worktree, label, branch, shortSha };
}

export function resolveTicketPreviewWorktree(
  ticket: TeamTicketRecord,
  snap: AppStateSnapshot,
  fallbackWt?: WorktreeRecord
): WorktreeRecord | undefined {
  const project = snap.projects.find(p => p.id === ticket.projectId);
  if (project && !project.isGitRepo) return undefined;
  const isolated = snap.worktrees.filter(
    w => w.projectId === ticket.projectId && !w.isMainCheckout && w.status !== "archived"
  );
  if (ticket.worktreeId) {
    const byId = isolated.find(w => w.id === ticket.worktreeId);
    if (byId) return byId;
  }
  if (ticket.branch) {
    const byBranch = isolated.find(w => w.branch === ticket.branch);
    if (byBranch) return byBranch;
  }
  if (
    fallbackWt &&
    !fallbackWt.isMainCheckout &&
    fallbackWt.projectId === ticket.projectId &&
    fallbackWt.status !== "archived"
  ) {
    return fallbackWt;
  }
  return undefined;
}

export async function startMainPreview(
  sourceWt: WorktreeRecord
): Promise<MainPreviewStartResult> {
  const previous = findProjectPreview(flow().snapshot, sourceWt.projectId);
  const res = await flow().dispatchCommand({
    type: "worktree.preview.start",
    worktreeId: sourceWt.id,
  });
  if (res.status === "started") {
    const name = worktreeName(sourceWt);
    const sha = res.preview.snapshotCommit.slice(0, 7);
    const switched = previous && previous.sourceWorktreeId !== sourceWt.id;
    notice(
      switched
        ? `已切换主工程试玩至「${name}」(${sha})`
        : `已在主工程试玩「${name}」(${sha})`
    );
    return res;
  }

  const canForce = Boolean(res.preview);
  const name = worktreeName(sourceWt);
  show({
    type: "mainPreviewDirty",
    projectId: sourceWt.projectId,
    action: "start",
    title: canForce ? "主工程在试玩期间有未提交改动" : "主工程存在未提交改动，无法开始试玩",
    message: res.message,
    dirtyFiles: res.dirtyFiles,
    canForce,
    acceptLabel: `丢弃改动并切换试玩「${name}」`,
    runForce: canForce
      ? async () => {
          const forced = await flow().dispatchCommand({
            type: "worktree.preview.start",
            worktreeId: sourceWt.id,
            force: true,
          });
          if (forced.status === "started") {
            notice(`已丢弃主工程试玩改动并切换至「${name}」(${forced.preview.snapshotCommit.slice(0, 7)})`);
          } else {
            throw new Error(forced.message);
          }
        }
      : undefined,
  });
  return res;
}

export async function refreshMainPreview(
  projectId: string
): Promise<MainPreviewRefreshResult> {
  const res = await flow().dispatchCommand({
    type: "worktree.preview.refresh",
    projectId,
  });
  if (res.status === "refreshed") {
    notice(`已刷新主工程试玩快照 (${res.preview.snapshotCommit.slice(0, 7)})`);
    return res;
  }

  show({
    type: "mainPreviewDirty",
    projectId,
    action: "refresh",
    title: "主工程在试玩期间有未提交改动",
    message: res.message,
    dirtyFiles: res.dirtyFiles,
    canForce: true,
    acceptLabel: "丢弃改动并刷新试玩",
    runForce: async () => {
      const forced = await flow().dispatchCommand({
        type: "worktree.preview.refresh",
        projectId,
        force: true,
      });
      if (forced.status === "refreshed") {
        notice(`已丢弃主工程试玩改动并刷新快照 (${forced.preview.snapshotCommit.slice(0, 7)})`);
      } else {
        throw new Error(forced.message);
      }
    },
  });
  return res;
}

export async function stopMainPreview(
  projectId: string
): Promise<MainPreviewStopResult> {
  const res = await flow().dispatchCommand({
    type: "worktree.preview.stop",
    projectId,
  });
  if (res.status === "stopped") {
    const target = res.restoredBranch || res.restoredHead.slice(0, 7);
    notice(`已结束试玩并还原主工程至 ${target}`);
    return res;
  }

  const target = previewRestoreTargetLabel(res.preview);
  show({
    type: "mainPreviewDirty",
    projectId,
    action: "stop",
    title: "主工程在试玩期间有未提交改动",
    message: res.message,
    dirtyFiles: res.dirtyFiles,
    canForce: true,
    acceptLabel: `丢弃改动并还原 ${target}`,
    runForce: async () => {
      const forced = await flow().dispatchCommand({
        type: "worktree.preview.stop",
        projectId,
        force: true,
      });
      if (forced.status === "stopped") {
        const restored = forced.restoredBranch || forced.restoredHead.slice(0, 7);
        notice(`已丢弃试玩改动并还原主工程至 ${restored}`);
      } else {
        throw new Error(forced.message);
      }
    },
  });
  return res;
}
