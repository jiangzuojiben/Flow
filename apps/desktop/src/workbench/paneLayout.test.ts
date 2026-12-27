import { describe, expect, test } from "vitest";
import type { AppStateSnapshot } from "@flow/shared";
import { paneFrames } from "./paneFrames";
import { cyclePane, expandPane, focusPane, resizePane, type PaneSplit } from "./paneLayout";
import {
  emptyLayout, mergeGroups, moveTab, moveToSplit, openTab, reconcile, removeTab, replaceDraft, replaceTab,
  restoreLayout, splitTab, type DraftTab, type Layout, type Tab,
} from "./tabs";

const draft = (id = "chat"): DraftTab => ({ id, kind: "draft", policy: "plan_readonly", providerId: "codex" });
const terminal = { id: "shell", kind: "terminal", title: "项目终端" } as const;
const file = { id: "file:app.ts", kind: "file", path: "app.ts" } as const;
const snapshot = (...ids: string[]) => ({
  terminals: ids.map(id => ({ id, worktreeId: "w" })), roleBots: [], agentSessions: [], teamRooms: [],
} as unknown as AppStateSnapshot);
const ids = (layout: Layout) => layout.groups.map(g => g.tabs.map(t => t.id));
const active = (layout: Layout) => layout.groups[layout.focused].active;
const roundTrip = (layout: Layout) => restoreLayout(JSON.parse(JSON.stringify(layout)));

function three() {
  const start = openTab(emptyLayout(), draft());
  const pair = moveToSplit(openTab(start, terminal), terminal.id, 0, "right");
  const resized = resizePane(pair, pair.tree!, 0.38);
  const layout = moveToSplit(openTab(resized, file), file.id, 1, "down");
  return resizePane(layout, layout.tree!.second as PaneSplit, 0.6);
}

