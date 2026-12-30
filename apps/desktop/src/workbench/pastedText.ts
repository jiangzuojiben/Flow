import { isMessageOrigin, type DraftQuote, type MessageOrigin } from "./messageOrigin";

// Offsets index the actual prompt. They are presentation data only, never
// substituted into text, copied to the clipboard or sent to a provider.
export type PasteRange = { from: number; to: number; open?: boolean };
export type PasteDraft = { text: string; pastes?: PasteRange[]; pasteMissing?: true; quotes?: DraftQuote[]; handoffs?: MessageOrigin[] };
export type PasteEdit = { from: number; to: number; insert: string };
export const draftTextLimit = 512 * 1024;

export function longPaste(text: string) {
  // A full-height composer fits at most eleven lines.
  return text.length >= 1024 || text.split("\n", 12).length >= 12;
}

// Keep CodeMirror mounted after the user deletes the final block in-place so
// undo/redo still work, but switch back to the native textarea on any external
// clear (including a send/queue clear batched with setSending(false)).
export function shouldResetPasteEditor(state: {
  editing: boolean;
  text: string;
  pastes?: PasteRange[];
  readOnly: boolean;
  editorText?: string;
}) {
  return state.editing && !state.text && !state.pastes?.length &&
    (state.readOnly || state.editorText === undefined || state.editorText !== "");
}

// A paste inside an expanded block leaves the surrounding text editable.
// Use positions, not a search for the inserted string (which can repeat).
export function pastedRanges(ranges: PasteRange[], { from, to, insert }: PasteEdit) {
  const end = from + insert.length, shift = end - to;
  return [
    ...ranges.filter(r => r.to <= from),
    ...(longPaste(insert) ? [{ from, to: end }] : []),
    ...ranges.filter(r => r.from >= to).map(r => ({ ...r, from: r.from + shift, to: r.to + shift })),
  ];
}

export function clipboardText(data: Pick<DataTransfer, "getData" | "types">, remaining: number) {
  let text: string;
  try {
    text = data.getData("text/plain").replace(/\r\n?/g, "\n");
    if (!text && data.types.includes("text/plain")) throw new Error();
  } catch {
    throw new Error("无法读取剪贴板中的文字，请重新复制后再粘贴。");
  }
  if (text.includes("\0")) throw new Error("粘贴内容含有空字符，请改用纯文本。");
  if (text.length > remaining) throw new Error("粘贴后正文将超过 524,288 个字符，请缩短文字后再试。");
  return text;
}

// Keep v1's id -> string entries readable by older clients. A non-string
// member in the same JSON write holds ranges, quotations or pending retry IDs.
export const quotesKey = "$quotes";
export const handoffsKey = "$handoffs";
export const pasteIndexKey = "$pasteRanges";
export const queueRequestsKey = "$queueRequests";
const queueRequests = new WeakMap<PasteDraft, string>();
const queueIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const queueRequest = (draft: PasteDraft) => queueRequests.get(draft);
export function assignQueueRequest(draft: PasteDraft) {
  const existing = queueRequests.get(draft);
  if (existing) return existing;
  const id = crypto.randomUUID();
  queueRequests.set(draft, id);
  return id;
}
export function copyQueueRequest(source: PasteDraft, target: PasteDraft) {
  const id = queueRequests.get(source);
  if (id) queueRequests.set(target, id);
}
type Index = Record<string, { length: number; ranges: [number, number][]; checksum: number; missing?: true } | null>;

// Detect accidental mismatches between drafts even for equal-length text.
function checksum(id: string, text: string, ranges: [number, number][]) {
  let sum = 0;
  for (const part of [id, JSON.stringify(ranges), text]) {
    for (let i = 0; i < part.length; i++) sum = Math.imul(sum, 31) + part.charCodeAt(i) | 0;
  }
  return sum;
}

