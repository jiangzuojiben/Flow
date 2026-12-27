import { useRef, useState } from "react";
import { ArrowDown, ArrowUp, Image, ListOrdered, Pause, Pencil, Play, X } from "lucide-react";
import type { AgentSessionRecord, FlowCommand } from "@flow/shared";
import { flow, report } from "./actions";
import { IconButton, Modal } from "./ui";
import { useDismissOnNotice, useNoticeEditor } from "./notifications";

type Operation = Extract<FlowCommand, { type: "session.queue" }>["operation"];
type Editor = { id: string; text: string; original: string; images: number };

export function PromptQueue({ session }: { session: AgentSessionRecord }) {
  const [editor, setEditor] = useState<Editor>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const queue = session.queue;
  const generation = useRef(0);
  useNoticeEditor(editor && (busy || editor.text !== editor.original) && queue?.items.length
    ? "编辑待发消息" : undefined, busy);
  useDismissOnNotice(!!queue?.items.length, () => {
    // An edit response may arrive after the notification took focus.
    generation.current++;
    setEditor(undefined);
  });
  if (!queue?.items.length) return null;
  const { paused, items } = queue;
  const perform = async (operation: Operation) => {
    if (busy) return;
    const started = generation.current;
    setBusy(true);
    try {
      const { prompt } = await flow().dispatchCommand({ type: "session.queue", sessionId: session.id, operation });
      if (operation.action === "edit" && prompt !== undefined && started === generation.current) {
        setError("");
        setEditor({ id: operation.id, text: prompt, original: prompt, images: items.find(q => q.id === operation.id)?.imageCount ?? 0 });
      }
      if (operation.action === "save") setEditor(undefined);
    } catch (e) {
      if (!editor) throw e;
      flow().clearError();
      setError(e instanceof Error ? e.message : "保存失败");
    } finally { setBusy(false); }
  };
  const run = (operation: Operation) => report(perform(operation));
  const save = () => {
    if (editor && (editor.text.trim() || editor.images))
      run({ action: "save", id: editor.id, prompt: editor.text, original: editor.original });
  };
  return <section className="prompt-queue" aria-label="待发消息">
    <header><ListOrdered size={14}/><strong>待发消息 · {items.length}</strong>
      <span>{paused ? "已暂停" : "当前回合结束后依次发送"}</span>
      <div className="spacer"/>
      <button disabled={busy} onClick={() => run({ action: paused ? "resume" : "pause" })}>
        {paused ? <Play size={12}/> : <Pause size={12}/>}{paused ? "继续发送" : "暂停队列"}
      </button>
    </header>
    <div className="queued-list">{items.map((item, index) =>
      <div className="queued-row" key={item.id}>
        <span>{index + 1}</span>
        <button className="truncate" disabled={busy} title={item.preview || "查看消息"}
          onClick={() => run({ action: "edit", id: item.id })}>{item.preview || "图片消息"}</button>
        {!!item.imageCount && <small><Image size={12}/>{item.imageCount}</small>}
        {items.length > 1 && <>
          <IconButton label="上移待发消息" disabled={busy || !index}
            onClick={() => run({ action: "up", id: item.id })}><ArrowUp/></IconButton>
          <IconButton label="下移待发消息" disabled={busy || index === items.length - 1}
            onClick={() => run({ action: "down", id: item.id })}><ArrowDown/></IconButton>
        </>}
        <IconButton label="编辑待发消息" disabled={busy} onClick={() => run({ action: "edit", id: item.id })}><Pencil/></IconButton>
        <IconButton label="移除待发消息" disabled={busy} onClick={() => run({ action: "remove", id: item.id })}><X/></IconButton>
      </div>)}</div>
    {editor && <Modal title="编辑待发消息" width={510} close={() => { if (!busy) setEditor(undefined); }}>
      <div className="form-body">
        <p className="modal-sub">编辑时已暂停队列。{editor.images ? "保留原有 " + editor.images + " 张图片。" : ""}保存后点「继续发送」。</p>
        <textarea rows={6} data-autofocus aria-label="待发消息内容" value={editor.text} readOnly={busy}
          onChange={e => setEditor({ ...editor, text: e.target.value })}
          onKeyDown={e => {
            if ((!e.ctrlKey && !e.metaKey) || e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
            e.preventDefault(); save();
          }}/>
        {error && <p className="error-text" role="alert">{error}</p>}
        <footer>
          <button className="secondary" disabled={busy} onClick={() => setEditor(undefined)}>取消</button>
          <button className="primary" disabled={busy || !editor.text.trim() && !editor.images} onClick={save}>保存</button>
        </footer>
      </div>
    </Modal>}
  </section>;
}
