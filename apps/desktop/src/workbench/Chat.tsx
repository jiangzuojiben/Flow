import { lazy, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown, ArrowUp, BookOpen, Columns2, Copy, Hand, LoaderCircle, MessageSquare, MessageSquarePlus,
  RefreshCw, Search, Settings, SquareTerminal, Tickets, Timer, Trash2, X,
} from "lucide-react";
import type { AgentSessionRecord, ChatImage, RoleBotRecord, SessionMessageRecord, WorktreeRecord } from "@flow/shared";
import { useFlowStore, useTicketScope } from "../store/useFlowStore";
import { enterTicket, STATUS_LABELS, TicketAgentBadge } from "../components/teamwork/ticketShared";
import { setTicketStatus } from "../components/teamwork/TicketReview";
import { useBuffers, useDesk } from "./desk";
import { copyText, deleteChat, flow, newChat, notice, report, show, split, splitFromChat, switchSurface, useMessageTarget } from "./actions";
import { type DraftTab, providerNames, surfaceAction } from "./tabs";
import { Action, AgentIcon, Avatar, IconButton, Modal, Popup } from "./ui";
import { Composer } from "./Composer";
import { ToolActivity } from "./ToolActivity";
import { checkLimits, imageSource } from "./attachments";

const Reply = lazy(() => import("./Reply"));

function Images({ messageId }: { messageId: string }) {
  const element = useRef<HTMLDivElement>(null);
  const [images, setImages] = useState<ChatImage[]>([]);
  const [open, setOpen] = useState<ChatImage>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      flow().dispatchCommand({ type: "session.images", messageId })
        .then(result => setImages(result.images)).catch(() => setFailed(true));
    }, { rootMargin: "200px" });
    observer.observe(element.current!);
    return () => observer.disconnect();
  }, [messageId]);
  return <div className="message-images" ref={element}>
    {failed && <span>图片加载失败</span>}
    {images.map((image, i) => <button key={i} title={image.name} onClick={() => setOpen(image)}>
      <img src={imageSource(image)} alt={image.name}/>
    </button>)}
    {open && <Modal title={open.name} width={970} close={() => setOpen(undefined)}>
      <img className="image-preview" src={imageSource(open)} alt={open.name}/>
    </Modal>}
  </div>;
}

async function editAgain(message: SessionMessageRecord) {
  const { images } = message.imageCount
    ? await flow().dispatchCommand({ type: "session.images", messageId: message.id }) : { images: [] };
  const buffers = useBuffers.getState();
  const draft = buffers.prompts[message.sessionId];
  const attachments = [...(draft?.attachments ?? []), ...images.map(image => ({ name: image.name, image, text: "" }))];
  checkLimits(attachments);
  buffers.setPrompt(message.sessionId, {
    text: [draft?.text, message.content].filter(Boolean).join("\n"), attachments,
  });
  document.querySelector<HTMLTextAreaElement>(".pane.focused .composer textarea")?.focus();
}

