import { ChangeSet, Text } from "@codemirror/state";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { useDiffTarget } from "./actions";
import { useBuffers, useDesk } from "./desk";
import { activeEditors, recentEditors, renameFileEntry, renameLayout, savingFiles, type EditorSnapshot } from "./fileRename";
import { absolutePath, makeTree, visibleEntries } from "./fileTree";
import { useReviews } from "./review";
import { searchPosition, trackEdits } from "./searchPosition";
import { emptyLayout, recentTabs, type FileSelection, type Tab } from "./tabs";

const storage = vi.hoisted(() => {
  const data = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage }));
  return data;
});
afterAll(() => vi.unstubAllGlobals());

const wt = { id: "tree", path: "X:\\demo" } as WorktreeRecord;
const file = (path: string, line?: number, selection?: FileSelection): Tab =>
  ({ kind: "file", path, id: "file:" + path, line, selection });
const diff = (path: string): Tab => ({ kind: "diff", path, id: "diff:" + path });
const draft = (path: string, text: string) => ({ path, text, version: "disk-version" });
const dispatch = vi.fn();
beforeEach(() => {
  dispatch.mockReset();
  useFlowStore.setState({ dispatchCommand: dispatch });
  activeEditors.clear();
  recentEditors.clear();
  savingFiles.clear();
  useDesk.setState({ layouts: {
    tree: {
      ...emptyLayout(), focused: 1, ratio: 0.63, groups: [
        { active: "file:src/a.md", previous: "diff:src/b.ts", tabs: [file("src/a.md", 4), diff("src/b.ts")] },
        { active: "file:src/nested/b.ts", previous: "file:src-old/c", tabs: [file("src-old/c"), file("src/nested/b.ts")] },
      ],
      closed: [file("src/reopen.ts", 8), diff("src/review.md"), file("next/reopen.ts"), file("next/a.md")],
    },
    other: { ...emptyLayout(), groups: [{ active: "file:src/a.md", tabs: [file("src/a.md")] }] },
  } });
  useBuffers.setState({ files: {
    "tree:file:src/a.md": draft("src/a.md", "本地未保存文本"),
    "tree:file:src/nested/b.ts": draft("src/nested/b.ts", ""),
    "tree:file:src-old/c": draft("src-old/c", "sibling"),
    "other:file:src/a.md": draft("src/a.md", "other workspace"),
  } });
  useDiffTarget.setState({ target: { wtId: wt.id, path: "src/b.ts" } });
  useReviews.setState({ notes: [wt.id, "other"].map(wtId => ({
    wtId, id: wtId, revision: 1, path: "src/a.md", from: 4, to: 4, text: "检查", excerpt: "line 4",
  })) });
});

