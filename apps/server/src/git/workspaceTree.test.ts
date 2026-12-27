import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { createFile, listFiles, readOrSaveFile } from "./workspaceFiles.js";
import { createDirectory, renameEntry } from "./workspaceTree.js";

let fixture: string, root: string, outside: string;
let runtime: FlowServerHandle | undefined;
beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), "flow-tree-"));
  root = join(fixture, "project");
  outside = join(fixture, "outside");
  mkdirSync(root);
  mkdirSync(outside);
});
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  rmSync(fixture, { recursive: true, force: true, maxRetries: 6 });
});

async function openWorkspace() {
  runtime = await createFlowServer({ port: 0, dataDir: join(fixture, "runtime") });
  const run = runtime.executeCommand;
  const { mainWorktree } = await run({ type: "project.import", repoPath: root });
  return { run, wt: mainWorktree, worktreeId: mainWorktree.id };
}

describe("workspace file tree", () => {
  it("keeps empty directories separate from file results and opts into creating missing parents", async () => {
    const { run, wt, worktreeId } = await openWorkspace();
    const path = "文档/第一章";
    expect(await run({ type: "files.mkdir", worktreeId, path: "文档\\第一章" })).toEqual({ path });
    expect(await listFiles(wt, true)).toEqual({ paths: [], directories: ["文档", path], truncated: false });
    expect(await run({ type: "files.list", worktreeId })).toEqual({ paths: [], truncated: false });
    await expect(run({ type: "files.mkdir", worktreeId, path })).rejects.toThrow("已存在");
    await expect(run({ type: "files.mkdir", worktreeId: "missing", path })).rejects.toThrow("工作区");
    await expect(createFile(root, "旧调用/new.md")).rejects.toThrow("已有");
    expect(existsSync(join(root, "旧调用"))).toBe(false);
    const { file } = await run({ type: "files.create", worktreeId, path: path + "/草稿/笔记.md", createParents: true });
    expect(await readOrSaveFile(root, file.path)).toEqual(file);
    expect((await listFiles(wt)).paths).toEqual([file.path]);
    expect(runtime!.store.getSnapshot().recentEvents).toContainEqual(expect.objectContaining({
      type: "directory.created", entityId: worktreeId, payload: { path },
    }));
  });

  it("lists unstaged Git renames at the new location and preserves bytes, revisions and ignored boundaries", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true, stdio: "pipe" });
    git("init", "-b", "main");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "old.md"), "第一行\r\nneedle\r\n");
    writeFileSync(join(root, ".gitignore"), "hidden/\n*.log\n");
    git("add", ".");
    mkdirSync(join(root, "hidden", "cache"), { recursive: true });
    writeFileSync(join(root, "local.log"), "needle");
    const { run, worktreeId } = await openWorkspace();
    const file = (await run({ type: "files.read", worktreeId, path: "src/old.md" })).file;
    await run({ type: "files.mkdir", worktreeId, path: "src/子目录/空目录" });
    const result = await run({ type: "files.rename", worktreeId, path: file.path, name: "新文档.md", directory: false });
    expect(result).toEqual({ from: file.path, path: "src/新文档.md", directory: false });
    await run({ type: "files.rename", worktreeId, path: "src", name: "笔记", directory: true });
    const path = "笔记/新文档.md";
    expect(await run({ type: "files.list", worktreeId, includeDirectories: true })).toEqual({
      paths: [".gitignore", path], directories: ["笔记", "笔记/子目录", "笔记/子目录/空目录"], truncated: false,
    });
    expect((await run({ type: "files.search", worktreeId, query: "needle" })).matches).toEqual([{ path, line: 2, preview: "needle" }]);
    expect(await readOrSaveFile(root, path)).toEqual({ ...file, path });
    const edited = { ...file, path, text: "草稿\n" };
    await run({ type: "files.save", worktreeId, file: edited });
    expect(readFileSync(join(root, path), "utf8")).toBe("草稿\r\n");
    await expect(run({ type: "files.save", worktreeId, file: edited })).rejects.toThrow("改动");
    expect(existsSync(join(root, "src"))).toBe(false);
    expect(runtime!.store.getSnapshot().recentEvents).toContainEqual(expect.objectContaining({
      type: "file.renamed", entityId: worktreeId, payload: { from: "src", path: "笔记", directory: true },
    }));
  });

  it("keeps files and empty directories intact on name, kind or destination conflicts", async () => {
    writeFileSync(join(root, "a.txt"), "alpha");
    writeFileSync(join(root, "b.txt"), "beta");
    mkdirSync(join(root, "same"));
    mkdirSync(join(root, "existing"));
    const { run, worktreeId } = await openWorkspace();
    const rename = (path: string, name: string, directory = false) =>
      run({ type: "files.rename", worktreeId, path, name, directory });
    await expect(rename("a.txt", "b.txt")).rejects.toThrow("已存在");
    await expect(rename("a.txt", "same")).rejects.toThrow("已存在");
    await expect(rename("same", "existing", true)).rejects.toThrow("已存在");
    await expect(rename("same", "different")).rejects.toThrow("常规文件或目录");
    await expect(rename("gone", "new")).rejects.toThrow("不存在");
    await expect(createDirectory(root, "a.txt")).rejects.toThrow();
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("alpha");
    expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("beta");
    expect(readdirSync(root).sort()).toEqual(["a.txt", "b.txt", "existing", "same"]);
    expect(runtime!.store.getSnapshot().recentEvents.some(event => event.type === "file.renamed")).toBe(false);
  });

  it("keeps external edits protected by the draft's original version after a folder rename", async () => {
    await createDirectory(root, "docs/nested");
    const path = "docs/nested/file.md";
    writeFileSync(join(root, path), "base");
    const draft = await readOrSaveFile(root, path);
    writeFileSync(join(root, path), "external edit");
    await renameEntry(root, "docs", "notes", true);
    const next = "notes/nested/file.md";
    await expect(readOrSaveFile(root, next, { ...draft, path: next, text: "local draft" })).rejects.toThrow("改动");
    expect(readFileSync(join(root, next), "utf8")).toBe("external edit");
    expect(existsSync(join(root, "docs"))).toBe(false);
  });

  it("rejects traversal, reserved names and path-shaped renames before touching either side", async () => {
    writeFileSync(join(root, "original"), "source");
    writeFileSync(join(outside, "original"), "external");
    for (const path of ["../outside", "..\\outside", ".git", ".Git. ", "a/../../b", "a//b", "a/./b",
      "a/.git/meta", "a/b:stream", "/absolute", join(outside, "target"), "a/\0hidden",
      ...process.platform === "win32" ? ["AUX.txt", "CON", "COM1", "a/LPT1.md", "a./b"] : []]) {
      await expect(createDirectory(root, path)).rejects.toThrow();
      await expect(createFile(root, path + "/file", true)).rejects.toThrow();
      await expect(renameEntry(root, "original", path, false)).rejects.toThrow();
    }
    await expect(renameEntry(root, "original", "other/target", false)).rejects.toThrow();
    await expect(renameEntry(root, "../outside/original", "target", false)).rejects.toThrow();
    expect(readdirSync(root)).toEqual(["original"]);
    expect(readdirSync(outside)).toEqual(["original"]);
    expect(readFileSync(join(root, "original"), "utf8")).toBe("source");
    expect(readFileSync(join(outside, "original"), "utf8")).toBe("external");
  });

  it("never follows or replaces a junction or a hard-linked file", async () => {
    writeFileSync(join(outside, "target"), "external");
    writeFileSync(join(root, "original"), "source");
    mkdirSync(join(root, "nested"));
    symlinkSync(outside, join(root, "nested", "link"), "junction");
    linkSync(join(outside, "target"), join(root, "hard"));
    await expect(createDirectory(root, "nested/link/child/sub")).rejects.toThrow("链接");
    await expect(createFile(root, "nested/link/child/item", true)).rejects.toThrow("链接");
    await expect(renameEntry(root, "nested/link", "moved", true)).rejects.toThrow("链接");
    await expect(renameEntry(root, "nested/link/target", "other", false)).rejects.toThrow("链接");
    await expect(renameEntry(root, "hard", "other", false)).rejects.toThrow();
    await expect(renameEntry(root, "original", "hard", false)).rejects.toThrow("已存在");
    await createDirectory(root, "nested/folder");
    await expect(renameEntry(root, "nested/folder", "link", true)).rejects.toThrow("已存在");
    const { wt } = await openWorkspace();
    expect((await listFiles(wt, true)).directories).toEqual(["nested", "nested/folder"]);
    expect(readdirSync(outside)).toEqual(["target"]);
    expect(readFileSync(join(outside, "target"), "utf8")).toBe("external");
    expect(readFileSync(join(root, "original"), "utf8")).toBe("source");
  });

  it("allows only one concurrent rename to claim a destination, leaving every losing source intact", async () => {
    for (const directory of [false, true]) {
      const sources = ["left", "right"].map(s => (directory ? "dir-" : "file-") + s);
      const target = directory ? "folder" : "file";
      for (const name of sources) {
        if (directory) mkdirSync(join(root, name));
        else writeFileSync(join(root, name), name);
      }
      const results = await Promise.allSettled(sources.map(s => renameEntry(root, s, target, directory)));
      expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
      const winner = results.findIndex(r => r.status === "fulfilled");
      expect(existsSync(join(root, sources[winner]))).toBe(false);
      expect(existsSync(join(root, sources[1 - winner]))).toBe(true);
      expect(existsSync(join(root, target))).toBe(true);
      if (!directory) expect(readFileSync(join(root, target), "utf8")).toBe(sources[winner]);
    }
  });
});
