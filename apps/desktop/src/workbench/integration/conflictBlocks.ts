// Offsets point into the original text. Replacing a hunk must preserve the
// clean changes that Git already merged, as well as the file's line endings.
export interface ConflictBlock {
  start: number;
  end: number;
  line: number;
  ours: string;
  theirs: string;
  base?: string;
}
export type PickSide = "ours" | "theirs" | "both";

export function conflictBlocks(text: string, size: number) {
  if (!Number.isInteger(size) || size < 1 || size > 1000) return [];
  const marks = ["<", "|", "=", ">"].map(s => s.repeat(size));
  const result: ConflictBlock[] = [];
  let start = -1, line = 0, oursAt = -1, oursEnd = -1, baseAt = -1, baseEnd = -1, theirsAt = -1;
  const lines = text.split("\n");
  let offset = 0;
  for (const [i, raw] of lines.entries()) {
    const prefix = !i && raw.startsWith("\ufeff") ? 1 : 0;
    const value = raw.slice(prefix).replace(/\r$/, "");
    const pos = offset + prefix;
    offset += raw.length + 1;
    const mark = marks.findIndex(m => value === m || value.startsWith(m + " ") || value.startsWith(m + "\t"));
    if (mark < 0) continue;
    // Nested / malformed markers require a manual edit. Do not guess.
    if (mark === 0 && start < 0) {
      start = pos;
      line = i + 1;
      oursAt = offset;
    } else if (mark === 1 && start >= 0 && baseAt < 0 && theirsAt < 0) {
      oursEnd = pos;
      baseAt = offset;
    } else if (mark === 2 && start >= 0 && theirsAt < 0 && value === marks[2]) {
      if (baseAt === -1) oursEnd = pos;
      else baseEnd = pos;
      theirsAt = offset;
    } else if (mark === 3 && theirsAt >= 0) {
      result.push({ start, line, end: Math.min(text.length, offset),
        ours: text.slice(oursAt, oursEnd), theirs: text.slice(theirsAt, pos),
        base: baseAt >= 0 ? text.slice(baseAt, baseEnd) : undefined });
      start = baseAt = theirsAt = -1;
    } else if (start >= 0 || mark !== 2) return [];
  }
  return start < 0 ? result : [];
}

export function replaceBlock(text: string, block: ConflictBlock, pick: PickSide) {
  const selected = pick === "both" ? block.ours + block.theirs : block[pick];
  return text.slice(0, block.start) + selected + text.slice(block.end);
}
