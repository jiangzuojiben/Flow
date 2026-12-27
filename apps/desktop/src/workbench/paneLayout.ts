import type { Direction, Group, Layout } from "./tabs";

// Leaves reference groups, never tabs. The group array stays in reading order
// so existing workbench actions and the v1 storage format can keep using it.
export type PaneNode = string | PaneSplit;
export type PaneSplit = { direction: Direction; ratio: number; first: PaneNode; second: PaneNode };

function ratio(value: number) {
  return Number.isFinite(value) ? Math.max(0.15, Math.min(0.85, value)) : 0.5;
}

function restoreTree(layout: Layout, ids: string[]): PaneNode {
  let next = 0;
  let splits = ids.length - 1;
  function read(node: PaneNode | undefined, depth: number): PaneNode | undefined {
    if (typeof node === "string") return node === ids[next++] ? node : undefined;
    // Bound work on corrupt persisted data before descending into either child.
    if (!node || typeof node !== "object" || --splits < 0 || depth > 128 ||
        (node.direction !== "right" && node.direction !== "down")) return;
    const first = read(node.first, depth + 1);
    const second = first && read(node.second, depth + 1);
    if (first && second) return { ...node, first, second, ratio: ratio(node.ratio) };
  }
  const saved = read(layout.tree, 0);
  if (saved && next === ids.length) return saved;

  // A v1 pair has only direction/ratio. If a newer tree is unreadable, keep
  // every group and its tabs, rebuilding only the missing geometry.
  function build(start: number, end: number): PaneNode {
    if (end - start === 1) return ids[start];
    const middle = Math.floor((start + end) / 2);
    return {
      direction: layout.direction === "down" ? "down" : "right",
      ratio: start === 0 && end === ids.length ? ratio(layout.ratio) : 0.5,
      first: build(start, middle), second: build(middle, end),
    };
  }
  return build(0, ids.length);
}

function withTree(layout: Layout, node?: PaneNode): Layout {
  const tree = typeof node === "object" ? node : undefined;
  return {
    ...layout, tree, direction: tree?.direction ?? (layout.direction === "down" ? "down" : "right"),
    ratio: tree?.ratio ?? ratio(layout.ratio), expanded: !!tree && layout.expanded === true,
  };
}

/** Remove empty leaves together, retaining focus by identity. When the focused
 * leaf disappears, prefer the sibling touching its edge over an unrelated pane. */
export function normalizePanes(layout: Layout): Layout {
  if (!layout.groups.length) return withTree({ ...layout, focused: 0 });
  const seen = new Set<string>();
  const all = layout.groups.map(group => {
    let paneId = group.paneId;
    if (typeof paneId !== "string" || !paneId || seen.has(paneId)) paneId = crypto.randomUUID();
    seen.add(paneId);
    return { ...group, paneId };
  });
  const root = restoreTree(layout, all.map(g => g.paneId));
  const groups = all.filter(g => g.tabs.length);
  const live = new Set(groups.map(g => g.paneId));
  const index = Number.isInteger(layout.focused) ? Math.max(0, Math.min(layout.focused, all.length - 1)) : 0;
  if (groups.length === all.length) return withTree({ ...layout, groups, focused: index }, root);
  const selected = all[index].paneId;
  function prune(node: PaneNode): { tree?: PaneNode; focus?: string } {
    if (typeof node === "string") return {
      tree: live.has(node) ? node : undefined, focus: node === selected ? node : undefined,
    };
    const a = prune(node.first);
    const b = prune(node.second);
    let focus = a.focus ?? b.focus;
    if (a.tree && b.tree) return { tree: { ...node, first: a.tree, second: b.tree }, focus };
    const tree = a.tree ?? b.tree;
    if (tree && focus && !live.has(focus)) {
      let edge = tree;
      while (typeof edge !== "string") {
        edge = a.tree && edge.direction === node.direction ? edge.second : edge.first;
      }
      focus = edge;
    }
    return { tree, focus };
  }
  const { tree, focus } = prune(root);
  const focused = Math.max(0, groups.findIndex(g => g.paneId === focus));
  return withTree({ ...layout, groups, focused }, tree);
}

function replace(node: PaneNode, target: PaneNode, replacement: PaneSplit): PaneNode {
  if (node === target) return replacement;
  if (typeof node === "string") return node;
  const first = replace(node.first, target, replacement);
  const second = replace(node.second, target, replacement);
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

export function insertPane(layout: Layout, group: Group, direction: Direction, index: number): Layout {
  const first = layout.groups[index].paneId!;
  const second = group.paneId ?? crypto.randomUUID();
  const tree = replace(layout.tree ?? first, first, { first, second, direction, ratio: 0.5 });
  const groups = layout.groups.slice();
  groups.splice(index + 1, 0, { ...group, paneId: second });
  return withTree({ ...layout, groups, focused: index + 1, expanded: false }, tree);
}

export function resizePane(layout: Layout, target: PaneSplit, value: number): Layout {
  if (!layout.tree) return layout;
  return withTree(layout, replace(layout.tree, target, { ...target, ratio: ratio(value) }));
}

export function focusPane(layout: Layout, focused: number): Layout {
  return layout.groups[focused] && focused !== layout.focused ? { ...layout, focused } : layout;
}

export function cyclePane(layout: Layout, step: 1 | -1): Layout {
  const count = layout.groups.length;
  return count > 1 ? focusPane(layout, (layout.focused + count + step) % count) : layout;
}

export function expandPane(layout: Layout): Layout {
  return layout.groups.length > 1 ? { ...layout, expanded: !layout.expanded } : layout;
}
