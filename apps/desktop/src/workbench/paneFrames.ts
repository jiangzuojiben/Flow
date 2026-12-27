import type { PaneNode, PaneSplit } from "./paneLayout";

type Size = { width: number; height: number };
type Frame = Size & { left: number; top: number };
export type PaneFrame = Frame & { topRight: boolean };
export type Seam = Frame & {
  node: PaneSplit; path: string; size: number; length: number; min: number; max: number;
};

// Keep the tab strip and its actions reachable. If the whole tree no longer
// fits, scroll the canvas instead of overwriting the user's saved ratios.
const minimum = { width: 180, height: 180 };

export function paneFrames(root: PaneSplit, viewport: Size, chrome: number) {
  const minima = new Map<PaneNode, Size>();
  const panes = new Map<string, PaneFrame>();
  const seams: Seam[] = [];
  function measure(node: PaneNode, inset: number): Size {
    let size = { width: minimum.width + inset, height: minimum.height };
    if (typeof node !== "string") {
      const down = node.direction === "down";
      const a = measure(node.first, down ? inset : 0);
      const b = measure(node.second, down ? 0 : inset);
      size = {
        width: down ? Math.max(a.width, b.width) : a.width + b.width,
        height: down ? a.height + b.height : Math.max(a.height, b.height),
      };
    }
    minima.set(node, size);
    return size;
  }
  let min = measure(root, chrome);
  const compact = chrome > 0 && viewport.width < min.width;
  if (compact) min = measure(root, 0);
  const width = Math.max(viewport.width, min.width);
  const height = Math.max(viewport.height, min.height);

  function place(node: PaneNode, frame: Frame, path: string, topRight: boolean) {
    if (typeof node === "string") {
      panes.set(node, { ...frame, topRight });
      return;
    }
    const down = node.direction === "down";
    const axis = down ? "height" : "width";
    const start = down ? "top" : "left";
    const length = frame[axis];
    const min = minima.get(node.first)![axis];
    const max = length - minima.get(node.second)![axis];
    const size = Math.max(min, Math.min(max, Math.round(length * node.ratio)));
    const boundary = frame[start] + size;
    seams.push({ ...frame, [start]: boundary - 1, [axis]: 1, node, path, size, length, min, max });
    place(node.first, { ...frame, [axis]: size }, path + "0", topRight && down);
    place(node.second, { ...frame, [start]: boundary, [axis]: length - size }, path + "1", topRight && !down);
  }
  place(root, { left: 0, top: 0, width, height }, "", true);
  return { panes, seams, width, height, compact };
}
