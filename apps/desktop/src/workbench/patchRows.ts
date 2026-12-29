import type { PatchLine, PatchRow } from "@flow/shared";
export { parsePatch, sectionFor, type PatchLine, type PatchRow } from "@flow/shared";
export type Side = "before" | "after";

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
