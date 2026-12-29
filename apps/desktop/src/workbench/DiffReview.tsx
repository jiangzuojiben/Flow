import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown, Columns2, FileCode, MessageSquare, Plus, RefreshCw, Rows2 } from "lucide-react";
import type { WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { flow, notice, openDiff, openFile, show, showChange } from "./actions";
import { parsePatch, patchExcerpt, sectionFor, type PatchLine, type Side } from "./patchRows";
import { useReviews, type ReviewNote } from "./review";
import { Action, IconButton, Popup } from "./ui";
import { rememberReview, reviewKey, takeReviewLocation, useDetachedReviews } from "./detachedReview";

type Selection = { side: Side; start: number; end: number };

export default function DiffReview({ wt, path, focused }: { wt: WorktreeRecord; path: string; focused: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const key = reviewKey(wt.id, path);
  const detached = useDetachedReviews(s => s[key]);
  const diff = useFlowStore(s => s.activeDiff?.worktreeId === wt.id ? s.activeDiff : undefined);
  const review = useReviews(s => s.notes);
  const reveal = useReviews(s => s.reveal);
  const [parallel, setParallel] = useState<boolean>();
  const [wide, setWide] = useState(false);
  const [limit, setLimit] = useState(1500);
  const [drag, setDrag] = useState<Selection>();
  const file = diff?.changedFiles.find(f => f.path === path);
  const source = useMemo(() => sectionFor(diff?.unifiedDiff ?? "", path), [diff?.unifiedDiff, path]);
  const split = parallel ?? wide;
  const patch = useMemo(() => parsePatch(source, split, limit), [source, split, limit]);
  const headers = useMemo(() => patch.rows.flatMap((row, i) => "header" in row ? [i] : []), [patch]);
  const [position, move] = useState(0);
  const cursor = Math.max(0, Math.min(position, headers.length - 1));
  useLayoutEffect(() => { move(0); setLimit(1500); setDrag(undefined); }, [wt.id, path, source]);
  useLayoutEffect(() => {
    if (!diff || !source) return;
    if (detached) {
      const row = patch.rows[headers[cursor]];
      if (row && "header" in row) rememberReview(key, {
        head: diff.headCommit, header: row.header, position: cursor, limit, parallel,
      });
      return;
    }
    const saved = takeReviewLocation(key);
    if (saved && saved.head === diff.headCommit && source.includes("\n" + saved.header + "\n")) {
      setLimit(saved.limit);
      setParallel(saved.parallel);
      move(saved.position);
    }
  }, [key, detached, source, diff?.headCommit]);
  useLayoutEffect(() => {
    if (headers.length) root.current?.querySelector('.patch-header[aria-current="step"]')?.scrollIntoView({ block: "start" });
  }, [cursor, split, source]);
  const notes = useMemo(() => review.filter((n): n is ReviewNote & { side: Side } =>
    n.wtId === wt.id && n.path === path && !!n.side), [review, path, wt.id]);
  // Don't silently reattach an old comment to a line that changed under it.
  const anchored = useMemo(() => {
    const result = new Map<string, ReviewNote[]>();
    for (const n of notes) {
      if (patchExcerpt(patch.rows, n.side, n.from, n.to)?.excerpt !== n.excerpt) continue;
      const key = n.side + n.to;
      result.set(key, [...(result.get(key) ?? []), n]);
    }
    return result;
  }, [notes, patch]);
  const stale = notes.filter(n => !anchored.get(n.side + n.to)?.includes(n));

  useLayoutEffect(() => {
    const el = root.current!;
    const update = () => setWide(el.clientWidth >= 680);
    const observer = new ResizeObserver(update);
    update();
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (detached || !focused || !reveal || !notes.some(n => n.id === reveal)) return;
    root.current?.querySelector('[data-review-id="' + reveal + '"]')?.scrollIntoView({ block: "center" });
    useReviews.setState({ reveal: undefined });
  }, [reveal, notes, focused, detached]);
  const add = ({ side, start, end }: Selection) => {
    const excerpt = patchExcerpt(patch.rows, side, start, end);
    if (!excerpt) return notice("请在同一段差异内选择连续的行。");
    if (excerpt.excerpt.length > 4000) return notice("请选中 4,000 个字符以内的代码。");
    show({ type: "review", scope: { wtId: wt.id, path, ...excerpt } });
  };
  useEffect(() => {
    if (!drag) return;
    const release = () => { setDrag(undefined); add(drag); };
    const cancel = () => setDrag(undefined);
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") cancel(); };
    window.addEventListener("mouseup", release);
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mouseup", release);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", key);
    };
  }, [drag, patch]);

  const comment = (note: ReviewNote) =>
    <button key={note.id} data-review-id={note.id} className="patch-comment"
      title="编辑评审意见" onClick={() => show({ type: "review", scope: note, edit: note })}>
      <MessageSquare size={13}/><span>{note.text}</span>
    </button>;

  const cell = (line: PatchLine | undefined, side: Side) => {
    if (!line) return <div className="patch-cell filler"/>;
    const number = line[side]!;
    const selected = drag && drag.side === side && number >= Math.min(drag.start, drag.end) && number <= Math.max(drag.start, drag.end);
    const label = (side === "before" ? "修改前" : "修改后") + "第 " + number + " 行";
    const selection = { side, start: number, end: number };
    return <div className={"patch-cell " + line.kind} data-mark={!!selected}
      onMouseEnter={() => { if (drag && drag.side === side) setDrag({ ...drag, end: number }); }}>
      <button className="patch-gutter" aria-label={"评审" + label} title={"点击或拖动行号添加意见 · " + label}
        onMouseDown={e => { if (e.button === 0) { e.preventDefault(); setDrag(selection); } }}
        onClick={e => { if (e.detail === 0) add(selection); }}>
        <Plus size={13}/>
        {!split && <span>{line.before}</span>}
        <span>{split ? number : line.after}</span>
      </button>
      <span className="patch-sign">{line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " "}</span>
      <code onDoubleClick={() => {
        if (line.after !== undefined) openFile(wt.id, path, line.after);
      }}>{line.text || " "}</code>
      {!split && line.kind === "context" && anchored.get("before" + line.before)?.map(comment)}
      {anchored.get(side + number)?.map(comment)}
    </div>;
  };
  return <>
    {detached && <div className="empty-note" role="status">正在独立窗口只读评审 · {path}。关闭该窗口后在此继续。</div>}
    <div className="patch-view" ref={root} inert={detached}>
    <div className="editor-header">
      <Popup label="选择变更文件" trigger={<><span className="truncate">{path}</span><ChevronDown size={12}/></>}
        className="patch-path" width={310}>
        {diff?.changedFiles.map(f => <Action key={f.path} checked={f.path === path}
          onClick={() => openDiff(wt.id, f.path)}>{f.path}</Action>)}
      </Popup>
      {file && <small><span className="plus">+{file.additions}</span> <span className="minus">−{file.deletions}</span></small>}
      <div className="spacer"/>
      <IconButton label="上一处改动" disabled={!cursor} onClick={() => move(cursor - 1)}><ArrowUp/></IconButton>
      <span className="patch-count" role="status" title={patch.truncated ? "仅统计已加载的改动" : "当前改动 / 总数"}>
        {headers.length ? cursor + 1 : 0} / {headers.length}{patch.truncated && "+"}
      </span>
      <IconButton label="下一处改动" disabled={cursor + 1 >= headers.length} onClick={() => move(cursor + 1)}><ArrowDown/></IconButton>
      <IconButton label="统一差异" aria-pressed={!split} onClick={() => setParallel(false)}><Rows2/></IconButton>
      <IconButton label="并排对照" aria-pressed={split} onClick={() => setParallel(true)}><Columns2/></IconButton>
      <IconButton label="查看评审意见" onClick={() => showChange(wt.id, path)}><MessageSquare/></IconButton>
      {file && file.status !== "D" && <IconButton label="打开工作区文件" onClick={() => openFile(wt.id, path)}><FileCode/></IconButton>}
      <IconButton label="刷新文件变更" onClick={() => void flow().refreshDiff(wt.id)}><RefreshCw/></IconButton>
    </div>
    {split && <div className="patch-headings"><span>修改前 · {diff?.headCommit === "UNBORN" ? "空仓库" : "HEAD"}</span>
      <span>修改后 · 工作区</span></div>}
    <div className={"patch-scroll" + (split ? " parallel" : "")} tabIndex={0}>
      {!!stale.length && <div className="patch-stale">以下意见的原文已变化或未显示，点击查看原始片段。{stale.map(comment)}</div>}
      {patch.rows.map((row, i) => "header" in row ? <div className="patch-header" key={i}
        aria-current={headers[cursor] === i ? "step" : undefined}>{row.header}</div> :
        <div className="patch-line" key={i}>{split ? <>{cell(row.left, "before")}{cell(row.right, "after")}</>
          : row.right ? cell(row.right, "after") : cell(row.left, "before")}</div>)}
      {!patch.rows.length && <p className="empty-note">{!diff ? "正在获取变更…" : diff.error ||
        (file ? "没有可显示的文本差异" : "工作区中已没有这个文件的变更")}</p>}
      {patch.truncated && <button className="secondary" onClick={() => setLimit(n => n + 1500)}>显示更多行</button>}
    </div>
    <div className="patch-hint">点击或拖动行号添加评审意见 · 双击修改后的代码打开文件</div>
  </div></>;
}
