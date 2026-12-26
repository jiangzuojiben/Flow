import { describe, expect, it } from "vitest";
import { parsePatch, patchExcerpt, sectionFor } from "./patchRows";

const path = "文档/调整 b/a.ts";
const patch = [
  "diff --git a/" + path + " b/" + path, "--- a/" + path, "+++ b/" + path,
  "@@ -18,4 +24,5 @@ const name = 'Flow'", " context", "-old", "--- before",
  "\\ No newline at end of file", "+new", "+++ after", "+", " end  ",
  "@@ -100 +107 @@ other", "-previous", "+next",
].join("\n");

describe("Git diff annotations", () => {
  it("only opens the requested file, including paths with spaces and Unicode", () => {
    const combined = patch + "\ndiff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b";
    expect(sectionFor(combined, "a.ts")).not.toContain("context");
    expect(sectionFor(combined, path)).toBe(patch);
    expect(sectionFor(combined, "missing.ts")).toBe("");
  });

  for (const parallel of [false, true]) {
    it("tracks deleted, inserted and context lines in " + (parallel ? "parallel" : "unified") + " view", () => {
      const { rows } = parsePatch(patch, parallel);
      expect(rows.length).toBe(parallel ? 8 : 11);
      expect(patchExcerpt(rows, "before", 20, 19)).toEqual({ side: "before", from: 19, to: 20, excerpt: "old\n-- before" });
      expect(patchExcerpt(rows, "after", 25, 28)?.excerpt).toBe("new\n++ after\n\nend  ");
      expect(patchExcerpt(rows, "after", 107, 107)?.excerpt).toBe("next");
      expect(patchExcerpt(rows, "before", 100, 100)?.excerpt).toBe("previous");
      expect(patchExcerpt(rows, "before", 20, 100)).toBeUndefined();
      expect(patchExcerpt(rows, "after", 1, 1)).toBeUndefined();
    });
  }

  it("handles untracked and removed files, binary files and truncated previews", () => {
    const created = "@@ -0,0 +1,3 @@\n+one\n+two\n+three";
    expect(patchExcerpt(parsePatch(created, true).rows, "after", 2, 3)?.excerpt).toBe("two\nthree");
    expect(patchExcerpt(parsePatch("@@ -1 +0,0 @@\n-old", true).rows, "before", 1, 1)?.excerpt).toBe("old");
    expect(parsePatch("Binary files a/a and b/a differ", true).rows).toHaveLength(0);
    const part = parsePatch(created, false, 2);
    expect(part.truncated).toBe(true);
    expect(patchExcerpt(part.rows, "after", 1, 3)).toBeUndefined();
  });
});
