import { Ban, Check, Pin, PinOff } from "lucide-react";
import { desk } from "./actions";
import { setTabAppearance, tabColor, tabColors, type TabAppearance } from "./tabAppearance";
import type { Tab } from "./tabs";
import { Action } from "./ui";

export function TabOptions({ wtId, tab }: { wtId: string; tab: Tab }) {
  const selected = tabColor(tab);
  const change = (patch: TabAppearance) => desk().update(wtId, layout => setTabAppearance(layout, tab.id, patch));
  return <>
    <Action icon={tab.pinned ? <PinOff/> : <Pin/>} onClick={() => change({ pinned: !tab.pinned })}>
      {tab.pinned ? "取消置顶标签页" : "置顶标签页"}
    </Action>
    <div className="menu-title">标签颜色{selected && " · " + selected.name}</div>
    <div className="tab-colors" role="group" aria-label="标签颜色">
      <button type="button" role="menuitemradio" data-close aria-checked={!selected} title="清除标签颜色"
        aria-label="清除标签颜色" onClick={() => change({ color: undefined })}><Ban size={15}/></button>
      {tabColors.map(color => <button type="button" role="menuitemradio" data-close key={color.id}
        aria-label={color.name} title={color.name} aria-checked={selected === color}
        onClick={() => change({ color: color.id })}>
        <span style={{ background: color.value }}>{selected === color && <Check size={12} strokeWidth={3}/>}</span>
      </button>)}
    </div>
  </>;
}
