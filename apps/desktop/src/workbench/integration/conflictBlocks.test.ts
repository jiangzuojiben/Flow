import { describe, expect, it } from "vitest";
import { unresolvedMarkers } from "@flow/shared";
import { conflictBlocks, replaceBlock } from "./conflictBlocks";

describe("merge editor", () => {
  it("edits only the requested hunk and preserves BOM, CRLF, shared lines and the other hunk", () => {
    const block = "<<<<<<< HEAD\r\ncurrent\r\n||||||| base\r\nbefore\r\n=======\r\nincoming\r\n>>>>>>> source\r\n";
    const text = "\ufeff" + block + "unchanged\r\n" + block + "last";
    const blocks = conflictBlocks(text, 7);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ line: 1, ours: "current\r\n", theirs: "incoming\r\n", base: "before\r\n" });
    const result = replaceBlock(text, blocks[0], "both");
    expect(result).toBe("\ufeffcurrent\r\nincoming\r\nunchanged\r\n" + block + "last");
    expect(unresolvedMarkers(result)).toBe(true);
    const clean = replaceBlock(result, conflictBlocks(result, 7)[0], "theirs");
    expect(clean).toBe("\ufeffcurrent\r\nincoming\r\nunchanged\r\nincoming\r\nlast");
    expect(unresolvedMarkers(clean)).toBe(false);
  });
  it("handles configured marker widths, empty sides and no final newline", () => {
    const text = "line\n<<<< ours\n====\nnew\n>>>> theirs";
    expect(unresolvedMarkers(text, 4)).toBe(true);
    const [block] = conflictBlocks(text, 4);
    expect(block).toMatchObject({ ours: "", theirs: "new\n", line: 2 });
    expect(replaceBlock(text, block, "ours")).toBe("line\n");
    expect(replaceBlock(text, block, "theirs")).toBe("line\nnew\n");
    expect(conflictBlocks(text, 7)).toEqual([]);
  });
  it("leaves ambiguous markers for manual resolution", () => {
    for (const text of ["<<<<<<< HEAD\nours", "<<<<<<< HEAD\n<<<<<<< HEAD\n=======\n>>>>>>> source", ">>>>>>> incoming"]) {
      expect(conflictBlocks(text, 7)).toEqual([]);
      expect(unresolvedMarkers(text)).toBe(true);
    }
    expect(unresolvedMarkers("if (a < b) return;\n# =======")).toBe(false);
  });
});