describe("nested workbench panes", () => {
  test("placing existing tabs in new panes keeps their identity and resizes each branch independently", () => {
    const layout = three();
    expect(ids(layout)).toEqual([["chat"], ["shell"], [file.id]]);
    expect(layout.groups[1].tabs[0]).toBe(terminal);
    expect(layout.groups[2].tabs[0]).toBe(file);
    expect(layout.closed).toEqual([]);
    expect(layout).toMatchObject({ direction: "right", ratio: 0.38, focused: 2,
      tree: { direction: "right", ratio: 0.38, second: { direction: "down", ratio: 0.6 } } });
    const frames = paneFrames(layout.tree!, { width: 1200, height: 800 }, 140);
    expect([...frames.panes.values()]).toEqual([
      { left: 0, top: 0, width: 456, height: 800, topRight: false },
      { left: 456, top: 0, width: 744, height: 480, topRight: true },
      { left: 456, top: 480, width: 744, height: 320, topRight: false },
    ]);
    expect(reconcile(roundTrip(layout), "w", snapshot("shell"), draft)).toEqual(layout);
  });

  test("splitting a non-final pane inserts next to it, and switching wraps in reading order while expanded", () => {
    const layout = splitTab(focusPane(three(), 0), draft("new"), "down");
    expect(ids(layout)).toEqual([["chat"], ["new"], ["shell"], [file.id]]);
    expect(layout.tree).toMatchObject({ ratio: 0.38, first: { direction: "down" }, second: { ratio: 0.6 } });
    let next = expandPane(layout);
    for (const id of ["shell", file.id, "chat", "new"]) {
      next = cyclePane(next, 1);
      expect(active(next)).toBe(id);
      expect(next.expanded).toBe(true);
    }
    expect(active(cyclePane(cyclePane(next, -1), -1))).toBe(file.id);
    expect(expandPane(next)).toEqual(layout);
    const merged = mergeGroups(next);
    expect(merged.tree).toBeUndefined();
    expect(active(merged)).toBe("new");
    expect(ids(merged)).toEqual([["chat", "new", "shell", file.id]]);
    expect(expandPane(merged)).toBe(merged);
  });

  test("closing a middle or final pane promotes the adjacent sibling, not an unrelated next group", () => {
    const layout = three();
    const closed = removeTab(layout, file.id);
    expect(active(closed)).toBe(terminal.id);
    expect(closed).toMatchObject({ direction: "right", ratio: 0.38, closed: [file] });
    expect(reconcile(roundTrip(closed), "w", snapshot("shell"), draft)).toEqual(closed);
    const leftSplit = splitTab(focusPane(layout, 0), draft("middle"), "down");
    expect(active(removeTab(leftSplit, "middle"))).toBe("chat");
    expect(active(removeTab(focusPane(leftSplit, 2), "chat"))).toBe("shell");
    const promoted = removeTab(focusPane(layout, 0), "chat");
    expect(promoted).toMatchObject({ focused: 0, direction: "down", ratio: 0.6 });
    expect(active(promoted)).toBe(terminal.id);
    expect(removeTab(expandPane(promoted), "shell")).toMatchObject({ expanded: false, focused: 0 });
  });

  test("dropping a sole tab onto a middle group follows the target even if its index shifts", () => {
    const original = three();
    const moved = moveTab(original, "chat", 1, terminal.id);
    expect(ids(moved)).toEqual([["chat", "shell"], [file.id]]);
    expect(moved).toMatchObject({ focused: 0, ratio: 0.6, direction: "down" });
    expect(moved.groups[0].paneId).toBe(original.groups[1].paneId);
    expect(active(moved)).toBe("chat");
    const split = moveToSplit(moved, "chat", 1, "right");
    expect(ids(split)).toEqual([["shell"], [file.id], ["chat"]]);
    expect(moveToSplit(split, "chat", 2, "right")).toBe(split);
    expect(moveTab(split, "absent", 1)).toBe(split);
    expect(moveTab(split, "chat", 10)).toBe(split);
    expect(ids(original)).toEqual([["chat"], ["shell"], [file.id]]);
  });

  test("terminal announcements and draft replacement never steal another group's slot", () => {
    const original = three();
    const announced = reconcile(original, "w", snapshot("shell", "new"), draft);
    const split = splitTab(announced, { kind: "terminal", id: "new" }, "right", original.groups[1].paneId);
    expect(ids(split)).toEqual([["chat"], ["shell"], ["new"], [file.id]]);
    expect(split.tree).toMatchObject({ ratio: 0.38, second: { ratio: 0.6, first: { direction: "right" } } });
    const session = replaceDraft(openTab(split, { id: "session", kind: "session" }), "chat", "session");
    expect(ids(session)).toEqual([["session"], ["shell"], ["new"], [file.id]]);
    expect(session.tree).toEqual(split.tree);
    expect(active(session)).toBe("new");
  });

  test("closing a session announcement before draft replacement leaves exactly one owner", () => {
    const session = { id: "announced", kind: "session" } as const;
    const notified = openTab(three(), session);
    const hidden = removeTab(notified, session.id);
    const replaced = replaceDraft(hidden, "chat", session.id);
    expect(ids(replaced)).toEqual([[session.id], ["shell"], [file.id]]);
    expect(replaced.tree).toEqual(notified.tree);
    expect(replaced.closed).toEqual([]);
    const bothClosed = replaceDraft(removeTab(hidden, "chat"), "chat", session.id);
    expect(bothClosed.closed).toEqual([session]);
    expect(ids(bothClosed)).toEqual([["shell"], [file.id]]);
    const discarded = removeTab(notified, "chat", false);
    expect(replaceDraft(discarded, "chat", session.id)).toBe(discarded);
  });

  test("narrow windows keep controls and chrome accessible without mutating stored ratios", () => {
    const layout = three();
    const small = paneFrames(layout.tree!, { width: 400, height: 450 }, 140);
    expect(small.compact).toBe(true);
    expect(small.width).toBe(400);
    expect(small.seams[0].size).toBe(180);
    const crowded = splitTab(layout, draft("extra"), "right");
    const tiny = paneFrames(crowded.tree!, { width: 360, height: 300 }, 140);
    expect(tiny.width).toBeGreaterThan(360);
    for (const pane of tiny.panes.values()) {
      expect(pane.width).toBeGreaterThanOrEqual(180);
      expect(pane.height).toBeGreaterThanOrEqual(180);
      expect(pane.left + pane.width).toBeLessThanOrEqual(tiny.width);
      expect(pane.top + pane.height).toBeLessThanOrEqual(tiny.height);
    }
    expect(layout.tree?.ratio).toBe(0.38);
    expect(paneFrames(layout.tree!, { width: 1200, height: 800 }, 140).seams[0].size).toBe(456);
  });

  test("preserves tab recency, pins and colors across multi-pane moves, merges and draft replacement", () => {
    const pinnedChat: Tab = { ...draft("chat"), pinned: true, color: "purple" };
    const start = openTab(openTab(emptyLayout(), pinnedChat), { ...file, color: "green" });
    const split = moveToSplit(openTab(start, terminal), terminal.id, 0, "right");
    const tri = moveToSplit(openTab(split, draft("third")), "third", 1, "down");
    const moved = moveTab(tri, "chat", 1);
    expect(moved.groups[1].tabs[0]).toMatchObject({ id: "chat", pinned: true, color: "purple" });
    expect(moved.groups[1].recent).toEqual(["chat", "shell"]);
    const replaced = replaceDraft(moved, "chat", "session-1");
    expect(replaced.groups[1].tabs[0]).toMatchObject({ id: "session-1", kind: "session", pinned: true, color: "purple" });
    expect(replaced.groups[1].recent).toEqual(["session-1", "shell"]);
    const merged = mergeGroups(replaced);
    expect(merged.groups).toHaveLength(1);
    expect(merged.groups[0].tabs[0]).toMatchObject({ id: "session-1", pinned: true, color: "purple" });
    expect(merged.groups[0].tabs.find(t => t.id === file.id)).toMatchObject({ color: "green" });
    expect(merged.groups[0].recent).toEqual(["session-1", "shell", file.id, "third"]);
  });
});

