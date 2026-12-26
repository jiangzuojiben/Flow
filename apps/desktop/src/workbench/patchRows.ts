export type Side = "before" | "after";
export type PatchLine = {
  before?: number;
  after?: number;
  text: string;
  kind: "added" | "removed" | "context";
  hunk: number;
};
export type PatchRow = { header: string } | { left?: PatchLine; right?: PatchLine };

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

// Honor both coordinates even on a purely added/deleted hunk. A line such as
// "+++ config" inside a hunk is source text, not a filename.
export function parsePatch(source: string, parallel: boolean, limit = 3000) {
  const rows: PatchRow[] = [];
  let before = 0, after = 0, hunk = 0;
  let deletes: PatchLine[] = [], adds: PatchLine[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(deletes.length, adds.length); i++) rows.push({ left: deletes[i], right: adds[i] });
    deletes = [];
    adds = [];
  };
  const lines = source.split("\n", limit + 1);
  for (const raw of lines.slice(0, limit)) {
    const text = raw.replace(/\r$/, "");
    const range = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (range) {
      flush();
      before = Number(range[1]);
      after = Number(range[2]);
      hunk++;
      rows.push({ header: text });
      continue;
    }
    if (!hunk || !text || text.startsWith("\\")) continue;
    if (text[0] === "-") {
      const line: PatchLine = { kind: "removed", text: text.slice(1), before: before++, hunk };
      if (parallel) deletes.push(line);
      else rows.push({ left: line });
    } else if (text[0] === "+") {
      const line: PatchLine = { kind: "added", text: text.slice(1), after: after++, hunk };
      if (parallel) adds.push(line);
      else rows.push({ right: line });
    } else if (text[0] === " ") {
      flush();
      const line: PatchLine = { kind: "context", text: text.slice(1), before: before++, after: after++, hunk };
      rows.push({ left: line, right: line });
    }
  }
  flush();
  return { rows, truncated: lines.length > limit };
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
