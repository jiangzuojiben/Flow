import { createContext, lazy, memo, Suspense, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import {
  ArrowDown, ArrowLeft, ArrowUp, Columns2, Copy, Forward, GitBranch, GitFork, LoaderCircle, MessageSquare, MessageSquarePlus,
  RefreshCw, RotateCcw, Search, Settings, SquareTerminal, Tickets, Timer, Trash2, X,
} from "lucide-react";
import { agentAttachmentCapabilities, formatTurnDuration, isRewindPoint, type AgentSessionRecord, type ChatImage, type FlowCommandResultMap,
  type RoleBotRecord, type SessionMessageRecord, type WorktreeRecord } from "@flow/shared";
import { useFlowStore, useTicketScope } from "../store/useFlowStore";
import { enterTicket, STATUS_LABELS, TicketAgentBadge } from "../components/teamwork/ticketShared";
import { setTicketStatus } from "../components/teamwork/TicketReview";
import {
  DEMO_STATUS_LABELS, DemoCleanupConfirmDialog, DemoPushDialog, formatDemoRemoteBranch, PublishFormalDialog,
  useDemoCleanup,
} from "../components/teamwork/TempTickets";
import { useBuffers, useDesk } from "./desk";
import { inputMethodActive } from "./inputMethod";
import { copyText, deleteChat, flow, newChat, notice, report, show, split, splitFromChat, useMessageTarget } from "./actions";
import { type DraftTab, providerNames } from "./tabs";
import { SurfaceSwitch } from "./SurfaceSwitch";
import { Action, AgentIcon, Avatar, IconButton, Modal, Popup } from "./ui";
import { Composer } from "./Composer";
import { DecisionHistory, DecisionList, useMessageDecisions, type DecisionGroup } from "./DecisionHistory";
import { ChatForks, ForkAction, ForkOrigin } from "./ChatFork";
import { SelectionReply } from "./SelectionReply";
import { hasTimelineSelection, type TimelineMemory, useTimelineMemory, useTimelineWindow } from "./useTimelineWindow";
import { sourceHit, timelineSearch, type TimelineHit } from "./timelineSearch";
import { replyTimeline, type WorkRow } from "./replyTimeline";
import { activityState, ToolActivity, ToolImages, Tool, type Details } from "./ToolActivity";
import { Thinking, TurnStatus } from "./TurnStatus";
import { checkLimits, imageSource } from "./attachments";
import { openDispatch } from "./notifications";
import { ChatMedia } from "./ChatMedia";
import { UserAttachmentStrip } from "./AttachmentChips";
import "./timeline.css";

// Moving between occurrences and refreshing tool state leave the Markdown
// unchanged. Preserve its text nodes (and any live selection) in those cases.
const Reply = memo(lazy(() => import("./Reply")));

function Images({ messageId, heights }: { messageId: string; heights: Map<string, number> }) {
  const element = useRef<HTMLDivElement>(null);
  const [images, setImages] = useState<ChatImage[]>([]);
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
    {images.map((image, i) => <ChatMedia key={i}
      item={{ name: image.name, kind: "image", src: imageSource(image) }}/>)}
  </div>;
}

async function editAgain(message: SessionMessageRecord) {
  const { images } = message.imageCount
    ? await flow().dispatchCommand({ type: "session.images", messageId: message.id }) : { images: [] };
  refill(message, images);
}

function sessionCapabilities(sessionId: string) {
  const snap = flow().snapshot;
  const session = snap.agentSessions.find(s => s.id === sessionId);
  if (!session) return undefined;
  const agent = snap.installedAgents.find(a => a.providerId === session.providerId);
  return agentAttachmentCapabilities(session.providerId, agent);
}

function refill(message: SessionMessageRecord, images: ChatImage[]) {
  const buffers = useBuffers.getState();
  const draft = buffers.prompts[message.sessionId];
  const attachments = [...(draft?.attachments ?? []), ...images.map(image => ({ name: image.name, image, text: "", delivery: "inline" as const, mediaKind: "image" as const }))];
  checkLimits(attachments, sessionCapabilities(message.sessionId));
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
        ...images.map(image => ({ image, name: image.name, text: "" }))], sessionCapabilities(sessionId));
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
type Checkout = Pick<WorktreeRecord, "id" | "path" | "projectId">;
type WorkProps = { wt?: Checkout; sessionId: string; details: Details; hit?: TimelineHit };

