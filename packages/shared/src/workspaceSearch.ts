import type { WorkspaceSearchOptions } from "./rpc.js";

// Disk scans and verification of a changed editor line must use identical matching rules.
export function workspaceSearchPattern(query: string, options: WorkspaceSearchOptions) {
  if (typeof query !== "string" || query.length > 4096) throw new Error("搜索内容无效或过长。");
  for (const flag of [options.caseSensitive, options.wholeWord, options.useRegex, options.includePositions]) {
    if (flag !== undefined && typeof flag !== "boolean") throw new Error("搜索选项无效。");
  }
  const text = options.useRegex || options.includePositions ? query : query.trim();
  const source = options.useRegex ? text : text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    const flags = options.caseSensitive ? "gu" : "giu";
    const pattern = new RegExp(source, flags);
    if (!options.wholeWord) return pattern;
    // Validate the original expression before wrapping all alternatives in Unicode word boundaries.
    const word = "[\\p{L}\\p{M}\\p{N}_]";
    return new RegExp("(?<!" + word + ")(?:" + source + ")(?!" + word + ")", flags);
  } catch {
    throw new Error("正则表达式无效，请检查括号、转义符或量词。");
  }
}
