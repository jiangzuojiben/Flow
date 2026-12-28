import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, FileCheck2, Undo2 } from "lucide-react";
import { unresolvedMarkers, type ConflictContents } from "@flow/shared";
import { IconButton } from "../ui";
import { conflictBlocks, replaceBlock, type PickSide } from "./conflictBlocks";
import type { RequestChange } from "./shared";

interface Props {
  file: ConflictContents;
  revision: string;
  ours: string;
  theirs: string;
  setDirty: (value: boolean) => void;
  request: RequestChange;
}

export function ConflictEditor({ file, revision, ours, theirs, setDirty, request }: Props) {
  const [text, set] = useState(file.working.text);
  const [index, select] = useState(0);
  const [full, showFiles] = useState(false);
  const [undo, remember] = useState<string[]>([]);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const blocks = useMemo(() => conflictBlocks(text, file.markerSize), [text, file.markerSize]);
  const remaining = useMemo(() => unresolvedMarkers(text, file.markerSize), [text, file.markerSize]);
  const at = Math.min(index, Math.max(0, blocks.length - 1)), block = blocks[at];
  const showBlock = block && !full;
  const changed = text !== file.working.text;
  const base = showBlock ? block.base : file.base;
  const update = (next: string) => {
    set(next);
    setDirty(next !== file.working.text);
  };
  useEffect(() => {
    const input = textarea.current;
    if (input && block && document.activeElement !== input) input.scrollTop = Math.max(0, (block.line - 2) * 20);
  }, [block]);
  const choose = (side: PickSide) => {
    if (!block) return;
    remember(values => [...values.slice(-14), text]);
    update(replaceBlock(text, block, side));
    select(Math.min(at, Math.max(0, blocks.length - 2)));
  };
  return <>
    <div className="mi-conflict-editor">
    <div className="mi-patch-tools">
      <strong className="truncate" title={file.path}>{file.path}</strong><div className="spacer"/>
      {block && <>
        <button className="mi-link" onClick={() => showFiles(v => !v)}>{full ? "返回冲突块" : "对照完整文件"}</button>
        <IconButton label="上一冲突块" disabled={at === 0} onClick={() => { select(at - 1); showFiles(false); }}><ChevronLeft/></IconButton>
        <span>冲突 {at + 1} / {blocks.length}</span>
        <IconButton label="下一冲突块" disabled={at + 1 >= blocks.length}
          onClick={() => { select(at + 1); showFiles(false); }}><ChevronRight/></IconButton>
      </>}
    </div>
    <div className="mi-sides">
      <section><h4><strong className="truncate" title={ours}>当前 · {ours}</strong>
        {showBlock && <button className="mi-link" onClick={() => choose("ours")}>保留当前</button>}</h4>
        <pre>{sideText(showBlock ? block.ours : file.ours)}</pre></section>
      <section><h4><strong className="truncate" title={theirs}>传入 · {theirs}</strong>
        {showBlock && <button className="mi-link" onClick={() => choose("theirs")}>采用传入</button>}</h4>
        <pre>{sideText(showBlock ? block.theirs : file.theirs)}</pre></section>
    </div>
    {base !== undefined && <details className="mi-base"><summary>共同祖先{showBlock ? " · 此区块" : " · 完整文件"}</summary>
      <pre>{sideText(base)}</pre></details>}
    <div className="mi-row mi-result-head">
      <b>合并结果</b><span className="mi-muted">{changed ? "未保存" : "可直接编辑"}</span>
      <div className="spacer"/>
      {showBlock && <button className="mi-link" title="只拼接本区块，先当前后传入" onClick={() => choose("both")}>保留两者</button>}
      <button className="mi-link" disabled={!undo.length} onClick={() => {
        update(undo.at(-1)!); remember(s => s.slice(0, -1)); showFiles(false);
      }}><Undo2 size={13}/>撤销选择</button>
    </div>
    <textarea ref={textarea} className="mi-result-text" spellCheck={false} wrap="off" value={text} aria-label="编辑合并结果"
      onChange={e => { update(e.target.value); remember([]); }}/>
    </div>
    <div className="mi-review-actions">
      <span className={remaining ? "mi-warn" : "mi-muted"}>{remaining ? blocks.length ?
        "还剩 " + blocks.length + " 个冲突块" : "仍有标记，请手动检查" :
        file.ours === undefined || file.theirs === undefined ? "暂存将保留该文件。要删除请使用终端。" : "只写入并暂存此文件"}</span>
      <div className="spacer"/>
      <button className="primary" disabled={remaining} onClick={() => request({ title: "正在保存并暂存…",
        change: { action: "resolve", path: file.path, revision, version: file.working.version, text } })}>
        <FileCheck2 size={14}/>保存并暂存
      </button>
    </div>
  </>;
}

function sideText(text?: string) {
  return text === undefined ? <span className="mi-muted">此侧不存在该文件</span> : text || <span className="mi-muted">空内容</span>;
}
