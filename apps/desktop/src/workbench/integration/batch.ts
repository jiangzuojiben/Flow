import type { MergePreview } from "@flow/shared";

interface Check {
  kind: "blocked" | "conflict" | "ready" | "included";
  label: string;
  detail: string;
}

export function summarizeCheck(preview: MergePreview, head: string, base: string): Check {
  const { sourceHead, targetHead, relation, conflicts, blockers, overlaps } = preview;
  if (sourceHead !== head || targetHead !== base) return { kind: "blocked", label: "请刷新", detail: "提交已变化，请重新核对。" };
  if (conflicts.length) return { kind: "conflict", label: conflicts.length + " 个冲突", detail: conflicts.join("\n") };
  if (blockers.length) return { kind: "blocked", label: "需处理", detail: blockers.join("\n") };
  if (relation === "included") return { kind: "included", label: "已合入", detail: "目标已包含所有提交" };
  return { kind: "ready", label: relation === "fast-forward" ? "可快进" : "可自动合并",
    detail: overlaps.length ? "共同修改但可自动合并\n" + overlaps.join("\n") : "未检测到冲突" };
}

export type BatchChecks = Map<string, Check>;

// Each comparison starts multiple local Git processes. Limit the number in
// flight across the batch, and stop scheduling on close or target change.
export async function checkBatch(rows: { branch: string; head: string }[], target: string,
  inspect: (branch: string) => Promise<MergePreview>, report: (branch: string, result: Check) => void, signal: AbortSignal) {
  let next = 0;
  async function worker() {
    while (!signal.aborted && next < rows.length) {
      const { branch, head } = rows[next++];
      let result: Check;
      try { result = summarizeCheck(await inspect(branch), head, target); }
      catch (e) { result = { kind: "blocked", label: "预检受阻", detail: e instanceof Error ? e.message : "无法读取此分支。" }; }
      if (!signal.aborted) report(branch, result);
    }
  }
  await Promise.all([worker(), worker()]);
}
