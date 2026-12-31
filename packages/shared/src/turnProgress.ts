import type { AgentStreamEvent, ReplyPart, SessionMessageRecord, TurnProgress } from "./domain.js";

/** The same projection is used for a live stream, a reopened tab and the CLI. */
export function nextProgress(current: TurnProgress | undefined, event: AgentStreamEvent): TurnProgress | undefined {
  switch (event.type) {
    case "turn_progress": return event.progress;
    case "session_init": return "waiting";
    case "thinking_delta": return "thinking";
    case "text_delta": return "responding";
    case "tool_activity": return event.tool.status === "running" ? "tool" : "waiting";
    case "turn_error": case "turn_done": return undefined;
    default: return current;
  }
}

// Keep content byte-for-byte compatible with native transcript matching,
// selection links and old clients. Record boundaries only, never a second copy.
export function appendReplyPart(parts: ReplyPart[] | undefined, event: Extract<AgentStreamEvent, { type: "text_delta" }>,
  offset: number, toolCount: number) {
  const item = event.item;
  if (!item) return parts;
  const previous = parts?.at(-1);
  if (parts && previous?.id === item.id) {
    if (!item.phase || previous.phase === item.phase) return parts;
    return [...parts.slice(0, -1), { ...previous, phase: item.phase }];
  }
  if (!event.text) {
    // A completion can arrive after the next item has already started.
    if (!parts || !item.phase) return parts;
    return parts.map(part => part.id === item.id ? { ...part, phase: item.phase } : part);
  }
  return [...parts ?? [], { ...item, offset, toolCount }];
}

/** A reconnecting client can see a newer snapshot before an earlier delta. */
export function applyTurnDelta(previous: SessionMessageRecord, event: AgentStreamEvent, revision?: number): SessionMessageRecord {
  if (previous.status !== "streaming" || (revision !== undefined && revision <= (previous.streamRevision ?? 0))) return previous;
  const message = { ...previous, progress: nextProgress(previous.progress, event), streamRevision: revision };
  switch (event.type) {
    case "text_delta": return { ...message, content: message.content + event.text,
      replyParts: appendReplyPart(message.replyParts, event, message.content.length, message.toolEvents.length) };
    case "thinking_delta": return { ...message, thinking: (message.thinking ?? "") + event.text };
    case "tool_activity": {
      const tools = message.toolEvents.slice();
      const index = tools.findIndex(t => t.id === event.tool.id);
      tools[index < 0 ? tools.length : index] = event.tool;
      return { ...message, toolEvents: tools };
    }
    case "turn_done": return {
      ...message, content: event.outputText || message.content,
      ...(event.nativeSuggestion && { promptSuggestion: null }),
      replyParts: event.outputText && event.outputText !== message.content ? undefined : message.replyParts, status: "completed", durationMs: event.durationMs,
    };
    case "turn_error": return { ...message, content: message.content || "[Error] " + event.message, status: "error" };
    default: return message;
  }
}

export const progressLabels: Record<TurnProgress, string> = {
  checkpoint: "正在记录工作区快照",
  starting: "正在启动",
  resuming: "正在恢复会话",
  waiting: "等待回复",
  thinking: "正在思考",
  tool: "正在使用工具",
  responding: "正在回复",
  compacting: "正在压缩上下文",
  retrying: "正在重试",
  generating_image: "正在生成图片",
  finishing: "正在保存本轮结果",
  stopping: "正在停止",
};

export function describeProgress(message: Pick<SessionMessageRecord, "progress" | "toolEvents" | "content" | "thinking">) {
  const tool = message.toolEvents.findLast(t => t.status === "running" && t.name !== "todo_list")
    ?? message.toolEvents.findLast(t => t.status === "running");
  const phase = message.progress ?? (message.content ? "responding" : message.thinking ? "thinking" : "waiting");
  if (tool && (phase === "tool" || phase === "waiting")) return { phase: "tool" as const, tool };
  return { phase };
}

export function formatTurnDuration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000)) || 0;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (seconds < 60) return seconds + " 秒";
  const minutes = Math.floor(seconds / 60);
  return (minutes >= 60 ? Math.floor(minutes / 60) + ":" + pad(minutes % 60) : minutes) + ":" + pad(seconds % 60);
}
