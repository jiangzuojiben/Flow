import { describe, expect, test } from "vitest";
import type { AppStateSnapshot } from "@flow/shared";
import { originPane, searchTabEntries, tabOrigin } from "./tabSearch";
import { emptyLayout, openTab, type Group, type Tab } from "./tabs";

const wt = { id: "fixture", path: "X:/fixture", branch: "main" };
const snapshot = {
  roleBots: [], terminals: [], teamRooms: [{ id: "room", name: "产品讨论" }],
  agentSessions: [{ id: "chat", title: "修复渲染", providerId: "mock", surface: "chat" }],
} as unknown as AppStateSnapshot;
const file = (path: string): Tab => ({ id: "file:" + path, kind: "file", path });
const group = (...tabs: Tab[]): Group => ({ tabs, active: tabs[0].id });
const left = group(file("src/入口.ts"), { kind: "browser", id: "web" }, { kind: "session", id: "chat" });
const right = group(file("lib/入口.ts"), { kind: "room", id: "room" }, { kind: "terminal", id: "term", title: "构建" });
const base = {
  groups: [left, right], index: 1, snapshot, root: wt.path, paths: ["src/入口.ts", "lib/入口.ts", "app/入口.ts", "package.json"],
  previews: { web: { url: "https://example.test/Guide?lang=zh", title: "使用说明" } },
  serverUrl: "http://127.0.0.1:4317", rendererUrl: "http://localhost:5173", canPreview: true, loading: false, truncated: false, error: "",
};
function find(query: string, change: Partial<Parameters<typeof searchTabEntries>[1]> = {}) {
  return searchTabEntries(query, { ...base, ...change });
}

