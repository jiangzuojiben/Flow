import type { SessionMessageRecord } from "./domain.js";

export type TicketSplitScope = "conversation" | "lastTurn" | "requests" | "none";

// The preview and the adapter use exactly the same slice of message bodies.
// In particular the topic must never reintroduce a discarded user message.
export function ticketSplitContext(messages: SessionMessageRecord[], scope: TicketSplitScope) {
  let selected = messages.filter(m => m.role !== "system" && m.status === "completed" && m.content.trim());
  switch (scope) {
    case "conversation": break;
    case "lastTurn": {
      const start = selected.findLastIndex(m => m.role === "user" && !m.steeredTo);
      selected = start < 0 ? [] : selected.slice(start);
      break;
    }
    case "requests": selected = selected.filter(m => m.role === "user"); break;
    case "none": selected = []; break;
    default: throw new Error("请选择有效的拆单上下文范围");
  }
  const lines: string[] = [];
  let remaining = 24_000;
  let truncated = false;
  let topic = "";
  for (let i = selected.length - 1; i >= 0; i--) {
    const { role, content } = selected[i];
    const prefix = role + ": ";
    // A very long final reply should still leave room for the request.
    const previous = selected[i - 1];
    const reserve = !lines.length && role === "assistant" && previous?.role === "user"
      ? Math.min(4000, previous.content.length + "user: \n".length) : 0;
    const limit = remaining - prefix.length - reserve;
    if (limit <= 0) { truncated = true; break; }
    const body = content.length > limit ? content.slice(-limit).replace(/^[\uDC00-\uDFFF]/, "") : content;
    if (!body) { truncated = true; break; }
    if (body.length < content.length) truncated = true;
    if (role === "user" && !topic) topic = body;
    lines.push(prefix + body);
    remaining -= prefix.length + body.length + 1;
  }
  return { text: lines.reverse().join("\n"), topic, count: lines.length, total: selected.length, truncated };
}
