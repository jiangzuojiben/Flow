import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowRightLeft, FilePlus, FileText, Globe, Plus, Search } from "lucide-react";
import type { WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { desk, fail, newBrowser, newFile, openFileAt, openFileInPane, selected } from "./actions";
import { usePreviews } from "./previews";
import { useDesk } from "./desk";
import { originPane, searchTabEntries, tabOrigin, type TabSearchRow } from "./tabSearch";
import { Popup } from "./ui";
import { useFileMatches } from "./useFiles";
import { useFileOpen } from "./useFileOpen";
import "./newTabMenu.css";

type Props = { wt: WorktreeRecord; index: number; children: ReactNode };
const actions = {
  tab: { icon: ArrowRightLeft, label: "切换标签" },
  file: { icon: FileText, label: "打开文件" },
  create: { icon: FilePlus, label: "新建文件…" },
  url: { icon: Globe, label: "打开网址" },
};

function TabSearch({ wt, index, children, close }: Props & { close: () => void }) {
  const snapshot = useFlowStore(s => s.snapshot);
  const serverUrl = useFlowStore(s => s.serverUrl);
  const layout = useDesk(s => s.layouts[wt.id]);
  const previews = usePreviews();
  const [origin] = useState(() => tabOrigin(wt, layout.groups, index));
  const pane = originPane(origin, wt, layout);
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const { paths, loading, error, truncated, refresh, recent } = useFileMatches(query.trim() ? wt.id : undefined, query);
  const checking = useFileOpen(wt.id, query);
  const { rows, message } = useMemo(() => searchTabEntries(query, {
    groups: layout.groups, index: pane, snapshot, previews, root: wt.path, paths, recent, loading, error, truncated,
    serverUrl, rendererUrl: location.href, canPreview: Boolean(window.flowDesktop?.onPreviewShortcut),
  }), [query, layout.groups, pane, snapshot, previews, wt.path, paths, recent, loading, error, truncated, serverUrl]);
  const active = selection ? rows.findIndex(row => row.key === selection) : rows.length ? 0 : -1;
  useLayoutEffect(() => {
    if (pane < 0) close();
  }, [pane, close]);
  useLayoutEffect(() => {
    // Pin the actual destination. A disappearing tab must not hand Enter to a URL or another result.
    if (!selection && rows.length) setSelection(rows[0].key);
  }, [selection, rows]);
  useLayoutEffect(() => {
    list.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  }, [active, query]);

  const choose = (row: TabSearchRow) => {
    if (row.kind === "file") {
      setSelection(row.key);
      return void checking.open(row.path, () => {
        openFileInPane(origin, row.path, row.line, row.column);
        close();
      });
    }
    checking.reset();
    const current = selected();
    const target = originPane(origin, current.wt, current.layout);
    if (target < 0 || !current.layout) return close();
    if (row.kind === "tab") {
      const tab = current.layout.groups.flatMap(g => g.tabs).find(t => t.id === row.id);
      if (tab?.kind === "file" && row.line) openFileAt(wt.id, tab.path, row.line, row.column);
      else if (tab) desk().open(wt.id, tab);
    } else if (row.kind === "create") newFile(false, target, row.path);
    else {
      try { newBrowser(target, row.url); } catch (e) { fail(e); }
    }
    close();
  };

  return <>
    <div className="filter-input tab-search-field">
      <Search size={14}/>
      <input data-focus data-menu-input role="combobox" aria-label="搜索标签、文件或网址"
        aria-autocomplete="list" aria-expanded={!!rows.length} aria-controls={rows.length ? listId : undefined}
        aria-activedescendant={active >= 0 ? listId + "-" + active : undefined}
        placeholder="搜索标签、文件路径或网址" autoComplete="off" spellCheck={false}
        value={query} onChange={e => { setQuery(e.target.value); setSelection(undefined); }}
        onCompositionStart={e => { e.currentTarget.dataset.composing = "true"; }}
        onCompositionEnd={e => { delete e.currentTarget.dataset.composing; }}
        onBlur={e => { delete e.currentTarget.dataset.composing; }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.keyCode === 229 || e.currentTarget.dataset.composing) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const down = e.key === "ArrowDown";
            if (!query.trim()) {
              const buttons = list.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
              if (buttons?.length) buttons[down ? 0 : buttons.length - 1].focus();
            } else if (rows.length) {
              const next = active < 0 ? (down ? 0 : rows.length - 1) : (active + (down ? 1 : -1) + rows.length) % rows.length;
              checking.reset();
              setSelection(rows[next].key);
            }
          }
          if (e.key === "Enter") {
            e.preventDefault();
            if (!e.repeat && active >= 0) choose(rows[active]);
          }
        }}/>
      <kbd>Esc</kbd>
    </div>
    <div ref={list} className="tab-search-body">
      {!query.trim() ? children : <>
        {!!rows.length && <div role="listbox" id={listId} aria-label="标签、文件和网址">
          {rows.map((row, i) => {
            const { icon: Icon, label } = actions[row.kind];
            return <button type="button" key={row.key} role="option" id={listId + "-" + i} tabIndex={-1}
              className="menu-row" aria-selected={i === active} title={row.title + " · " + row.detail}
              onMouseDown={e => e.preventDefault()} onMouseMove={e => { if (e.movementX || e.movementY) setSelection(row.key); }}
              onClick={() => choose(row)}>
              <Icon/><span className="truncate">{row.title}<small className="truncate">{row.detail}</small></span>
              <kbd>{label}</kbd>
            </button>;
          })}
        </div>}
        {checking.status && <p className="menu-note" role="status">
          {checking.status.error ? <>{checking.status.error}　<button className="underline" onClick={checking.status.retry}>重试</button>　<button className="underline" onClick={() => {
            checking.reset(); setSelection(undefined); refresh();
          }}>刷新文件清单</button></> : "正在打开文件…"}
        </p>}
        {message && <p className="menu-note" role="status">{message}</p>}
        {!!rows.length && active < 0 && <p className="menu-note" role="status">结果已更新，请重新选择</p>}
      </>}
    </div>
  </>;
}

export function NewTabMenu(props: Props) {
  return <Popup label="新标签页" className="icon-btn add-tab" trigger={<Plus/>} width={356} restoreFocus>
    {close => <TabSearch {...props} close={close}/>}
  </Popup>;
}
