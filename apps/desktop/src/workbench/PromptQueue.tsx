import { useRef, useState } from "react";
import { ArrowDown, ArrowUp, Image, ListOrdered, Pause, Pencil, Play, X } from "lucide-react";
import type { AgentSessionRecord, FlowCommand } from "@flow/shared";
import { fail, flow, report, show } from "./actions";
import { SendNowButton } from "./SendNowButton";
import { IconButton, Modal } from "./ui";
import { useDismissOnNotice, useNoticeEditor } from "./notifications";

type Operation = Extract<FlowCommand, { type: "session.queue" }>["operation"];
type Editor = { id: string; text: string; original: string; images: number };

export function PromptQueue({ session, connected, canSend, allowImages, beginSend }: {
  session: AgentSessionRecord; connected: boolean; canSend: boolean; allowImages: boolean;
  beginSend?: () => (() => void) | undefined;
}) {
  const [editor, setEditor] = useState<Editor>();
  const [working, setBusy] = useState(false);
  const submitting = useRef(false);
  const busy = working || !connected || !!session.turn?.sendingId;
  const [error, setError] = useState("");
  const queue = session.queue;
  const generation = useRef(0);
  useNoticeEditor(editor && (working || editor.text !== editor.original) && queue?.items.length
    ? "编辑待发消息" : undefined, working);
  useDismissOnNotice(!!queue?.items.length, () => {
    // An edit response may arrive after the notification took focus.
    generation.current++;
    setEditor(undefined);
  });
  if (!queue?.items.length) return null;
  const { paused, items } = queue;
  const unconfirmed = items.some(item => item.unconfirmed && item.id !== session.turn?.sendingId);
  const perform = async (operation: Operation) => {
    if (busy || submitting.current) return;
    const started = generation.current;
    submitting.current = true;
    setBusy(true);
    try {
      const follow = operation.action === "sendNow" ? beginSend?.() : undefined;
      const { prompt, deliveryError } = await flow().dispatchCommand({ type: "session.queue", sessionId: session.id, operation });
      if (deliveryError) fail(deliveryError);
      else follow?.();
      if (operation.action === "edit" && prompt !== undefined && started === generation.current) {
        setError("");
        setEditor({ id: operation.id, text: prompt, original: prompt, images: items.find(q => q.id === operation.id)?.imageCount ?? 0 });
      }
      if (operation.action === "save") setEditor(undefined);
    } catch (e) {
      if (operation.action === "sendNow" && (e instanceof TypeError || e instanceof SyntaxError))
        throw new Error("未收到发送结果，请先核对聊天记录和待发队列。");
      if (!editor) throw e;
      flow().clearError();
      setError(e instanceof Error ? e.message : "保存失败");
    } finally { submitting.current = false; setBusy(false); }
  };
  const run = (operation: Operation) => report(perform(operation));
  // Pausing is idempotent and must remain available while a steer awaits its receipt.
  const togglePaused = () => {
    if (paused) run({ action: "resume" });
    else report(flow().dispatchCommand({ type: "session.queue", sessionId: session.id, operation: { action: "pause" } }));
  };
  const save = () => {
    if (editor && (editor.text.trim() || editor.images))
      run({ action: "save", id: editor.id, prompt: editor.text, original: editor.original });
  };
  return <section className="prompt-queue" aria-label="待发消息">
    <header><ListOrdered size={14}/><strong>待发消息 · {items.length}</strong>
      <span>{paused ? unconfirmed ? "已暂停 · 请先核对回执" : "已暂停" : "当前回合结束后依次发送"}</span>
      <div className="spacer"/>
      <button disabled={!connected || paused && (busy || !canSend || unconfirmed)}
        onClick={event => { if (event.detail <= 1) togglePaused(); }}>
        {paused ? <Play size={12}/> : <Pause size={12}/>}{paused ? "继续发送" : "暂停队列"}
      </button>
    </header>
    <div className="queued-list">{items.map((item, index) =>
      <div className="queued-row" key={item.id}>
        <span>{index + 1}</span>
        <button className="truncate" disabled={busy || item.unconfirmed} title={item.preview || "查看消息"}
          onClick={() => run({ action: "edit", id: item.id })}>{item.preview || "图片消息"}</button>
        {!!item.imageCount && <small><Image size={12}/>{item.imageCount}</small>}
        {item.unconfirmed && session.turn?.sendingId !== item.id ?
          <button className="send-now interrupt" disabled={busy} onClick={() => show({
            type: "confirm", title: "确认这条指令未送达？", accept: "确认未送达，重新排队",
            message: "智能体可能已经收到这条指令。请先核对聊天记录和执行结果，已送达可移除这条待发消息。重新排队后仍会暂停，重复发送可能再次执行操作。",
            run: () => perform({ action: "requeue", id: item.id, revision: item.revision ?? 0, confirmed: true }),
          })}>核对回执</button> :
          <SendNowButton session={session} item={item} disabled={busy || !canSend || !!item.imageCount && !allowImages}
            send={sendNow => perform({ action: "sendNow", id: item.id, revision: item.revision ?? 0, sendNow })}/>}
        {items.length > 1 && <>
          <IconButton label="上移待发消息" disabled={busy || item.unconfirmed || !index}
            onClick={() => run({ action: "up", id: item.id })}><ArrowUp/></IconButton>
          <IconButton label="下移待发消息" disabled={busy || item.unconfirmed || index === items.length - 1}
            onClick={() => run({ action: "down", id: item.id })}><ArrowDown/></IconButton>
        </>}
        <IconButton label="编辑待发消息" disabled={busy || item.unconfirmed} onClick={() => run({ action: "edit", id: item.id })}><Pencil/></IconButton>
        <IconButton label="移除待发消息" disabled={busy} onClick={() => run({ action: "remove", id: item.id })}><X/></IconButton>
      </div>)}</div>
    {editor && <Modal title="编辑待发消息" width={510} close={() => { if (!working) setEditor(undefined); }}>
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
          <button className="secondary" disabled={working} onClick={() => setEditor(undefined)}>取消</button>
          <button className="primary" disabled={busy || !editor.text.trim() && !editor.images} onClick={save}>保存</button>
        </footer>
      </div>
    </Modal>}
  </section>;
}
