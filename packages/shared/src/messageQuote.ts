export type MessageQuote = { messageId: string; author: string; text: string };

// Keep every line, including Unicode paragraph breaks, inside the quotation.
export function formatReply(body: string, quote?: MessageQuote): string {
  if (!quote) return body;
  const author = quote.author.replace(/[\r\n\u2028\u2029]+/g, " ");
  const lines = quote.text.split(/\r\n|[\r\n\u2028\u2029]/).map(line => line ? "> " + line : ">");
  return ["> 引用 " + author, ...lines, "", body].join("\n");
}