export function savePromptTexts(entries: [string, PasteDraft][], ids: Set<string>) {
  const texts: [string, string][] = [];
  const index: Index = Object.create(null);
  const requests: Record<string, string> = Object.create(null);
  const quotes: Record<string, DraftQuote[]> = Object.create(null);
  const handoffs: Record<string, MessageOrigin[]> = Object.create(null);
  const skippedIds = new Set<string>();
  const savedIds: string[] = [];
  let remaining = draftTextLimit;
  for (const [id, draft] of entries.toReversed()) {
    const { text, pastes, pasteMissing } = draft;
    if (!ids.has(id)) continue;
    const size = text.length + (draft.quotes?.length ? JSON.stringify(draft.quotes).length : 0);
    if (size > remaining) {
      if (pastes?.length || pasteMissing) index[id] = null;
      skippedIds.add(id);
      continue;
    }
    if (size) {
      remaining -= size;
      if (text) texts.push([id, text]);
      if (draft.quotes?.length) quotes[id] = draft.quotes;
      const request = queueRequests.get(draft);
      if (request) requests[id] = request;
    }
    if (pastes?.length) {
      const ranges = pastes.map(({ from, to }): [number, number] => [from, to]);
      index[id] = { length: text.length, ranges, checksum: checksum(id, text, ranges), missing: pasteMissing };
    } else if (pasteMissing) index[id] = null;
    if (size || pastes?.length || pasteMissing) savedIds.push(id);
  }
  const data: Record<string, unknown> = Object.fromEntries(texts.reverse());
  // Optional jump links must never evict another draft's text.
  for (const [id, draft] of entries.toReversed()) {
    if (!Object.hasOwn(data, id) || !draft.handoffs?.length) continue;
    const size = JSON.stringify(draft.handoffs).length;
    if (size > remaining) continue;
    handoffs[id] = draft.handoffs;
    remaining -= size;
  }
  if (Object.keys(index).length) data[pasteIndexKey] = index;
  if (Object.keys(requests).length) data[queueRequestsKey] = requests;
  if (Object.keys(quotes).length) data[quotesKey] = quotes;
  if (Object.keys(handoffs).length) data[handoffsKey] = handoffs;
  const empty = !Object.keys(data).length;
  return { serialized: JSON.stringify(data), empty, skipped: skippedIds.size > 0, skippedIds, savedIds };
}

function restoreRanges(id: string, text: string, entry: Index[string]) {
  if (!entry || entry.length !== text.length || !Array.isArray(entry.ranges) || !entry.ranges.length ||
      entry.ranges.length > text.length || text.length > draftTextLimit || text.includes("\0")) return;
  const ranges: PasteRange[] = [];
  let end = 0;
  for (const pair of entry.ranges) {
    if (!Array.isArray(pair) || pair.length !== 2) return;
    const [from, to] = pair;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < end || from >= to || to > text.length) return;
    ranges.push({ from, to });
    end = to;
  }
  return checksum(id, text, entry.ranges) === entry.checksum ? ranges : undefined;
}

export function loadPromptTexts(serialized: string) {
  const data = JSON.parse(serialized);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("草稿数据无效");
  const prompts: Record<string, PasteDraft> = Object.create(null);
  const rawRequests = data[queueRequestsKey];
  const requests = rawRequests && typeof rawRequests === "object" && !Array.isArray(rawRequests)
    ? rawRequests as Record<string, unknown> : undefined;
  for (const [id, text] of Object.entries(data)) {
    if (typeof text === "string" && text && id !== pasteIndexKey && id !== queueRequestsKey && id !== quotesKey && id !== handoffsKey) {
      prompts[id] = { text };
    }
  }
  const handoffs = data[handoffsKey];
  if (handoffs && typeof handoffs === "object" && !Array.isArray(handoffs)) {
    for (const [id, list] of Object.entries(handoffs)) {
      if (prompts[id]?.text && Array.isArray(list) && list.length && list.every(isMessageOrigin)) prompts[id].handoffs = list;
    }
  }
  const quotes = data[quotesKey];
  if (quotes !== undefined) {
    if (!quotes || typeof quotes !== "object" || Array.isArray(quotes)) throw new Error("引用记录无效");
    for (const [id, list] of Object.entries(quotes)) {
      if (!Array.isArray(list) || !list.length || !list.every(q => typeof q?.messageId === "string" &&
          typeof q.author === "string" && typeof q.text === "string" && q.text.trim())) throw new Error("引用记录无效");
      (prompts[id] ??= { text: "" }).quotes = list;
    }
  }
  for (const [id, draft] of Object.entries(prompts)) {
    const request = requests?.[id];
    if (typeof request === "string" && queueIdPattern.test(request)) queueRequests.set(draft, request);
  }
  const index = data[pasteIndexKey];
  if (index !== undefined) {
    if (!index || typeof index !== "object" || Array.isArray(index)) throw new Error("粘贴文本记录无效");
    for (const [id, entry] of Object.entries(index as Index)) {
      const prompt = prompts[id] ??= { text: "" };
      const ranges = restoreRanges(id, prompt.text, entry);
      if (ranges) prompt.pastes = ranges;
      if (!ranges || entry?.missing) prompt.pasteMissing = true;
    }
  }
  return prompts;
}