describe("explorer actions", () => {
  it("keeps explicit empty directories, implicit parents and file leaves distinct while filtering", () => {
    const paths = ["src/main.ts", "src/a/b.ts", "file"];
    const directories = ["src", "src/a", "src/empty", "nested/empty"];
    const tree = makeTree(paths, directories, "");
    expect(tree.get("src")?.children?.get("empty")?.children?.size).toBe(0);
    expect(tree.get("nested")?.children?.get("empty")?.children?.size).toBe(0);
    expect(tree.get("file")?.children).toBeUndefined();
    expect(makeTree(paths, [], "SRC\\A").get("src")?.children?.get("a")?.children?.get("b.ts")?.path).toBe("src/a/b.ts");
    expect([...makeTree(paths, directories, "empty").keys()]).toEqual(["src", "nested"]);
    expect(makeTree(paths, directories, "nothing").size).toBe(0);
  });

  it("joins clipboard paths with the checkout's native separators and preserves shares and roots", () => {
    expect(absolutePath("X:/demo/", "a/b.md")).toBe("X:\\demo\\a\\b.md");
    expect(absolutePath("X:\\", "文档/1.md")).toBe("X:\\文档\\1.md");
    expect(absolutePath("\\\\files\\group\\", "a/b")).toBe("\\\\files\\group\\a\\b");
    expect(absolutePath("/", "src/code.ts")).toBe("/src/code.ts");
    expect(absolutePath("/demo/", "a/b")).toBe("/demo/a/b");
  });

  it("reveals a new descendant beyond the first page without rendering the entire directory", () => {
    const entries = Array.from({ length: 2_000 }, (_, i) => ({ name: String(i), path: "docs/" + i }));
    const page = visibleEntries(entries, 220, "docs/1900/new");
    expect(page).toHaveLength(221);
    expect(page.at(-1)).toBe(entries[1900]);
    expect(visibleEntries(entries, 220, "docs/19/new")).toHaveLength(220);
    expect(visibleEntries(entries, 220, "other/1900")).toHaveLength(220);
  });

  it("remaps split tabs, drafts, history, review locations and focus only inside the renamed directory", async () => {
    const active = { state: { doc: "本地未保存文本" }, scroll: {} } as unknown as EditorSnapshot;
    const cached = { state: { doc: "" }, scroll: {} } as unknown as EditorSnapshot;
    activeEditors.set("tree:file:src/a.md", () => active);
    recentEditors.set("tree:file:src/nested/b.ts", cached);
    dispatch.mockResolvedValue({ from: "src", path: "next", directory: true });
    await renameFileEntry(wt, "src", "next", true);
    expect(dispatch).toHaveBeenCalledWith({ type: "files.rename", path: "src", name: "next", directory: true, worktreeId: wt.id });
    const { tree, other } = useDesk.getState().layouts;
    expect(tree.groups).toEqual([
      { active: "file:next/a.md", previous: "diff:next/b.ts", tabs: [file("next/a.md", 4), diff("next/b.ts")] },
      { active: "file:next/nested/b.ts", previous: "file:src-old/c", tabs: [file("src-old/c"), file("next/nested/b.ts")] },
    ]);
    expect(tree).toMatchObject({ focused: 1, ratio: 0.63, closed: [file("next/reopen.ts", 8), diff("next/review.md")] });
    expect(other.groups[0].active).toBe("file:src/a.md");
    expect(useBuffers.getState().files).toEqual({
      "tree:file:next/a.md": draft("next/a.md", "本地未保存文本"),
      "tree:file:next/nested/b.ts": draft("next/nested/b.ts", ""),
      "tree:file:src-old/c": draft("src-old/c", "sibling"),
      "other:file:src/a.md": draft("src/a.md", "other workspace"),
    });
    expect(recentEditors.get("tree:file:next/a.md")).toBe(active);
    expect(recentEditors.get("tree:file:next/nested/b.ts")).toBe(cached);
    expect(recentEditors.has("tree:file:src/nested/b.ts")).toBe(false);
    expect(useDiffTarget.getState().target?.path).toBe("next/b.ts");
    expect(useReviews.getState().notes.map(note => note.path)).toEqual(["next/a.md", "src/a.md"]);
    expect(storage.get("flow.workbench.v1")).toContain("next/a.md");
    expect(storage.get("flow.workbench.v1")).not.toContain("本地未保存文本");
  });

  it("waits for the rename result and retains the latest text, base version and pending line", async () => {
    let complete!: (value: unknown) => void;
    dispatch.mockReturnValue(new Promise(resolve => { complete = resolve; }));
    const rename = renameFileEntry(wt, "src/a.md", "b.md", false);
    expect(useDesk.getState().layouts.tree.groups[0].active).toBe("file:src/a.md");
    useBuffers.getState().setFile("tree:file:src/a.md", draft("src/a.md", "最新更改"));
    complete({ from: "src/a.md", path: "src/b.md", directory: false });
    await rename;
    expect(useBuffers.getState().files["tree:file:src/b.md"]).toEqual(draft("src/b.md", "最新更改"));
    expect(useBuffers.getState().files["tree:file:src/a.md"]).toBeUndefined();
    expect(useDesk.getState().layouts.tree.groups[0].tabs[0]).toEqual(file("src/b.md", 4));
  });

  it("does not touch local state on failed renames, destination drafts, traversal or an in-flight save", async () => {
    const before = useDesk.getState().layouts;
    const original = useBuffers.getState().files;
    dispatch.mockRejectedValue(new Error("同名文件已存在"));
    await expect(renameFileEntry(wt, "src", "other", true)).rejects.toThrow("已存在");
    expect(useBuffers.getState().files).toBe(original);
    await expect(renameFileEntry(wt, "src", "../outside", true)).rejects.toThrow("不能包含路径");
    await expect(renameFileEntry(wt, "src", "src-old", true)).rejects.toThrow("标签页");
    useBuffers.getState().setFile("tree:file:NEXT/note", draft("NEXT/note", "另一个草稿"));
    await expect(renameFileEntry(wt, "src", "next", true)).rejects.toThrow("未保存");
    savingFiles.set("tree:file:src/nested/b.ts", Promise.resolve());
    await expect(renameFileEntry(wt, "src", "target", true)).rejects.toThrow("正在保存");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(useDesk.getState().layouts).toBe(before);
    expect(useBuffers.getState().files["tree:file:NEXT/note"].text).toBe("另一个草稿");
    expect(useBuffers.getState().files["tree:file:src/a.md"].text).toBe("本地未保存文本");
  });

  it("clears stale search jumps while keeping terminal selections and dirty search edit maps across renames", async () => {
    const disk = draft("src/a.md", "alpha\nbeta");
    const edited = draft("src/a.md", "prefix alpha\nbeta");
    trackEdits(undefined, edited, ChangeSet.of({ from: 0, insert: "prefix " }, disk.text.length));
    useBuffers.setState({ files: { "tree:file:src/a.md": edited } });
    useDesk.setState({ layouts: {
      tree: {
        ...emptyLayout(), groups: [{
          active: "file:src/a.md",
          tabs: [
            file("src/a.md", 2, { column: 1, length: 4, search: true }),
            file("src/nested/b.ts", 3, { column: 5, length: 2 }),
          ],
        }],
      },
    } });
    dispatch.mockResolvedValue({ from: "src", path: "next", directory: true });
    await renameFileEntry(wt, "src", "next", true);
    const tabs = useDesk.getState().layouts.tree.groups[0].tabs;
    expect(tabs[0]).toEqual(file("next/a.md"));
    expect(tabs[1]).toEqual(file("next/nested/b.ts", 3, { column: 5, length: 2 }));
    const moved = useBuffers.getState().files["tree:file:next/a.md"];
    const pos = searchPosition(
      { path: "next/a.md", fileVersion: disk.version, line: 2, column: 1, matchLength: 4, preview: "beta" },
      { ...disk, path: "next/a.md" },
      Text.of(moved.text.split("\n")),
      moved,
    );
    expect(pos).toMatchObject({ anchor: 13, head: 17 });
  });

  it("remaps and deduplicates group.recent on single-file and directory renames and keeps Ctrl+Tab order intact", async () => {
    const layout = {
      ...emptyLayout(),
      groups: [
        {
          active: "file:src/a.md",
          previous: "diff:src/b.ts",
          recent: ["file:src/a.md", "diff:src/b.ts", "session-1", "file:next/a.md", "file:src/a.md", "file:src-old/c"],
          tabs: [file("src/a.md"), diff("src/b.ts"), { kind: "session", id: "session-1" } as Tab, file("src-old/c")],
        },
      ],
    };
    const renamedDir = renameLayout(layout, path => path.startsWith("src/") ? "next/" + path.slice(4) : path);
    expect(renamedDir.groups[0].recent).toEqual(["file:next/a.md", "diff:next/b.ts", "session-1", "file:src-old/c"]);
    expect(recentTabs(renamedDir.groups[0]).map(t => t.id)).toEqual([
      "file:next/a.md", "diff:next/b.ts", "session-1", "file:src-old/c",
    ]);

    const renamedFile = renameLayout(renamedDir, path => path === "next/a.md" ? "next/renamed.md" : path);
    expect(renamedFile.groups[0].recent).toEqual(["file:next/renamed.md", "diff:next/b.ts", "session-1", "file:src-old/c"]);
    expect(recentTabs(renamedFile.groups[0]).map(t => t.id)).toEqual([
      "file:next/renamed.md", "diff:next/b.ts", "session-1", "file:src-old/c",
    ]);

    useDesk.setState({ layouts: {
      tree: {
        ...emptyLayout(),
        groups: [{
          active: "file:src/a.md",
          previous: "file:src/nested/b.ts",
          recent: ["file:src/a.md", "file:src/nested/b.ts", "file:src-old/c"],
          tabs: [file("src/a.md"), file("src/nested/b.ts"), file("src-old/c")],
        }],
      },
    } });
    useReviews.setState({ notes: [
      { wtId: wt.id, id: "draftable", revision: 1, path: "src/a.md", from: 1, to: 1, text: "草稿", excerpt: "a" },
      { wtId: wt.id, id: "failed", revision: 1, path: "src/a.md", from: 2, to: 2, text: "失败", excerpt: "b", delivery: { sessionId: "s", status: "failed" } },
      { wtId: wt.id, id: "queued", revision: 1, path: "src/a.md", from: 3, to: 3, text: "已排队", excerpt: "c", delivery: { sessionId: "s", status: "queued" } },
      { wtId: wt.id, id: "sending", revision: 1, path: "src/a.md", from: 4, to: 4, text: "发送中", excerpt: "d", delivery: { sessionId: "s", status: "sending" } },
      { wtId: wt.id, id: "delivered", revision: 1, path: "src/a.md", from: 5, to: 5, text: "已送达", excerpt: "e", delivery: { sessionId: "s", status: "delivered" } },
    ] });
    dispatch.mockResolvedValue({ from: "src", path: "next", directory: true });
    await renameFileEntry(wt, "src", "next", true);
    expect(useDesk.getState().layouts.tree.groups[0].recent).toEqual([
      "file:next/a.md", "file:next/nested/b.ts", "file:src-old/c",
    ]);
    expect(storage.get("flow.workbench.v1")).not.toContain("file:src/");
    expect(useReviews.getState().notes.map(n => [n.id, n.path])).toEqual([
      ["draftable", "next/a.md"],
      ["failed", "next/a.md"],
      ["queued", "src/a.md"],
      ["sending", "src/a.md"],
      ["delivered", "src/a.md"],
    ]);
  });
});
