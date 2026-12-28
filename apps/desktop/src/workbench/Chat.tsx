import { createContext, lazy, memo, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown, ArrowUp, BookOpen, Columns2, Copy, Forward, GitFork, Hand, LoaderCircle, MessageSquare, MessageSquarePlus,
  RefreshCw, RotateCcw, Search, Settings, SquareTerminal, Tickets, Timer, Trash2, X,
} from "lucide-react";
import { isRewindPoint, type AgentSessionRecord, type ChatImage, type FlowCommandResultMap,
  type RoleBotRecord, type SessionMessageRecord, type WorktreeRecord } from "@flow/shared";
import { useFlowStore, useTicketScope } from "../store/useFlowStore";
import { enterTicket, STATUS_LABELS, TicketAgentBadge } from "../components/teamwork/ticketShared";
import { setTicketStatus } from "../components/teamwork/TicketReview";
import { openDispatch } from "../components/teamwork/dispatchDesk";
import { useBuffers, useDesk } from "./desk";
import { inputMethodActive } from "./inputMethod";
import { copyText, deleteChat, flow, newChat, notice, report, show, split, splitFromChat, useMessageTarget } from "./actions";
import { type DraftTab, providerNames } from "./tabs";
import { SurfaceSwitch } from "./SurfaceSwitch";
import { Action, AgentIcon, Avatar, IconButton, Modal, Popup } from "./ui";
import { Composer } from "./Composer";
import { ChatForks, ForkAction, ForkOrigin } from "./ChatFork";
import { SelectionReply } from "./SelectionReply";
import { type TimelineMemory, useTimelineWindow } from "./useTimelineWindow";
import { activityState, ToolActivity } from "./ToolActivity";
import { checkLimits, imageSource } from "./attachments";
import { useDismissOnNotice } from "./notifications";

const Reply = lazy(() => import("./Reply"));

function Images({ messageId, heights }: { messageId: string; heights: Map<string, number> }) {
  const element = useRef<HTMLDivElement>(null);
  const [images, setImages] = useState<ChatImage[]>([]);
  const [open, setOpen] = useState<ChatImage>();
  const [failed, setFailed] = useState(false);
  useDismissOnNotice(!!open, () => setOpen(undefined));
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
  // Reserve the last loaded height on remount without keeping image data alive.
  useLayoutEffect(() => {
    if (!images.length) return;
    const resize = new ResizeObserver(([entry]) => {
      if (entry.contentRect.height) heights.set(messageId, entry.contentRect.height);
    });
    resize.observe(element.current!);
    return () => resize.disconnect();
  }, [images, messageId, heights]);
  return <div className="message-images" ref={element}
    style={{ minHeight: !failed && !images.length ? heights.get(messageId) : undefined }}>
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
  refill(message, images);
}

function refill(message: SessionMessageRecord, images: ChatImage[]) {
  const buffers = useBuffers.getState();
  const draft = buffers.prompts[message.sessionId];
  const attachments = [...(draft?.attachments ?? []), ...images.map(image => ({ name: image.name, image, text: "" }))];
  checkLimits(attachments);
  buffers.setPrompt(message.sessionId, {
    ...draft, text: [draft?.text, message.content].filter(Boolean).join("\n"), attachments,
  });
  document.querySelector<HTMLElement>(".pane.focused .composer :is(textarea, .cm-content)")?.focus();
}

const RewindContext = createContext<((message: SessionMessageRecord) => void) | undefined>(undefined);

