import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { desk } from "./actions";
import { useDesk } from "./desk";
import { paneFrames, type PaneFrame } from "./paneFrames";
import { focusPane, resizePane } from "./paneLayout";
import type { Group, Layout } from "./tabs";
import { ResizeHandle } from "./ui";

type Props = {
  wtId: string;
  title: string;
  layout: Layout;
  children: (group: Group, index: number, focused: boolean, bounds?: PaneFrame) => ReactNode;
};

// Apply the tree's rectangles to keyed siblings. Wrapping an existing leaf in
// a new split must not remount its terminal, editor, or browser webview.
export function PaneCanvas({ wtId, title, layout, children }: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const rightOpen = useDesk(s => s.prefs.rightOpen);
  const platform = window.flowDesktop?.platform;
  const chrome = !rightOpen && (platform === "win32" || platform === "linux") ? 140 : 0;
  const tree = !layout.expanded && layout.tree;
  const frames = tree ? paneFrames(tree, size, chrome) : undefined;
  useLayoutEffect(() => {
    const frame = viewport.current!;
    const measure = () => setSize({ width: frame.clientWidth, height: frame.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    viewport.current?.querySelector(".pane.focused")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [layout.focused, layout.groups.length, layout.expanded, size]);

  return <div className={"panes pane-host" + (tree && tree.direction === "down" ? " vertical" : "")}>
    {frames?.compact && <div className="title-drag pane-title-space truncate">{title}</div>}
    <div ref={viewport} className="pane-viewport">
      <div className="pane-canvas" style={frames ? { width: frames.width, height: frames.height } : undefined}>
        {layout.groups.map((group, index) => {
          const selected = index === layout.focused;
          const focused = selected && !layout.floating?.visible;
          const bounds = frames?.panes.get(group.paneId!);
          const focus = () => { if (!selected) desk().update(wtId, l => focusPane(l, index)); };
          return <section key={group.paneId} className={"pane" + (focused ? " focused" : "")}
            aria-label={`窗格 ${index + 1}`} onFocusCapture={focus} onPointerDownCapture={focus}
            style={bounds ? { position: "absolute", left: bounds.left, top: bounds.top,
              width: bounds.width, height: bounds.height } : layout.expanded && !selected ? { display: "none" } : undefined}>
            {children(group, index, focused, bounds)}
          </section>;
        })}
        {frames?.seams.map(({ node, path, size, length, min, max, left, top, width, height }) => {
          const setRatio = (ratio: number) => desk().update(wtId, l => resizePane(l, node, ratio));
          return <div key={path} className="pane-seam" style={{ left, top, width, height }}
            onMouseDown={e => e.preventDefault()}>
            <ResizeHandle axis={node.direction === "down" ? "y" : "x"} label="调整窗格大小"
              size={size} onSize={v => {
                const next = Math.max(min, Math.min(max, v));
                if (next !== size) setRatio(next / length);
              }} reset={() => setRatio(0.5)}/>
          </div>;
        })}
      </div>
    </div>
  </div>;
}