export type DisplayMessage = SessionMessageRecord & { author?: { name: string; bot?: RoleBotRecord } };
type Checkout = Pick<WorktreeRecord, "id" | "path">;
const Message = memo(function Message({ message, highlighted, wt }: {
  message: DisplayMessage; highlighted: boolean; wt?: Checkout;
}) {
  const user = message.role === "user";
  const pending = useFlowStore(s => message.status === "streaming" && s.snapshot.agentApprovals?.find(a => a.sessionId === message.sessionId));
  if (message.role === "system") return <p className={"room-note" + (highlighted ? " found" : "")}>{message.content}</p>;
  return <article className={`message ${user ? "from-user" : "from-agent"} ${highlighted ? "found" : ""}`}
    data-message={message.id}>
    {message.author && <div className="room-author">
      <Avatar bot={message.author.bot} size={22}/>{message.author.name}
    </div>}
    {message.thinking && <details className="activity-detail">
      <summary>思考过程</summary><pre>{message.thinking}</pre>
    </details>}
    <ToolActivity wt={wt} tools={message.toolEvents}/>
    {!!message.imageCount && <Images messageId={message.id}/>}
    {message.content && <div className={"message-body " + message.status}>
      {user ? message.content : <Suspense fallback={message.content}>
        <Reply content={message.content} wt={wt} sessionId={message.sessionId} streaming={message.status === "streaming"}/>
      </Suspense>}
    </div>}
    {message.status === "streaming" && <div className="turn-status">{pending ?
      <><Hand size={14}/>{pending.questions ? "等待回答" : "等待你的审批"}</> : <><LoaderCircle className="animate-spin" size={14}/>正在处理…</>}</div>}
    {message.status === "aborted" && <div className="turn-status">已停止</div>}
    <div className="message-actions">
      {message.source === "cli_imported" && <span>来自 CLI</span>}
      <time>{new Date(message.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
      <IconButton label="复制消息" onClick={() => copyText(message.content)}><Copy/></IconButton>
      {user && <IconButton label="再次编辑" onClick={() => report(editAgain(message))}><RefreshCw/></IconButton>}
    </div>
  </article>;
});

// Keep just the reading position of recently viewed chats. The CLI transcript
// preview is independent, so jumping to a search hit there doesn't move a chat.
const readingPositions = new Map<string, number>();

export function Timeline({ messages, find, setFind, wt, focused }: {
  messages: DisplayMessage[]; find: boolean; setFind: (value: boolean) => void; wt?: WorktreeRecord; focused?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const checkout = useMemo(() => wt && { id: wt.id, path: wt.path }, [wt?.id, wt?.path]);
  const conversation = wt && messages[0]?.sessionId;
  const lastUser = messages.findLast(m => m.role === "user")?.id;
  const previousUser = useRef(lastUser);
  const target = useMessageTarget(s => s.target);
  const pinned = useRef(true);
  const lastBottom = useRef(0);
  const [jump, setJump] = useState(false);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const matches = find && query ? messages.filter(m => m.content.toLowerCase().includes(query.toLowerCase())) : [];
  const highlighted = matches[index % matches.length]?.id;
  const closeFind = () => {
    setFind(false);
    ref.current?.closest(".chat")?.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!focused) return;
    const open = () => {
      setFind(true);
      field.current?.focus();
      field.current?.select();
    };
    window.addEventListener("flow:find", open);
    return () => window.removeEventListener("flow:find", open);
  }, [focused, setFind]);
  useEffect(() => {
    if (!target || messages[0]?.sessionId !== target.conversationId) return;
    const at = messages.filter(m => m.content.toLowerCase().includes(target.query.toLowerCase()))
      .findIndex(m => m.id === target.messageId);
    if (at < 0) return;
    setQuery(target.query);
    setIndex(at);
    setFind(true);
    field.current?.focus();
    useMessageTarget.setState({ target: undefined });
  }, [target, messages, setFind]);
  const end = () => {
    const view = ref.current;
    if (!view || !view.clientHeight) return;
    view.scrollTop = view.scrollHeight;
    lastBottom.current = view.scrollTop;
    pinned.current = true;
    setJump(false);
    if (conversation) readingPositions.delete(conversation);
  };
  const follow = () => {
    const view = ref.current;
    if (find || !pinned.current || !view?.clientHeight) return;
    // A message refresh or a resize can race the scroll event. Never pull a
    // reader back down if they already moved away from the previous bottom.
    if (view.scrollTop < lastBottom.current - 1 && view.scrollHeight - view.clientHeight - view.scrollTop >= 60) return;
    end();
  };
  useLayoutEffect(() => {
    previousUser.current = lastUser;
    const position = conversation && readingPositions.get(conversation);
    if (typeof position !== "number" || !ref.current) return;
    pinned.current = false;
    ref.current.scrollTop = position;
    setJump(true);
  }, [conversation]);
  useLayoutEffect(() => {
    if (lastUser && previousUser.current !== lastUser) {
      previousUser.current = lastUser;
      setFind(false);
      end();
      return;
    }
    follow();
  }, [messages.length, lastUser, find, focused]);
  useEffect(() => {
    const content = ref.current?.firstElementChild;
    if (!content) return;
    const resize = new ResizeObserver(follow);
    resize.observe(content);
    resize.observe(ref.current!);
    return () => resize.disconnect();
  }, [find, conversation]);
  useLayoutEffect(() => {
    if (highlighted) ref.current?.querySelector(".found")?.scrollIntoView({ block: "center" });
  }, [highlighted]);
  const next = (direction: number) => {
    if (matches.length) setIndex(i => (i + direction + matches.length) % matches.length);
  };
  return <div className="timeline-wrap">
    {find && <div className="inline-find">
      <Search size={13}/><input ref={field} autoFocus value={query} placeholder="在聊天中查找" onChange={e => { setQuery(e.target.value); setIndex(0); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Escape") closeFind();
          if (e.key === "Enter") next(e.shiftKey ? -1 : 1);
        }}/>
      <small>{matches.length ? (index % matches.length + 1) + "/" : ""}{matches.length}</small>
      <IconButton label="上一个" onClick={() => next(-1)}><ArrowUp/></IconButton>
      <IconButton label="下一个" onClick={() => next(1)}><ArrowDown/></IconButton>
      <IconButton label="关闭查找" onClick={closeFind}><X/></IconButton>
    </div>}
    <div ref={ref} role="log" aria-label="聊天记录" className="timeline"
      onScroll={e => {
        const view = e.currentTarget;
        if (!view.clientHeight) return;
        pinned.current = view.scrollHeight - view.scrollTop - view.clientHeight < 60;
        if (pinned.current) lastBottom.current = view.scrollTop;
        if (conversation) {
          readingPositions.delete(conversation);
          if (!pinned.current) readingPositions.set(conversation, view.scrollTop);
          if (readingPositions.size > 100) readingPositions.delete(readingPositions.keys().next().value!);
        }
        setJump(!pinned.current);
      }}>
      <div className="conversation">
        {messages.map(message => <Message key={message.id} wt={checkout} message={message} highlighted={message.id === highlighted}/>)}
      </div>
    </div>
    {jump && <IconButton label="回到底部" className="jump" onClick={end}><ArrowDown/></IconButton>}
  </div>;
}

function PromptCacheTimer({ completed }: { completed: string }) {
  const minutes = useDesk(s => s.prefs.cacheTimer ? s.prefs.cacheMinutes : 0);
  const [now, setNow] = useState(Date.now);
  const expires = Date.parse(completed) + minutes * 60000;
  useEffect(() => {
    if (!minutes || !Number.isFinite(expires)) return;
    let handle: number | undefined;
    const refresh = () => {
      const time = Date.now();
      setNow(time);
      if (time < expires) handle = window.setTimeout(refresh, Math.min(1000, expires - time));
    };
    refresh();
    return () => clearTimeout(handle);
  }, [expires, minutes]);
  const left = Math.ceil((expires - now) / 1000);
  if (!minutes || !(left > 0)) return null;
  return <span className="cache-time" role="timer" title={`Claude 提示缓存预计剩余时间，按 ${minutes} 分钟估算`}>
    <Timer size={12}/>{Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
  </span>;
}

function ChatTicketBar({ wt, chat }: { wt: WorktreeRecord; chat: DraftTab | AgentSessionRecord }) {
  const draft = "kind" in chat;
  const project = useFlowStore(s => s.snapshot.projects.find(p => p.id === wt.projectId));
  const linkedTicket = useFlowStore(s => {
    const projectTickets = s.snapshot.teamTickets.filter(t => t.projectId === wt.projectId);
    if (!draft) {
      const bySession = projectTickets.find(t => t.sessionId === chat.id);
      if (bySession) return bySession;
    }
    if (wt.isMainCheckout) return undefined;
    return (
      projectTickets.find(t => t.worktreeId === wt.id && t.status === "in_progress") ??
      projectTickets.find(t => t.worktreeId === wt.id && t.status === "in_review") ??
      projectTickets.find(t => t.worktreeId === wt.id)
    );
  });
  const linkedTemp = useFlowStore(s => {
    const projectTemps = s.snapshot.localTempTickets.filter(t => t.projectId === wt.projectId);
    if (!draft) {
      const bySession = projectTemps.find(t => t.sessionId === chat.id);
      if (bySession) return bySession;
    }
    return !wt.isMainCheckout ? projectTemps.find(t => t.worktreeId === wt.id) : undefined;
  });

  const goBoard = () => {
    useTicketScope.getState().setScope("project");
    flow().selectWorktree(wt.id, false, true);
    flow().setActiveNav("teamwork");
  };

  if (linkedTicket) {
    const checked = linkedTicket.acceptance.filter(i => i.checked).length;
    return <div className="chat-ticket-bar is-linked" role="status">
      <span className="ticket-status" data-status={linkedTicket.status}>{STATUS_LABELS[linkedTicket.status]}</span>
      <code>{linkedTicket.id}</code>
      <span className="chat-ticket-title truncate" title={linkedTicket.title}>{linkedTicket.title}</span>
      {linkedTicket.agentSpec && <TicketAgentBadge spec={linkedTicket.agentSpec}/>}
      <span className="chat-ticket-checks" title="验收清单完成度">
        {checked}/{linkedTicket.acceptance.length}
      </span>
      <span className="spacer"/>
      <button type="button" className="chat-ticket-btn" onClick={goBoard}>打开单子看板</button>
      {linkedTicket.status === "in_progress" && (
        <button
          type="button"
          className="chat-ticket-btn is-accent"
          onClick={() => report(setTicketStatus(linkedTicket, "in_review").then(() => notice(`${linkedTicket.id} 已提交验收`)))}
        >
          提交验收
        </button>
      )}
      {linkedTicket.status === "in_review" && (
        <button type="button" className="chat-ticket-btn is-accent" onClick={() => enterTicket(linkedTicket, wt, true)}>
          对比验收
        </button>
      )}
    </div>;
  }

  if (linkedTemp) {
    return <div className="chat-ticket-bar is-temp" role="status">
      <span className="ticket-status" data-status={linkedTemp.status}>本地临时单</span>
      <code>{linkedTemp.id}</code>
      <span className="chat-ticket-title truncate" title={linkedTemp.title}>{linkedTemp.title}</span>
      <span className="spacer"/>
      <button type="button" className="chat-ticket-btn" onClick={goBoard}>打开单子看板</button>
    </div>;
  }

  if (project?.isGitRepo && wt.isMainCheckout) {
    const memCount = project.memoryRules?.length ?? 0;
    return <div className="chat-ticket-bar is-planning" role="status">
      <Tickets size={12}/>
      <span className="chat-ticket-hint truncate">
        主分支规划对话（软约束） · 对齐方案后 AI 可直接生成拆单卡片入池
      </span>
      <span className="spacer"/>
      <button
        type="button"
        className="chat-ticket-btn"
        onClick={() => show({ type: "projectMemory", projectId: project.id })}
      >
        <BookOpen size={11}/>
        {memCount > 0 ? `项目记忆 · ${memCount}` : "项目记忆"}
      </button>
      <button type="button" className="chat-ticket-btn" onClick={() => splitFromChat(wt, chat)}>
        <Tickets size={11}/>拆单
      </button>
    </div>;
  }

  return null;
}

export function Chat({ wt, chat, focused }: {
  wt: WorktreeRecord; chat: DraftTab | AgentSessionRecord; focused: boolean;
}) {
  const [find, setFind] = useState(false);
  const draft = "kind" in chat;
  const tab = draft ? chat : { id: chat.id, kind: "session" as const };
  const agent = providerNames[chat.providerId];
  const health = useFlowStore(s => s.snapshot.installedAgents.find(a => a.providerId === chat.providerId));
  const bot = useFlowStore(s => s.snapshot.roleBots.find(b => b.id === chat.botId));
  const connected = useFlowStore(s => s.connected);
  const messages = useFlowStore(s => s.messagesBySession[chat.id]);
  const running = !draft && chat.status === "running";
  const fontSize = useDesk(s => s.prefs.chatFont);
  useEffect(() => {
    if (connected && !draft) void flow().fetchSessionMessages(chat.id);
  }, [chat.id, draft, connected]);
  return <div className="chat" style={{ fontSize }}>
    <div className="pane-actions">
      {!draft && chat.providerId === "claude" && chat.status === "idle" && chat.lastTurnCompletedAt &&
        <PromptCacheTimer completed={chat.lastTurnCompletedAt}/>}
      <IconButton label="拆单" className="split-ticket" onClick={() => splitFromChat(wt, chat)}><Tickets/>拆单</IconButton>
      <IconButton label="新建聊天" onClick={() => newChat(chat.providerId, bot)}><MessageSquarePlus/></IconButton>
      <IconButton label="向右拆分 (Ctrl+Shift+D)" onClick={() => split("right")}><Columns2/></IconButton>
      <Popup label="聊天设置" align="end" trigger={<Settings/>} width={246}>
        <div className="menu-title">{bot?.name ?? agent}</div>
        <Action icon={<SquareTerminal/>} disabled={running || !health?.supportsInteractiveCli} hint="Ctrl ⇧ J"
          onClick={() => report(switchSurface(wt.id, tab))}>{surfaceAction(chat, health).label}</Action>
        {!draft && <>
          <Action icon={<RefreshCw/>} disabled={running} onClick={() => report(flow().syncSessionTranscript(chat.id))}>同步本地会话记录</Action>
          <Action icon={<Search/>} disabled={!messages?.length} hint="Ctrl F" onClick={() => setFind(true)}>在聊天中查找</Action>
          {chat.providerSessionId && <Action icon={<Copy/>} onClick={() => copyText(chat.providerSessionId!)}>复制会话 ID</Action>}
        </>}
        {bot && <Action icon={<Avatar bot={bot} size={15}/>} onClick={() => show({ type: "bot", bot })}>Bot 设置</Action>}
        <Action icon={<AgentIcon id={chat.providerId}/>} onClick={() => show({ type: "settings" })}>偏好设置</Action>
        {!draft && <><hr/><Action icon={<Trash2/>} disabled={running} danger onClick={() => deleteChat(tab)}>删除会话</Action></>}
      </Popup>
    </div>
    {!draft && !messages ? <div className="chat-empty"><LoaderCircle size={17} className="animate-spin"/></div> :
      !messages?.length ? <div className="chat-empty">
        {bot ? <Avatar bot={bot} size={48}/> : <div className="empty-icon"><MessageSquare size={24}/></div>}
        <h2>开始与 {bot?.name ?? agent} 聊天</h2>
        <p>{bot?.systemPrompt ?? `让 ${agent} 检查代码、解释输出或进行修改`}</p>
      </div> : <Timeline messages={messages} wt={wt} focused={focused} find={find} setFind={setFind}/>}
    <ChatTicketBar wt={wt} chat={chat}/>
    <Composer wt={wt} chat={chat} focused={focused}/>
  </div>;
}
