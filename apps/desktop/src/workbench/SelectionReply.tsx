import { useEffect, useState, type RefObject } from "react";
import { Forward, MessageCircleQuestion, Quote, X } from "lucide-react";
import type { MessageQuote } from "@flow/shared";
import type { DisplayMessage } from "./Chat";
import { show } from "./actions";
import { appendQuote, removeQuote, useDesk } from "./desk";
import { shortcutLabel } from "./keybindings";
import { SideQuestionPopover } from "./SideQuestionPopover";
import { useFlowStore } from "../store/useFlowStore";
import { IconButton } from "./ui";

function readSelection(view: HTMLElement) {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  // A shared body excludes selections spanning speakers, tool logs or message controls.
  const node = range.commonAncestorContainer;
  const body = (node instanceof Element ? node : node.parentElement)?.closest(".message-body");
  const messageId = body?.closest<HTMLElement>("[data-message]")?.dataset.message;
  if (!body || !messageId || !view.contains(body)) return;
  const text = selection.toString();
  if (!text.trim()) return;
  const bounds = view.getBoundingClientRect();
  const rect = range.getBoundingClientRect();
  if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) return;
  const left = rect.left + rect.width / 2 - bounds.left;
  const top = rect.top - bounds.top;
  return { messageId, text, left, top: Math.max(0, top > 40 ? top - 38 : Math.min(bounds.height - 34, top + rect.height + 6)),
    range: range.cloneRange() };
}

export function SelectionReply({ timeline, messages, assistantName }: {
  timeline: RefObject<HTMLDivElement | null>; messages: DisplayMessage[]; assistantName?: string;
}) {
  const [offer, setOffer] = useState<ReturnType<typeof readSelection>>();
  const [side, setSide] = useState<{ range: Range; quote: MessageQuote }>();
  const shortcuts = useDesk(s => s.prefs.shortcuts);
  const session = useFlowStore(s => s.snapshot.agentSessions.find(a => a.id === messages[0]?.sessionId && a.surface === "chat"));
  useEffect(() => {
    const view = timeline.current!;
    const listeners = new AbortController();
    const { signal } = listeners;
    let dragging = false;
    const clear = () => setOffer(undefined);
    // Wait until release before measuring a dragged range. Keyboard selections still work.
    view.addEventListener("mousedown", () => { dragging = true; clear(); }, { signal });
    window.addEventListener("mouseup", () => {
      if (!dragging) return;
      dragging = false;
      setOffer(readSelection(view));
    }, { signal });
    document.addEventListener("selectionchange", () => {
      if (!dragging) setOffer(readSelection(view));
    }, { signal });
    document.addEventListener("keydown", e => { if (e.key === "Escape") clear(); }, { signal });
    view.addEventListener("scroll", clear, { capture: true, signal });
    window.addEventListener("resize", clear, { signal });
    window.addEventListener("blur", () => { dragging = false; clear(); }, { signal });
    return () => listeners.abort();
  }, [timeline]);
  const message = offer && messages.find(m => m.id === offer.messageId);
  const insert = (id: string, quote: MessageQuote) => {
    const input = timeline.current?.closest(".chat")?.querySelector<HTMLElement>(".composer :is(textarea, .cm-content)");
    const readOnly = input instanceof HTMLTextAreaElement ? input.readOnly : input?.getAttribute("aria-readonly") === "true";
    if (!input || readOnly) return;
    appendQuote(id, quote);
    setSide(undefined);
    setOffer(undefined);
    window.getSelection()?.removeAllRanges();
    input.focus({ preventScroll: true });
  };
  if (side && session) return <SideQuestionPopover session={session} {...side} close={() => setSide(undefined)}
    insert={quote => insert(session.id, quote)}/>;
  if (!offer || !message) return null;
  const author = message.author?.name ?? (message.role === "user" ? "我" : assistantName ?? "智能体");
  const quote = { messageId: message.id, author, text: offer.text };
  const handoff = () => {
    setOffer(undefined);
    window.getSelection()?.removeAllRanges();
    show({ type: "handoff", source: { id: message.sessionId, messageId: message.id, selection: offer.text } });
  };
  const showHandoff = message.status === "completed";
  const half = (session ? 157 : 70) + (showHandoff ? 45 : 0);
  return <div className="selection-reply" role="group" aria-label="选区操作" onMouseDown={e => e.preventDefault()}
    style={{ left: `clamp(min(50%, ${half}px), ${offer.left}px, 100% - ${half}px)`, top: offer.top }}>
    <button type="button" data-action="quote" aria-label="引用回复" onClick={() => insert(message.sessionId, quote)}>
      <Quote size={13}/>Quote<kbd>{shortcutLabel("quote", shortcuts)}</kbd>
    </button>
    {session && <button type="button" data-action="sideQuestion" aria-label="Side Question" onClick={() => {
      setSide({ range: offer.range, quote });
      setOffer(undefined);
      window.getSelection()?.removeAllRanges();
    }}>
      <MessageCircleQuestion size={13}/>Side Question<kbd>{shortcutLabel("sideQuestion", shortcuts)}</kbd>
    </button>}
    {showHandoff && <button type="button" onClick={handoff}><Forward size={13}/>交接选段</button>}
  </div>;
}

export function QuotePreview({ id, quotes, input }: {
  id: string; quotes?: MessageQuote[]; input: RefObject<HTMLElement | null>;
}) {
  if (!quotes?.length) return null;
  return <div className="quote-list">{quotes.map((quote, index) => <div className="quote-preview" key={index}>
    <div role="status">
      <strong className="truncate">引用 {quote.author}</strong>
      <div title={quote.text}>{quote.text}</div>
    </div>
    <IconButton label="取消引用" onClick={() => {
      removeQuote(id, index);
      input.current?.focus({ preventScroll: true });
    }}><X/></IconButton>
  </div>)}</div>;
}