function WorkLog({ rows, preview, live, duration, ...props }: WorkProps & {
  rows: WorkRow[]; preview: WorkRow[]; live: boolean; duration?: number;
}) {
  const { details, hit } = props;
  const ref = useRef<HTMLDetailsElement>(null);
  const reveal = !!hit && rows.some(row => "tool" in row ? row.tool.id === hit.toolId :
    hit.part === "progress" && hit.progressIndex === row.index);
  const state = details(live ? "earlier-work" : "work", reveal);
  const [expanded, setExpanded] = useState(state.open && !reveal);
  const [jumpToError, setJumpToError] = useState(0);
  const progress = rows.filter(row => "text" in row).length;
  const failures = rows.filter(row => "tool" in row && row.tool.status === "error").length;
  const open = expanded || reveal;
  useLayoutEffect(() => {
    if (!jumpToError) return;
    const failed = ref.current?.querySelector<HTMLDetailsElement>('[data-tool-state="error"]');
    if (!failed) return;
    failed.open = true;
    failed.querySelector("summary")?.focus({ preventScroll: true });
    const view = failed.closest<HTMLElement>(".timeline");
    if (view) view.scrollTop += failed.getBoundingClientRect().top - view.getBoundingClientRect().top - 72;
  }, [jumpToError]);
  return <>
    <details className="activity-detail work-log" ref={ref} open={open} onToggle={event => {
      if (event.target !== event.currentTarget) return;
      state.onToggle(event);
      if (!reveal) setExpanded(event.currentTarget.open);
    }}>
      <summary><span>{live ? "全部进展" : "工作过程"}</span>
        {duration !== undefined && <span>用时 {formatTurnDuration(duration)}</span>}
        {!!progress && <span>{progress} 条进度</span>}
        {rows.length > progress && <span>{rows.length - progress} 次操作</span>}
        {!!failures && <button type="button" className="tool-failures"
          aria-label={failures + " 次操作失败，定位首个失败操作"} onClick={event => {
            event.preventDefault();
            setJumpToError(n => n + 1);
            // Opening via the native toggle also updates the virtual row memory.
            if (ref.current) ref.current.open = true;
            setExpanded(true);
          }}>{failures} 次操作失败</button>}
      </summary>
      {open && <div className="work-thread">
        <WorkRows rows={rows} {...props} streaming={live}/>
      </div>}
    </details>
    {!open && <WorkRows rows={preview} {...props} streaming={live}/>}
  </>;
}

function WorkRows({ rows, wt, sessionId, details, hit, streaming }: WorkProps & {
  rows: WorkRow[]; streaming?: boolean;
}) {
  return <>{rows.map((row, index) => "tool" in row
    ? <Tool key={"tool:" + row.tool.id} tool={row.tool} wt={wt} details={details} hit={hit}/>
    : <div key={row.index} className="message-body work-progress" data-progress-index={row.index}>
      <Suspense fallback={row.text}>
        <Reply content={row.text} wt={wt} sessionId={sessionId} streaming={!!streaming && index === rows.length - 1}/>
      </Suspense>
    </div>)}</>;
}

