import { expect, test, vi } from "vitest";
import { cyclePane, expandPane } from "./paneLayout";
import { mergeGroups, moveTab, moveToSplit, openTab, removeTab, splitTab, type DraftTab, type Layout } from "./tabs";

test("each persisted pane change has one owner per draft, including closed tabs", async () => {
  const draft = (id: string): DraftTab => ({ id, kind: "draft", providerId: "codex", policy: "plan_readonly" });
  const group = (id: string) => ({ active: id, tabs: [draft(id)] });
  const old = { groups: [group("a"), group("b")], focused: 1, direction: "down", ratio: 0.62, closed: [draft("c")] };
  const other = { ...old, groups: [group("e")], focused: 0, closed: [draft("f")] };
  const records = new Map([
    ["flow.workbench.v1", JSON.stringify({ state: { prefs: {}, layouts: { w: old, other } }, version: 0 })],
    ["flow.prompt-text.v1", JSON.stringify({ a: "第一份", b: "第二份", c: "已关闭", f: "另一工作区" })],
  ]);
  const writes: Record<string, Layout>[] = [];
  const storage = {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => {
      records.set(key, value);
      if (key === "flow.workbench.v1") writes.push(JSON.parse(value).state.layouts);
    },
  };
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: storage }));
  vi.stubGlobal("localStorage", storage);
  try {
    const { useDesk, useBuffers } = await import("./desk");
    const { update, open } = useDesk.getState();
    expect(useDesk.getState().layouts.w.tree).toMatchObject({ direction: "down", ratio: 0.62 });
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
    for (const { w: layout, other: untouched } of writes) {
      expect(untouched).toMatchObject(other);
      const tabs = [...layout.closed, ...layout.groups.flatMap(g => g.tabs)];
      expect(tabs.map(t => t.id).sort()).toEqual(["a", "b", "c", "d"]);
      expect(layout.groups[layout.focused]).toBeDefined();
      for (const g of layout.groups) expect(g.tabs.some(t => t.id === g.active)).toBe(true);
    }
    expect(useBuffers.getState().prompts).toMatchObject({
      a: { text: "第一份" }, b: { text: "第二份" }, c: { text: "已关闭" }, f: { text: "另一工作区" },
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
