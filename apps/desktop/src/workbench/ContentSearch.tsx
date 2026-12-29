import { useId, useLayoutEffect, useRef, useState } from "react";
import { CaseSensitive, ChevronDown, ChevronRight, FileText, ListFilter, Regex, Search, WholeWord, X } from "lucide-react";
import type { WorkspaceMatch } from "@flow/shared";
import { openFile, selected } from "./actions";
import { useDesk } from "./desk";
import { searchSelection } from "./searchSelection";
import { IconButton } from "./ui";
import { inputMethodActive } from "./inputMethod";
import { emptySearch, useInspectorMemory, type InspectorMemory, type SearchFields } from "./inspectorMemory";
import { useContentResults } from "./useContentResults";
import "./contentSearch.css";

const toggles = [
  ["caseSensitive", "区分大小写", CaseSensitive],
  ["wholeWord", "全词匹配", WholeWord],
  ["useRegex", "使用正则表达式", Regex],
] as const;

function Preview({ match }: { match: WorkspaceMatch }) {
  const { preview, previewOffset, matchLength, column } = match;
  if (previewOffset === undefined || matchLength === undefined) return <>{preview}</>;
  const end = previewOffset + matchLength;
  // Keep indentation from pushing the hit out of a narrow sidebar.
  const prefix = preview.slice(0, previewOffset).trimStart().replace(/[ \t]+/g, " ");
  return <>
    {column && column - 1 > previewOffset ? "…" : ""}{prefix}
    <mark>{preview.slice(previewOffset, end)}</mark>{preview.slice(end)}
  </>;
}

export function ContentSearch({ wtId, refresh }: { wtId: string; refresh: number }) {
  const { key, saved } = useInspectorMemory(wtId);
  return <SearchPanel key={key} wtId={wtId} refresh={refresh} saved={saved}/>;
}