describe("new tab search", () => {
  test("keeps duplicate titles distinct, ranks the invoking pane first and removes duplicate file rows", () => {
    expect(find("入口.ts").rows).toMatchObject([
      { kind: "tab", id: right.active, detail: "窗格 2 · 标签 1 · lib/入口.ts" },
      { kind: "tab", id: left.active, detail: "窗格 1 · 标签 1 · src/入口.ts" },
      { kind: "file", path: "app/入口.ts" },
    ]);
    const duplicates = group({ kind: "terminal", id: "a", title: "构建" }, { kind: "terminal", id: "b", title: "构建" });
    const rows = find("构建", { groups: [duplicates] }).rows;
    expect(new Set(rows.map(row => row.key)).size).toBe(2);
    expect(rows[0].detail).not.toBe(rows[1].detail);
  });

  test("uses the visible title for conversations, rooms, terminals, drafts and previews", () => {
    for (const [query, id] of [["渲染", "chat"], ["产品", "room"], ["构建", "term"], ["说明", "web"]]) {
      expect(find(query).rows[0]).toMatchObject({ kind: "tab", id });
    }
    const draft = group({ kind: "draft", id: "draft", title: "新对话", providerId: "mock", policy: "worktree_write" });
    expect(find("新对话", { groups: [draft] }).rows[0]).toMatchObject({ kind: "tab", id: "draft" });
    expect(find("说明", { groups: [right] }).rows).toEqual([]);
  });

  test("preserves line jumps, relative and in-worktree absolute paths, abbreviations and distinct diff destinations", () => {
    for (const path of ["src\\入口.ts:9", "./src/入口.ts#9", "x:/FIXTURE/src/入口.ts#L9"]) {
      expect(find(path).rows).toMatchObject([{ kind: "tab", id: left.active, line: 9 }]);
    }
    expect(find("package.json:8").rows).toMatchObject([{ kind: "file", path: "package.json", line: 8 }]);
    expect(find("pkgjs").rows[0]).toMatchObject({ kind: "file", path: "package.json" });
    const diff = group({ kind: "diff", id: "diff:package.json", path: "package.json" });
    expect(find("package.json", { groups: [diff] }).rows.map(row => row.kind)).toEqual(["tab", "file"]);
    expect(find("app/").rows).toMatchObject([{ kind: "file", path: "app/入口.ts" }]);
  });

  test("routes diagnostic positions to the exact editor before fuzzy tabs and never offers creation", () => {
    for (const query of ["src/入口.ts:4:9:", "src/入口.ts#L4C9", "X:/fixture/src/入口.ts(4, 9)"]) {
      expect(find(query).rows).toMatchObject([{ kind: "tab", id: left.active, line: 4, column: 9 }]);
    }
    const groups = [group(file("copy/src/入口.ts"), { kind: "diff", id: "diff:src/入口.ts", path: "src/入口.ts" })];
    expect(find("src/入口.ts:4:9", { groups }).rows[0]).toMatchObject({
      kind: "file", path: "src/入口.ts", line: 4, column: 9, detail: "src/入口.ts:4:9",
    });
    expect(find("missing.ts(1,2)").rows).toEqual([]);
  });

  test("uses the worktree path when comparing open files, without collapsing distinct case-sensitive paths", () => {
    const groups = [group(file("Lib/Item.ts"))];
    const paths = ["lib/item.ts"];
    expect(find("lib/item.ts", { groups, paths }).rows.map(r => r.kind)).toEqual(["tab"]);
    expect(find("lib/item.ts", { groups, paths, root: "/fixture" }).rows.map(r => r.kind)).toEqual(["tab", "file"]);
    expect(find("item.ts", { groups: [group(file("Lib\\Item.ts"))], paths }).rows.map(r => r.kind)).toEqual(["tab"]);
  });

  test("reserves creation for intentional paths after a complete file listing", () => {
    expect(find("src\\笔记.md").rows).toMatchObject([{ kind: "create", path: "src/笔记.md" }]);
    for (const change of [{ loading: true }, { error: "offline" }, { truncated: true }]) {
      const result = find("src/笔记.md", change);
      expect(result.rows).toHaveLength(0);
      expect(result.message).toBeTruthy();
    }
    for (const query of [" ", "随便搜搜", "what ever", "src/新文件.ts:10", "x".repeat(2049)]) {
      expect(find(query).rows).toHaveLength(0);
    }
    expect(find("修复渲染", { loading: true }).rows[0]).toMatchObject({ kind: "tab", id: "chat" });
  });

  test("normalizes browser addresses without treating filenames or line numbers as hosts", () => {
    for (const [query, url] of [
      ["localhost:8080", "http://localhost:8080/"], ["127.0.0.1:3000/path", "http://127.0.0.1:3000/path"],
      ["[::1]:8080", "http://[::1]:8080/"], ["docs.example.test/Intro", "https://docs.example.test/Intro"],
      ["https://example.test/a?foo=1#b", "https://example.test/a?foo=1#b"],
    ]) {
      expect(find(query).rows, query).toMatchObject([{ kind: "url", url }]);
    }
    expect(find("https://EXAMPLE.test/Guide?lang=zh").rows).toMatchObject([{ kind: "tab", id: "web" }]);
    expect(find("example.test/Guide?lang=zh").rows).toMatchObject([{ kind: "tab", id: "web" }]);
    expect(find("example.test", { paths: ["example.test"], groups: [] }).rows.map(r => r.kind)).toEqual(["file", "url"]);
    expect(find("build.custom:7", { paths: ["build.custom"] }).rows[0]).toMatchObject({ kind: "file", line: 7 });
    expect(find("docs.example.test", { loading: true }).rows).toEqual([]);
    expect(find("docs.example.test", { error: "offline" }).rows).toEqual([]);
    expect(find("https://docs.example.test", { error: "offline" }).rows[0]).toMatchObject({ kind: "url" });
    expect(find("https://docs.example.test", { canPreview: false }).rows).toEqual([]);
    for (const query of ["README.md", "index.ts:42", "app.jsx", "work.json", "go.mod:9", "theme.css", "project.yaml"]) {
      expect(find(query).rows.some(row => row.kind === "url")).toBe(false);
    }
  });

  test("rejects outside paths, metadata, credentials, unsafe protocols and both protected Flow ports", () => {
    for (const query of [
      "../outside.md", "..\\outside.ts", ".git/config", "src/../../outside.ts", "X:/elsewhere/page.html",
      "//remote.test/page", "\\\\share\\folder\\item.md", "file:///etc/config", "javascript:alert(1)",
      "data:text/html,hi", "ftp://example.test", "http://", "https://name@example.test", "http://invalid host",
      "http://localhost:4317/api", "127.0.0.1:5173", "https://other.test:4317", "localhost:99999",
    ]) expect(find(query).rows, query).toHaveLength(0);
  });

  test("protects the Flow server and renderer on default ports without blocking a file renderer", () => {
    const ports = { serverUrl: "http://localhost:80", rendererUrl: "https://localhost:443" };
    for (const query of ["http://localhost", "http://127.0.0.1:80", "https://localhost", "http://127.0.0.1:443"]) {
      expect(find(query, ports)).toMatchObject({ rows: [], message: "不能在预览标签中打开 Flow 自身的服务。" });
    }
    expect(find("https://example.test", { rendererUrl: "file:///app/index.html" }).rows[0].kind).toBe("url");
  });
});

describe("new tab destination", () => {
  const layout = { ...emptyLayout(), groups: [left, right] };
  test("uses the source pane even after focus changes and switches to an existing tab in place", () => {
    const source = tabOrigin(wt, layout.groups, 1);
    const index = originPane(source, wt, layout);
    expect(index).toBe(1);
    const next = openTab(layout, file("package.json"), index);
    expect(next.groups[1].active).toBe("file:package.json");
    expect(openTab(next, file("src/入口.ts"), index).focused).toBe(0);
    expect(originPane(source, { ...wt, branch: "other" }, layout)).toBe(-1);
    expect(originPane(source, { ...wt, id: "other" }, layout)).toBe(-1);
    expect(originPane(source, { ...wt, path: "other" }, layout)).toBe(-1);
    expect(originPane(source, wt, { ...layout, groups: [right] })).toBe(-1);
    expect(originPane(source, wt, { ...layout, groups: [right, left] })).toBe(-1);
    expect(originPane(source)).toBe(-1);
  });
  test("follows stable pane identity when more panes move and refuses a replacement at the old index", () => {
    const groups = [left, right, group(file("third.ts"))].map((g, i) => ({ ...g, paneId: String(i) }));
    const source = tabOrigin(wt, groups, 1);
    expect(originPane(source, wt, { ...layout, groups: [groups[2], groups[0], groups[1]] })).toBe(2);
    expect(originPane(source, wt, { ...layout, groups: [groups[0], groups[2]] })).toBe(-1);
  });
});
