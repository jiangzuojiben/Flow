import { messageRevision, type MessageQuote, type SessionMessageRecord, type TeamRoomMessageRecord } from "@flow/shared";
import { literal, searchableBody } from "./timelineSearch";

// Draft-only navigation data. No second copy of the message, and nothing to
// interpolate into a prompt, quoted author, room mention or clipboard text.
export type MessageOrigin = {
  projectId: string; worktreeId: string; kind: "session" | "room";
  conversationId: string; messageId: string; revision: string;
  from: number; length: number; occurrence?: number;
};
export type DraftQuote = MessageQuote & { origin?: MessageOrigin };

type Message = SessionMessageRecord | TeamRoomMessageRecord;
function role(message: Message) {
  if ("role" in message) return message.role;
  return message.senderType === "human" ? "user" : message.senderType === "bot" ? "assistant" : "system";
}

function revision(message: Message) {
  return messageRevision({ ...message, role: role(message) });
}

// A range belongs to the mounted row only. Retain its match number, never
// the range, the surrounding paragraph or the text of an earlier match.
function beforeSelection(range: Range, part: string, message: Message) {
  const node = range.startContainer;
  const body = (node instanceof Element ? node : node.parentElement)?.closest(".user-message-text, .message-body");
  if (!body) return 0;
  const prefix = range.cloneRange();
  prefix.selectNodeContents(body);
  prefix.setEnd(node, range.startOffset);
  let text = prefix.toString();
  if ("role" in message && message.replyParts) {
    const index = body.getAttribute("data-progress-index");
    const offset = index === null ? message.replyParts.find(p => p.phase !== "commentary")?.offset :
      message.replyParts[Number(index)]?.offset;
    if (offset) text = searchableBody(message.role, message.content.slice(0, offset)) + "\n" + text;
  }
  const pattern = literal(part);
  let count = 0;
  while (pattern.test(text)) count++;
  return count;
}

function matchOffset(text: string, part: string, occurrence: number) {
  if (!part) return -1;
  for (const match of text.matchAll(literal(part))) if (occurrence-- === 0) return match.index;
  return -1;
}

export function messageOrigin(owner: { id: string; worktreeId: string; projectId: string }, kind: MessageOrigin["kind"],
  message: Message, selection?: string, target: Range | number = 0): MessageOrigin {
  const content = searchableBody(role(message), message.content);
  let part = (selection ?? content).trim().split(/[\r\n]/, 1)[0].slice(0, 48);
  while (part && !content.includes(part)) part = part.slice(0, -1);
  const occurrence = !part ? 0 : typeof target === "number" ? target : beforeSelection(target, part, message);
  const from = matchOffset(content, part, occurrence);
  return { projectId: owner.projectId, worktreeId: owner.worktreeId, kind, conversationId: owner.id,
    messageId: message.id, revision: revision(message), from, length: part.length, ...(occurrence ? { occurrence } : {}) };
}

export function originalQuery(origin: MessageOrigin, message?: Message) {
  if (!message || message.id !== origin.messageId || revision(message) !== origin.revision) return;
  if ("role" in message ? origin.kind !== "session" || message.sessionId !== origin.conversationId ||
      message.role === "system" || message.status !== "completed" :
    origin.kind !== "room" || message.roomId !== origin.conversationId || message.senderType === "system") return;
  if (!isMessageOrigin(origin)) return;
  const content = searchableBody(role(message), message.content);
  const query = content.slice(origin.from, origin.from + origin.length);
  if (query.length === origin.length && matchOffset(content, query, origin.occurrence ?? 0) === origin.from) return query;
}

export function isMessageOrigin(value: unknown): value is MessageOrigin {
  const origin = value as MessageOrigin | undefined;
  return !!origin && (origin.kind === "session" || origin.kind === "room") &&
    [origin.projectId, origin.worktreeId, origin.conversationId, origin.messageId, origin.revision]
      .every(id => typeof id === "string" && !!id && id.length < 512) &&
    Number.isSafeInteger(origin.from) && origin.from >= 0 &&
    (origin.occurrence === undefined || (Number.isSafeInteger(origin.occurrence) && origin.occurrence >= 0)) &&
    Number.isSafeInteger(origin.length) && origin.length > 0 && origin.length <= 48;
}
