export type MessageQuote = { messageId: string; author: string; text: string };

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
