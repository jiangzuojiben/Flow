import { inlineLimits, parsePatch, type InlineComment, type PullRequest, type WorktreeRecord } from "@flow/shared";
import { readHistoryDiff, readTreePatch } from "../git/history.js";

// Reconstruct the same patch the reviewer saw. Never post a line from an
// unrelated file, the other side of a hunk, or a different PR revision.
export async function reviewComments(wt: WorktreeRecord, base: string, pr: PullRequest, comments?: InlineComment[]) {
  if (comments === undefined) return;
  if (!Array.isArray(comments) || comments.length > inlineLimits.count) throw new Error("一次评审最多添加 20 条行内批注。");
  if (!comments.length) return;
  const seen = new Set<string>();
  for (const item of comments) {
    if (!item || typeof item.path !== "string" || !item.path || item.path.length > 4096 || /[\0\r\n]/.test(item.path) ||
        !["before", "after"].includes(item.side) || !Number.isSafeInteger(item.line) || item.line < 1 ||
        typeof item.body !== "string" || !item.body.trim() || item.body.includes("\0") || item.body.length > inlineLimits.body)
      throw new Error("行内批注位置或内容无效。请填写 1 至 4,000 字。");
    const key = JSON.stringify([item.path, item.side, item.line]);
    if (seen.has(key)) throw new Error("同一行的批注重复，请合并意见。");
    seen.add(key);
  }
  const range = await readHistoryDiff(wt, { kind: "branch", baseRef: "refs/heads/" + base,
    expected: { head: pr.head, target: pr.baseHead } });
  for (const path of new Set(comments.map(c => c.path))) {
    const file = range.changedFiles.find(f => f.path === path);
    if (!file || file.binary) throw new Error("批注文件不在当前 PR 的文本差异中，请重新评审。");
    const { patch } = await readTreePatch(wt, range, path);
    const { rows } = parsePatch(patch, false);
    for (const c of comments.filter(item => item.path === path)) {
      const valid = rows.some(row => !("header" in row) && (c.side === "after" ?
        row.right?.kind === "added" && row.right.after === c.line :
        row.left?.kind === "removed" && row.left.before === c.line));
      if (!valid) throw new Error("批注行不在当前 PR 的新增或删除行中，请重新评审。");
    }
  }
  return comments.map(c => ({ path: c.path, side: c.side === "before" ? "LEFT" : "RIGHT", line: c.line, body: c.body.trim() }));
}