const Message = memo(function Message({ message, hit, wt, memory, decisions }: {
  message: DisplayMessage; hit?: TimelineHit; wt?: Checkout; memory: TimelineMemory; decisions?: DecisionGroup;
}) {
  const user = message.role === "user";
  const rewind = useContext(RewindContext);
  if (message.role === "system") return <p data-message={message.id} className={"room-note" + (hit ? " found" : "")}>{message.content}</p>;
  const details = activityState(memory.expanded, message.id);
  const timeline = replyTimeline(message);
  const body = timeline?.body ?? message.content;
  const work = { wt, details, sessionId: message.sessionId, hit };
  const live = message.status === "streaming" && !body;
  const grouped = timeline && timeline.preview.length < timeline.work.length;
  return <article className={`message ${user ? "from-user" : "from-agent"} ${hit ? "found" : ""}`}
    data-message={message.id} data-status={message.status} data-find-part={hit?.part}>
    {!user && message.author && <div className="room-author">
      <Avatar bot={message.author.bot} size={22}/>{message.author.name}
    </div>}
    {message.status === "streaming" && <TurnStatus message={message}/>}
    <Thinking message={message} details={details}/>
    {timeline ? <>
      {grouped ? <WorkLog key={live ? "running" : "settled"} rows={timeline.work} preview={timeline.preview}
        {...work} live={live} duration={message.durationMs}/> : <WorkRows rows={timeline.work} {...work} streaming={live}/>}
      <ToolImages tools={message.toolEvents} wt={wt} sessionId={message.sessionId}/>
    </> : <ToolActivity tools={message.toolEvents} {...work}/>}
    {message.steeredTo && <span className="turn-status">本轮补充指令</span>}
    {!!message.imageCount && <Images messageId={message.id} heights={memory.imageHeights}/>}
    {body && <div className={"message-body " + message.status}>
      {user ? <UserAttachmentStrip text={message.content} worktreeId={wt?.id}/> : <Suspense fallback={body}>
        <Reply content={body} wt={wt} sessionId={message.sessionId} streaming={message.status === "streaming"}/>
      </Suspense>}
    </div>}
    {decisions && <DecisionList group={decisions} details={details} reveal={hit?.part === "decision"}/>}
    {message.status === "aborted" && <div className="turn-status">已停止</div>}
    {(message.status !== "streaming" || !!body) && <div className="message-actions">
      {message.source === "cli_imported" && <span>来自 CLI</span>}
      <time>{new Date(message.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
      {!grouped && message.durationMs !== undefined && <span>用时 {formatTurnDuration(message.durationMs)}</span>}
      {!!body && <IconButton label={timeline ? "复制答复" : "复制消息"} onClick={() => copyText(body)}><Copy/></IconButton>}
      {message.status === "completed" && body.trim() && <IconButton label="交接给智能体"
        className="message-handoff" onClick={() => show({ type: "handoff", source: { id: message.sessionId, messageId: message.id } })}>
        <Forward/>交接
      </IconButton>}
      {!user && <ForkAction message={message}/>}
      {user && wt && <IconButton label="再次编辑" onClick={() => report(editAgain(message))}><RefreshCw/></IconButton>}
      {rewind && isRewindPoint(message) && <IconButton label="回退到此处" onClick={() => rewind(message)}><RotateCcw/></IconButton>}
    </div>}
    {!user && <ForkOrigin message={message}/>}
  </article>;
});

type TimelineHandle = { beginSend: () => () => void };

export function useChatTimeline(worktreeId: string, id: string) {
  const server = useFlowStore(s => s.serverUrl);
  const pane = useDesk(s => s.layouts[worktreeId]?.groups.find(group => group.active === id)?.paneId);
  const memory = useTimelineMemory(JSON.stringify([server, worktreeId, pane, id]));
  const [find, setFind] = useState(!!memory.search);
  const handle = useRef<TimelineHandle>(null);
  return { memory, find, setFind, handle };
}

const findScope = "查找消息正文、工具命令与摘要、已保存的输出预览和本机决定记录，不含原始日志";

export function Timeline({ messages, find, setFind, wt, focused, assistantName, memory: saved, handle, session }: {
  messages: DisplayMessage[]; find: boolean; setFind: (value: boolean) => void; wt?: WorktreeRecord; focused?: boolean;
  assistantName?: string; memory?: TimelineMemory; handle?: Ref<TimelineHandle>; session?: AgentSessionRecord;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const local = useTimelineMemory();
  const memory = saved ?? local;
  const checkout = useMemo(() => wt && { id: wt.id, path: wt.path, projectId: wt.projectId }, [wt?.id, wt?.path, wt?.projectId]);
  const conversation = wt && messages[0]?.sessionId;
  const target = useMessageTarget(s => s.target);
  const [back, setBack] = useState<NonNullable<typeof target>["back"]>();
  const server = useFlowStore(s => s.serverUrl);
  const [search, setSearch] = useState({ query: memory.search?.query ?? "", external: false });
  const [cursor, setCursor] = useState(memory.search?.hit);
  const { query } = search;
  const decisions = useMessageDecisions(session);
  const scan = useMemo(() => timelineSearch(find ? query : "", decisions), [find, query, decisions]);
  const matches = useMemo(() => scan(messages), [scan, messages]);
  const index = cursor ? matches.indexOf(cursor) : 0;
  // A refresh can remove the selected occurrence. Wait for Enter instead
  // of sending the reader to another message. Global Markdown snippets
  // still have an explicit message to reveal even if their syntax is hidden.
  const current = index >= 0 ? matches.at(index) : find && search.external ? cursor : undefined;
  // Repeating Enter on a single result must still refresh its DOM Range.
  const hit = useMemo(() => current && { ...current, query },
    [search, current?.id, current?.part, current?.toolId, current?.progressIndex, current?.occurrence]);
  const { first, end, before, after, jump, unread, unreadCount, beginSend, scrollToEnd, inspectActivity, onScroll } =
    useTimelineWindow(ref, messages, memory, find, hit, search);
  useImperativeHandle(handle, () => ({ beginSend }));
  useLayoutEffect(() => {
    memory.search = find ? { query, hit: hit ?? cursor } : undefined;
    if (hit && hit.occurrence !== cursor?.occurrence) setCursor(hit);
  }, [memory, find, hit, query, cursor]);
  const closeFind = () => {
    setFind(false);
    setBack(undefined);
    const previous = previousFocus.current;
    const target = previous?.isConnected && !previous.closest("[hidden]") ? previous :
      ref.current?.closest(".chat")?.querySelector<HTMLElement>(".composer-wrap[data-compact] .agent-approval, .composer :is(textarea, .cm-content)") ??
      ref.current?.closest<HTMLElement>(".history-body") ?? ref.current;
    previousFocus.current = null;
    if (focused !== false && ref.current && field.current?.parentElement?.contains(document.activeElement) &&
      !hasTimelineSelection(ref.current)) target?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!focused) return;
    const open = () => {
      const active = document.activeElement;
      if (active instanceof HTMLElement && !active.closest(".inline-find") && ref.current?.closest(".chat")?.contains(active))
        previousFocus.current = active;
      setFind(true);
      field.current?.focus({ preventScroll: true });
      field.current?.select();
    };
    window.addEventListener("flow:find", open);
    return () => window.removeEventListener("flow:find", open);
  }, [focused, setFind]);
  useEffect(() => {
    if (!target || focused === false || messages[0]?.sessionId !== target.conversationId) return;
    const message = messages.find(m => m.id === target.messageId);
    if (!message) return;
    setBack(target.back);
    previousFocus.current = ref.current?.closest<HTMLElement>(".history-body") ?? ref.current;
    setSearch({ query: target.query, external: true });
    setCursor(sourceHit(message, target.query, target.occurrence));
    setFind(true);
    field.current?.focus({ preventScroll: true });
    useMessageTarget.setState({ target: undefined });
  }, [target, messages, setFind, focused]);
  const next = (direction: number) => {
    if (!matches.total) return;
    setCursor(matches.at(index < 0 ? (direction > 0 ? 0 : -1) : index + direction));
    setSearch({ query, external: false });
  };
  return <div className="timeline-wrap">
    {find && <div className="inline-find" role="search" aria-label="聊天查找"
      onMouseDown={e => { if ((e.target as Element).closest("button")) e.preventDefault(); }}
      onKeyDown={e => {
        if (inputMethodActive(e.nativeEvent)) return;
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeFind(); }
        if (e.key === "Enter" && e.target === field.current) { e.preventDefault(); next(e.shiftKey ? -1 : 1); }
      }}>
      <Search size={13} aria-hidden/><input ref={field} autoFocus={focused !== false} value={query}
        aria-label="在聊天中查找" aria-description={findScope} title={findScope} placeholder="在聊天中查找" onChange={e => {
          setCursor(undefined);
          setSearch({ query: e.target.value, external: false });
        }}/>
      <span className="find-scope" title={findScope}>{decisions.size ? "正文、工具和决定" : "正文和工具"}</span>
      {back?.resume && back.resume.server === server && back.resume.conversationId === messages[0]?.sessionId &&
        <button type="button" className="find-back" aria-label="返回搜索结果" title="返回搜索结果"
          onClick={() => { setFind(false); setBack(undefined); show(back); }}>
          <ArrowLeft size={13} aria-hidden/><span>返回搜索结果</span>
        </button>}
      <small role="status" aria-atomic="true">{matches.total ? (index + 1) + "/" : ""}{matches.total}</small>
      <IconButton label="上一个" title="上一个 (Shift+Enter)" disabled={!matches.total} onClick={() => next(-1)}><ArrowUp/></IconButton>
      <IconButton label="下一个" title="下一个 (Enter)" disabled={!matches.total} onClick={() => next(1)}><ArrowDown/></IconButton>
      <IconButton label="关闭查找" onClick={closeFind}><X/></IconButton>
    </div>}
    <div ref={ref} role="log" tabIndex={-1} aria-label="聊天记录" className="timeline" onScroll={onScroll}
      onClickCapture={e => {
        const target = e.target as Element;
        if (target.closest('.message:not([data-status="streaming"]) details:not([open]) > summary, .work-log:not([open]) > summary, .tool-failures') ||
          find && target.closest(".activity-detail > summary")) {
          inspectActivity();
        }
      }}>
      <div className="conversation">
        <div aria-hidden style={{ height: before }}/>
        {messages.slice(first, end).map(message => <Message key={message.id} wt={checkout}
          message={message} memory={memory} decisions={decisions.get(message.id)} hit={message.id === hit?.id ? hit : undefined}/>)}
        {after > 0 && <div aria-hidden style={{ height: after }}/>}
      </div>
    </div>
    {jump && <IconButton label="回到底部" className={"jump" + (unread ? " has-new-messages" : "")}
      title={unread ? unreadCount + " 条新消息，回到最新" : "回到底部"} aria-description={unread ? unreadCount + " 条新消息" : undefined}
      onMouseDown={e => { if (find) e.preventDefault(); }} onClick={() => {
        scrollToEnd();
        if (find) field.current?.focus({ preventScroll: true });
      }}><ArrowDown/>{unread && <span role="status">{unreadCount} 条新消息 · 回到最新</span>}</IconButton>}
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

function ChatDemoTicketBar({ temp, goBoard }: {
  temp: NonNullable<ReturnType<typeof useFlowStore.getState>["snapshot"]["localTempTickets"][number]>;
  goBoard: () => void;
}) {
  const [dialog, setDialog] = useState<"push" | "publish">();
  const project = useFlowStore(s => s.snapshot.projects.find(p => p.id === temp.projectId));
  const ticketEpics = useFlowStore(s => s.snapshot.ticketEpics);
  const epics = useMemo(
    () => ticketEpics.filter(e => e.projectId === temp.projectId),
    [ticketEpics, temp.projectId],
  );
  const liveWt = useFlowStore(s =>
    temp.worktreeId ? s.snapshot.worktrees.find(w => w.id === temp.worktreeId && w.status !== "archived") : undefined,
  );
  const liveSession = useFlowStore(s =>
    temp.sessionId ? s.snapshot.agentSessions.find(sess => sess.id === temp.sessionId) : undefined,
  );
  const cleanup = useDemoCleanup(temp);
  const remoteRef = formatDemoRemoteBranch(temp);
  const isCleaned = Boolean(temp.cleanedUpAt) || (!liveWt && !liveSession);
  const canPushBranch = Boolean(project?.isGitRepo && liveWt && !liveWt.isMainCheckout);
  const canCleanup = Boolean((liveWt && !liveWt.isMainCheckout) || liveSession);

  return <>
    <div className="chat-ticket-bar is-temp is-demo" role="status" aria-label={`Demo 单 ${temp.id} 状态条`}>
      <div className="chat-demo-meta">
        <span className="ticket-status" data-status={temp.status}>{DEMO_STATUS_LABELS[temp.status]}</span>
        <code>{temp.id}</code>
        <span className="chat-ticket-title truncate" title={temp.title}>{temp.title}</span>
        {remoteRef && (
          <span
            className="chat-demo-branch is-retained"
            title={`已留存远端 Demo 分支：${remoteRef}${isCleaned ? "（本地已清理 · 待替换）" : ""}`}
          >
            <GitBranch size={11}/>
            <code className="truncate">{remoteRef}</code>
            <span className="chat-demo-branch-tag">{isCleaned ? "待替换" : "已留存"}</span>
            <button
              type="button"
              className="chat-demo-copy-btn"
              aria-label="复制远端 Demo 分支"
              title={`复制分支名 ${temp.pushedBranch}`}
              onClick={() => copyText(temp.pushedBranch!)}
            >
              <Copy size={11}/>
            </button>
          </span>
        )}
      </div>
      <div className="chat-demo-actions">
        {canPushBranch && (
          <button
            type="button"
            className="chat-ticket-btn"
            title="仅推送 Demo 隔离分支到远端留存，绝不合入默认分支"
            onClick={() => setDialog("push")}
          >
            推送 Demo 分支到远端
          </button>
        )}
        {canCleanup && (
          <button
            type="button"
            className="chat-ticket-btn"
            disabled={cleanup.cleaning}
            title="关闭该 Demo 的本地会话并清理本地隔离工作树"
            onClick={() => void cleanup.runCleanup()}
          >
            {cleanup.cleaning ? "清理中…" : "清理本地工作区并关闭会话"}
          </button>
        )}
        {temp.status === "local_fixing" && (
          <>
            <button
              type="button"
              className="chat-ticket-btn is-accent"
              onClick={() => report(
                flow().dispatchCommand({
                  type: "ticket.temp.update",
                  projectId: temp.projectId,
                  tempTicketId: temp.id,
                  status: "pending_handoff",
                }).then(() => notice(`${temp.id} 已标记完成，可顺序发布正式单`)),
              )}
            >
              完成 Demo
            </button>
            <button
              type="button"
              className="chat-ticket-btn"
              disabled
              title="请先点击「完成 Demo」标记完成后，再顺序发布正式单"
            >
              发布正式单
            </button>
          </>
        )}
        {temp.status === "pending_handoff" && (
          <button type="button" className="chat-ticket-btn is-accent" onClick={() => setDialog("publish")}>
            发布正式单
          </button>
        )}
        {temp.status === "done" && temp.linkedFormalTicketId && (
          <button type="button" className="chat-ticket-btn is-accent" onClick={goBoard}>
            定位正式单 {temp.linkedFormalTicketId}
          </button>
        )}
        <button type="button" className="chat-ticket-btn" onClick={goBoard}>打开 Demo 看板</button>
      </div>
    </div>
    {dialog === "push" && <DemoPushDialog temp={temp} close={() => setDialog(undefined)}/>}
    {dialog === "publish" && <PublishFormalDialog temp={temp} epics={epics} close={() => setDialog(undefined)}/>}
    {cleanup.confirmReason && (
      <DemoCleanupConfirmDialog
        temp={temp}
        reason={cleanup.confirmReason}
        canPushFirst={canPushBranch}
        onPushFirst={() => setDialog("push")}
        onConfirm={cleanup.forceCleanup}
        close={cleanup.clearConfirm}
      />
    )}
  </>;
}

function ChatTicketBar({ wt, chat }: { wt: WorktreeRecord; chat: DraftTab | AgentSessionRecord }) {
  const draft = "kind" in chat;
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
    return <ChatDemoTicketBar temp={linkedTemp} goBoard={goBoard}/>;
  }

  return null;
}

export function Chat({ wt, chat, focused }: {
  wt: WorktreeRecord; chat: DraftTab | AgentSessionRecord; focused: boolean;
}) {
  const timeline = useChatTimeline(wt.id, chat.id);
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
          <Action icon={<Search/>} disabled={!messages?.length} shortcut="find" onClick={() => timeline.setFind(true)}>在聊天中查找</Action>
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
          <Timeline messages={messages} wt={wt} focused={focused} {...timeline} session={draft ? undefined : chat} assistantName={bot?.name ?? agent}/>
        </RewindContext.Provider>
      </ChatForks>}
    {rewind?.sessionId === chat.id && <RewindDialog key={rewind.id} message={rewind} worktreeId={wt.id} close={() => setRewind(undefined)}/>}
    {!draft && <DecisionHistory session={chat}/>}
    <ChatTicketBar wt={wt} chat={chat}/>
    <Composer wt={wt} chat={chat} focused={focused} beginSend={() => timeline.handle.current?.beginSend()}/>
  </div>;
}
