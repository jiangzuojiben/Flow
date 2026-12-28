import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, GitFork, LoaderCircle } from "lucide-react";
import { canLaunch, ForkReviewRequired, HistoryForkRequired, isForkReply, nativeForkAvailable, supportsSessionFork,
  type AgentSessionRecord, type SessionMessageRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { flow, openChat, report, selected, useMessageTarget } from "./actions";
import { IconButton, Modal } from "./ui";

type ForkControls = {
  fork?: (messageId: string) => Promise<void>;
  pending?: string;
  from?: AgentSessionRecord["forkedFrom"];
  worktreeId?: string;
};

// Only a real Chat provides these actions. Room and CLI history share the timeline.
const ForkContext = createContext<ForkControls>({});

export function ChatForks({ session, children }: { session?: AgentSessionRecord; children: ReactNode }) {
  const sessionId = session?.id;
  const [pending, setPending] = useState<string>();
  const [review, setReview] = useState<{ messageId: string; error: ForkReviewRequired }>();
  const [fallback, setFallback] = useState<{ messageId: string; reason: string }>();
  const request = useRef<{ messageId: string; requestId: string; busy: boolean } | undefined>(undefined);
  const available = useFlowStore(s => s.connected && s.snapshot.installedAgents.some(a =>
    a.providerId === session?.providerId && canLaunch(a, "chat")));
  const native = session && nativeForkAvailable(session);
  const fork = useCallback(async (messageId: string, confirmed?: ForkReviewRequired["review"], historyOnly?: true) => {
    if (!sessionId || request.current?.busy) return;
    if (!native && !historyOnly) {
      setFallback({ messageId, reason: new HistoryForkRequired().message });
      return;
    }
    // Retrying after a lost HTTP response must reopen the already committed child.
    const requestId = confirmed?.requestId ??
      (request.current?.messageId === messageId ? request.current.requestId : crypto.randomUUID());
    setReview(undefined);
    setFallback(undefined);
    request.current = { messageId, requestId, busy: true };
    setPending(messageId);
    try {
      const result = await flow().dispatchCommand({
        type: "session.fork", sessionId, messageId, requestId, retryToken: confirmed?.retryToken, historyOnly,
      });
      request.current = undefined;
      // A native fork can take a while. Don't steal focus back from another tab.
      if (flow().activeNav === "workspace" && selected().tab?.id === sessionId)
        openChat(result.session.worktreeId, result.session.id);
    } catch (error) {
      if (flow().activeNav !== "workspace" || selected().tab?.id !== sessionId) throw error;
      if (error instanceof HistoryForkRequired) setFallback({ messageId, reason: error.message });
      else if (error instanceof ForkReviewRequired) setReview({ messageId, error });
      else throw error;
    } finally {
      if (request.current) request.current.busy = false;
      setPending(undefined);
    }
  }, [sessionId, native]);
  const enabled = available && session && supportsSessionFork(session);
  const from = session?.forkedFrom;
  const controls = useMemo(() => ({
    fork: enabled ? fork : undefined, pending, from, worktreeId: session?.worktreeId,
  }), [enabled, fork, pending, from, session?.worktreeId]);
  const retry = !!review?.error.review.retryToken;
  return <ForkContext.Provider value={controls}>
    {children}
    {fallback && <Modal title="使用降级分叉？" close={() => setFallback(undefined)}>
      <div className="form-body">
        <p className="confirm-copy">{fallback.reason}新聊天会保留截至此回答的记录。首次续聊时，将把最近的对话文本发给智能体，不会恢复原生工具状态或重新发送历史图片。</p>
        <footer>
          <button type="button" data-autofocus className="secondary" onClick={() => setFallback(undefined)}>取消</button>
          <button type="button" className="primary" onClick={() => report(fork(fallback.messageId, undefined, true))}>降级分叉</button>
        </footer>
      </div>
    </Modal>}
    {review && <Modal title={retry ? "再次创建分叉？" : "恢复已有分叉？"} close={() => setReview(undefined)}>
      <div className="form-body">
        <p className="confirm-copy">{review.error.message}</p>
        <footer>
          <button type="button" data-autofocus className="secondary" onClick={() => setReview(undefined)}>取消</button>
          <button type="button" className={retry ? "destructive" : "primary"}
            onClick={() => report(fork(review.messageId, review.error.review))}>
            {retry ? "仍要创建新副本" : "核验并恢复"}
          </button>
        </footer>
      </div>
    </Modal>}
  </ForkContext.Provider>;
}

export function ForkAction({ message }: { message: SessionMessageRecord }) {
  const { fork, pending } = useContext(ForkContext);
  if (!fork || !isForkReply(message)) return null;
  return <IconButton label="从此回答分叉" disabled={!!pending} aria-busy={pending === message.id}
    title={pending ? "正在分叉聊天…" : "从此回答分叉，新聊天将保留截至本轮结束的记录"}
    onClick={event => { if (event.detail < 2) report(fork(message.id)); }}>
    {pending === message.id ? <LoaderCircle className="animate-spin"/> : <GitFork/>}
  </IconButton>;
}

export function ForkOrigin({ message }: { message: SessionMessageRecord }) {
  const { from, worktreeId } = useContext(ForkContext);
  if (!from || message.id !== from.inheritedMessageId || !worktreeId) return null;
  return <SourceLink from={from} worktreeId={worktreeId} text={message.content}/>;
}

function SourceLink({ from, worktreeId, text }: {
  from: NonNullable<AgentSessionRecord["forkedFrom"]>; worktreeId: string; text: string;
}) {
  const source = useFlowStore(s => s.snapshot.agentSessions.find(a => a.id === from.sessionId && a.worktreeId === worktreeId));
  return <div className="fork-origin">
    {from.historyOnly && <span>降级分叉 · 文本上下文</span>}
    {source ? <button type="button" title={"打开原会话 · " + source.title} onClick={() => {
      if (source.surface === "chat") useMessageTarget.setState({
        target: { conversationId: source.id, messageId: from.messageId, query: text.trim().slice(0, 40).split(/[\r\n]/)[0] },
      });
      openChat(worktreeId, source.id);
    }}><GitFork aria-hidden/>分叉自 <bdi className="truncate">{source.title}</bdi><ChevronRight aria-hidden/></button> :
      <span>分叉自已删除的会话</span>}
  </div>;
}
