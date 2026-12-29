import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import {
  ChevronDown, ChevronRight, Copy, Crosshair, Ellipsis, File, FilePlus, Folder, FolderOpen, FolderPlus, Link2, Pencil, Search, SquareTerminal,
} from "lucide-react";
import type { WorktreeRecord } from "@flow/shared";
import { copyText, desk, openFile, report, show } from "./actions";
import { useDesk } from "./desk";
import { activeTab } from "./tabs";
import { directoryTerminal } from "./directoryTerminal";
import { scopeToDirectory, useInspectorMemory, type InspectorMemory } from "./inspectorMemory";
import { inputMethodActive } from "./inputMethod";
import { renamedPath } from "./fileRename";
import { absolutePath, makeTree, visibleEntries, type FileTree, type TreeEntry } from "./fileTree";
import { Action, IconButton, Popup } from "./ui";
import { useFileMatches, useFiles } from "./useFiles";
import "./explorer.css";

type Menu = { x: number; y: number; target: HTMLElement; close: () => void; entry?: TreeEntry; alignEnd: boolean };
type Controls = {
  wt: WorktreeRecord;
  expanded: Set<string>;
  filter: boolean;
  reveal?: string;
  current?: string;
  revealRow: (row: HTMLButtonElement | null) => void;
  menu?: Menu;
  toggle: (path: string) => void;
  openMenu: (event: MouseEvent<HTMLElement>, entry?: TreeEntry) => void;
};

function rename(wt: WorktreeRecord, entry: TreeEntry) {
  show({ type: "renameEntry", wt, path: entry.path, directory: !!entry.children });
}

