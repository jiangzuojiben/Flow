import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import {
  ChevronDown, ChevronRight, Copy, Ellipsis, File, FilePlus, Folder, FolderOpen, FolderPlus, Pencil, Search,
} from "lucide-react";
import type { WorktreeRecord } from "@flow/shared";
import { copyText, openFile, show } from "./actions";
import { renamedPath } from "./fileRename";
import { absolutePath, makeTree, visibleEntries, type FileTree, type TreeEntry } from "./fileTree";
import { Action, IconButton, Popup } from "./ui";
import { useFiles } from "./useFiles";

type Menu = { x: number; y: number; target: HTMLElement; close: () => void; entry?: TreeEntry; alignEnd: boolean };
type Controls = {
  wt: WorktreeRecord;
  expanded: Set<string>;
  filter: boolean;
  reveal?: string;
  menu?: Menu;
  toggle: (path: string) => void;
  openMenu: (event: MouseEvent<HTMLElement>, entry?: TreeEntry) => void;
};

function rename(wt: WorktreeRecord, entry: TreeEntry) {
  show({ type: "renameEntry", wt, path: entry.path, directory: !!entry.children });
}

function revealRow(row: HTMLButtonElement | null) {
  row?.scrollIntoView({ block: "nearest" });
}

function Branch({ tree, controls, level = 0 }: { tree: FileTree; controls: Controls; level?: number }) {
  const { wt, expanded, filter, reveal, menu, toggle, openMenu } = controls;
  const [limit, setLimit] = useState(220);
  const sorted = useMemo(() => [...tree.values()].sort((a, b) =>
    Number(!!b.children) - Number(!!a.children) || a.name.localeCompare(b.name)), [tree]);
  const visible = visibleEntries(sorted, limit, reveal);
  return <>{visible.map(entry => {
    const { name, path, children } = entry;
    const open = filter || expanded.has(path);
    return <div key={path}>
      <div className="hover-row tree-entry">
        <button className="file-row" style={{ paddingLeft: 10 + level * 13 }} title={path} ref={path === reveal ? revealRow : undefined}
          aria-expanded={children ? open : undefined}
          onContextMenu={e => openMenu(e, entry)}
          onKeyDown={e => {
            if (e.key === "F2" && !e.nativeEvent.isComposing) { e.preventDefault(); rename(wt, entry); }
          }}
          onClick={() => children ? toggle(path) : openFile(wt.id, path)}>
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
  const { paths, directories, loading, error, truncated, change } = useFiles(wt.id, refresh, true);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(new Set<string>());
  const [menu, setMenu] = useState<Menu>();
  const [reveal, setReveal] = useState<string>();
  const lastChange = useRef(change?.id);
  const tree = useMemo(() => makeTree(paths, directories, query), [paths, directories, query]);
  useEffect(() => {
    if (!change || lastChange.current === change.id) return;
    lastChange.current = change.id;
    const { path, from, directory } = change.payload;
    if (typeof path !== "string") return;
    setQuery("");
    setReveal(path);
    setExpanded(previous => {
      const next = new Set([...previous].map(p => typeof from === "string" && directory === true
        ? renamedPath(p, { from, path, directory }) : p));
      for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) next.add(path.slice(0, i));
      return next;
    });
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
    <div className="filter-input"><Search size={14}/><input value={query} aria-label="筛选文件" placeholder="筛选文件"
      onChange={e => { setQuery(e.target.value); setReveal(undefined); }}/></div>
    <div className="inspector-scroll" onContextMenu={e => openMenu(e)}>
      {tree.size ? <Branch tree={tree} controls={{ wt, expanded, filter: !!query, reveal, menu, toggle, openMenu }}/> :
        <p className="empty-note">{loading ? "正在读取…" : error || (query ? "没有匹配的文件" : "右键新建文件或目录")}</p>}
      {truncated && <p className="empty-note">最多列出 20,000 个文件和 20,000 个目录</p>}
    </div>
    {menu && <Popup context={menu} label={entry?.name ?? "资源管理器操作"} trigger={null}
      align={menu.alignEnd ? "end" : "start"} width={186}>
      <Action icon={<FilePlus/>} onClick={() => show({ type: "newFile", wt, parent })}>新建文件</Action>
      <Action icon={<FolderPlus/>} onClick={() => show({ type: "newDirectory", wt, parent })}>新建目录</Action>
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
