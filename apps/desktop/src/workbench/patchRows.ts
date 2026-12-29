import type { PatchLine, PatchRow } from "@flow/shared";
export { parsePatch, type PatchLine, type PatchRow } from "@flow/shared";
export type Side = "before" | "after";

// The runtime explicitly uses --no-renames and a/ and b/ prefixes. Avoid
// matching a filename by suffix, which is ambiguous when paths contain spaces.
export function sectionFor(diff: string, path: string) {
  if (!path || /[\r\n]/.test(path)) return "";
  const head = "diff --git a/" + path + " b/" + path;
  const at = diff.startsWith(head + "\n") ? 0 : diff.indexOf("\n" + head + "\n") + 1;
  if (!at && !diff.startsWith(head + "\n")) return "";
  const end = diff.indexOf("\ndiff --git ", at + head.length);
  return diff.slice(at, end < 0 ? undefined : end);
}

export function patchExcerpt(rows: PatchRow[], side: Side, start: number, end: number) {
  const from = Math.min(start, end);
  const to = Math.max(start, end);
  const lines: PatchLine[] = [];
  for (const row of rows) {
    if ("header" in row) continue;
    const line = side === "before" ? row.left : row.right;
    if (line && line[side] !== undefined && line[side] >= from && line[side] <= to) lines.push(line);
  }
  if (!lines.length || lines.length !== to - from + 1 || lines[0].hunk !== lines.at(-1)!.hunk) return;
  return { side, from, to, excerpt: lines.map(line => line.text).join("\n") };
}
