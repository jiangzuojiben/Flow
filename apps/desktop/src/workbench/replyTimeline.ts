import type { SessionMessageRecord, SessionToolEvent } from "@flow/shared";

export type WorkRow = { tool: SessionToolEvent } | { index: number; text: string };

// Offsets address the canonical string (also used for forks and citations).
// Only a provider-declared commentary item can be folded as progress.
export function replyTimeline(message: SessionMessageRecord) {
  const { replyParts } = message;
  if (!replyParts?.length || replyParts[0].offset !== 0) return;
  const { content, toolEvents } = message;
  const work: WorkRow[] = [];
  const answer: string[] = [];
  let cursor = 0;
  function toolsThrough(count: number) {
    while (cursor < count && cursor < toolEvents.length) work.push({ tool: toolEvents[cursor++] });
  }
  for (const [index, part] of replyParts.entries()) {
    const end = replyParts[index + 1]?.offset ?? content.length;
    if (part.offset >= end || end > content.length) return;
    const text = content.slice(part.offset + Number(index > 0 && content[part.offset] === "\n"), end);
    if (part.toolCount !== undefined) toolsThrough(part.toolCount);
    if (part.phase === "commentary") work.push({ index, text });
    else answer.push(text);
  }
  toolsThrough(toolEvents.length);
  const body = answer.join("\n\n");
  // Keep the most recent update and operations readable during a long run.
  // Never hide all progress when a run stops without an answer.
  const answered = !!body.trim() && message.status !== "aborted" && message.status !== "error";
  const lastProgress = work.findLastIndex(row => "text" in row);
  // Bound the collapsed preview even when one plan stays running for
  // hundreds of commands. Expansion always projects the complete order.
  const preview = work.filter((row, i) => ("tool" in row && row.tool.status === "running") ||
    (!answered && (work.length <= 6 || i === lastProgress || i >= work.length - 4)));
  return { body, work, preview };
}
