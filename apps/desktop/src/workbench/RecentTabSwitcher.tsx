import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FileDiff, FileText, Globe, History, MessageSquare, Pin, SquareTerminal, Users } from "lucide-react";
import { useFlowStore } from "../store/useFlowStore";
import { desk, selected, useOverlay } from "./actions";
import { usePreviews } from "./BrowserTab";
import { useBuffers, useDesk } from "./desk";
import { matchShortcut, shortcutLabel } from "./keybindings";
import { useNoticeTarget } from "./notifications";
import { shortcutBlocked } from "./shortcuts";
import { tabColor } from "./tabAppearance";
import { getChat, recentTabs, tabName, type Group, type Tab } from "./tabs";

type Modifier = "Control" | "Meta" | "Alt";
type Preview = { tabs: Tab[]; index: number; modifier: Modifier };

function consume(event: KeyboardEvent) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

function holdModifier(event: KeyboardEvent): Modifier | undefined {
  if (event.ctrlKey) return "Control";
  if (event.metaKey) return "Meta";
  if (event.altKey) return "Alt";
  return undefined;
}

export function RecentTabSwitcher({ wtId }: { wtId?: string }) {
  const group = useDesk(s => {
    const layout = wtId ? s.layouts[wtId] : undefined;
    return layout?.groups[layout.focused];
  });
  const [preview, setPreview] = useState<Preview>();
  const overlayBlocked = useOverlay(s => !!s.overlay);
  const noticeBlocked = useNoticeTarget(s => !!s.confirmation);
  const blocked = overlayBlocked || noticeBlocked;
  // A physical press outlives its preview, including the listener replacement
  // when the new pane, editor or terminal gets focus. A fresh down also ends
  // the previous press if another window received the missing keyup.
  const held = useRef<string | false>(false);
  const setHeld = useCallback((value: string | false) => {
    if (held.current === value) return;
    held.current = value;
    window.flowDesktop?.setSwitchTabHeld(value);
  }, []);
  useLayoutEffect(() => window.flowDesktop?.onSwitchTabEnd(() => setHeld(false)), [setHeld]);
  useLayoutEffect(() => {
    // A quick tap can finish before React renders the list. Only commit on
    // modifier release and discard the snapshot if its pane changes meanwhile.
    let pending: Preview | undefined;
    const cancel = () => {
      if (!pending) return;
      pending = undefined;
      setPreview(undefined);
    };
    const keyDown = (event: KeyboardEvent) => {
      if (pending && (event.key === "Escape" || event.code === "Escape")) {
        consume(event);
        cancel();
        return;
      }
      const action = matchShortcut(event, "global", desk().prefs.shortcuts);
      const match = action === "recentTab" || action === "reverseRecentTab";
      const sameHeld = held.current && event.code === held.current;
      if (!match && !sameHeld) {
        if (pending && !["Shift", "Control", "Meta", "Alt"].includes(event.key)) cancel();
        return;
      }
      const cycle = match && !!group && !!wtId && !blocked &&
        !shortcutBlocked(event) && !(event.target as Element)?.closest?.(".floating-terminal");
      if (!event.repeat) setHeld(cycle ? event.code : false);
      if (held.current && event.code === held.current) consume(event);
      if (!cycle || held.current !== event.code) {
        cancel();
        return;
      }
      if (group.tabs.length < 2 || event.repeat && !pending) return;
      const tabs = pending?.tabs ?? recentTabs(group);
      const index = ((pending?.index ?? 0) + (action === "reverseRecentTab" ? -1 : 1) + tabs.length) % tabs.length;
      const modifier = holdModifier(event);
      if (!modifier) {
        cancel();
        if (!event.repeat && tabs[index].id !== group.active) desk().open(wtId, tabs[index]);
        return;
      }
      pending = { tabs, index, modifier };
      setPreview(pending);
    };
    const keyUp = (event: KeyboardEvent) => {
      if (held.current && event.code === held.current) {
        setHeld(false);
        consume(event);
        return;
      }
      if (!pending || !group || !wtId || !(event.key === pending.modifier || event.code.startsWith(pending.modifier))) return;
      const target = pending.tabs[pending.index];
      cancel();
      if (shortcutBlocked(event) || selected().group !== group || target.id === group.active) return;
      consume(event);
      desk().open(wtId, target);
    };
    window.addEventListener("keydown", keyDown, true);
    window.addEventListener("keyup", keyUp, true);
    window.addEventListener("pointerdown", cancel, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", keyDown, true);
      window.removeEventListener("keyup", keyUp, true);
      window.removeEventListener("pointerdown", cancel, true);
      window.removeEventListener("blur", cancel);
      cancel();
    };
  }, [wtId, group, blocked, setHeld]);
  return preview && wtId && group && <RecentList wtId={wtId} group={group} preview={preview}/>;
}

