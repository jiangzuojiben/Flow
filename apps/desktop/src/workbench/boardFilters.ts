import { requestFilters } from "./sessionRequests";

export const boardFilters = [
  ["all", "全部"], ["running", "会话运行中"], ["pending", "待回应"], ...requestFilters, ["exception", "异常"],
  ["unread", "未读"], ["pinned", "置顶"], ["followUp", "稍后跟进"],
] as const;
export type BoardFilter = typeof boardFilters[number][0];
export type BoardSelection = { project: string; filter: BoardFilter };
export const allWorkspaces: BoardSelection = { project: "", filter: "all" };

// Presence means opt-in. Always reconstruct the two fields, even for an
// otherwise valid object, so search text cannot be carried across opens.
export function readBoardSelection(value: unknown): BoardSelection | undefined {
  if (!value || typeof value !== "object" || !("project" in value) || !("filter" in value)) return;
  const filter = boardFilters.find(([id]) => id === value.filter)?.[0];
  if (!filter || typeof value.project !== "string" || value.project.length > 256) return;
  return { project: value.project, filter };
}

export function liveBoardSelection(selection: BoardSelection, projects: { id: string }[]) {
  return selection.project && !projects.some(p => p.id === selection.project) ? allWorkspaces : selection;
}
