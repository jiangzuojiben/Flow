import { useLayoutEffect, useRef, useState } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView, highlightActiveLine, lineNumbers } from "@codemirror/view";
import { MergeView } from "@codemirror/merge";
import { ArrowDown, ArrowUp, TriangleAlert } from "lucide-react";
import { IconButton, Modal } from "./ui";
import { useDismissOnNotice } from "./notifications";
import { useColorScheme } from "./useAppearance";
import type { DiskStatus, EditorFile } from "./editorFile";
import "./externalFileChange.css";

function Comparison({ disk, local }: { disk: string; local: string }) {
  const host = useRef<HTMLDivElement>(null);
  const merge = useRef<MergeView | null>(null);
  const scheme = useColorScheme();
  const [index, setIndex] = useState(0);
  const [count, setCount] = useState(0);
  const reveal = (index: number) => {
    const view = merge.current;
    const chunk = view?.chunks[index];
    if (!view || !chunk) return;
    setIndex(index);
    const a = Math.min(chunk.fromA, view.a.state.doc.length);
    const b = Math.min(chunk.fromB, view.b.state.doc.length);
    view.a.dispatch({ selection: { anchor: a }, effects: EditorView.scrollIntoView(a, { y: "center" }) });
    view.b.dispatch({ selection: { anchor: b } });
  };
  useLayoutEffect(() => {
    const side = (doc: string, name: string) => ({
      doc, extensions: [
        lineNumbers(), highlightActiveLine(), EditorView.darkTheme.of(scheme === "dark"), EditorView.lineWrapping,
        EditorState.readOnly.of(true), EditorView.editable.of(false),
        EditorView.contentAttributes.of({ "aria-label": name, tabindex: "0" }),
        EditorState.phrases.of({ "$ unchanged lines": "展开 $ 行相同内容" }),
      ],
    });
    const view = new MergeView({
      parent: host.current!,
      a: side(disk, "磁盘版本"), b: side(local, "本地编辑"),
      collapseUnchanged: { margin: 4 }, diffConfig: { scanLimit: 500, timeout: 100 },
    });
    merge.current = view;
    setCount(view.chunks.length);
    reveal(0);
    return () => { view.destroy(); merge.current = null; };
  }, [disk, local, scheme]);
  return <>
    <div className="file-compare-head">
      <span>磁盘版本</span>
      <span>本地编辑 · 未保存</span>
      <div>
        {index + 1} / {count}
        <IconButton label="上一处差异" disabled={count < 2}
          onClick={() => reveal((index + count - 1) % count)}><ArrowUp/></IconButton>
        <IconButton label="下一处差异" disabled={count < 2}
          onClick={() => reveal((index + 1) % count)}><ArrowDown/></IconButton>
      </div>
    </div>
    <div ref={host} className="file-compare"/>
  </>;
}

export function ExternalFileChange({ status, session, text, reload }: {
  status: DiskStatus; session: EditorFile; text: string; reload: () => void;
}) {
  const { conflict, error, busy, comparing, revised } = status;
  useDismissOnNotice(!!(comparing && conflict), () => session.dismiss());
  if (!conflict && !error) return null;
  const keep = () => void session.run("keep", conflict!.version);
  const compare = () => void session.run("compare");
  const retry = <button className="secondary" disabled={busy} onClick={compare}>重新检查</button>;
  return <>
    <div className="external-change" role="alert">
      <span><TriangleAlert size={15}/>{error || "磁盘文件已更改，本地编辑尚未保存。"}</span>
      {error ? retry : <>
        <button className="primary" disabled={busy} onClick={compare}>对照差异</button>
        <button className="secondary" disabled={busy} onClick={keep}
          title="保留当前内容，下次保存将替换此磁盘版本">保留本地编辑</button>
        <button className="secondary" disabled={busy} onClick={reload}>从磁盘重载</button>
      </>}
    </div>
    {comparing && conflict && <Modal title="对照外部更改" width={1060} close={() => session.dismiss()}>
      <div className="file-compare-body">
        <div className="truncate" title={conflict.path}>{conflict.path}</div>
        {error ? <p className="error-text" role="alert">{error}</p> :
          revised && <p role="alert">磁盘文件再次更改，已更新对照。请核对最新差异。</p>}
        <Comparison disk={conflict.text} local={text}/>
        <footer>
          <span>保留编辑不会立即写入。下次保存将替换左侧版本。</span>
          {error ? retry : <>
            <button className="secondary" disabled={busy}
              onClick={() => void session.run("reload", conflict.version)}>放弃编辑并重载</button>
            <button className="primary" disabled={busy} onClick={keep}>保留本地编辑</button>
          </>}
        </footer>
      </div>
    </Modal>}
  </>;
}
