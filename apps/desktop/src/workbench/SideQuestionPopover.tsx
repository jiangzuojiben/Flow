import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, ExternalLink, LockKeyhole, Quote, Square, X } from "lucide-react";
import {
  agentNames, agentPermissions, canLaunch, isAgentId,
  type AgentSessionRecord, type MessageQuote, type SideQuestionTurn,
} from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { flow, openChat, selected } from "./actions";
import { updatePrompt, useDesk, type Preferences } from "./desk";
import { inputMethodActive } from "./inputMethod";
import { askSideQuestion } from "./sideQuestion";
import { IconButton } from "./ui";

type Choice = Preferences["sideQuestion"];

export function SideQuestionModel({ value, change, settings, disabled }: {
  value: Choice; change: (next: Choice) => void; settings?: boolean; disabled?: boolean;
}) {
  const list = useId();
  const agents = useFlowStore(s => s.snapshot.installedAgents);
  const choices = agents.filter(a => canLaunch(a, "chat") && agentPermissions(a.providerId, "chat").includes("plan_readonly"));
  const agent = choices.find(a => a.providerId === value?.providerId);
  return <div className="side-model">
    <select aria-label="Side Question 智能体" disabled={disabled} value={value?.providerId ?? ""}
      onChange={e => change(isAgentId(e.target.value) ? { providerId: e.target.value } : undefined)}>
      <option value="" disabled={!settings}>{settings ? "跟随当前聊天" : "选择只读智能体"}</option>
      {value && !agent && <option disabled value={value.providerId}>{agentNames[value.providerId]} · 不可用</option>}
      {choices.map(a => <option key={a.providerId} value={a.providerId}>{a.displayName}</option>)}
    </select>
    {value && <>
      <input aria-label="Side Question 模型" value={value.model ?? ""} maxLength={256} disabled={disabled || !agent}
        placeholder={agent?.defaultModel || "默认模型"} list={list}
        onChange={e => change({ providerId: value.providerId, model: e.target.value })}/>
      <datalist id={list}>{agent?.models?.map(m => <option value={m.id} key={m.id}>{m.label}</option>)}</datalist>
    </>}
  </div>;
}

type Turn = SideQuestionTurn & { author: string };

