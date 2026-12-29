import { describe, expect, test } from "vitest";
import { fileLocation, matchingFiles, matchingTargets, recentFilePaths, workspaceFileQuery } from "./fileSearch";
import { emptyLayout, type Tab } from "./tabs";

describe("quick open", () => {
  const root = "D:\\Code Lab\\Flow";
  const paths = ["a.ts", "src/a.ts", "src/入口.ts", "src/入口.ts#2", "src/draft(1,2)", "src/work#1.ts"];
  const parse = (input: string) => workspaceFileQuery(input, root, paths);
  test("normalizes supported locations without treating a drive letter as a line", () => {
    for (const query of ["./src/入口.ts:4:9", "src\\入口.ts:4:9:", "src/入口.ts#L4C9",
      "src/入口.ts (4, 9)", "d:/code lab/FLOW/src/入口.ts:4:9", "src/入口.ts#L4C9-L8C1", "src/入口.ts:4:9-8"]) {
      const result = parse(query)!;
      expect(result).toMatchObject({ path: "src/入口.ts", line: 4, column: 9 });
      expect(matchingTargets(paths, result, 1)).toEqual(["src/入口.ts"]);
      expect(fileLocation(result.path, result.line, result.column)).toBe("src/入口.ts:4:9");
    }
    expect(parse("a.ts#0")).toMatchObject({ path: "a.ts", line: 1 });
    expect(parse("a.ts:4–8")).toMatchObject({ path: "a.ts", line: 4 });
    expect(parse("src/入口.ts#L3")).toMatchObject({ path: "src/入口.ts", line: 3 });
    expect(parse("src/work#1.ts:7")?.path).toBe("src/work#1.ts");
    for (const path of ["src/入口.ts#2", "src/draft(1,2)"]) {
      expect(parse(path)?.path).toBe(path);
      expect(parse(path)?.line).toBeUndefined();
    }
  });

  test("absolute paths require an exact match inside the active checkout", () => {
    for (const query of ["D:/Code Lab/Flow2/a.ts:4", "D:/elsewhere/a.ts", "//server/share/a.ts", "D:/Code Lab/Flow/../a.ts",
      "../src/a.ts", "C:12", ".git/config", "d:/Code Lab/Flow/.git/index", "https://foo/a.ts", "src/a.ts:3:4:5"]) {
      expect(parse(query), query).toBeUndefined();
    }
    expect(matchingTargets(paths, parse(root + "/SRC/A.ts:3")!, 1)).toEqual(["src/a.ts"]);
    expect(matchingTargets(paths, parse(root + "/src/a")!, 1)).toEqual([]);
    const linux = workspaceFileQuery("/work/SRC/a.ts", "/work", paths)!;
    expect(matchingTargets(paths, linux, 1)).toEqual([]);
  });

  test("uses the focused pane, other panes and closed files without reviving stale paths", () => {
    const file = (path: string): Tab => ({ id: "file:" + path, kind: "file", path });
    const recent = recentFilePaths({ ...emptyLayout(), focused: 1, groups: [
      { tabs: [file("a.ts")], active: "file:a.ts" },
      { tabs: [file("src/a.ts"), file("deleted.ts")], active: "file:deleted.ts" },
    ], closed: [file("src/work#1.ts"), file("a.ts")] });
    expect(matchingFiles(paths, "", 3, recent)).toEqual(["src/a.ts", "a.ts", "src/work#1.ts"]);
    expect(matchingFiles(paths, "a.ts", 1, recent)).toEqual(["a.ts"]);
    expect(matchingFiles(["lib/a.ts", "src/a.ts"], "a.ts", 1, recent)).toEqual(["src/a.ts"]);
  });
});
