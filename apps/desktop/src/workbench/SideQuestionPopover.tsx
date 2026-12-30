import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, ExternalLink, LockKeyhole, Quote, Square, Trash2, X } from "lucide-react";
import {
  agentNames, agentPermissions, canLaunch, isAgentId,
  type SideQuestionTurn,
} from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { flow, openChat, overlayOpen, selected } from "./actions";
import { updatePrompt, useBuffers, type Preferences } from "./desk";
import { inputMethodActive } from "./inputMethod";
import { appendSideTurn, askSideQuestion, liveSelection, parkSideQuestion, sideContext, useSideQuestions, type SideThread } from "./sideQuestion";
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
    <select aria-label="只读追问智能体" title={agent?.displayName} disabled={disabled} value={value?.providerId ?? ""}
      onChange={e => change(isAgentId(e.target.value) ? { providerId: e.target.value } : undefined)}>
      <option value="" disabled={!settings}>{settings ? "跟随当前聊天" : "选择只读智能体"}</option>
      {value && !agent && <option disabled value={value.providerId}>{agentNames[value.providerId]} · 不可用</option>}
      {choices.map(a => <option key={a.providerId} value={a.providerId}>{settings ? a.displayName : agentNames[a.providerId]}</option>)}
    </select>
    {value && <>
      <input aria-label="只读追问模型" value={value.model ?? ""} maxLength={256} disabled={disabled || !agent}
        placeholder={agent?.defaultModel || "默认模型"} list={list}
        onChange={e => change({ providerId: value.providerId, model: e.target.value })}/>
      <datalist id={list}>{agent?.models?.map(m => <option value={m.id} key={m.id}>{m.label}</option>)}</datalist>
    </>}
  </div>;
}

