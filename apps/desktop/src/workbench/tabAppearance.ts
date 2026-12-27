import type { Layout, Tab } from "./tabs";

export const tabColors = [
  { id: "blue", name: "蓝色", value: "#77b5ff" },
  { id: "purple", name: "紫色", value: "#bc9aff" },
  { id: "pink", name: "粉色", value: "#f295c5" },
  { id: "red", name: "红色", value: "#ff8585" },
  { id: "orange", name: "橙色", value: "#ffa567" },
  { id: "yellow", name: "黄色", value: "#f2d06b" },
  { id: "green", name: "绿色", value: "#80d7a5" },
  { id: "teal", name: "青色", value: "#6dd4db" },
] as const;

export type TabAppearance = { pinned?: boolean; color?: typeof tabColors[number]["id"] };

export function tabColor(tab: TabAppearance) {
  return tabColors.find(color => color.id === tab.color);
}

// Only carry these local fields across a draft/session or closed/open boundary.
export function tabAppearance(tab: TabAppearance): TabAppearance {
  return { pinned: tab.pinned === true ? true : undefined, color: tabColor(tab)?.id };
}

export function pinnedFirst(tabs: Tab[]) {
  return tabs.toSorted((a, b) => Number(b.pinned === true) - Number(a.pinned === true));
}

export function setTabAppearance(layout: Layout, id: string, change: TabAppearance): Layout {
  const groups = layout.groups.map(group => {
    if (!group.tabs.some(tab => tab.id === id)) return group;
    const tabs = group.tabs.map(tab => tab.id === id ? { ...tab, ...change } : tab);
    return { ...group, tabs: pinnedFirst(tabs) };
  });
  return { ...layout, groups };
}
