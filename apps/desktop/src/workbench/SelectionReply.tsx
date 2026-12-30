import { useEffect, useMemo, useState, type RefObject } from "react";
import { Forward, MessageCircleQuestion, Quote, X } from "lucide-react";
import type { DisplayMessage } from "./Chat";
import { flow, notice, selected, show, useMessageTarget } from "./actions";
import { appendQuote, removeQuote, useDesk } from "./desk";
import { shortcutLabel } from "./keybindings";
import { SideQuestionPopover } from "./SideQuestionPopover";
import { liveSelection, sameSelection, useSideQuestions, type SideThread } from "./sideQuestion";
import { messageOrigin, type DraftQuote } from "./messageOrigin";
import { DraftSources, LocateSource } from "./SourceLinks";
import { useFlowStore } from "../store/useFlowStore";
import { IconButton } from "./ui";
import "./selection.css";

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
  return { body, messageId, text, left, top: Math.max(0, top > 40 ? top - 38 : Math.min(bounds.height - 34, top + rect.height + 6)),
    range: range.cloneRange() };
}

export function SelectionReply({ timeline, messages, assistantName }: {
  timeline: RefObject<HTMLDivElement | null>; messages: DisplayMessage[]; assistantName?: string;
}) {
  const [offer, setOffer] = useState<ReturnType<typeof readSelection>>();
  const [side, setSide] = useState<{ range?: Range; initial: SideThread }>();
  const shortcuts = useDesk(s => s.prefs.shortcuts);
  const id = messages[0]?.sessionId;
  const locating = useMessageTarget(s => !!id && s.target?.conversationId === id);
  const session = useFlowStore(s => s.snapshot.agentSessions.find(a => a.id === id && a.surface === "chat" && !a.activeTerminalId));
  const room = useFlowStore(s => s.snapshot.teamRooms.find(r => r.id === id));
  const server = useFlowStore(s => s.serverUrl);
  const saved = useSideQuestions(s => s.saved);
  const recent = useMemo(() => !session ? [] : saved.filter(s => s.thread.quote.origin.conversationId === id &&
    s.expires > Date.now() && liveSelection(s.thread, flow())).map(s => s.thread), [saved, id, messages, session, server]);
  const valid = useMemo(() => !side || liveSelection(side.initial, flow()), [side, session, server, messages]);
  useEffect(() => {
    // Do not cover a jump into an already visible split pane. The popover's
    // normal cleanup preserves its draft without refocusing the composer.
    if (locating) {
      setSide(undefined);
      setOffer(undefined);
    }
  }, [locating]);
  useEffect(() => {
    if (!valid) {
      setSide(undefined);
      notice("原消息已变更，已关闭临时追问。");
    }
  }, [valid]);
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
  const composer = () => timeline.current?.closest(".chat")?.querySelector<HTMLElement>(".composer :is(textarea, .cm-content)");
  const insert = (id: string, quote: DraftQuote) => {
    const input = composer();
    const readOnly = input instanceof HTMLTextAreaElement ? input.readOnly : input?.getAttribute("aria-readonly") === "true";
    if (!input || readOnly) return notice("当前草稿暂不可编辑，请稍后再引用。");
    appendQuote(id, quote);
    setSide(undefined);
    setOffer(undefined);
    window.getSelection()?.removeAllRanges();
    input.focus({ preventScroll: true });
  };
  if (side && session && valid) return <SideQuestionPopover {...side} close={() => {
    setSide(undefined);
    if (selected().tab?.id === id) composer()?.focus({ preventScroll: true });
  }}
    insert={quote => insert(session.id, quote)}/>;
  if (!offer || !message) return recent.length ? <div className="side-resume">
    <button type="button" aria-label="恢复只读追问" title={"恢复只读追问 · " + recent[0].quote.text}
      onClick={() => setSide({ initial: recent[0] })}>
      <MessageCircleQuestion size={13}/>继续追问<span className="truncate">{recent[0].quote.text}</span>
    </button>
    {recent.length > 1 && <select aria-label="其他暂存追问" value="" onChange={e => {
      if (e.target.value) setSide({ initial: recent[Number(e.target.value)] });
    }}>
      <option value="" disabled>另 {recent.length - 1} 处</option>
      {recent.slice(1).map((item, i) => <option key={i} value={i + 1}>{item.quote.text.slice(0, 60)}</option>)}
    </select>}
  </div> : null;
  const owner = session ?? room;
  if (!owner || owner.id !== message.sessionId) return null;
  const author = message.author?.name ?? (message.role === "user" ? "我" : assistantName ?? "智能体");
  const origin = messageOrigin(owner, session ? "session" : "room", message, offer.text);
  // A long answer can use the same heading more than once. Count rendered
  // matches before this range, never store the surrounding text.
  if (origin.length && offer.body.contains(offer.range.startContainer)) {
    const prefix = offer.range.cloneRange();
    prefix.selectNodeContents(offer.body);
    prefix.setEnd(offer.range.startContainer, offer.range.startOffset);
    const part = message.content.slice(origin.from, origin.from + origin.length).toLowerCase();
    const before = prefix.toString().toLowerCase();
    let occurrence = 0;
    for (let at = before.indexOf(part); at >= 0; at = before.indexOf(part, at + part.length)) occurrence++;
    if (occurrence) origin.occurrence = occurrence;
  }
  const quote = { messageId: message.id, author, text: offer.text, origin };
  const handoff = () => {
    setOffer(undefined);
    window.getSelection()?.removeAllRanges();
    show({ type: "handoff", source: { id: message.sessionId, messageId: message.id, selection: offer.text, origin } });
  };
  const showHandoff = message.status === "completed";
  const half = (session && showHandoff ? 130 : 65) + (showHandoff ? 45 : 0);
  return <div className="selection-reply" role="group" aria-label="选区操作" onMouseDown={e => e.preventDefault()}
    style={{ left: `clamp(min(50%, ${half}px), ${offer.left}px, 100% - ${half}px)`, top: offer.top }}>
    <button type="button" data-action="quote" aria-label="引用" onClick={() => insert(message.sessionId, quote)}>
      <Quote size={13}/>引用<kbd>{shortcutLabel("quote", shortcuts)}</kbd>
    </button>
    {session && showHandoff && <button type="button" data-action="sideQuestion" aria-label="只读追问" onClick={() => {
      if (quote.text.length > 60_000) return notice("追问选段最多 6 万字，请缩小选区。");
      const fresh: SideThread = { server, quote, draft: "", turns: [], scope: "excerpt",
        choice: useDesk.getState().prefs.sideQuestion ?? { providerId: session.providerId, model: session.model } };
      setSide({ range: offer.range, initial: recent.find(t => sameSelection(t, fresh)) ?? fresh });
      setOffer(undefined);
      window.getSelection()?.removeAllRanges();
    }}>
      <MessageCircleQuestion size={13}/>只读追问<kbd>{shortcutLabel("sideQuestion", shortcuts)}</kbd>
    </button>}
    {showHandoff && <button type="button" onClick={handoff}><Forward size={13}/>交接选段</button>}
  </div>;
}

export function QuotePreview({ id, quotes, input }: {
  id: string; quotes?: DraftQuote[]; input: RefObject<HTMLElement | null>;
}) {
  return <>
    <DraftSources id={id}/>
    {!!quotes?.length && <div className="quote-list">{quotes.map((quote, index) => <div className="quote-preview" key={index}>
      <div role="status">
        <strong className="truncate">引用 {quote.author}</strong>
        <div title={quote.text}>{quote.text}</div>
      </div>
      <LocateSource id={id} origin={quote.origin?.conversationId === id && quote.origin.messageId === quote.messageId ? quote.origin : undefined}/>
      <IconButton label="取消引用" onClick={() => {
        removeQuote(id, index);
        input.current?.focus({ preventScroll: true });
      }}><X/></IconButton>
    </div>)}</div>}
  </>;
}
