import { useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Image, ListOrdered, Pause, Pencil, Play, X } from "lucide-react";
import type { AgentSessionRecord, FlowCommand, QueuePauseReason } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { fail, flow, report, show } from "./actions";
import { SendNowButton } from "./SendNowButton";
import { IconButton, Modal } from "./ui";
import { useDismissOnNotice, useNoticeEditor } from "./notifications";
import "./promptQueue.css";

type Operation = Extract<FlowCommand, { type: "session.queue" }>["operation"];
type Editor = {
  id: string; text: string; original: string; images: number; revision?: number;
  editToken?: string; connectionId?: string; turnId?: string; sessionVersion: string; settingsRevision?: number; resume: boolean;
};
const pauseLabels: Record<QueuePauseReason, string> = {
  edit: "因编辑暂停", manual: "已手动暂停", failed: "发送失败，已暂停", stopped: "回合已停止，队列已暂停",
  restart: "重启后已暂停", changed: "队列有变，已暂停", idle: "已暂停，等待手动继续",
};

export function PromptQueue({ session, connected, canSend, allowImages, beginSend }: {
  session: AgentSessionRecord; connected: boolean; canSend: boolean; allowImages: boolean;
  beginSend?: () => (() => void) | undefined;
}) {
  const [editor, setEditor] = useState<Editor>();
  const [preview, setPreview] = useState<{ id: string; revision?: number; text: string; images: number }>();
  const connectionId = useFlowStore(s => s.connectionId);
  const settingsRevision = useFlowStore(s => s.snapshot.agentSettings?.revision);
  const approval = useFlowStore(s => s.snapshot.agentApprovals?.some(a => a.sessionId === session.id));
  const [working, setBusy] = useState(false);
  const submitting = useRef(false);
  const busy = working || !connected || !!session.turn?.sendingId;
  const [error, setError] = useState("");
  const queue = session.queue;
  const generation = useRef(0);
  const trigger = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (working || editor || preview) return;
    if (trigger.current?.isConnected && document.activeElement === document.body) trigger.current.focus({ preventScroll: true });
    trigger.current = null;
  }, [working, editor, preview]);
  useNoticeEditor(editor && (working || editor.text !== editor.original) ? "编辑待发消息" : undefined, working);
  useDismissOnNotice(!!queue?.items.length || !!preview || !!editor, () => {
    // An edit response may arrive after the notification took focus.
    generation.current++;
    trigger.current = null;
    setEditor(undefined);
    setPreview(undefined);
  });
  const { paused, items = [], pauseReason } = queue ?? {};
  const unconfirmed = items.some(item => item.unconfirmed && item.id !== session.turn?.sendingId);
  const status = !paused ? "当前回合结束后依次发送" : unconfirmed ? "已暂停 · 请先核对回执"
    : pauseReason ? pauseLabels[pauseReason] : "已暂停";
  // Viewing the full text never holds a queued message back. Keep a copy
  // readable if it is delivered, removed or edited in another window.
  const viewed = preview && items.find(item => item.id === preview.id);
  const previewStatus = !connected ? "连接已断开，显示打开时的内容"
    : !viewed ? "消息已离开队列，显示打开时的内容"
    : viewed.id === session.turn?.sendingId ? "正在发送这条消息"
    : viewed.revision !== preview?.revision ? "消息已更新，显示打开时的内容" : status;
  const current = editor && items.find(q => q.id === editor.id);
  const stale = editor && (!current || current.revision !== editor.revision || current.unconfirmed || !paused);
  const canContinue = !!editor?.editToken && connected && !!connectionId && editor.connectionId === connectionId &&
    !stale && pauseReason === "edit" && !unconfirmed && !approval && canSend && !session.turn?.sendingId &&
    session.status === "running" && !!session.turn && session.turn.id === editor.turnId &&
    editor.settingsRevision === settingsRevision && editor.sessionVersion === session.updatedAt &&
    (allowImages || !items.some(q => q.imageCount));
  useLayoutEffect(() => {
    if (editor?.editToken && (approval || !connected || !canSend || editor.connectionId !== connectionId))
      setEditor({ ...editor, editToken: undefined, resume: false });
  }, [editor, approval, connected, canSend, connectionId]);
  const perform = async (operation: Operation) => {
    if (!connected || (busy && operation.action !== "view") || submitting.current) return;
    const started = generation.current;
    submitting.current = true;
    setBusy(true);
    try {
      const follow = operation.action === "sendNow" ? beginSend?.() : undefined;
      const { prompt, deliveryError, imageCount, revision, editToken } = await flow().dispatchCommand({
        type: "session.queue", sessionId: session.id, operation,
      });
      if (deliveryError) fail(deliveryError);
      if (started !== generation.current) return;
      if (!deliveryError) follow?.();
      if (operation.action === "view" && prompt !== undefined)
        setPreview({ id: operation.id, revision: revision ?? operation.revision, text: prompt, images: imageCount ?? 0 });
      if (operation.action === "edit" && prompt !== undefined) {
        setError("");
        setEditor({ id: operation.id, text: prompt, original: prompt, images: imageCount ?? items.find(q => q.id === operation.id)?.imageCount ?? 0,
          revision: revision ?? operation.revision, editToken, connectionId, turnId: session.turn?.id,
          sessionVersion: session.updatedAt, settingsRevision, resume: false });
      }
      if (operation.action === "save" || operation.action === "cancel") setEditor(undefined);
    } catch (e) {
      if (operation.action === "sendNow" && (e instanceof TypeError || e instanceof SyntaxError))
        throw new Error("未收到发送结果，请先核对聊天记录和待发队列。");
      if (!editor || started !== generation.current) throw e;
      flow().clearError();
      setEditor({ ...editor, resume: false, editToken: undefined });
      setError(e instanceof TypeError || e instanceof SyntaxError ? "未收到操作结果，请核对待发队列。"
        : e instanceof Error ? e.message : "操作失败");
    } finally { submitting.current = false; setBusy(false); }
  };
  const run = (operation: Operation) => report(perform(operation));
  // Pausing is idempotent and must remain available while a steer awaits its receipt.
  const togglePaused = () => {
    if (paused) run({ action: "resume" });
    else report(flow().dispatchCommand({ type: "session.queue", sessionId: session.id, operation: { action: "pause" } }));
  };
  const save = () => {
    if (editor && !stale && (editor.text.trim() || editor.images))
      run({ action: "save", id: editor.id, prompt: editor.text, original: editor.original, revision: editor.revision,
        ...(canContinue && editor.resume && { editToken: editor.editToken, resume: true }) });
  };
  const cancel = (resume = false) => {
    if (working) return;
    if (canContinue && editor?.editToken) run({ action: "cancel", id: editor.id, editToken: editor.editToken,
      ...(resume && { resume: true }) });
    else setEditor(undefined);
  };
  const list = !!items.length && <section className="prompt-queue" aria-label="待发消息">
    <header><ListOrdered size={14}/><strong>待发消息 · {items.length}</strong>
      {/* The foreground dialog already announces queue updates. */}
      <span role={preview || editor ? undefined : "status"}>{status}</span>
      <div className="spacer"/>
      <button title={status} disabled={!connected || paused && (busy || !canSend || unconfirmed)}
        onClick={event => { if (event.detail <= 1) togglePaused(); }}>
        {paused ? <Play size={12}/> : <Pause size={12}/>}{paused ? "继续发送" : "暂停队列"}
      </button>
    </header>
    <div className="queued-list">{items.map((item, index) =>
      <div className="queued-row" key={item.id}>
        <span>{index + 1}</span>
        <button className="truncate" disabled={working || !connected} title="查看全文（不暂停队列）" aria-haspopup="dialog"
          onClick={e => { trigger.current = e.currentTarget; run({ action: "view", id: item.id, revision: item.revision }); }}>
          {item.preview || "图片消息"}
        </button>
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
        <IconButton label="编辑待发消息" disabled={busy || item.unconfirmed}
          onClick={e => {
            trigger.current = e.currentTarget;
            run({ action: "edit", id: item.id, revision: item.revision, connectionId });
          }}><Pencil/></IconButton>
        <IconButton label="移除待发消息" disabled={busy} onClick={() => run({ action: "remove", id: item.id })}><X/></IconButton>
      </div>)}</div>
  </section>;
  return <>
    {list}
    {preview && <Modal title="查看待发消息" width={510} close={() => setPreview(undefined)}>
      <div className="form-body">
        <p className="modal-sub" role="status">只读查看不会暂停队列。{previewStatus}。{preview.images ? "含 " + preview.images + " 张图片。" : ""}</p>
        <textarea rows={8} data-autofocus readOnly aria-label="待发消息全文" value={preview.text} placeholder="图片消息"/>
      </div>
    </Modal>}
    {editor && <Modal title="编辑待发消息" width={510} close={() => cancel()}>
      <div className="form-body">
        <p className="modal-sub" role="status">{stale ? "原消息或队列已变化，无法保存。可复制编辑内容后关闭。" :
          (canContinue ? "本次编辑已临时暂停队列。" : pauseReason === "edit" && !unconfirmed
            ? "队列已暂停，需手动继续。" : status + "。") + (editor.images ? "保留原有 " + editor.images + " 张图片。" : "")}</p>
        <textarea rows={6} data-autofocus aria-label="待发消息内容" value={editor.text} readOnly={busy || stale}
          onChange={e => setEditor({ ...editor, text: e.target.value })}
          onKeyDown={e => {
            if ((!e.ctrlKey && !e.metaKey) || e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
            e.preventDefault(); if (!e.repeat) save();
          }}/>
        {!stale && <fieldset className="queue-edit-choice" disabled={working}>
          <legend>取消或保存后</legend>
          <label><input type="radio" name="queue-after-edit" checked={!canContinue || !editor.resume}
            onChange={() => setEditor({ ...editor, resume: false })}/>保持暂停</label>
          {canContinue && <label><input type="radio" name="queue-after-edit" checked={editor.resume}
            onChange={() => setEditor({ ...editor, resume: true })}/>继续原队列</label>}
          {canContinue && editor.resume && <span>按 Esc 或关闭窗口仍保持暂停</span>}
        </fieldset>}
        {error && <p className="error-text" role="alert">{error}</p>}
        <footer>
          <button className="secondary" disabled={working} onClick={() => cancel(editor.resume)}>取消</button>
          <button className="primary" disabled={busy || stale || !editor.text.trim() && !editor.images} onClick={save}>保存</button>
        </footer>
      </div>
    </Modal>}
  </>;
}