export function RewindDialog({ message, worktreeId, close }: {
  message: SessionMessageRecord; worktreeId: string; close: () => void;
}) {
  const { sessionId, id: messageId } = message;
  const [preview, setPreview] = useState<FlowCommandResultMap["session.rewind.preview"]>();
  const [restore, setRestore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<{ id: string; restore: boolean } | undefined>(undefined);
  const originalImages = useRef<ChatImage[] | undefined>(undefined);
  const dirty = useBuffers(s => Object.entries(s.files).some(([key, file]) =>
    key.startsWith(worktreeId + ":") && preview?.files.includes(file.path)));
  const conflict = dirty ? "待还原的文件有未保存的编辑，请先保存并重新核对。" : preview?.conflict;
  useEffect(() => {
    let active = true;
    flow().dispatchCommand({ type: "session.rewind.preview", sessionId, messageId })
      .then(result => { if (active) setPreview(result); })
      .catch(err => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [sessionId, messageId]);
  const submit = async () => {
    if (busy || !preview || restore && conflict) return;
    setBusy(true);
    setError("");
    try {
      // Load attachments before their message and image rows are removed.
      const images = originalImages.current ?? (message.imageCount
        ? (await flow().dispatchCommand({ type: "session.images", messageId })).images : []);
      if (images.length !== (message.imageCount ?? 0)) throw new Error("无法取回原问题的图片，请重新打开聊天。");
      originalImages.current = images;
      checkLimits([...(useBuffers.getState().prompts[sessionId]?.attachments ?? []),
        ...images.map(image => ({ image, name: image.name, text: "" }))]);
      if (request.current?.restore !== restore) request.current = { id: crypto.randomUUID(), restore };
      const result = await flow().dispatchCommand({
        type: "session.rewind", sessionId, messageId, requestId: request.current.id,
        revision: preview.revision, restoreFiles: restore,
      });
      close();
      refill(message, images);
      void flow().fetchSessionMessages(sessionId);
      notice(result.restoredFiles ? "已回退对话并还原 " + result.restoredFiles + " 个文件" : "已回退对话，原问题已放回输入框");
    } catch (err) {
      setError(err instanceof Error ? err.message : "回退失败，请重新核对。");
      setBusy(false);
    }
  };
  return <Modal title="回退到此处" close={() => { if (!busy) close(); }} width={480}>
    <div className="form-body rewind-dialog">
      <p className="confirm-copy">将移除此问题及之后的所有消息，原问题会放回输入框。待发消息将暂停。</p>
      <div className="truncate rewind-question">{message.content}</div>
      {preview?.context === "history" && <p className="confirm-copy">续聊时会开启独立会话，使用保留的最近对话文本恢复上下文，不含工具状态和图片。</p>}
      <label><input type="radio" name="rewind" disabled={busy} checked={!restore} onChange={() => setRestore(false)}/>仅回退对话</label>
      <label><input type="radio" name="rewind" disabled={busy || !preview || !!conflict} checked={restore}
        onChange={() => setRestore(true)}/>回退对话并还原文件变更</label>
      {!preview && !error && <span className="modal-sub">正在核对工作区…</span>}
      {conflict && <p role="alert" className="confirm-copy">{conflict}</p>}
      {preview && !conflict && (preview.files.length ? <details>
        <summary>涉及 {preview.files.length} 个文件。还原时会删除期间新增的文件</summary>
        <pre>{preview.files.join("\n")}</pre>
      </details> : <span className="modal-sub">此范围内没有文件变更</span>)}
      {error && <p role="alert" className="error-text">{error}</p>}
      <footer>
        <button type="button" className="secondary" data-autofocus disabled={busy} onClick={close}>取消</button>
        <button type="button" className="destructive" disabled={busy || !preview || (restore && !!conflict)}
          onClick={() => void submit()}>{busy ? "正在回退…" : "确认回退"}</button>
      </footer>
    </div>
  </Modal>;
}

export type DisplayMessage = SessionMessageRecord & { author?: { name: string; bot?: RoleBotRecord } };
type Checkout = Pick<WorktreeRecord, "id" | "path">;
const Message = memo(function Message({ message, highlighted, wt, memory }: {
  message: DisplayMessage; highlighted: boolean; wt?: Checkout; memory: TimelineMemory;
}) {
  const user = message.role === "user";
  const rewind = useContext(RewindContext);
  const pending = useFlowStore(s => message.status === "streaming" && s.snapshot.agentApprovals?.find(a => a.sessionId === message.sessionId));
  if (message.role === "system") return <p data-message={message.id} className={"room-note" + (highlighted ? " found" : "")}>{message.content}</p>;
  const details = activityState(memory.expanded, message.id);
  return <article className={`message ${user ? "from-user" : "from-agent"} ${highlighted ? "found" : ""}`}
    data-message={message.id} data-status={message.status}>
    {!user && message.author && <div className="room-author">
      <Avatar bot={message.author.bot} size={22}/>{message.author.name}
    </div>}
    {message.thinking && <details className="activity-detail" {...details("thinking")}>
      <summary>思考过程</summary><pre>{message.thinking}</pre>
    </details>}
    <ToolActivity wt={wt} tools={message.toolEvents} details={details}/>
    {message.steeredTo && <span className="turn-status">本轮补充指令</span>}
    {!!message.imageCount && <Images messageId={message.id} heights={memory.imageHeights}/>}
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
      {message.status === "completed" && message.content.trim() && <IconButton label="交接给智能体"
        className="message-handoff" onClick={() => show({ type: "handoff", source: { id: message.sessionId, messageId: message.id } })}>
        <Forward/>交接
      </IconButton>}
      {!user && <ForkAction message={message}/>}
      {user && wt && <IconButton label="再次编辑" onClick={() => report(editAgain(message))}><RefreshCw/></IconButton>}
      {rewind && isRewindPoint(message) && <IconButton label="回退到此处" onClick={() => rewind(message)}><RotateCcw/></IconButton>}
    </div>
    {!user && <ForkOrigin message={message}/>}
  </article>;
});

export function Timeline({ messages, find, setFind, wt, focused, assistantName }: {
  messages: DisplayMessage[]; find: boolean; setFind: (value: boolean) => void; wt?: WorktreeRecord; focused?: boolean;
  assistantName?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const checkout = useMemo(() => wt && { id: wt.id, path: wt.path }, [wt?.id, wt?.path]);
  const conversation = wt && messages[0]?.sessionId;
  const lastUser = messages.findLast(m => m.role === "user")?.id;
  const previousUser = useRef(lastUser);
  const target = useMessageTarget(s => s.target);
  const [search, setSearch] = useState({ query: "", index: 0 });
  const { query, index } = search;
  const matches = useMemo(() => {
    const needle = query.toLowerCase();
    return find && needle ? messages.filter(m => m.content.toLowerCase().includes(needle)) : [];
  }, [messages, find, query]);
  const highlighted = matches[index % matches.length]?.id;
  // Repeating Enter should reveal even a single match again after manual scrolling.
  const hit = useMemo(() => highlighted ? { id: highlighted, query: search.query } : undefined, [highlighted, search]);
  const { first, end, before, after, jump, scrollToEnd, inspectActivity, onScroll, memory } =
    useTimelineWindow(ref, messages, conversation, find, hit);
  const closeFind = () => {
    setFind(false);
    const target = ref.current?.closest(".chat")?.querySelector<HTMLElement>(".composer :is(textarea, .cm-content)") ??
      ref.current?.closest<HTMLElement>(".history-body");
    target?.focus({ preventScroll: true });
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
    setSearch({ query: target.query, index: at });
    setFind(true);
    field.current?.focus();
    useMessageTarget.setState({ target: undefined });
  }, [target, messages, setFind]);
  useLayoutEffect(() => {
    if (lastUser && previousUser.current !== lastUser) {
      setFind(false);
      scrollToEnd();
    }
    previousUser.current = lastUser;
  }, [lastUser]);
  const next = (direction: number) => {
    if (matches.length) setSearch({ query, index: (index + direction + matches.length) % matches.length });
  };
  return <div className="timeline-wrap">
    {find && <div className="inline-find">
      <Search size={13}/><input ref={field} autoFocus value={query} placeholder="在聊天中查找" onChange={e => setSearch({ query: e.target.value, index: 0 })}
        onKeyDown={e => {
          if (inputMethodActive(e.nativeEvent)) return;
          if (e.key === "Escape") { e.preventDefault(); closeFind(); }
          if (e.key === "Enter") next(e.shiftKey ? -1 : 1);
        }}/>
      <small>{matches.length ? (index % matches.length + 1) + "/" : ""}{matches.length}</small>
      <IconButton label="上一个" onClick={() => next(-1)}><ArrowUp/></IconButton>
      <IconButton label="下一个" onClick={() => next(1)}><ArrowDown/></IconButton>
      <IconButton label="关闭查找" onClick={closeFind}><X/></IconButton>
    </div>}
    <div ref={ref} role="log" aria-label="聊天记录" className="timeline" onScroll={onScroll}
      onClickCapture={e => {
        if ((e.target as Element).closest('.message:not([data-status="streaming"]) details:not([open]) > summary')) {
          inspectActivity();
        }
      }}>
      <div className="conversation">
        <div aria-hidden style={{ height: before }}/>
        {messages.slice(first, end).map(message => <Message key={message.id} wt={checkout}
          message={message} memory={memory} highlighted={message.id === highlighted}/>)}
        {after > 0 && <div aria-hidden style={{ height: after }}/>}
      </div>
    </div>
    {jump && <IconButton label="回到底部" className="jump" onClick={() => {
      if (find) closeFind();
      scrollToEnd();
    }}><ArrowDown/></IconButton>}
    {conversation && <SelectionReply key={conversation} timeline={ref} messages={messages} assistantName={assistantName}/>}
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
  const [rewind, setRewind] = useState<SessionMessageRecord>();
  const draft = "kind" in chat;
  const tab = draft ? chat : { id: chat.id, kind: "session" as const };
  const agent = providerNames[chat.providerId];
  const bot = useFlowStore(s => s.snapshot.roleBots.find(b => b.id === chat.botId));
  const connected = useFlowStore(s => s.connected);
  const messages = useFlowStore(s => s.messagesBySession[chat.id]);
  const dispatch = useFlowStore(s => s.snapshot.dispatches?.find(r => r.tasks.some(t => t.sessionId === chat.id)));
  const running = !draft && chat.status === "running";
  const fontSize = useDesk(s => s.prefs.chatFont);
  useEffect(() => {
    if (connected && !draft) void flow().fetchSessionMessages(chat.id);
  }, [chat.id, draft, connected]);
  return <div className="chat" style={{ fontSize }}>
    <div className="pane-actions">
      {!draft && chat.providerId === "claude" && chat.status === "idle" && chat.lastTurnCompletedAt &&
        <PromptCacheTimer completed={chat.lastTurnCompletedAt}/>}
      <SurfaceSwitch chat={chat} wtId={wt.id}/>
      {dispatch && <IconButton label={"返回任务分派 · " + dispatch.title} onClick={() => openDispatch(dispatch)}><GitFork/></IconButton>}
      <IconButton label="拆单" className="split-ticket" onClick={() => splitFromChat(wt, chat)}><Tickets/>拆单</IconButton>
      <IconButton label="新建聊天" onClick={() => newChat(chat.providerId, bot)}><MessageSquarePlus/></IconButton>
      <IconButton label="向右拆分" shortcut="splitRight" onClick={() => split("right")}><Columns2/></IconButton>
      <Popup label="聊天设置" align="end" trigger={<Settings/>} width={246}>
        <div className="menu-title">{bot?.name ?? agent}</div>
        <SurfaceSwitch chat={chat} wtId={wt.id} menu/>
        {!draft && <>
          <Action icon={<RefreshCw/>} disabled={running} onClick={() => report(flow().syncSessionTranscript(chat.id))}>同步本地会话记录</Action>
          <Action icon={<Search/>} disabled={!messages?.length} shortcut="find" onClick={() => setFind(true)}>在聊天中查找</Action>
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
      </div> : <ChatForks key={chat.id} session={draft ? undefined : chat}>
        <RewindContext.Provider value={!draft && connected && chat.surface === "chat" && !chat.activeTerminalId &&
          (chat.status === "idle" || chat.status === "error") ? setRewind : undefined}>
          <Timeline messages={messages} wt={wt} focused={focused} find={find} setFind={setFind} assistantName={bot?.name ?? agent}/>
        </RewindContext.Provider>
      </ChatForks>}
    {rewind?.sessionId === chat.id && <RewindDialog key={rewind.id} message={rewind} worktreeId={wt.id} close={() => setRewind(undefined)}/>}
    <ChatTicketBar wt={wt} chat={chat}/>
    <Composer wt={wt} chat={chat} focused={focused}/>
  </div>;
}
