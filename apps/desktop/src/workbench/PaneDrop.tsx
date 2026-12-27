import { useState, type DragEvent } from "react";
import { desk } from "./actions";
import { moveTab, moveToSplit, type Direction, type Group } from "./tabs";

export const tabDragType = "application/x-flow-tab";

type Props = { wtId: string; id: string; index: number; group: Group; done: () => void };

/** Only cover surfaces during an internal tab drag. File drops still reach
 * the composer, and a webview cannot consume an in-progress tab move. */
export function PaneDrop({ wtId, id, index, group, done }: Props) {
  const [hover, setHover] = useState<Direction | "center">();
  const same = group.tabs.some(t => t.id === id);
  const target = (event: DragEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - box.left) / box.width;
    const y = (event.clientY - box.top) / box.height;
    if (Math.max(x, y) > 0.75 && (!same || group.tabs.length > 1)) return x > y ? "right" : "down";
    return same ? undefined : "center";
  };
  return <div className="pane-drop" data-target={hover} onDragLeave={() => setHover(undefined)}
    onDragOver={event => {
      if (!event.dataTransfer.types.includes(tabDragType)) return;
      event.preventDefault();
      const at = target(event);
      event.dataTransfer.dropEffect = at ? "move" : "none";
      setHover(at);
    }}
    onDrop={event => {
      event.preventDefault();
      done();
      const at = target(event);
      if (!at || event.dataTransfer.getData(tabDragType) !== id) return;
      desk().update(wtId, l => at === "center" ? moveTab(l, id, index) : moveToSplit(l, id, index, at));
    }}/>
}