export function SideQuestionPopover({ session, range, quote, close, insert }: {
  session: AgentSessionRecord; range: Range; quote: MessageQuote; close: () => void; insert: (quote: MessageQuote) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const request = useRef<AbortController | null>(null);
  const follow = useRef(true);
  const [choice, setChoice] = useState<Choice>(() => useDesk.getState().prefs.sideQuestion ??
    { providerId: session.providerId, model: session.model });
  const available = useFlowStore(s => s.snapshot.installedAgents.some(a =>
    a.providerId === choice?.providerId && canLaunch(a, "chat") && agentPermissions(a.providerId, "chat").includes("plan_readonly")));
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<SideQuestionTurn>();
  const [promoting, setPromoting] = useState(false);
  const [error, setError] = useState("");
  const busy = !!pending || promoting;
  const last = turns.at(-1);

  useLayoutEffect(() => {
    const panel = box.current!;
    const host = panel.parentElement!;
    const position = () => {
      const bounds = host.getBoundingClientRect();
      const rect = range.getBoundingClientRect();
      const x = rect.left + rect.width / 2 - bounds.left - panel.offsetWidth / 2;
      const below = rect.bottom - bounds.top + 8;
      const above = rect.top - bounds.top - panel.offsetHeight - 8;
      const bottom = bounds.height - panel.offsetHeight - 6;
      const y = below <= bottom || above < 6 ? below : above;
      panel.style.left = Math.max(6, Math.min(x, bounds.width - panel.offsetWidth - 6)) + "px";
      panel.style.top = Math.max(6, Math.min(y, bottom)) + "px";
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(host);
    observer.observe(panel);
    const timeline = host.querySelector(".timeline");
    timeline?.addEventListener("scroll", position);
    return () => {
      observer.disconnect();
      timeline?.removeEventListener("scroll", position);
    };
  }, [range]);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    const dismiss = (e: KeyboardEvent) => {
      if (!promoting && e.key === "Escape" && !inputMethodActive(e) && box.current?.contains(document.activeElement)) {
        e.preventDefault();
        close();
      }
    };
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [close, promoting]);
  useLayoutEffect(() => {
    if (scroll.current && follow.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [turns, pending]);

  const context = choice && {
    sessionId: session.id, messageId: quote.messageId, excerpt: quote.text,
    providerId: choice.providerId, model: choice.model?.trim() || undefined,
    history: turns.map(({ question, answer }) => ({ question, answer })),
  };
  const ask = async () => {
    const question = draft.trim();
    if (!context || !available || busy || request.current || !question) return;
    const controller = request.current = new AbortController();
    follow.current = true;
    input.current?.focus({ preventScroll: true });
    setPending({ question, answer: "" });
    setDraft("");
    setError("");
    try {
      const answer = await askSideQuestion(flow().serverUrl, { type: "session.sideQuestion", ...context, question },
        controller.signal, delta => setPending(t => t && { question, answer: t.answer + delta }));
      if (!controller.signal.aborted) setTurns(previous => [...previous, {
        question, answer, author: "Side Question · " + (context.model || agentNames[context.providerId]),
      }]);
    } catch (err) {
      setDraft(question);
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "追问失败，请重试。");
    } finally {
      request.current = null;
      setPending(undefined);
    }
  };
  const promote = async () => {
    if (!context || !last || busy) return;
    setPromoting(true);
    setError("");
    try {
      const { session: child } = await flow().dispatchCommand({ type: "session.promoteSideQuestion", ...context });
      if (draft) updatePrompt(child.id, { text: draft });
      close();
      if (selected().tab?.id === session.id) openChat(child.worktreeId, child.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建聊天失败。");
      setPromoting(false);
    }
  };

  return <div className="side-question" role="dialog" aria-label="Side Question" ref={box}>
    <header>
      <LockKeyhole size={13}/><strong>Side Question</strong><span>只读</span>
      <span className="spacer"/>
      <IconButton label={last ? "引用最新回答" : "引用摘录"} disabled={busy}
        onClick={() => insert(last ? { ...quote, author: last.author, text: last.answer } : quote)}><Quote/></IconButton>
      <IconButton label="升级为新聊天" disabled={!last || busy || !available} onClick={() => void promote()}><ExternalLink/></IconButton>
      <IconButton label="关闭追问" disabled={promoting} onClick={close}><X/></IconButton>
    </header>
    <div className="side-excerpt truncate" title={quote.text}>{quote.text}</div>
    <div className="side-thread" ref={scroll} onScroll={({ currentTarget: el }) => {
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    }}>
      {turns.map((turn, i) => <div key={i}>
        <div className="side-prompt">{turn.question}</div>
        <div className="side-author">{turn.author}</div>
        <div>{turn.answer}</div>
      </div>)}
      {pending && <div><div className="side-prompt">{pending.question}</div>{pending.answer || "正在思考…"}</div>}
      {!available && <p role="alert">请选择支持只读模式的智能体。</p>}
      {error && <p role="alert" className="error-text">{error}</p>}
    </div>
    <textarea ref={input} autoFocus rows={2} maxLength={16000} readOnly={busy} aria-label="只读追问"
      placeholder={last ? "继续追问…" : "针对摘录提问，不影响主聊天…"} value={draft}
      onChange={e => setDraft(e.target.value)} onKeyDown={e => {
        if (e.key === "Enter" && !e.shiftKey && !inputMethodActive(e.nativeEvent)) {
          e.preventDefault();
          void ask();
        }
      }}/>
    <footer>
      <SideQuestionModel value={choice} change={setChoice} disabled={busy}/>
      <span className="spacer"/>
      {pending ? <IconButton label="停止追问" onClick={() => request.current?.abort()}><Square/></IconButton> :
        <IconButton label="发送追问" disabled={!draft.trim() || !available || busy} onClick={() => void ask()}><ArrowUp/></IconButton>}
    </footer>
  </div>;
}
