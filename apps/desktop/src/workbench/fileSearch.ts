import { recentTabs, type Layout } from "./tabs";
export { fileQuery, matchingFiles, matchingTargets, workspaceFileQuery } from "@flow/shared";

// Reserve only a leading # plus an identifier. Paths, extensions and #L4
// suffixes still use workspaceFileQuery, including literal filenames.
export function symbolQuery(input: string) {
  return /^#([$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*)$/u.exec(input.trim())?.[1];
}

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
