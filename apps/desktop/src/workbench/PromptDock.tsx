import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ChevronUp, Pencil } from "lucide-react";
import type { AgentApproval, AgentProviderId, AgentSessionRecord } from "@flow/shared";
import { AgentPrompt } from "./AgentPrompt";
import { useNoticeTarget } from "./notifications";
import { useQuestionDraft } from "./pendingDrafts";
import "./promptDock.css";

type Props = {
  request?: AgentApproval;
  provider: AgentProviderId;
  session?: AgentSessionRecord;
  hasDraft: boolean;
  input: RefObject<HTMLElement | null>;
  focused: boolean;
  children: ReactNode;
};

function FoldedTitle({ request }: { request: AgentApproval }) {
  const { step } = useQuestionDraft(request);
  const questions = request.questions;
  return <span className="truncate">
    {questions && questions.length > 1 && `第 ${step + 1} / ${questions.length} 题 · `}
    {questions?.[step]?.question || request.title}
  </span>;
}

export function PromptDock({ request, provider, session, hasDraft, input, focused, children }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLDivElement>(null);
  const editorId = useId();
  const editorHeight = useRef(0);
  const editing = useRef(false);
  const wasCompact = useRef(false);
  const restore = useRef<HTMLButtonElement>(null);
  const owned = useRef(false);
  const focusNext = useRef<"prompt" | "restore" | "editor" | undefined>(undefined);
  const [folded, setFolded] = useState<string>();
  const [space, setSpace] = useState({ budget: 0, compact: false, scrollEditor: false });
  const id = request?.id;
  const target = useNoticeTarget(s => s.target && "sessionId" in s.target && s.target.sessionId === request?.sessionId &&
    s.target.id === id ? s.target : undefined);
  const collapsed = !!id && id === folded;
  const compact = !!id && !collapsed && space.compact;

  useLayoutEffect(() => {
    const dock = root.current;
    const pane = dock?.closest<HTMLElement>(".chat");
    const fields = editor.current;
    if (!id || !pane || !fields) return;
    // Measure the actual split pane, including any ticket and receipt bars.
    // Retain the last editor height while it is hidden to avoid oscillation.
    const measure = () => {
      if (!pane.clientHeight) return;
      const bars = pane.querySelectorAll<HTMLElement>(":scope > :is(.decision-history, .chat-ticket-bar)");
      const height = pane.clientHeight - [...bars].reduce((h, bar) => h + bar.offsetHeight, 0);
      // Leave 200px for history plus the ticket margin and rounding. Tiny
      // split panes still need room for the header, actions and a scroll area.
      const budget = Math.max(156, height - 204);
      if (fields.offsetHeight) editorHeight.current = Math.max(fields.offsetHeight, fields.scrollHeight);
      const compact = budget < editorHeight.current + 290;
      const scrollEditor = budget < editorHeight.current + 50;
      // Growing a multiline draft must not divert the next key to an answer.
      if (compact && editing.current && fields.contains(document.activeElement)) setFolded(id);
      setSpace(old => old.budget === budget && old.compact === compact && old.scrollEditor === scrollEditor
        ? old : { budget, compact, scrollEditor });
    };
    const observer = new ResizeObserver(measure);
    const observe = () => {
      observer.disconnect();
      observer.observe(pane);
      observer.observe(fields);
      pane.querySelectorAll(":scope > :is(.decision-history, .chat-ticket-bar)").forEach(el => observer.observe(el));
      measure();
    };
    // A receipt can arrive after the next request has already mounted.
    const bars = new MutationObserver(observe);
    bars.observe(pane, { childList: true });
    observe();
    return () => { bars.disconnect(); observer.disconnect(); };
  }, [id]);

  useLayoutEffect(() => {
    if (wasCompact.current && !compact && input.current instanceof HTMLTextAreaElement) {
      // A draft restored while hidden had no measurable scroll height.
      input.current.style.height = "0";
      input.current.style.height = input.current.scrollHeight + "px";
    }
    wasCompact.current = compact;
  }, [compact, input]);

  useLayoutEffect(() => {
    if (!focused || !target) return;
    setFolded(undefined);
    // Focus the card, never a decision button. A deferred frame could take
    // Enter away from someone already typing in the newly opened chat.
    if (collapsed) focusNext.current = "prompt";
    else if (!document.querySelector("dialog[open], .popup"))
      root.current?.querySelector<HTMLElement>(".agent-approval")?.focus({ preventScroll: true });
  }, [focused, target]);

  useLayoutEffect(() => {
    const next = focusNext.current;
    focusNext.current = undefined;
    if (!focused || document.querySelector("dialog[open], .popup")) return;
    if (!next && !(owned.current && document.activeElement === document.body) &&
        !(compact && editor.current?.contains(document.activeElement))) return;
    const card = root.current?.querySelector<HTMLElement>(".agent-approval");
    const element = next === "restore" ? restore.current : next === "editor" || !card ? input.current : card;
    element?.focus({ preventScroll: true });
    if (next === "editor" && space.scrollEditor) element?.scrollIntoView({ block: "nearest" });
  }, [id, collapsed, compact, focused, input]);

  const queue = session?.queue;
  const count = queue?.items.length ?? 0;
  const queued = count ? count + " 条待发" + (queue?.paused ? " · 已暂停" : "") +
    (queue?.paused && queue.items.some(i => i.unconfirmed && i.id !== session?.turn?.sendingId) ? " · 待核对" : "") : "";
  const edit = () => { focusNext.current = "editor"; setFolded(id); };
  return <div className="composer-wrap" ref={root} data-prompt={id ? collapsed ? "folded" : "open" : undefined}
    data-scroll-editor={collapsed && space.scrollEditor || undefined}
    data-compact={compact || undefined} onFocusCapture={() => { owned.current = true; }}
    onBlurCapture={e => {
      if (e.relatedTarget instanceof Node && e.relatedTarget !== document.body && !root.current?.contains(e.relatedTarget)) owned.current = false;
    }}
    style={id && space.budget ? { maxHeight: space.budget } : undefined}>
    {request && (collapsed ? <button type="button" className="prompt-dock-bar" ref={restore} aria-expanded={false}
      onClick={() => { focusNext.current = "prompt"; setFolded(undefined); }}>
      <ChevronUp size={14}/>{request.questions ? "展开提问" : "展开审批"}
      <FoldedTitle request={request}/>
    </button> : <AgentPrompt key={request.id} request={request} provider={provider}
      onCollapse={() => { focusNext.current = "restore"; setFolded(id); }}/>)}
    {compact && <button type="button" className="prompt-dock-bar" aria-expanded={false} aria-controls={editorId} onClick={edit}
      aria-label={["编辑消息", hasDraft && "有草稿", queued].filter(Boolean).join(" · ")}>
      <Pencil size={13}/>编辑消息{hasDraft && <span>有草稿</span>}
      <span className="spacer"/>
      {queued && <span role="status">{queued}</span>}
    </button>}
    <div ref={editor} id={editorId} className="prompt-editor" hidden={compact}
      onInputCapture={() => { editing.current = !!id; }} onBlurCapture={() => { editing.current = false; }}>
      {children}
    </div>
  </div>;
}