function navigateTree(event: KeyboardEvent<HTMLDivElement>) {
  const row = event.target;
  if (!(row instanceof HTMLButtonElement) || !row.matches(".file-row") || inputMethodActive(event.nativeEvent) ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      !["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".file-row")];
  const index = rows.indexOf(row);
  const expanded = row.getAttribute("aria-expanded");
  switch (event.key) {
    case "Home": return rows[0]?.focus();
    case "End": return rows.at(-1)?.focus();
    case "ArrowUp": return rows[index - 1]?.focus();
    case "ArrowDown": return rows[index + 1]?.focus();
    case "ArrowRight":
      if (expanded === "false") row.click();
      else if (expanded && rows[index + 1]?.title.startsWith(row.title + "/")) rows[index + 1].focus();
      return;
    case "ArrowLeft":
      if (expanded === "true") row.click();
      else if (row.title.includes("/")) rows.find(r => r.title === row.title.slice(0, row.title.lastIndexOf("/")))?.focus();
  }
}

function Branch({ tree, controls, level = 0 }: { tree: FileTree; controls: Controls; level?: number }) {
  const { wt, expanded, filter, reveal, revealRow, menu, toggle, openMenu } = controls;
  const [limit, setLimit] = useState(220);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const sorted = useMemo(() => [...tree.values()].sort((a, b) =>
    Number(!!b.children) - Number(!!a.children) || a.name.localeCompare(b.name)), [tree]);
  const visible = visibleEntries(sorted, limit, reveal, expanded);
  return <>{visible.map(entry => {
    const { name, path, children } = entry;
    const open = filter ? !collapsed.has(path) : expanded.has(path);
    return <div key={path}>
      <div className="hover-row tree-entry">
        <button className="file-row" style={{ paddingLeft: 10 + level * 13 }} title={path} ref={path === reveal ? revealRow : undefined}
          aria-expanded={children ? open : undefined}
          aria-current={path === controls.current ? "true" : undefined}
          onContextMenu={e => openMenu(e, entry)}
          onKeyDown={e => {
            if (e.key === "F2" && !e.nativeEvent.isComposing) { e.preventDefault(); rename(wt, entry); }
          }}
          onClick={() => {
            if (!children) return openFile(wt.id, path);
            if (!filter) return toggle(path);
            const next = new Set(collapsed);
            if (open) next.add(path); else next.delete(path);
            setCollapsed(next);
          }}>
          {children ? open ? <><ChevronDown/><FolderOpen/></> : <><ChevronRight/><Folder/></> :
            <><span style={{ width: 13 }}/><File/></>}
          <span className="truncate">{name}</span>
        </button>
        <div className="row-tools">
          <IconButton className="row-menu" label={"更多操作 · " + path} aria-haspopup="menu"
            aria-expanded={menu?.entry?.path === path} onClick={e => openMenu(e, entry)}
            onContextMenu={e => openMenu(e, entry)}><Ellipsis/></IconButton>
        </div>
      </div>
      {children && open && (children.size ? <Branch tree={children} controls={controls} level={level + 1}/> :
        <div className="tree-empty" style={{ paddingLeft: 48 + level * 13 }} onContextMenu={e => openMenu(e, entry)}>空目录</div>)}
    </div>;
  })}
    {sorted.length > visible.length && <button className="file-row" onClick={() => setLimit(n => n + 220)}>显示更多…</button>}
  </>;
}

export function Explorer({ wt, refresh }: { wt: WorktreeRecord; refresh: number }) {
  const { key, saved } = useInspectorMemory(wt.id);
  return <FileExplorer key={key} wt={wt} refresh={refresh} saved={saved}/>;
}

function FileExplorer({ wt, refresh, saved }: { wt: WorktreeRecord; refresh: number; saved: InspectorMemory }) {
  const { paths, directories, loading, error, truncated, change } = useFiles(wt.id, refresh);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(saved.expanded);
  const [follow, setFollow] = useState(saved.follow);
  const current = useDesk(s => {
    const layout = s.layouts[wt.id];
    const group = layout?.groups[layout.focused];
    const tab = group && activeTab(group);
    return tab?.kind === "file" ? tab.path : undefined;
  });
  const [menu, setMenu] = useState<Menu>();
  const [target, setTarget] = useState<{ path: string }>();
  const reveal = target?.path;
  const revealRow = useCallback((row: HTMLButtonElement | null) => {
    if (target && row) row.scrollIntoView({ block: "nearest" });
  }, [target]);
  const lastChange = useRef(change?.id);
  // Only add a file beyond the listing cap after the index confirms exact membership.
  const missing = truncated && reveal && !paths.includes(reveal) && !directories.includes(reveal) ? reveal : undefined;
  const extra = useFileMatches(missing ? wt.id : undefined, missing ?? "");
  const confirmed = missing && extra.paths.includes(missing) ? missing : undefined;
  const tree = useMemo(() => makeTree(confirmed ? [...paths, confirmed] : paths, directories, query),
    [paths, directories, query, confirmed]);
  useLayoutEffect(() => { saved.expanded = expanded; saved.follow = follow; }, [saved, expanded, follow]);
  const locate = (path: string, from?: string) => {
    setQuery("");
    setTarget({ path });
    setExpanded(previous => {
      const next = new Set([...previous].map(p => from ? renamedPath(p, { from, path, directory: true }) : p));
      for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) next.add(path.slice(0, i));
      return next;
    });
  };
  useLayoutEffect(() => {
    if (follow && current) locate(current);
  }, [current, follow]);
  useEffect(() => {
    if (!change || lastChange.current === change.id) return;
    lastChange.current = change.id;
    const { path, from, directory } = change.payload;
    if (typeof path !== "string") return;
    locate(path, typeof from === "string" && directory === true ? from : undefined);
  }, [change]);
  const openMenu = (e: MouseEvent<HTMLElement>, entry?: TreeEntry) => {
    e.preventDefault();
    e.stopPropagation();
    const target = e.currentTarget;
    const alignEnd = e.type === "click";
    const b = target.getBoundingClientRect();
    setMenu(current => alignEnd && current?.target === target ? undefined : {
      entry, target, alignEnd, close: () => setMenu(undefined),
      x: alignEnd ? b.right : e.clientX, y: alignEnd ? b.bottom : e.clientY });
  };
  const toggle = (path: string) => {
    const next = new Set(expanded);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setExpanded(next);
  };
  const entry = menu?.entry;
  const parent = entry?.children ? entry.path : entry?.path.split("/").slice(0, -1).join("/");
  return <>
    <div className="filter-input tree-filter"><Search size={14}/><input value={query} aria-label="筛选文件" placeholder="筛选文件"
      onChange={e => { setQuery(e.target.value); setTarget(undefined); }}/>
      <IconButton label="跟随当前文件" aria-pressed={follow} onClick={() => {
        if (follow) setTarget(undefined);
        setFollow(!follow);
      }}><Link2/></IconButton>
      <IconButton label="定位当前文件" disabled={!current} onClick={() => current && locate(current)}><Crosshair/></IconButton>
    </div>
    <div className="inspector-scroll" role="group" aria-label="工作区文件" onKeyDown={navigateTree} onContextMenu={e => openMenu(e)}>
      {tree.size ? <Branch key={query} tree={tree}
        controls={{ wt, expanded, filter: !!query, reveal, revealRow, current, menu, toggle, openMenu }}/> :
        <p className="empty-note">{loading ? "正在读取…" : error || (query ? "没有匹配的文件" : "右键新建文件或目录")}</p>}
      {truncated && <p className="empty-note">最多列出 20,000 个文件和 20,000 个目录</p>}
    </div>
    {menu && <Popup context={menu} label={entry?.name ?? "资源管理器操作"} trigger={null}
      align={menu.alignEnd ? "end" : "start"} width={186}>
      <Action icon={<FilePlus/>} onClick={() => show({ type: "newFile", wt, parent })}>新建文件</Action>
      <Action icon={<FolderPlus/>} onClick={() => show({ type: "newDirectory", wt, parent })}>新建目录</Action>
      {entry?.children && <>
        <hr/>
        <Action icon={<Search/>} onClick={() => {
          scopeToDirectory(saved, entry.path);
          desk().showPanel("search", false);
        }}>在此目录中搜索</Action>
        <Action icon={<SquareTerminal/>} title={absolutePath(wt.path, entry.path)}
          onClick={() => report(directoryTerminal(wt.id, entry.path))}>在此新建终端</Action>
      </>}
      {entry && <>
        <hr/>
        <Action icon={<Copy/>} onClick={() => copyText(entry.path)}>复制相对路径</Action>
        <Action icon={<Copy/>} onClick={() => copyText(absolutePath(wt.path, entry.path))}>复制绝对路径</Action>
        <hr/>
        <Action icon={<Pencil/>} hint="F2" onClick={() => rename(wt, entry)}>重命名</Action>
      </>}
    </Popup>}
  </>;
}