function SearchPanel({ wtId, refresh, saved }: { wtId: string; refresh: number; saved: InspectorMemory }) {
  const [fields, update] = useState(saved.fields);
  const [expanded, expand] = useState(saved.filtersOpen);
  const [active, setActive] = useState(saved.active);
  const [collapsed, collapse] = useState(new Set<string>());
  const [jumpError, setJumpError] = useState("");
  useLayoutEffect(() => {
    saved.fields = fields;
    saved.active = active;
    saved.filtersOpen = expanded;
  }, [saved, fields, active, expanded]);
  const setFields = (next: SearchFields) => {
    update(next);
    setActive(undefined);
    collapse(new Set());
    setJumpError("");
  };
  const [composing, setComposing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const filtersId = useId();
  const errorId = useId();
  const { query, includePattern, excludePattern } = fields;
  const summary = [includePattern.trim() && "包含 " + includePattern.trim(), excludePattern.trim() && "排除 " + excludePattern.trim()]
    .filter(Boolean).join(" · ");
  const clear = () => {
    setFields(emptySearch());
    expand(false);
    input.current?.focus();
  };
  let error = "";
  if (!composing && query.length > 4096) error = "搜索内容不能超过 4,096 个字符。";
  else if (!composing && fields.useRegex && query) {
    try { new RegExp(query, "u"); }
    catch { error = "正则表达式无效，请检查括号、转义符或量词。"; }
  }
  const enabled = !composing && !error && !!query.trim();
  const { result, busy, error: loadError, more, cancel } = useContentResults(wtId, enabled ? fields : undefined, refresh, saved);
  const matches = result?.matches ?? [];
  const groups = new Map<string, WorkspaceMatch[]>();
  for (const match of matches) {
    const group = groups.get(match.path);
    if (group) group.push(match);
    else groups.set(match.path, [match]);
  }
  const visible = matches.filter(m => !collapsed.has(m.path));
  const current = visible.findIndex(m => m.path === active?.path && m.line === active.line && m.column === active.column);
  const activate = (match: WorkspaceMatch) => {
    const { path, line, column } = match;
    setActive({ path, line, column, index: matches.indexOf(match) });
  };
  const resultsId = useId();
  const activeId = resultsId + "-hit-" + current;
  useLayoutEffect(() => {
    if (current >= 0) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [current, activeId, active]);
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), [fields, refresh, composing]);
  const jump = (match: WorkspaceMatch, button?: HTMLButtonElement) => {
    activate(match);
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    setJumpError("");
    const fail = () => {
      if (signal.aborted) return;
      setJumpError("无法确认原匹配位置，请检查未保存的更改或重新搜索。");
      button?.focus();
    };
    const selection = searchSelection({ match, fields, signal, fail, keepFocus: !button });
    if (!selection) return fail();
    openFile(wtId, match.path, match.line, selection);
    // A pending cold open must not replay when the user returns to its tab.
    const unsubscribe = useDesk.subscribe(() => {
      const { wt, tab } = selected();
      if (wt?.id !== wtId || tab?.kind !== "file" || tab.selection !== selection) controller.abort();
    });
    signal.addEventListener("abort", unsubscribe, { once: true });
  };

  return <>
    <div className="content-search" onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}>
      <div className="filter-input search-query">
        <Search size={14}/>
        <input autoFocus ref={input} value={query} spellCheck={false} aria-label="搜索文件内容" placeholder="搜索文件内容"
          aria-invalid={!!error} aria-describedby={error ? errorId : undefined}
          role="combobox" aria-haspopup="tree" aria-controls={resultsId} aria-expanded={!!matches.length}
          aria-activedescendant={current >= 0 ? activeId : undefined}
          onKeyDown={e => {
            if (composing || inputMethodActive(e.nativeEvent)) return;
            if (e.key === "Escape") return setFields({ ...fields, query: "" });
            if (!visible.length || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
            if (e.key === "Enter") {
              e.preventDefault();
              if (!e.repeat) jump(visible[Math.max(0, current)]);
            } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              const next = e.key === "ArrowDown" ? current + 1 : current < 0 ? visible.length - 1 : current - 1;
              activate(visible[Math.max(0, Math.min(visible.length - 1, next))]);
            }
          }}
          onChange={e => setFields({ ...fields, query: e.target.value })}/>
        {(query || summary || toggles.some(([key]) => fields[key])) &&
          <IconButton label="清空搜索" onClick={clear}><X/></IconButton>}
        {toggles.map(([key, label, Icon]) =>
          <IconButton key={key} label={label} aria-pressed={fields[key]} onMouseDown={e => e.preventDefault()}
            onClick={() => setFields({ ...fields, [key]: !fields[key] })}><Icon/></IconButton>)}
        <IconButton label="筛选搜索路径" aria-expanded={expanded} aria-controls={filtersId}
          className={summary ? "has-filters" : ""} onClick={() => expand(!expanded)}><ListFilter/></IconButton>
      </div>
      {error && <p id={errorId} className="search-error" role="alert">{error}</p>}
      <div id={filtersId} hidden={!expanded}>
        <label className="filter-input">包含路径<input value={includePattern} placeholder="例如 *.ts, src/**" spellCheck={false}
          onChange={e => setFields({ ...fields, includePattern: e.target.value, includeDirectory: undefined })}/></label>
        <label className="filter-input">排除路径<input value={excludePattern} placeholder="例如 *.test.ts, dist/**" spellCheck={false}
          onChange={e => setFields({ ...fields, excludePattern: e.target.value })}/></label>
      </div>
      {!expanded && summary && <button className="search-summary truncate" title={summary}
        onClick={() => expand(true)}>{summary}</button>}
    </div>
    {enabled && <p className="result-count" role="status">
      {result && <>{matches.length} 个匹配项 · {groups.size} 个文件{result.truncated && " · 部分结果"}</>}
      {busy && (result ? " · 正在加载…" : "正在搜索…")}
      {result?.reason === "limit" && " · 已达单批上限"}
      {result?.reason === "timeout" && " · 搜索超时，请缩小范围"}
      {result?.listingTruncated && " · 文件清单超过 20,000 项，请缩小范围"}
    </p>}
    {loadError && <p className="search-error" role="alert">{loadError}</p>}
    {jumpError && <p className="search-error" role="alert">{jumpError}</p>}
    {result?.nextCursor && <button className="search-summary" onClick={busy ? cancel : more}>
      {busy ? "取消加载" : "加载更多匹配项"}
    </button>}
    <div className="inspector-scroll" id={resultsId} role="tree" aria-label="正文搜索结果" aria-busy={busy}>
      {[...groups].map(([path, group]) => {
        const open = !collapsed.has(path);
        const slash = path.lastIndexOf("/");
        return <div className="search-file" key={path} role="treeitem" aria-expanded={open} aria-label={path}>
          <button className="file-row" title={path} aria-label={path + "，" + group.length + " 个匹配项"}
            aria-expanded={open} onClick={() => {
              const next = new Set(collapsed);
              if (open) next.add(path); else next.delete(path);
              collapse(next);
            }}>
            {open ? <ChevronDown/> : <ChevronRight/>}<FileText/>
            <strong className="truncate">{path.slice(slash + 1)}</strong>
            <span className="truncate">{slash < 0 ? "" : path.slice(0, slash)}</span>
            <small>{group.length}</small>
          </button>
          {open && <div role="group">{group.map(match => {
            const position = match.line + (match.column ? ":" + match.column : "");
            const location = "第 " + match.line + " 行" + (match.column ? "第 " + match.column + " 列" : "");
            const selected = match === visible[current];
            return <button key={position} role="treeitem" aria-selected={selected} id={selected ? activeId : undefined}
              className="match-row" title={path + ":" + position + "\n" + match.preview}
              aria-label={path + "，" + location + "，" + match.preview}
              onClick={event => jump(match, event.currentTarget)}>
              <span>{position}</span>
              <code className="truncate"><Preview match={match}/></code>
            </button>;
          })}</div>}
        </div>;
      })}
    </div>
  </>;
}
