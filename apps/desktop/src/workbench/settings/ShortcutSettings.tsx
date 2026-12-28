import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Pencil, RotateCcw, Search, X } from "lucide-react";
import { useDesk } from "../desk";
import { useDraftStatus } from "../promptDrafts";
import {
  editShortcut, formatKey, scopeNames, shortcutFromEvent, shortcutIds, shortcutLabel,
  shortcutListLabel, shortcuts, shortcutScopes, type ShortcutId, type ShortcutOverrides, type ShortcutScope,
} from "../keybindings";
import { inputMethodActive } from "../inputMethod";
import { IconButton } from "../ui";
import "./shortcuts.css";

type Filter = ShortcutScope | "all" | "changed";
const filters = { all: "全部", ...scopeNames, changed: "已修改" };
const normalize = (text: string) => text.toLowerCase().replace(/[\s+]/g, "").replaceAll("⇧", "shift");

export function ShortcutSettings({ openChat }: { openChat: () => void }) {
  const overrides = useDesk(s => s.prefs.shortcuts);
  const preferencesError = useDraftStatus(s => s.preferencesError);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [recording, setRecording] = useState<ShortcutId>();
  const [error, setError] = useState<{ id: ShortcutId; text: string }>();
  const [confirmReset, setConfirmReset] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const warning = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    warning.current?.closest(".shortcut-row")?.scrollIntoView({ block: "nearest" });
  }, [error]);

  const save = (next: ShortcutOverrides) => {
    setRecording(undefined);
    setError(undefined);
    setConfirmReset(false);
    try {
      useDesk.getState().configure({ shortcuts: next });
      setStorageError(false);
    } catch {
      // Zustand updates in memory before it writes the local profile.
      setStorageError(true);
    }
  };
  const change = (id: ShortcutId, key: string | null | undefined) => {
    const result = editShortcut(overrides, id, key);
    if (result.next) save(result.next);
    else setError({ id, text: result.error });
  };
  const record = (e: KeyboardEvent<HTMLButtonElement>, id: ShortcutId) => {
    if (recording !== id || inputMethodActive(e.nativeEvent)) return;
    if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    if (e.key === "Escape") {
      setRecording(undefined);
      setError(undefined);
      return;
    }
    const key = shortcutFromEvent(e.nativeEvent);
    if (key) change(id, key);
  };
  const term = normalize(query);
  const visible = shortcutIds.filter(id => {
    const { label, scope } = shortcuts[id];
    if (filter === "changed" ? overrides[id] === undefined : filter !== "all" && scope !== filter) return false;
    return !term || [label, scopeNames[scope], shortcutListLabel(id, overrides), shortcutListLabel(id, {})]
      .some(text => normalize(text).includes(term));
  });
  const changed = Object.keys(overrides).length;
  return <div className="shortcut-settings">
    <p>点击快捷键后按下新组合，按 Esc 取消。终端、编辑器和网页可以使用相同的按键。</p>
    <div className="shortcut-tools">
      <div className="pref-line">
        <label className="pref-search shortcut-search">
          <Search size={15}/><input aria-label="搜索快捷键" value={query} placeholder="搜索动作或按键"
            onChange={e => setQuery(e.target.value)} onKeyDown={e => {
              if (e.key === "Escape" && query && !inputMethodActive(e.nativeEvent)) { e.preventDefault(); setQuery(""); }
            }}/>
        </label>
        <button className="secondary" disabled={!changed} onClick={() => setConfirmReset(true)}>
          <RotateCcw size={13}/>恢复全部默认值
        </button>
      </div>
      <div className="shortcut-filters" role="group" aria-label="筛选快捷键">
        {(Object.keys(filters) as Filter[]).map(value =>
          <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>
            {filters[value]}{value === "changed" && <small>{changed}</small>}
          </button>)}
      </div>
      {confirmReset && <div className="shortcut-confirm">
        <span>将恢复全部 {changed} 项修改，确定继续？</span>
        <button className="secondary" onClick={() => setConfirmReset(false)}>取消</button>
        <button className="primary" onClick={() => save({})}>确认恢复</button>
      </div>}
      {(storageError || preferencesError) && <p role="alert" className="error-text">无法写入本机偏好，修改仅在本次打开时生效。</p>}
    </div>
    {!visible.length && <p className="empty-note">{filter === "changed" && !changed ? "所有快捷键均为默认值" : "没有匹配的快捷键"}</p>}
    {shortcutScopes.map(scope => {
      const rows = visible.filter(id => shortcuts[id].scope === scope);
      if (!rows.length) return null;
      return <section className="pref-section" key={scope}>
        <h2>{scopeNames[scope]}</h2>
        <div className="pref-card">{rows.map(id => {
          const { label } = shortcuts[id];
          const key = shortcutLabel(id, overrides);
          const defaults = shortcutListLabel(id, {}) || "未设置";
          const active = recording === id;
          const modified = overrides[id] !== undefined;
          const message = error?.id === id ? error.text : undefined;
          return <div key={id} className="shortcut-row" role="group" aria-label={label}>
            <div className="pref-row">
              <div>{label}
                {modified && <small>默认 {defaults}</small>}
                {!modified && shortcuts[id].keys.length > 1 && <small>也可使用 {shortcuts[id].keys.slice(1).map(k => formatKey(k)).join(" / ")}</small>}
                {!modified && id === "toggleRight" && <small>在网页中保留给地址栏，选中消息正文时保留给引用操作</small>}
                {!modified && id === "help" && <small>在终端和编辑器中保留给当前应用</small>}
                {id === "save" && <small>也用于保存工作流</small>}
              </div>
              <button className="shortcut-record" aria-pressed={active} aria-label={"录制「" + label + "」的快捷键"}
                aria-describedby={message ? "shortcut-error-" + id : undefined}
                title={active ? "按 Esc 取消录制" : "录制快捷键"} onKeyDown={e => record(e, id)}
                onBlur={() => { if (active) setRecording(undefined); }}
                onClick={e => {
                  e.currentTarget.focus();
                  setRecording(active ? undefined : id);
                  setError(undefined);
                  setConfirmReset(false);
                }}>
                {active ? "请按组合键…" : <><kbd>{key || "未设置"}</kbd><Pencil size={12}/></>}
              </button>
              <IconButton label={"清除「" + label + "」的快捷键"} disabled={!key} onClick={() => change(id, null)}><X/></IconButton>
              <IconButton label={"恢复「" + label + "」的默认值"} title={"恢复默认值 " + defaults} disabled={!modified}
                onClick={() => change(id, undefined)}><RotateCcw/></IconButton>
            </div>
            {message && <p ref={warning} className="pref-warning" id={"shortcut-error-" + id} role="alert">{message}</p>}
          </div>;
        })}</div>
      </section>;
    })}
    <p>发送快捷键可在<button className="underline" onClick={openChat}>聊天与输入</button>中调整。</p>
  </div>;
}