describe("workbench layout recovery", () => {
  test.each(["right", "down"] as const)("migrates legacy %s pairs without changing group, tab or draft metadata", direction => {
    const chat = { ...draft(), pinned: true, color: "blue" as const, extra: 42 };
    const group = { tabs: [chat, file], active: chat.id, previous: file.id, recent: [chat.id, file.id] };
    const saved = {
      ...emptyLayout(), extra: { custom: true }, groups: [group, { tabs: [terminal], active: "shell" }],
      direction, ratio: 0.67, expanded: true, focused: 1, closed: [draft("closed")],
    };
    const restored = reconcile(roundTrip(saved), "w", snapshot("shell"), draft);
    expect(restored).toMatchObject(saved);
    expect(restored.tree).toMatchObject({ direction, ratio: 0.67 });
    expect(reconcile(roundTrip(restored), "w", snapshot("shell"), draft)).toEqual(restored);
  });

  test("invalid branches, duplicate pane ids and stale selections rebuild from the surviving groups", () => {
    const broken = three();
    broken.groups[1].paneId = broken.groups[0].paneId;
    broken.groups[0].active = "missing";
    broken.groups.splice(1, 0, { tabs: [], active: "" });
    const malformed = {
      ...broken, focused: -1, ratio: NaN, direction: "sideways", closed: [draft("kept")], extra: "kept",
      tree: { direction: "down", first: "stranger", second: null, ratio: -1 },
    } as unknown as Layout;
    const restored = reconcile(restoreLayout(malformed), "w", snapshot("shell"), draft);
    expect(ids(restored)).toEqual([["chat"], ["shell"], [file.id]]);
    expect(restored).toMatchObject({ direction: "right", ratio: 0.5, focused: 0, closed: [draft("kept")], extra: "kept" });
    expect(new Set(restored.groups.map(g => g.paneId)).size).toBe(3);
    expect(active(restored)).toBe("chat");
    expect(paneFrames(restored.tree!, { width: 1200, height: 800 }, 0).panes.size).toBe(3);
  });

  test("handles a cold runtime without starting a shell or adopting another workspace's terminal", () => {
    const layout = three();
    const restored = reconcile(roundTrip(layout), "w", snapshot(), draft);
    expect(restored.groups[1].tabs).toEqual([{ ...terminal, detached: true }]);
    const announced = reconcile(restored, "w", snapshot("fresh"), draft);
    const renewed = replaceTab(announced, "shell", { ...terminal, id: "fresh" });
    expect(ids(renewed)).toEqual([["chat"], ["fresh"], [file.id]]);
    expect(renewed.tree).toEqual(layout.tree);
    const other = snapshot("shell", "linked");
    other.terminals[0].worktreeId = "other";
    other.terminals[1].linkedAgentSessionId = "chat";
    const linked: Tab = { ...terminal, id: "linked" };
    const safe = reconcile(roundTrip(openTab(layout, linked)), "w", other, draft);
    expect(ids(safe)).toEqual([["chat"], [file.id]]);
  });

  test("a floating shell stays outside the tree, and a missing live terminal collapses only its own branch", () => {
    const layout = { ...three(), floating: { id: "floating", visible: true } };
    const restored = reconcile(roundTrip(layout), "w", snapshot("shell", "floating"), draft);
    expect(restored).toEqual(layout);
    const closed = reconcile(restored, "w", snapshot("floating"), draft);
    expect(ids(closed)).toEqual([["chat"], [file.id]]);
    expect(closed).toMatchObject({ focused: 1, direction: "right", ratio: 0.38, floating: layout.floating });
    expect(reconcile(closed, "w", snapshot(), draft).floating).toBeUndefined();
  });
});
