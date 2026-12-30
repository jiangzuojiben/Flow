import { messageRevision, type MessageQuote, type SessionMessageRecord, type TeamRoomMessageRecord } from "@flow/shared";

// Draft-only navigation data. No second copy of the message, and nothing to
// interpolate into a prompt, quoted author, room mention or clipboard text.
export type MessageOrigin = {
  projectId: string; worktreeId: string; kind: "session" | "room";
  conversationId: string; messageId: string; revision: string;
  from: number; length: number; occurrence?: number;
};
export type DraftQuote = MessageQuote & { origin?: MessageOrigin };

type Message = SessionMessageRecord | TeamRoomMessageRecord;
function revision(message: Message) {
  if ("role" in message) return messageRevision(message);
  const role = message.senderType === "human" ? "user" : message.senderType === "bot" ? "assistant" : "system";
  return messageRevision({ ...message, role });
}

export function messageOrigin(owner: { id: string; worktreeId: string; projectId: string }, kind: MessageOrigin["kind"],
  message: Message, selection?: string): MessageOrigin {
  // Find uses the raw Markdown, whereas the user selects rendered text. Use
  // a short contiguous piece from the selection, never a nearby message.
  const { content } = message;
  let part = (selection ?? content).trim().split(/[\r\n]/, 1)[0].slice(0, 48);
  while (part && !content.includes(part)) part = part.slice(0, -1);
  return { projectId: owner.projectId, worktreeId: owner.worktreeId, kind, conversationId: owner.id,
    messageId: message.id, revision: revision(message), from: content.indexOf(part), length: part.length };
}

export function originalQuery(origin: MessageOrigin, message?: Message) {
  if (!message || message.id !== origin.messageId || revision(message) !== origin.revision ||
      origin.from + origin.length > message.content.length) return;
  if ("role" in message ? origin.kind !== "session" || message.sessionId !== origin.conversationId ||
      message.role === "system" || message.status !== "completed" :
    origin.kind !== "room" || message.roomId !== origin.conversationId || message.senderType === "system") return;
  return message.content.slice(origin.from, origin.from + origin.length) || undefined;
}

export function isMessageOrigin(value: unknown): value is MessageOrigin {
  const origin = value as MessageOrigin | undefined;
  return !!origin && (origin.kind === "session" || origin.kind === "room") &&
    [origin.projectId, origin.worktreeId, origin.conversationId, origin.messageId, origin.revision]
      .every(id => typeof id === "string" && !!id && id.length < 512) &&
    Number.isSafeInteger(origin.from) && origin.from >= 0 &&
    Number.isSafeInteger(origin.length) && origin.length > 0 && origin.length <= 48 &&
    (origin.occurrence === undefined || Number.isSafeInteger(origin.occurrence) && origin.occurrence >= 0);
}
