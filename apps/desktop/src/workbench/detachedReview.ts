import { create } from "zustand";
import { sectionFor } from "./patchRows";
import { flow, notice } from "./actions";

export const reviewKey = (id: string, path: string) => JSON.stringify([id, path]);
export const useDetachedReviews = create<Record<string, boolean>>(() => ({}));

// A session switch unmounts the original tab. Retain just the location, not
// the source or the writable pane, until that tab next becomes visible.
type Location = { head: string; header: string; position: number; parallel?: boolean; limit: number };
const locations = new Map<string, Location>();
export function rememberReview(key: string, location: Location) {
  if (locations.has(key)) return;
  if (locations.size >= 32) locations.delete(locations.keys().next().value!);
  locations.set(key, location);
}
export function takeReviewLocation(key: string) {
  const location = locations.get(key);
  locations.delete(key);
  return location;
}

export async function detachReview(worktreeId: string, path: string) {
  const open = window.flowDesktop?.openReviewWindow;
  const { activeDiff: diff, selectedWorktreeId } = flow();
  const key = reviewKey(worktreeId, path);
  if (useDetachedReviews.getState()[key]) return;
  if (!open || selectedWorktreeId !== worktreeId || diff?.worktreeId !== worktreeId || diff.error ||
      !diff.changedFiles.some(file => file.path === path)) return notice("当前文件差异不可用，请刷新后重试。");
  const patch = sectionFor(diff.unifiedDiff, path);
  if (!patch) return notice("没有可独立显示的文件差异。");
  useDetachedReviews.setState({ [key]: true });
  try {
    await open({ worktreeId, branch: diff.branch, path, head: diff.headCommit, capturedAt: diff.capturedAt,
      patch, dark: document.documentElement.dataset.theme === "dark", truncated: !!diff.truncated });
  } finally {
    useDetachedReviews.setState(state => {
      const next = { ...state };
      delete next[key];
      return next;
    }, true);
  }
}
