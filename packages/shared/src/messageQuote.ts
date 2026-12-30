export type MessageQuote = { messageId: string; author: string; text: string };

// Detect edits (including outside a selection) without copying the parent
// message into a draft, a side-question request or its storage metadata.
export function messageRevision(message: { content: string; createdAt: string; role: string }) {
  const { content, createdAt, role } = message;
  let sum = 2166136261;
  for (let i = 0; i < content.length; i++) sum = Math.imul(sum ^ content.charCodeAt(i), 16777619);
  return [createdAt, role, content.length, sum >>> 0].join("/");
}

// A DOM selection can span Markdown emphasis, inline code, links or paragraphs.
// Only validate against the source. Always send the selected text verbatim.
export function containsExcerpt(content: string, excerpt: string) {
  const text = excerpt.trim();
  if (!text) return false;
  if (content.includes(text)) return true;
  const visible = (value: string) => value.replace(/\[([^\[\]\n]+)\]\([^\n)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-+*]|\d+\.)\s+/gm, "")
    .replace(/[*_~\x60]/g, "").replace(/\s+/g, " ").trim();
  const needle = visible(text);
  return !!needle && visible(content).includes(needle);
}

// Keep every line, including Unicode paragraph breaks, inside the quotation.
function formatQuote(quote: MessageQuote) {
  const author = quote.author.replace(/[\r\n\u2028\u2029]+/g, " ");
  const lines = quote.text.split(/\r\n|[\r\n\u2028\u2029]/).map(line => line ? "> " + line : ">");
  return ["> 引用 " + author, ...lines].join("\n");
}

export function formatReply(body: string, quotes?: MessageQuote | readonly MessageQuote[]): string {
  if (!quotes) return body;
  const blocks = "messageId" in quotes ? [quotes] : quotes;
  return [...blocks.map(formatQuote), body].join("\n\n");
}
