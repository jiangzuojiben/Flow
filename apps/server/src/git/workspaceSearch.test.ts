import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { WorkspaceSearchOptions, WorktreeRecord } from "@flow/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readOrSaveFile, searchFiles } from "./workspaceFiles.js";
import { WorkspaceIndexes } from "./workspaceIndex.js";

let root: string;
let wt: WorktreeRecord;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flow-search-"));
  wt = {
    id: "search", projectId: "test", name: "search", path: join(root, "workspace"),
    branch: "main", baseRef: "main", baseCommit: "NONE", status: "ready", isMainCheckout: true,
    createdAt: "", updatedAt: "",
  };
  mkdirSync(wt.path);
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));

function file(path: string, text: string | Buffer) {
  const full = join(wt.path, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
}
const search = (query: string, options: WorkspaceSearchOptions = {}) =>
  searchFiles(wt, query, { includePositions: true, ...options });

describe("workspace content search", () => {
  it("preserves literal, case-insensitive line previews for existing clients", async () => {
    file("test.md", "  a.b A.B  \r\naxb");
    expect(await searchFiles(wt, " A.B ")).toEqual({
      matches: [{ path: "test.md", line: 1, preview: "a.b A.B" }], truncated: false,
    });
    expect(await search("  ")).toEqual({ matches: [], truncated: false });
    expect((await search("a.b", { caseSensitive: true })).matches).toEqual([{
      path: "test.md", fileVersion: (await readOrSaveFile(wt.path, "test.md")).version,
      line: 1, column: 3, matchLength: 3, preview: "  a.b A.B  ", previewOffset: 2,
    }]);
  });

  it("binds positional hits to the exact file revision, even for unchanged lines", async () => {
    file("test.md", "first\r\nFOCUSPOINT FOCUSPOINT");
    const { version } = await readOrSaveFile(wt.path, "test.md");
    const { matches } = await search("(?=FOCUSPOINT)", { useRegex: true });
    expect(matches.map(m => m.fileVersion)).toEqual([version, version]);
    file("test.md", "first\nFOCUSPOINT FOCUSPOINT");
    const fresh = await search("FOCUSPOINT");
    expect(fresh.matches[0].fileVersion).not.toBe(version);
    expect(fresh.matches[0].fileVersion).toBe((await readOrSaveFile(wt.path, "test.md")).version);
  });

  it("combines Unicode word boundaries, case and regex alternatives", async () => {
    file("词.txt", "cat CAT scatter cat_ cat9 猫cat\r\n猫 猫咪\r\nDOG dog hotdog dog2");
    const { matches } = await search("cat|DOG|猫", { wholeWord: true, useRegex: true, caseSensitive: true });
    expect(matches.map(m => [m.line, m.column, m.matchLength])).toEqual([[1, 1, 3], [2, 1, 1], [3, 1, 3]]);
    expect((await search("cat", { wholeWord: true })).matches.map(m => m.column)).toEqual([1, 5]);
  });

  it("locates repeated matches, including UTF-16 positions after CRLF and a clipped preview", async () => {
    const line = " ".repeat(90) + "🍀命中 命中";
    file("note.md", "before\r\n" + line + "\r\nafter");
    const { matches } = await search("命中");
    expect(matches.map(m => [m.line, m.column])).toEqual([[2, 93], [2, 96]]);
    for (const match of matches) {
      const offset = match.previewOffset!;
      expect(match.preview.slice(offset, offset + match.matchLength!)).toBe("命中");
      expect(match.preview.length).toBeLessThan(90);
    }
    expect((await search("命中$", { useRegex: true })).matches.map(m => m.column)).toEqual([96]);
  });

  it("does not cut a surrogate pair at either end of a preview", async () => {
    file("emoji.txt", "🍀" + "x".repeat(11) + "hit" + "y".repeat(116) + "🍀");
    const { matches: [hit] } = await search("hit");
    expect(hit.preview).toBe("🍀" + "x".repeat(11) + "hit" + "y".repeat(116));
    expect(hit.previewOffset).toBe(13);
  });

  it("filters relative paths before searching, with excludes taking precedence", async () => {
    for (const path of ["readme.md", "src/a.ts", "src/lib/b.ts", "src/lib/b.test.ts", "src/build/raw.js",
      "docs/doc.md", "docs/other.ts", "子目录/记录.txt"]) file(path, "hit");
    const paths = async (includePattern: string, excludePattern = "") =>
      (await search("hit", { includePattern, excludePattern })).matches.map(m => m.path);
    expect(await paths("src\\**， *.md", "*.test.ts, src/build/**, docs/")).toEqual([
      "readme.md", "src/a.ts", "src/lib/b.ts",
    ]);
    expect(await paths("*.ts", "src/**")).toEqual(["docs/other.ts"]);
    expect(await paths("src/**/*.ts", "**/lib/")).toEqual(["src/a.ts"]);
    expect(await paths("子目录", "docs")).toEqual(["子目录/记录.txt"]);
    expect(await paths("*.ts", "*.ts")).toEqual([]);
  });

  it("cannot use a path filter to read ignored, linked, binary or oversized files", async () => {
    execFileSync("git", ["init", "-b", "main"], { cwd: wt.path, windowsHide: true, stdio: "pipe" });
    wt.baseCommit = "UNBORN";
    file(".gitignore", "ignored.md\n");
    file("ignored.md", "hit");
    file("normal.md", "hit");
    file("large.md", "hit" + "x".repeat(1_048_576));
    file("binary.md", Buffer.from("hit\0"));
    writeFileSync(join(root, "outside.md"), "hit");
    linkSync(join(root, "outside.md"), join(wt.path, "linked.md"));
    expect((await search("hit", { includePattern: "*.md" })).matches.map(m => m.path)).toEqual(["normal.md"]);
    await expect(search("hit", { includePattern: "../outside.md" })).rejects.toThrow(/相对路径/);
    await expect(search("hit", { excludePattern: join(root, "outside.md") })).rejects.toThrow(/相对路径/);
  });

  it("matches directory and filename wildcards without treating paths as regular expressions", async () => {
    file(".hidden/src/[id]/🍀.ts", "hit");
    file("a".repeat(80) + ".ts", "hit");
    const paths = async (includePattern: string) => (await search("hit", { includePattern })).matches.map(m => m.path);
    expect(await paths("**/src/[id]/?.ts")).toEqual([".hidden/src/[id]/🍀.ts"]);
    expect(await paths("./*.ts")).toEqual(["a".repeat(80) + ".ts"]);
    expect(await paths("*a".repeat(12) + "z")).toEqual([]);
  });

  it("rejects invalid expressions and flags, and advances zero-width matches safely", async () => {
    file("a.txt", "🍀xx");
    await expect(search("[", { useRegex: true })).rejects.toThrow(/正则表达式无效/);
    await expect(search("x)|(?:y", { useRegex: true, wholeWord: true })).rejects.toThrow(/正则表达式无效/);
    await expect(search("x", { caseSensitive: "false" as unknown as boolean })).rejects.toThrow(/选项无效/);
    expect((await search("(?=x)", { useRegex: true })).matches.map(m => [m.column, m.matchLength]))
      .toEqual([[3, 0], [4, 0]]);
  });

  it("reports truncation only after the result cap and honors cancellation", async () => {
    file("cap.txt", "x".repeat(200));
    expect((await search("x")).truncated).toBe(false);
    file("next.txt", "x");
    const result = await search("x");
    expect(result.truncated).toBe(true);
    expect(result.matches).toHaveLength(200);
    await expect(searchFiles(wt, "x", {}, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  });

  it("limits pathological regex work without blocking the next search", async () => {
    file("slow.txt", "a".repeat(100) + "!");
    const slow = expect(search("^(a+)+$", { useRegex: true })).rejects.toThrow(/匹配超时/);
    expect((await search("!")).matches[0].column).toBe(101);
    await slow;
  });

  it("resumes inside a line and returns all 325 distinct positions without replay", async () => {
    for (let i = 0; i < 5; i++) file("src/" + i, "🍀" + "x ".repeat(65));
    const first = await search("x");
    expect(first).toMatchObject({ reason: "limit", truncated: true, nextCursor: expect.any(String) });
    expect(first.matches).toHaveLength(200);
    const second = await search("x", { cursor: first.nextCursor });
    expect(second.truncated).toBe(false);
    expect(second.matches).toHaveLength(125);
    const hits = first.matches.concat(second.matches);
    expect(hits.map(m => [m.path, m.line, m.column])).toEqual(Array.from({ length: 325 },
      (_, i) => ["src/" + Math.floor(i / 65), 1, 3 + 2 * (i % 65)]));
    await expect(search("y", { cursor: first.nextCursor })).rejects.toThrow(/刷新/);
    await expect(search("x", { cursor: "invalid" })).rejects.toThrow(/刷新/);
    await expect(searchFiles(wt, "x", { includePositions: true, cursor: first.nextCursor }, AbortSignal.abort()))
      .rejects.toMatchObject({ name: "AbortError" });
    file("src/3", "new");
    await expect(search("x", { cursor: first.nextCursor })).rejects.toThrow(/刷新/);
  });

  it("resumes zero-width lookbehind on the original Unicode line", async () => {
    file("a", "a\r\n" + "🍀".repeat(202));
    const query = "(?<=🍀)";
    const first = await search(query, { useRegex: true });
    const second = await search(query, { useRegex: true, cursor: first.nextCursor });
    expect(second.matches.map(m => [m.line, m.column, m.matchLength])).toEqual([[2, 403, 0], [2, 405, 0]]);
  });

  it("refreshes indexed paths and re-reads changed contents without a new listing", async () => {
    const index = new WorkspaceIndexes(() => {});
    const read = (refresh = false) => searchFiles(wt, "hit", { includePositions: true }, undefined,
      () => index.indexedPaths(wt, undefined, refresh));
    try {
      file("src/a", "hit");
      file("dist/ignored", "hit");
      file("src/binary", "hit\0");
      file("src/large", "hit" + "x".repeat(1_048_576));
      writeFileSync(join(root, "outside"), "hit");
      linkSync(join(root, "outside"), join(wt.path, "src/linked"));
      expect((await read()).matches.map(m => m.path)).toEqual(["src/a"]);
      file("src/a", "gone");
      expect((await read()).matches).toHaveLength(0);
      file("src/b", "hit");
      expect((await read(true)).matches.map(m => m.path)).toEqual(["src/b"]);
    } finally { index.close(); }
  });

  it("applies literal directory scope before the index limit and distinguishes timeout from listing", async () => {
    const directory = "src, tests";
    file(directory + "/a", "x".repeat(201));
    file("tests/a", "x");
    file("other/" + directory + "/a", "x");
    const options = { includePositions: true, includeDirectory: directory, includePattern: directory + "/**" };
    const all = async () => [directory + "/a", "tests/a", "other/" + directory + "/a",
      ...Array.from({ length: 20000 }, (_, i) => "z" + i)];
    const page = await searchFiles(wt, "x", options, undefined, all);
    expect(page.listingTruncated).toBeUndefined();
    const rest = await searchFiles(wt, "x", { ...options, cursor: page.nextCursor }, undefined, all);
    expect(rest.matches.map(m => m.path)).toEqual([directory + "/a"]);
    expect(await searchFiles(wt, "x", { includePositions: true }, undefined, all))
      .toMatchObject({ listingTruncated: true, reason: "limit" });
    const clock = vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(6001);
    try {
      expect(await searchFiles(wt, "x", options, undefined, all)).toMatchObject({ reason: "timeout", truncated: true });
    } finally { clock.mockRestore(); }
  });
});
