import { describe, expect, test } from "vitest";
import type { AppStateSnapshot } from "@flow/shared";
import { setTabAppearance, tabColor } from "./tabAppearance";
import {
  emptyLayout, mergeGroups, moveTab, openTab, recentTabs, reconcile, removeTab, replaceDraft, splitTab,
  type DraftTab, type Layout, type Tab,
} from "./tabs";

const file = (id: string): Tab => ({ id, kind: "file", path: id });
const draft = (): DraftTab => ({ id: "draft", kind: "draft", providerId: "mock", policy: "worktree_write" });
const snapshot = (...ids: string[]) => ({
  agentSessions: ids.map(id => ({ id, worktreeId: "work" })), terminals: [], roleBots: [], teamRooms: [],
} as unknown as AppStateSnapshot);
const files = (...ids: string[]) => ids.reduce((layout, id) => openTab(layout, file(id)), emptyLayout());
const order = (layout: Layout, group = 0) => layout.groups[group].tabs.map(t => t.id);
const recent = (layout: Layout, group = 0) => recentTabs(layout.groups[group]).map(t => t.id);

describe("recent tab order", () => {
  test("four visits, a repeat and two closes preserve distinct recency independently of strip order", () => {
    let layout = files("a", "b", "c", "d", "b", "d", "a", "c", "c");
    expect(order(layout)).toEqual(["a", "b", "c", "d"]);
    expect(recent(layout)).toEqual(["c", "a", "d", "b"]);
    expect(layout.groups[0].active).toBe("c");
    layout = removeTab(removeTab(layout, "c"), "a");
    expect(layout.groups[0].active).toBe("d");
    expect(layout.groups[0].recent).toEqual(["d", "b"]);
    expect(recent(openTab(layout, file("c")))).toEqual(["c", "d", "b"]);
  });

  test("hydrates the old previous field, removes stale IDs and appends unvisited tabs in strip order", () => {
    const legacy = { ...emptyLayout(), groups: [{ active: "b", previous: "d", tabs: ["a", "b", "c", "d"].map(file) }] };
    const restored = reconcile(legacy, "work", snapshot("new"), draft);
    expect(recent(restored)).toEqual(["b", "d", "a", "c", "new"]);
    restored.groups[0].recent = ["removed", "d", "new", "b", "d"];
    const next = reconcile(restored, "work", snapshot(), draft);
    expect(next.groups[0].recent).toEqual(["b", "d"]);
    expect(recent(next)).toEqual(["b", "d", "a", "c"]);
    expect(reconcile(next, "work", snapshot(), draft)).toEqual(next);
  });

  test("keeps separate pane histories and drops a moved tab from its previous pane", () => {
    const split = splitTab(files("a", "b", "c", "a"), file("d"), "right");
    const moved = moveTab(split, "a", 1);
    expect(recent(moved)).toEqual(["c", "b"]);
    expect(recent(moved, 1)).toEqual(["a", "d"]);
    expect(recent(mergeGroups(moved))).toEqual(["a", "d", "c", "b"]);
    expect(recent(split)).toEqual(["a", "c", "b"]);
  });
});

describe("workspace tab appearance", () => {
  test("pinning does not select a tab or change recency, and dragging respects the pinned section", () => {
    const start = files("a", "b", "c", "d");
    let layout = setTabAppearance(start, "b", { pinned: true, color: "blue" });
    layout = setTabAppearance(layout, "c", { pinned: true });
    expect(order(layout)).toEqual(["b", "c", "a", "d"]);
    expect(order(start)).toEqual(["a", "b", "c", "d"]);
    expect(recent(layout)).toEqual(recent(start));
    expect(order(moveTab(layout, "d", 0, "b"))).toEqual(["b", "c", "d", "a"]);
    layout = moveTab(layout, "b", 0);
    expect(order(layout)).toEqual(["c", "b", "a", "d"]);
    layout = moveTab(splitTab(layout, file("e"), "down"), "b", 1);
    expect(order(layout, 1)).toEqual(["b", "e"]);
    layout = mergeGroups(layout);
    expect(order(layout)).toEqual(["c", "b", "a", "d", "e"]);
    expect(layout.groups[0].tabs[1]).toMatchObject({ color: "blue", pinned: true });
    layout = setTabAppearance(layout, "c", { pinned: false });
    expect(order(layout)).toEqual(["b", "c", "a", "d", "e"]);
    expect(tabColor(setTabAppearance(layout, "b", { color: undefined }).groups[0].tabs[0])).toBeUndefined();
  });

  test("the same file in two workspaces retains its own color, pin and history after reload and reopen", () => {
    const first = setTabAppearance(files("other", "same", "other"), "same", { pinned: true, color: "green" });
    const second = setTabAppearance(files("other", "same"), "same", { color: "red" });
    const saved = JSON.parse(JSON.stringify({ first, second }));
    const a = reconcile(saved.first, "first", snapshot(), draft);
    const b = reconcile(saved.second, "second", snapshot(), draft);
    expect(recent(a)).toEqual(["other", "same"]);
    expect(recent(b)).toEqual(["same", "other"]);
    expect(order(b)).toEqual(["other", "same"]);
    expect(b.groups[0].tabs[1].color).toBe("red");
    const reopened = openTab(removeTab(a, "same"), { id: "same", kind: "file", path: "same", line: 42 });
    expect(reopened.groups[0].tabs[0]).toMatchObject({ id: "same", pinned: true, color: "green", line: 42 });
  });

  test("only local appearance and history follow a draft into a session, even with an earlier snapshot", () => {
    let layout = openTab(files("a"), { ...draft(), policy: "full-access", confirmFullAccess: true });
    layout = setTabAppearance(openTab(layout, file("b")), "draft", { pinned: true, color: "purple" });
    const snap = snapshot("chat");
    const result = replaceDraft(reconcile(layout, "work", snap, draft), "draft", "chat");
    expect(result).toEqual(reconcile(replaceDraft(layout, "draft", "chat"), "work", snap, draft));
    expect(recent(result)).toEqual(["b", "chat", "a"]);
    expect(result.groups[0].tabs[0]).toEqual({ id: "chat", kind: "session", pinned: true, color: "purple" });
    const hidden = replaceDraft(removeTab(layout, "draft"), "draft", "chat");
    expect(hidden.closed[0]).toEqual(result.groups[0].tabs[0]);
    expect(recent(reconcile(result, "work", snapshot(), draft))).toEqual(["b", "a"]);
  });
});
