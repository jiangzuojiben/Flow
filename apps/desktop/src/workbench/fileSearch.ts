import { recentTabs, type Layout } from "./tabs";
export { fileQuery, matchingFiles, matchingTargets, workspaceFileQuery } from "@flow/shared";

export function fileLocation(path: string, line?: number, column?: number) {
  return path + (line ? ":" + line + (column ? ":" + column : "") : "");
}

export function recentFilePaths(layout?: Layout) {
  if (!layout) return [];
  const groups = layout.groups.slice();
  const [focused] = groups.splice(layout.focused, 1);
  if (focused) groups.unshift(focused);
  return [...groups.flatMap(recentTabs), ...layout.closed].flatMap(tab => tab.kind === "file" ? [tab.path] : []);
}
