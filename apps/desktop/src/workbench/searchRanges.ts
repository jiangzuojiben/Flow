import type { AppStateSnapshot } from "@flow/shared";
import { worktreeName } from "./tabs";

// Both entry points use the same names (including the path for duplicate
// project names) and wt: values. Unknown IDs must remain expired.
export function searchRanges(snapshot: Pick<AppStateSnapshot, "projects" | "worktrees">) {
  const names = new Map<string, number>();
  for (const p of snapshot.projects) names.set(p.name, (names.get(p.name) ?? 0) + 1);
  const projects = new Map(snapshot.projects.map(p => [p.id, names.get(p.name) === 1 ? p.name : p.name + " · " + p.repoPath]));
  const trees = new Map(snapshot.worktrees.filter(w => projects.has(w.projectId))
    .map(w => [w.id, projects.get(w.projectId) + " / " + worktreeName(w)]));
  return { projects, trees };
}
