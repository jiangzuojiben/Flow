import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { CaseSensitive, ChevronDown, ChevronRight, FileText, ListFilter, Regex, Search, WholeWord, X } from "lucide-react";
import type { FlowCommandResultMap, WorkspaceMatch } from "@flow/shared";
import { flow, openFile, selected } from "./actions";
import { useDesk } from "./desk";
import { searchSelection } from "./searchSelection";
import { IconButton } from "./ui";
import "./contentSearch.css";

const initial = {
  query: "", caseSensitive: false, wholeWord: false, useRegex: false, includePattern: "", excludePattern: "",
};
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

function FileMatches({ path, matches, jump }: {
  path: string; matches: WorkspaceMatch[]; jump: (match: WorkspaceMatch, button: HTMLButtonElement) => void;
}) {
  const [open, setOpen] = useState(true);
  const slash = path.lastIndexOf("/");
  return <div className="search-file">
    <button className="file-row" title={path} aria-label={path + "，" + matches.length + " 个匹配项"}
      aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? <ChevronDown/> : <ChevronRight/>}<FileText/>
      <strong className="truncate">{path.slice(slash + 1)}</strong>
      <span className="truncate">{slash < 0 ? "" : path.slice(0, slash)}</span>
      <small>{matches.length}</small>
    </button>
    {open && matches.map(match => {
      const position = match.line + (match.column ? ":" + match.column : "");
      const location = "第 " + match.line + " 行" + (match.column ? "第 " + match.column + " 列" : "");
      return <button key={position} className="match-row" title={path + ":" + position + "\n" + match.preview}
        aria-label={path + "，" + location + "，" + match.preview}
        onClick={event => jump(match, event.currentTarget)}>
        <span>{position}</span>
        <code className="truncate"><Preview match={match}/></code>
      </button>;
    })}
  </div>;
}

function SearchResults({ wtId, fields }: { wtId: string; fields: typeof initial }) {
  const [result, setResult] = useState<FlowCommandResultMap["files.search"] | string>();
  const [jumpError, setJumpError] = useState("");
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const jump = (match: WorkspaceMatch, button: HTMLButtonElement) => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    setJumpError("");
    const fail = () => {
      if (signal.aborted) return;
      setJumpError("无法确认原匹配位置，请检查未保存的更改或重新搜索。");
      button.focus();
    };
    const selection = searchSelection({ match, fields, signal, fail });
    if (!selection) return fail();
    openFile(wtId, match.path, match.line, selection);
    // A pending cold open must not replay when the user returns to its tab.
    const unsubscribe = useDesk.subscribe(() => {
      const { wt, tab } = selected();
      if (wt?.id !== wtId || tab?.kind !== "file" || tab.selection !== selection) controller.abort();
    });
    signal.addEventListener("abort", unsubscribe, { once: true });
  };
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      flow().dispatchCommand({ type: "files.search", worktreeId: wtId, ...fields, includePositions: true }, controller.signal)
        .then(data => { if (!controller.signal.aborted) setResult(data); })
        .catch(error => { if (!controller.signal.aborted) setResult(error.message || "搜索失败，请重试。"); });
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [wtId, fields]);
  if (!result) return <p className="result-count" role="status">正在搜索…</p>;
  if (typeof result === "string") return <p className="search-error" role="alert">{result}</p>;
  const groups = new Map<string, WorkspaceMatch[]>();
  for (const match of result.matches) {
    const group = groups.get(match.path);
    if (group) group.push(match);
    else groups.set(match.path, [match]);
  }
  return <>
    <p className="result-count" role="status">
      {result.matches.length} 个匹配项 · {groups.size} 个文件{result.truncated && " · 部分结果"}
    </p>
    {jumpError && <p className="search-error" role="alert">{jumpError}</p>}
    <div className="inspector-scroll">{[...groups].map(([path, matches]) =>
      <FileMatches key={path} path={path} matches={matches} jump={jump}/>)}</div>
  </>;
}

export function ContentSearch({ wtId, refresh }: { wtId: string; refresh: number }) {
  const [fields, setFields] = useState(initial);
  const [expanded, setExpanded] = useState(false);
  const [composing, setComposing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const filtersId = useId();
  const errorId = useId();
  const { query, includePattern, excludePattern } = fields;
  const summary = [includePattern.trim() && "包含 " + includePattern.trim(), excludePattern.trim() && "排除 " + excludePattern.trim()]
    .filter(Boolean).join(" · ");
  const clear = () => { setFields({ ...fields, query: "" }); input.current?.focus(); };
  let error = "";
  if (!composing && query.length > 4096) error = "搜索内容不能超过 4,096 个字符。";
  else if (!composing && fields.useRegex && query) {
    try { new RegExp(query, "u"); }
    catch { error = "正则表达式无效，请检查括号、转义符或量词。"; }
  }
  return <>
    <div className="content-search" onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}>
      <div className="filter-input search-query">
        <Search size={14}/>
        <input autoFocus ref={input} value={query} spellCheck={false} aria-label="搜索文件内容" placeholder="搜索文件内容"
          aria-invalid={!!error} aria-describedby={error ? errorId : undefined}
          onKeyDown={e => { if (e.key === "Escape" && !e.nativeEvent.isComposing) clear(); }}
          onChange={e => setFields({ ...fields, query: e.target.value })}/>
        {query && <IconButton label="清空搜索" onClick={clear}><X/></IconButton>}
        {toggles.map(([key, label, Icon]) =>
          <IconButton key={key} label={label} aria-pressed={fields[key]} onMouseDown={e => e.preventDefault()}
            onClick={() => setFields({ ...fields, [key]: !fields[key] })}><Icon/></IconButton>)}
        <IconButton label="筛选搜索路径" aria-expanded={expanded} aria-controls={filtersId}
          className={summary ? "has-filters" : ""} onClick={() => setExpanded(!expanded)}><ListFilter/></IconButton>
      </div>
      {error && <p id={errorId} className="search-error" role="alert">{error}</p>}
      <div id={filtersId} hidden={!expanded}>
        <label className="filter-input">包含路径<input value={includePattern} placeholder="例如 *.ts, src/**" spellCheck={false}
          onChange={e => setFields({ ...fields, includePattern: e.target.value })}/></label>
        <label className="filter-input">排除路径<input value={excludePattern} placeholder="例如 *.test.ts, dist/**" spellCheck={false}
          onChange={e => setFields({ ...fields, excludePattern: e.target.value })}/></label>
      </div>
      {!expanded && summary && <button className="search-summary truncate" title={summary}
        onClick={() => setExpanded(true)}>{summary}</button>}
    </div>
    {/* Replace the whole result set immediately, including when a query is cleared then repeated. */}
    {!composing && !error && query.trim() &&
      <SearchResults key={JSON.stringify([wtId, refresh, fields])} wtId={wtId} fields={fields}/>}
  </>;
}
