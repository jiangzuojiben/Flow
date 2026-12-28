import { describe, expect, it } from "vitest";
import type { MergePreview } from "@flow/shared";
import { checkBatch, summarizeCheck, type BatchChecks } from "./batch";

const preview = {
  targetHead: "main", sourceHead: "one", relation: "diverged", overlaps: ["queue.ts"], conflicts: [], blockers: [],
} as unknown as MergePreview;
const rows = ["one", "two", "three", "four"].map(branch => ({ branch, head: branch }));

describe("batch preflight", () => {
  it("only labels comparable snapshots and separates overlaps from real conflicts", () => {
    expect(summarizeCheck(preview, "one", "main")).toMatchObject({ kind: "ready", detail: expect.stringContaining("queue.ts") });
    expect(summarizeCheck(preview, "edited", "main")).toMatchObject({ kind: "blocked" });
    expect(summarizeCheck(preview, "one", "moved")).toMatchObject({ kind: "blocked" });
    expect(summarizeCheck({ ...preview, conflicts: ["a"] }, "one", "main")).toMatchObject({ kind: "conflict" });
  });

  it("isolates errors, bounds concurrent comparisons and stops queued reads after cancellation", async () => {
    const controller = new AbortController();
    const results: BatchChecks = new Map();
    let running = 0, peak = 0;
    await checkBatch(rows, "main", async branch => {
      peak = Math.max(peak, ++running);
      await Promise.resolve();
      running--;
      if (branch === "one") throw new Error("不可用");
      return { ...preview, sourceHead: branch };
    }, (name, value) => results.set(name, value), controller.signal);
    expect(peak).toBe(2);
    expect(results.size).toBe(4);
    expect(results.get("one")?.kind).toBe("blocked");
    expect(results.get("four")?.kind).toBe("ready");
    const calls: string[] = [];
    await checkBatch(rows, "main", async branch => {
      calls.push(branch);
      await Promise.resolve();
      controller.abort();
      return preview;
    }, () => { throw new Error("stale comparison published"); }, controller.signal);
    expect(calls).toEqual(["one", "two"]);
  });
});
