import { describe, expect, test } from "vitest";
import type { AgentCliHealth, AppStateSnapshot } from "@flow/shared";
import { fileQuery, matchingFiles } from "./fileSearch";
import {
  activeTab, emptyLayout, mergeGroups, moveTab, openTab, reconcile, removeTab,
  renameLocalTab, replaceDraft, splitTab, surfaceAction, tabName, workspaceShortcuts, type DraftTab, type Layout,
} from "./tabs";

const draft = (id = "draft"): DraftTab => ({ kind: "draft", id, policy: "worktree_write", providerId: "codex" });
const session = (id: string) => ({ kind: "session" as const, id });
const snapshot = (...ids: string[]) => ({
  agentSessions: ids.map(id => ({ id, worktreeId: "work", providerId: "codex", title: "Codex CLI", surface: "chat" })),
  terminals: [{ id: "pty", worktreeId: "work", linkedAgentSessionId: ids[0] || "session" }], roleBots: [],
} as unknown as AppStateSnapshot);
const ids = (l: Layout) => l.groups.map(g => g.tabs.map(t => t.id));

describe("workbench tabs", () => {
  test("only restores Bot drafts authorized for the tab's worktree", () => {
    const snap = {
      ...snapshot(), worktrees: [{ id: "work", projectId: "a" }],
      roleBots: [{ id: "global" }, { id: "both", projectIds: ["a", "b"] }, { id: "other", projectIds: ["b"] }],
    } as AppStateSnapshot;
    const layout = snap.roleBots.reduce((l, bot) => openTab(l, { ...draft(bot.id), botId: bot.id }), emptyLayout());
    expect(ids(reconcile(layout, "work", snap, draft))).toEqual([["global", "both"]]);
  });

  test("renames open and closed drafts without moving them or replacing current settings", () => {
    const group = openTab(openTab(emptyLayout(), { ...draft("draft1"), pinned: true, model: "current" }), session("s"));
    const open = renameLocalTab(group, "draft1", " 检查 ");
    expect(open.groups[0].active).toBe("s");
    expect(open.groups[0].tabs[0]).toMatchObject({ title: "检查", model: "current", pinned: true });
    const closed = renameLocalTab(removeTab(open, "draft1"), "draft1", "待检查");
    expect(closed.closed[0]).toMatchObject({ title: "待检查", model: "current", pinned: true });
    expect(closed.groups[0].active).toBe("s");
    expect(ids(closed)).toEqual([["s"]]);
  });

  test("distinguishes a native resume from a separate tab when switching agent surfaces", () => {
    const agent: AgentCliHealth = {
      providerId: "codex", displayName: "Codex", installed: true,
      supportsInteractiveCli: true, supportsSessionResume: true, supportsStructuredChat: true,
    };
    const chat = { ...snapshot("chat").agentSessions[0], policy: "ask" as const, providerSessionId: "native" };
    expect(surfaceAction(chat, agent)).toMatchObject({ target: "cli", separate: false });
    expect(surfaceAction(chat, { ...agent, supportsSessionResume: false })).toMatchObject({
      target: "cli", separate: true, label: "新建 CLI 标签页",
    });
    expect(surfaceAction({ ...chat, surface: "cli" }, agent)).toMatchObject({ target: "chat", separate: false });
    expect(surfaceAction({ ...draft(), providerId: "pi", policy: "plan_readonly" })).toMatchObject({
      compatible: false, separate: true,
    });
  });

  test("workspace numbers follow project order, folds and pins", () => {
    const snap = {
      projects: [{ id: "a" }, { id: "b" }, { id: "c" }],
      worktrees: [
        { id: "c1", projectId: "c" }, { id: "a1", projectId: "a" }, { id: "b1", projectId: "b" }, { id: "a2", projectId: "a" },
      ],
    } as AppStateSnapshot;
    const visible = workspaceShortcuts(snap, { pinned: ["a2"], collapsed: ["b"] });
    expect(visible.map(w => w.id)).toEqual(["a2", "a1", "c1"]);
    expect(snap.worktrees[0].id).toBe("c1");
  });
  test("quick open prefers file names, accepts abbreviations and parses line numbers", () => {
    const paths = ["src/styles/resets.css", "src/SettingsPane.tsx", "lib/settings.ts", "settings.ts", "说明/使用手册.md"];
    expect(matchingFiles(paths, "SETTINGS.TS")[0]).toBe("settings.ts");
    expect(matchingFiles(paths, "sspn")[0]).toBe("src/SettingsPane.tsx");
    expect(matchingFiles(paths, "说明\\手册")).toEqual(["说明/使用手册.md"]);
    expect(fileQuery("SettingsPane.tsx:49")).toEqual({ name: "SettingsPane.tsx", line: 49 });
    expect(fileQuery("read#me.md").name).toBe("read#me.md");
  });
  test("a workspace starts with one local draft and never duplicates linked terminals", () => {
    const layout = reconcile(undefined, "work", snapshot(), draft);
    expect(ids(layout)).toEqual([["draft"]]);
    const synced = reconcile(layout, "work", snapshot("1", "2"), draft);
    expect(ids(synced)).toEqual([["draft", "1", "2"]]);
    expect(ids(reconcile(synced, "work", snapshot("2", "1"), draft))).toEqual(ids(synced));
    expect(tabName(session("1"), snapshot("1"))).toBe("Codex Chat");
  });
  test("session creation replaces its draft in place whichever transport arrives first", () => {
    let l = splitTab(openTab(emptyLayout(), draft()), draft("right"), "right");
    l = openTab(l, draft("other"), 0);
    const snap = snapshot("new");
    const beforeHttp = replaceDraft(reconcile(l, "work", snap, draft), "right", "new");
    const beforeWs = reconcile(replaceDraft(l, "right", "new"), "work", snap, draft);
    expect(ids(beforeHttp)).toEqual([["draft", "other"], ["new"]]);
    expect(beforeWs).toEqual(beforeHttp);
    expect(beforeHttp.focused).toBe(0);
    expect(activeTab(beforeHttp.groups[0]).id).toBe("other");
    expect(ids(l)).toEqual([["draft", "other"], ["right"]]);
  });
  test("closed chats stay hidden until reopened, and deleted chats disappear", () => {
    let l = removeTab(openTab(emptyLayout(), session("a")), "a");
    l = reconcile(l, "work", snapshot("a"), draft);
    expect(ids(l)).toEqual([["draft"]]);
    expect(l.closed.map(t => t.id)).toEqual(["a"]);
    l = openTab(l, session("a"));
    expect(l.closed).toHaveLength(0);
    l = reconcile(l, "work", snapshot(), draft);
    expect(activeTab(l.groups[0]).id).toBe("draft");
  });
  test("moving between groups preserves ordering and avoids empty panes", () => {
    let l = openTab(openTab(emptyLayout(), draft("one")), draft("two"));
    l = splitTab(l, draft("three"), "down");
    l = moveTab(l, "two", 1, "three");
    expect(ids(l)).toEqual([["one"], ["two", "three"]]);
    expect(ids(mergeGroups(l))).toEqual([["one", "two", "three"]]);
    l = moveTab(l, "one", 1);
    expect(ids(l)).toEqual([["two", "three", "one"]]);
    expect(l.focused).toBe(0);
    expect(activeTab(l.groups[0]).id).toBe("one");
    l = openTab(l, session("late"), 1);
    expect(l.groups).toHaveLength(1);
    expect(l.groups[0].active).toBe("late");
  });
  test("splits a terminal only once even after its snapshot and unexpands after a close", () => {
    const left = openTab(emptyLayout(), draft());
    const terminal = { kind: "terminal" as const, id: "term" };
    const before = splitTab(openTab(left, terminal), terminal, "down");
    expect(ids(before)).toEqual([["draft"], ["term"]]);
    expect(before.focused).toBe(1);
    const expanded = { ...before, expanded: true };
    expect(mergeGroups(expanded).expanded).toBe(false);
    expect(removeTab(expanded, "term").expanded).toBe(false);
    const nested = splitTab(expanded, draft("new"), "right");
    expect(ids(nested)).toEqual([["draft"], ["term"], ["new"]]);
    expect(nested.expanded).toBe(false);
    expect(nested.focused).toBe(2);
  });
  test("keeps a floating terminal out of tab lists until docked and clears it on exit", () => {
    const before = { ...openTab(emptyLayout(), draft()), floating: { id: "shell", visible: false } };
    const live = snapshot();
    live.terminals.push({ ...live.terminals[0], id: "shell", linkedAgentSessionId: undefined });
    const next = reconcile(before, "work", live, draft);
    expect(ids(next)).toEqual([["draft"]]);
    const visible = openTab(next, { kind: "terminal", id: "shell" });
    expect(visible.floating?.visible).toBe(true);
    expect(visible.groups[0].active).toBe("draft");
    expect(reconcile(visible, "work", snapshot(), draft).floating).toBeUndefined();
  });
  test("restores the last active tab without accumulating unbounded drafts", () => {
    let l = openTab(emptyLayout(), session("a"));
    l = openTab(l, draft("permanent"));
    l = removeTab(l, "a");
    for (let i = 0; i < 45; i++) l = removeTab(openTab(l, draft(String(i))), String(i));
    expect(l.closed).toHaveLength(31);
    expect(l.closed.at(-1)).toEqual(session("a"));
    expect(activeTab(l.groups[0]).id).toBe("permanent");
  });
});
