import type { AppStateSnapshot } from "@flow/shared";
import { expect, test, vi } from "vitest";
import { ownersOf, prepareDraftCommit } from "./draftCommit";
import { cyclePane, expandPane } from "./paneLayout";
import { mergeGroups, moveTab, moveToSplit, openTab, removeTab, splitTab, type DraftTab, type Layout } from "./tabs";

test("each persisted pane change has one owner per draft, including closed tabs", async () => {
  const draft = (id: string): DraftTab => ({ id, kind: "draft", providerId: "codex", policy: "plan_readonly" });
  const group = (id: string) => ({ active: id, tabs: [draft(id)] });
  const old = { groups: [group("a"), group("b")], focused: 1, direction: "down", ratio: 0.62, closed: [draft("c")] };
  const other = { ...old, groups: [group("e")], focused: 0, closed: [draft("f")] };
  const records = new Map<string, string>();
  const writes: Record<string, Layout>[] = [];
  const storage = {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => {
      records.set(key, value);
      if (key === "flow.workbench.v1") writes.push(JSON.parse(value).state.layouts);
    },
    removeItem: (key: string) => { records.delete(key); },
  };
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: storage }));
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("indexedDB", { databases: async () => [] });
  try {
    prepareDraftCommit({
      workbench: JSON.stringify({ state: { prefs: { rememberDrafts: true }, layouts: { w: old, other } }, version: 0 }),
      text: JSON.stringify({ a: "第一份", b: "第二份", c: "已关闭", f: "另一工作区" }),
      index: null,
      owners: {
        a: { worktreeId: "w", kind: "draft" },
        b: { worktreeId: "w", kind: "draft" },
        c: { worktreeId: "w", kind: "draft" },
        f: { worktreeId: "other", kind: "draft" },
      },
    }).publish();
    const { reconcileRemoved, useDesk, useBuffers } = await import("./desk");
    const { draftsAtRisk } = await import("./promptDrafts");
    expect(useDesk.getState().layouts.w.tree).toMatchObject({ direction: "down", ratio: 0.62 });
    reconcileRemoved({
      projects: [{ id: "p" }],
      worktrees: [{ id: "w", projectId: "p" }, { id: "other", projectId: "p" }],
      agentSessions: [], terminals: [], teamRooms: [], roleBots: [], workflows: [], installedAgents: [],
    } as unknown as AppStateSnapshot);
    writes.length = 0;
    const { update, open } = useDesk.getState();
    update("w", l => splitTab(l, draft("d"), "right"));
    update("w", l => moveTab(l, "a", 1, "b"));
    update("w", l => moveToSplit(l, "a", 1, "down"));
    update("w", expandPane);
    update("w", l => cyclePane(l, -1));
    update("w", l => removeTab(l, "b"));
    open("w", draft("c"));
    update("w", l => openTab(l, l.closed[0]));
    update("w", mergeGroups);
    expect(writes).toHaveLength(9);
    for (const saved of writes) {
      const { w: layout, other: untouched } = saved;
      expect(untouched).toMatchObject(other);
      const tabs = [...layout.closed, ...layout.groups.flatMap(g => g.tabs)];
      expect(tabs.map(t => t.id).sort()).toEqual(["a", "b", "c", "d"]);
      expect(layout.groups[layout.focused]).toBeDefined();
      for (const g of layout.groups) expect(g.tabs.some(t => t.id === g.active)).toBe(true);
      expect(ownersOf(saved, new Set(["a", "b", "c", "f"]))).toEqual({
        a: { worktreeId: "w", kind: "draft" },
        b: { worktreeId: "w", kind: "draft" },
        c: { worktreeId: "w", kind: "draft" },
        f: { worktreeId: "other", kind: "draft" },
      });
    }
    await vi.waitFor(() => expect(draftsAtRisk()).toBe(false));
    expect(useBuffers.getState().prompts).toMatchObject({
      a: { text: "第一份" }, b: { text: "第二份" }, c: { text: "已关闭" }, f: { text: "另一工作区" },
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