const kinds = {
  draft: [MessageSquare, "聊天"], session: [MessageSquare, "聊天"], terminal: [SquareTerminal, "终端"],
  browser: [Globe, "浏览器"], room: [Users, "群聊"], file: [FileText, "文件"], diff: [FileDiff, "变更"], cli: [SquareTerminal, "CLI"],
} as const;

function RecentList({ wtId, group, preview }: { wtId: string; group: Group; preview: Preview }) {
  const { tabs, index, modifier } = preview;
  const snap = useFlowStore(s => s.snapshot);
  const previews = usePreviews();
  const files = useBuffers(s => s.files);
  const current = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { current.current?.scrollIntoView({ block: "nearest" }); }, [index]);
  // Distinguish several unnamed chats, shells or browser tabs by strip position.
  const counts = new Map<string, number>();
  const labels = new Map(group.tabs.map((tab, i) => {
    const title = previews[tab.id]?.title || tabName(tab, snap);
    counts.set(title, (counts.get(title) ?? 0) + 1);
    return [tab.id, { title, position: i + 1 }];
  }));
  const titles = tabs.map(tab => {
    const label = labels.get(tab.id);
    if (!label) return "";
    return counts.get(label.title) === 1 ? label.title : label.title + " · 标签 " + label.position;
  });
  const overrides = useDesk(s => s.prefs.shortcuts);
  const forward = shortcutLabel("recentTab", overrides) || "Tab";
  const reverse = shortcutLabel("reverseRecentTab", overrides);
  const release = modifier === "Control" ? "Ctrl" : modifier === "Alt" ? "Alt" : "⌘";
  return createPortal(<div className="recent-tabs">
    <header><History size={14}/>最近访问<span>{index + 1} / {tabs.length}</span></header>
    <div className="sr-only" role="status">{titles[index]}，第 {index + 1} 项，共 {tabs.length} 项</div>
    <div role="listbox" aria-label="最近访问的标签页">
      {tabs.map((tab, i) => {
        const color = tabColor(tab);
        const chat = getChat(tab, snap);
        const [Icon, kind] = kinds[chat && "surface" in chat && chat.surface === "cli" ? "cli" : tab.kind];
        const path = tab.kind === "file" || tab.kind === "diff" ? tab.path : "";
        return <div role="option" key={tab.id} ref={i === index ? current : undefined} aria-selected={i === index}
          aria-label={titles[i]} aria-current={i === 0 || undefined}>
          {tab.pinned ? <Pin size={13} color={color?.value} aria-label="已置顶"/> : <Icon size={13} color={color?.value}/>}
          <span className="truncate">{titles[i]}</span>
          {files[wtId + ":" + tab.id] && <span className="modified" title="未保存"/>}
          <small className="truncate">{path.slice(0, path.lastIndexOf("/") + 1) || kind}</small>
          {i === 0 && <small>当前</small>}
        </div>;
      })}
    </div>
    <footer>{forward} 选择{reverse ? `　${reverse} 反向` : ""}　松开 {release} 切换　Esc 取消</footer>
  </div>, document.body);
}
