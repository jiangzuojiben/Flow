import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorktreeRecord } from "@flow/shared";
import { WorkspaceIndexes } from "./workspaceIndex.js";
import { LIST_LIMIT, listFiles, readOrSaveFile } from "./workspaceFiles.js";

let fixture: string;
let wt: WorktreeRecord;
let index: WorkspaceIndexes;
const changed = vi.fn();
beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), "flow-index-"));
  wt = { path: join(fixture, "root"), baseCommit: "NONE", id: "w" } as WorktreeRecord;
  mkdirSync(wt.path);
  changed.mockClear();
  index = new WorkspaceIndexes(changed);
});
afterEach(() => {
  index.close();
  rmSync(fixture, { recursive: true, force: true, maxRetries: 5 });
}, 120_000);

const find = (query: string, mention = false, signal?: AbortSignal) =>
  index.find(wt, { type: "files.find", worktreeId: wt.id, query, mention }, signal);

it("never probes an excluded directory, escaping path or redirected exact match", async () => {
  for (const dir of ["dist", ".git", "node_modules"]) {
    mkdirSync(join(wt.path, dir));
    writeFileSync(join(wt.path, dir, "secret.txt"), "ignored");
    expect((await find(dir + "/secret.txt")).paths).toEqual([]);
  }
  writeFileSync(join(fixture, "secret.txt"), "outside");
  expect((await find("../secret.txt")).paths).toEqual([]);
  mkdirSync(join(wt.path, "src"));
  writeFileSync(join(wt.path, "src", "secret.txt"), "inside");
  await index.list(wt, true);
  renameSync(join(wt.path, "src"), join(fixture, "old"));
  symlinkSync(fixture, join(wt.path, "src"), "junction");
  expect((await find("src/secret.txt")).paths).toEqual([]);
  await expect(find("queue", true, AbortSignal.abort())).rejects.toThrow();
});

it("omits old tracked names in both full indexes and short Git listings", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: wt.path, windowsHide: true, stdio: "ignore" });
  git("init", "-q");
  wt.baseCommit = "HEAD";
  for (const file of ["keep.ts", "deleted.ts", "before.ts"]) writeFileSync(join(wt.path, file), "tracked\n");
  git("add", "--", "keep.ts", "deleted.ts", "before.ts");
  renameSync(join(wt.path, "before.ts"), join(wt.path, "after.ts"));
  rmSync(join(wt.path, "deleted.ts"));
  const expected = ["after.ts", "keep.ts"];
  expect((await index.list(wt)).paths).toEqual(expected);
  expect((await listFiles(wt)).paths).toEqual(expected);
  expect((await listFiles(wt, true)).paths).toEqual(expected);
  expect((await find("before.ts")).paths).toEqual([]);
});

it("applies Git ignore rules to both exact and fuzzy requests", async () => {
  execFileSync("git", ["init", "-q"], { cwd: wt.path, windowsHide: true, stdio: "ignore" });
  wt.baseCommit = "HEAD";
  mkdirSync(join(wt.path, "hidden"));
  writeFileSync(join(wt.path, ".gitignore"), "hidden/\n*.log\n");
  writeFileSync(join(wt.path, "hidden", "private.ts"), "");
  writeFileSync(join(wt.path, "private.log"), "");
  writeFileSync(join(wt.path, "public.ts"), "");
  const listed = await index.list(wt);
  expect(listed.paths).toEqual([".gitignore", "public.ts"]);
  expect(listed.directories).toEqual([]);
  expect((await find("private")).paths).toEqual([]);
  expect((await find("hidden/private.ts", true)).paths).toEqual([]);
});

it("coalesces external changes and rechecks renames and deletions", async () => {
  const src = join(wt.path, "src");
  mkdirSync(src);
  await index.list(wt);
  for (let i = 0; i < 50; i++) writeFileSync(join(src, i + ".ts"), "");
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1), { timeout: 3000 });
  expect((await index.list(wt)).paths).toHaveLength(50);
  renameSync(join(src, "1.ts"), join(src, "new.ts"));
  rmSync(join(src, "2.ts"));
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2), { timeout: 3000 });
  const { paths } = await index.list(wt);
  expect(paths).toContain("src/new.ts");
  expect(paths).not.toContain("src/1.ts");
  expect(paths).not.toContain("src/2.ts");
});

// Opt in to creating 50k real files on disk for performance/regression checks.
it.runIf(process.env.FLOW_LARGE_INDEX_TEST === "1")("finds the last of 50,000 without returning the full list", async () => {
  for (let i = 0; i < 49_999; i++) writeFileSync(join(wt.path, i + ".ts"), "");
  const target = "zz/最后一个 queue.ts";
  mkdirSync(join(wt.path, "zz"));
  writeFileSync(join(wt.path, target), "last");
  const listing = await index.list(wt);
  expect(listing.paths).toHaveLength(LIST_LIMIT);
  expect(listing.truncated).toBe(true);
  expect(listing.paths).not.toContain(target);
  for (const mention of [false, true]) {
    expect((await find(target + ":4:9", mention)).paths).toEqual([target]);
    expect((await find("queue", mention)).paths[0]).toBe(target);
  }
  expect((await readOrSaveFile(wt.path, target)).text).toBe("last");
  rmSync(join(wt.path, target));
  expect((await find(target)).paths).toEqual([]);
}, 180_000);
