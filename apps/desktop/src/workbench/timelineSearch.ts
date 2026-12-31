import type { SessionMessageRecord } from "@flow/shared";
import { parseUserMessageAttachments } from "./attachments";
import { replyTimeline } from "./replyTimeline";
import { toolGroups, toolSummary } from "./toolSummary";

type Field = { id: string; part: "body" | "summary" | "output" | "decision" | "progress"; toolId?: string; progressIndex?: number };
export type TimelineHit = Field & { occurrence: number };
type Group = Field & { count: number };

// Match literal text, retaining UTF-16 offsets into the original DOM even
// when lowercasing a preceding character would change its length.
export function literal(query: string) {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
}

// Most rows are offscreen. Account for common inline markup (including a
// word split by emphasis or a link), without mounting or parsing a document
// per row. Leave code and user input literal.
function prose(text: string) {
  return text.replace(/\[([^\[\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/(\*{1,2}|~~)(?=\S)([^*~\n]+?)(?<!\s)\1/g, "$2")
    .replace(/(?<![\p{L}\p{N}_])(_{1,2})(?=\S)([^_\n]+?)(?<!\s)\1(?![\p{L}\p{N}_])/gu, "$2");
}

function markdownText(text: string) {
  if (!/[`*_~\[]/.test(text)) return text;
  const code = /^(?:~{3,}|`{3,})[^\n]*\n([\s\S]*?)^(?:~{3,}|`{3,})[ \t]*$|`([^`\n]+)`/gm;
  let offset = 0, result = "";
  for (const match of text.matchAll(code)) {
    result += prose(text.slice(offset, match.index)) + (match[1] ?? match[2]);
    offset = match.index + match[0].length;
  }
  return result + prose(text.slice(offset));
}

// Source links use the same text projection as find. Inline attachments are
// chips, not part of the visible message body or its occurrence offsets.
export function searchableBody(role: string, text: string) {
  if (role === "assistant") return markdownText(text);
  if (role === "user" && /^(?:附件 |临时附件 |工作区资源 @)/m.test(text)) {
    const { body, attachments } = parseUserMessageAttachments(text);
    // An attachment-only message still needs a visible anchor for handoff.
    return body || attachments.map(item => item.name).join("\n");
  }
  return text;
}

// Store counts per field, not one object per occurrence. Stream deltas replace
// only the active message. Previously searched rows can be reused and GC'd.
export function timelineSearch(query: string, decisions?: ReadonlyMap<string, { searchText: string }>) {
  const pattern = literal(query);
  const cache = new WeakMap<SessionMessageRecord, Group[]>();
  function scan(message: SessionMessageRecord) {
    const known = cache.get(message);
    if (known) return known;
    const groups: Group[] = [];
    const add = (part: Field["part"], text: string, toolId?: string, progressIndex?: number) => {
      let count = 0;
      while (pattern.test(text)) count++;
      if (count) groups.push({ id: message.id, part, toolId, progressIndex, count });
    };
    const timeline = replyTimeline(message);
    if (timeline) {
      for (const row of timeline.work) {
        if ("text" in row) add("progress", markdownText(row.text), undefined, row.index);
        else {
          add("summary", toolSummary(row.tool), row.tool.id);
          if (row.tool.outputPreview) add("output", row.tool.outputPreview, row.tool.id);
        }
      }
    } else if (message.role !== "system" && message.toolEvents.length) {
      const { earlier, recent } = toolGroups(message.toolEvents);
      for (const tool of [...earlier, ...recent]) {
        add("summary", toolSummary(tool), tool.id);
        // The UI may repeat the summary when there is no saved output.
        if (tool.outputPreview) add("output", tool.outputPreview, tool.id);
      }
    }
    add("body", searchableBody(message.role, timeline?.body ?? message.content));
    const local = message.role === "assistant" && decisions?.get(message.id);
    if (local) add("decision", local.searchText);
    cache.set(message, groups);
    return groups;
  }
  return (messages: SessionMessageRecord[]) => {
    const groups = query ? messages.flatMap(scan) : [];
    const total = groups.reduce((n, group) => n + group.count, 0);
    function at(index: number): TimelineHit | undefined {
      if (!total) return;
      let occurrence = (index % total + total) % total;
      for (const { id, part, toolId, progressIndex, count } of groups) {
        if (occurrence < count) return { id, part, toolId, progressIndex, occurrence };
        occurrence -= count;
      }
    }
    function indexOf(hit: TimelineHit) {
      let index = 0;
      for (const group of groups) {
        if (group.id === hit.id && group.toolId === hit.toolId && group.part === hit.part && group.progressIndex === hit.progressIndex)
          return index + Math.min(hit.occurrence, group.count - 1);
        index += group.count;
      }
      return -1;
    }
    return { total, at, indexOf };
  };
}

// Global search and quote links count text occurrences in the canonical
// content. Tool matches must not shift a link into another item.
export function sourceHit(message: SessionMessageRecord, query: string, occurrence = 0): TimelineHit {
  const timeline = replyTimeline(message);
  if (timeline && query) {
    const pattern = literal(query);
    for (const row of timeline.work) {
      if (!("text" in row)) continue;
      const count = markdownText(row.text).match(pattern)?.length ?? 0;
      if (occurrence < count) return { id: message.id, part: "progress", progressIndex: row.index, occurrence };
      occurrence -= count;
    }
  }
  return { id: message.id, part: "body", occurrence };
}

export function hitElement(row: HTMLElement, hit: TimelineHit) {
  if (hit.part === "decision") return row.querySelector<HTMLElement>(".decision-history ol");
  if (hit.part === "progress") return row.querySelector<HTMLElement>(`[data-progress-index="${hit.progressIndex}"]`);
  if (hit.part === "body") return row.matches(".room-note") ? row :
    row.querySelector<HTMLElement>(".user-message-text") ?? row.querySelector<HTMLElement>(":scope > .message-body:not(.work-progress)");
  const tool = row.querySelector<HTMLElement>("[data-tool-hit]");
  return tool?.querySelector<HTMLElement>(hit.part === "summary" ? "summary > span" : "pre");
}

// Build a Range only in the mounted target. A single occurrence can span
// several Markdown text nodes. Never borrow or overwrite the DOM selection.
export function hitRange(body: HTMLElement, query: string, occurrence: number) {
  if (!query) return;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  let text = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push(node as Text);
    text += node.nodeValue;
  }
  const pattern = literal(query);
  let match;
  do {
    match = pattern.exec(text);
    if (!match) return;
  } while (occurrence-- > 0);
  const range = document.createRange();
  let offset = 0;
  for (const node of nodes) {
    const next = offset + node.length;
    if (offset <= match.index && match.index < next) range.setStart(node, match.index - offset);
    if (pattern.lastIndex <= next) {
      range.setEnd(node, pattern.lastIndex - offset);
      return range;
    }
    offset = next;
  }
}
