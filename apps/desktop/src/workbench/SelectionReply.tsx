import { useEffect, useState, type RefObject } from "react";
import { Quote, X } from "lucide-react";
import type { MessageQuote } from "@flow/shared";
import type { DisplayMessage } from "./Chat";
import { updatePrompt } from "./desk";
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
  return { messageId, text, left, top: top > 40 ? top - 36 : Math.min(bounds.height - 34, top + rect.height + 6) };
}

export function SelectionReply({ timeline, messages, assistantName }: {
  timeline: RefObject<HTMLDivElement | null>; messages: DisplayMessage[]; assistantName?: string;
}) {
  const [offer, setOffer] = useState<ReturnType<typeof readSelection>>();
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
  if (!offer) return null;
  const reply = () => {
    setOffer(undefined);
    const message = messages.find(m => m.id === offer.messageId);
    const input = timeline.current?.closest(".chat")?.querySelector<HTMLElement>(".composer :is(textarea, .cm-content)");
    const readOnly = input instanceof HTMLTextAreaElement ? input.readOnly : input?.getAttribute("aria-readonly") === "true";
    if (!message || !input || readOnly) return;
    const author = message.author?.name ?? (message.role === "user" ? "我" : assistantName ?? "智能体");
    updatePrompt(message.sessionId, { quote: { messageId: message.id, author, text: offer.text } });
    window.getSelection()?.removeAllRanges();
    input.focus({ preventScroll: true });
  };
  return <button type="button" className="selection-reply" onMouseDown={e => e.preventDefault()} onClick={reply}
    style={{ left: `clamp(51px, ${offer.left}px, 100% - 51px)`, top: offer.top }}>
    <Quote size={13}/>引用回复
  </button>;
}

export function QuotePreview({ id, quote, input }: {
  id: string; quote: MessageQuote; input: RefObject<HTMLElement | null>;
}) {
  return <div className="quote-preview">
    <div role="status">
      <strong className="truncate">引用 {quote.author}</strong>
      <div title={quote.text}>{quote.text}</div>
    </div>
    <IconButton label="取消引用" onClick={() => {
      updatePrompt(id, { quote: undefined });
      input.current?.focus({ preventScroll: true });
    }}><X/></IconButton>
  </div>;
}