export function SideQuestionPopover({ initial, range, close, insert }: {
  initial: SideThread; range?: Range; close: () => void; insert: (quote: SideThread["quote"]) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const request = useRef<AbortController | null>(null);
  const follow = useRef(true);
  const [thread, setThread] = useState(initial);
  const latest = useRef<SideThread | null>(initial);
  const update = (patch: Partial<SideThread>) => {
    latest.current = { ...thread, ...patch };
    setThread(latest.current);
  };
  const { choice, scope, draft, quote } = thread;
  const turns = thread.turns.filter(t => t.providerId === choice.providerId && t.scope === scope);
  const available = useFlowStore(s => s.snapshot.installedAgents.some(a =>
    a.providerId === choice.providerId && canLaunch(a, "chat") && agentPermissions(a.providerId, "chat").includes("plan_readonly")));
  const connected = useFlowStore(s => !!s.socketSnapshot && !s.switchingSurface);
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
      const rect = range?.startContainer.isConnected ? range.getBoundingClientRect() : bounds;
      const x = rect.left + rect.width / 2 - bounds.left - panel.offsetWidth / 2;
      const below = rect === bounds ? 12 : rect.bottom - bounds.top + 8;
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

  useLayoutEffect(() => {
    parkSideQuestion(initial, true);
    return () => {
      request.current?.abort();
      const current = latest.current;
      if (current && liveSelection(current, flow())) parkSideQuestion(current);
    };
  }, [initial]);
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
  }, [thread.turns, scope, choice.providerId, pending]);

  const discard = () => {
    latest.current = null;
    parkSideQuestion(thread, true);
    close();
  };
  const ask = async () => {
    const question = draft.trim();
    if (!connected || !available || busy || request.current || !question || !liveSelection(thread, flow())) return;
    const context = sideContext(thread);
    const controller = request.current = new AbortController();
    follow.current = true;
    input.current?.focus({ preventScroll: true });
    setPending({ question, answer: "" });
    setError("");
    try {
      const answer = await askSideQuestion(flow().serverUrl, { type: "session.sideQuestion", ...context, question },
        controller.signal, delta => setPending(t => t && { question, answer: t.answer + delta }));
      if (controller.signal.aborted || !liveSelection(thread, flow())) return;
      const next = appendSideTurn(thread.turns, {
        question, answer, scope, providerId: context.providerId,
        author: ["只读追问", agentNames[context.providerId], context.model].filter(Boolean).join(" · "),
      });
      if (!next.length) throw new Error("回答过长，无法暂存，请缩小问题范围。");
      update({ turns: next, draft: "" });
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "追问失败，请重试。");
    } finally {
      request.current = null;
      setPending(undefined);
    }
  };
  const promote = async () => {
    if (!connected || !available || !last || busy || !liveSelection(thread, flow())) return;
    const context = sideContext(thread);
    setPromoting(true);
    setError("");
    try {
      const { session: child } = await flow().dispatchCommand({ type: "session.promoteSideQuestion", ...context });
      if (flow().serverUrl !== thread.server || child.worktreeId !== context.source.worktreeId ||
          child.projectId !== context.source.projectId) throw new Error("工作区已变更，未转移草稿。");
      // Only this recipient's turns in the chosen scope were promoted.
      if ((box.current || useSideQuestions.getState().saved.some(s => s.thread === thread)) && liveSelection(thread, flow()))
        parkSideQuestion({ ...thread, draft: "", turns: thread.turns.filter(t => !turns.includes(t)) });
      if (box.current) {
        latest.current = null;
        close();
        if (!overlayOpen() && flow().activeNav === "workspace" && selected().tab?.id === context.sessionId)
          openChat(child.worktreeId, child.id);
      }
      // Activating a tab reconciles retained buffers. The HTTP result can
      // arrive before the new session is present in the WebSocket snapshot.
      if (draft && !useBuffers.getState().prompts[child.id]) updatePrompt(child.id, { text: draft });
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建聊天失败。");
      setPromoting(false);
    }
  };

  return <div className="side-question" role="dialog" aria-label="选段只读追问" ref={box}>
    <header>
      <LockKeyhole size={13}/><strong>只读追问</strong>
      <span className="truncate" title="Flow 仅在本窗口暂存最近 12 处，每处最多 16 轮。收起 30 分钟后清除。接收方按自身设置处理请求。">本窗口暂存 30 分钟</span>
      <span className="spacer"/>
      <IconButton label={last ? "引用最新回答" : "引用摘录"} disabled={busy}
        onClick={() => insert(last ? { ...quote, author: last.author, text: last.answer } : quote)}><Quote/></IconButton>
      <IconButton label="升级为新聊天" title="按当前范围创建独立只读聊天，未发送的追问放入新草稿"
        disabled={!last || busy || !available || !connected} onClick={() => void promote()}><ExternalLink/></IconButton>
      <IconButton label="丢弃追问" title="丢弃此选段的全部临时问答和输入" disabled={promoting} onClick={discard}><Trash2/></IconButton>
      <IconButton label="收起追问" disabled={promoting} onClick={close}><X/></IconButton>
    </header>
    <div className="side-excerpt truncate" title={quote.text}>{quote.text}</div>
    <div className="side-scope">
      <label>上下文<select aria-label="追问范围" value={scope} disabled={busy} onChange={e => {
        update({ scope: e.target.value === "history" ? "history" : "excerpt" });
        setError("");
      }}>
        <option value="excerpt">仅选段</option>
        <option value="history">含截至此消息的历史</option>
      </select></label>
      <span role="status">{scope === "history" ? "含本条未选部分和此前已完成对话，最近 6 万字。" : "不含原文其余部分和主草稿。"}
        {turns.length ? "另带下方问答，最多 6 万字。" : ""}
        {turns.length < thread.turns.length && "其他范围或智能体的回答已隔离。"}</span>
    </div>
    <div className="side-thread" ref={scroll} onScroll={({ currentTarget: el }) => {
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    }}>
      {turns.map((turn, i) => <div key={i}>
        <div className="side-prompt">{turn.question}</div>
        <div className="side-author">{turn.author}</div>
        <div>{turn.answer}</div>
      </div>)}
      {pending && <div><div className="side-prompt">{pending.question}</div>{pending.answer || "正在思考…"}</div>}
      {!connected && <p role="alert">请等待聊天重新连接。</p>}
      {!available && <p role="alert">请选择支持只读模式的智能体。</p>}
      {error && <p role="alert" className="error-text">{error}</p>}
    </div>
    <textarea ref={input} autoFocus rows={2} maxLength={16000} readOnly={busy} aria-label="只读追问"
      placeholder={pending ? "正在追问…" : last ? "继续追问…" : "针对选段提问…"} value={pending ? "" : draft}
      onChange={e => update({ draft: e.target.value })} onKeyDown={e => {
        if (e.key === "Enter" && !e.shiftKey && !inputMethodActive(e.nativeEvent)) {
          e.preventDefault();
          if (!e.repeat) void ask();
        }
      }}/>
    <footer>
      <span>发送给</span>
      <SideQuestionModel value={choice} change={next => {
        if (next) {
          const sameRecipient = next.providerId === choice.providerId && (next.model ?? "").trim() === (choice.model ?? "").trim();
          update({ choice: next, scope: sameRecipient ? scope : "excerpt" });
        }
        setError("");
      }} disabled={busy}/>
      <span className="spacer"/>
      {pending ? <IconButton label="停止追问" onClick={() => request.current?.abort()}><Square/></IconButton> :
        <IconButton label="发送追问" disabled={!draft.trim() || !available || busy || !connected} onClick={() => void ask()}><ArrowUp/></IconButton>}
    </footer>
  </div>;
}
