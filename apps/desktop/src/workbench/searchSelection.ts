import type { WorkspaceMatch, WorkspaceSearchOptions } from "@flow/shared";
import type { FileSelection } from "./tabs";

type SearchRequest = {
  match: WorkspaceMatch;
  fields: WorkspaceSearchOptions & { query: string };
  signal: AbortSignal;
  keepFocus?: boolean;
  fail: () => void;
};

// Tab layouts are persisted. Keep queries, previews and live callbacks out of them.
// A restored search marker without its request must never become a plain line jump.
export const searchRequests = new WeakMap<FileSelection, SearchRequest>();

export function searchSelection(request: SearchRequest): FileSelection | undefined {
  const { column, matchLength, fileVersion } = request.match;
  if (!fileVersion || column === undefined || matchLength === undefined) return;
  const selection: FileSelection = { column, length: matchLength, search: true };
  searchRequests.set(selection, request);
  request.signal.addEventListener("abort", () => searchRequests.delete(selection), { once: true });
  return selection;
}
