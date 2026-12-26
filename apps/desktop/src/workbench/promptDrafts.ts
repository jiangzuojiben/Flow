import { create } from "zustand";
import { checkLimits } from "./attachments";
import type { Attachment, PromptDraft } from "./desk";
import { readCopies, syncCopies } from "./draftCopies";

type Prompts = Record<string, PromptDraft>;
type Options = { rememberDrafts: boolean; rememberDraftAttachments: boolean };
type Slot = { key: string; name: string; mime?: string; length: number };
const textKey = "flow.prompt-text.v1";
const indexKey = "flow.prompt-attachments.v1";
const slots = new WeakMap<Attachment, Slot>();

export const useDraftStatus = create(() => ({
  skipped: new Set<string>(), failed: new Set<Attachment>(),
  textError: false, indexError: false, cleanupError: false, preferencesError: false, readError: false, pending: false,
}));

export function draftsAtRisk() {
  const s = useDraftStatus.getState();
  return !!(s.pending || s.skipped.size || s.failed.size || s.textError || s.indexError || s.cleanupError || s.preferencesError || s.readError);
}

function read(key: string): [string, unknown][] {
  const data = JSON.parse(localStorage.getItem(key) ?? "{}");
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("草稿数据无效");
  return Object.entries(data);
}

// Restore the index synchronously. Even an attachment-only welcome tab must
// count as edited while IndexedDB opens, and unavailable files keep their slot.
export function loadDrafts(prefs: Partial<Options>): Prompts {
  const prompts: Prompts = Object.create(null);
  if (typeof window === "undefined") return prompts;
  // Legacy text-only preferences have no attachment switch and no index.
  if (prefs.rememberDraftAttachments === undefined && read(indexKey).length) throw new Error("草稿附件偏好缺失");
  if (prefs.rememberDrafts === false) return prompts;
  for (const [id, text] of read(textKey)) {
    if (typeof text === "string" && text) prompts[id] = { text, attachments: [] };
  }
  if (prefs.rememberDraftAttachments !== true) return prompts;
  for (const [id, entries] of read(indexKey)) {
    if (!Array.isArray(entries) || !entries.length || entries.length > 20) {
      throw new Error("草稿附件索引无效");
    }
    const prompt = prompts[id] ??= { text: "", attachments: [] };
    prompt.attachments = entries.map(slot => {
      const name = typeof slot?.name === "string" && slot.name || "未知附件";
      const file: Attachment = { name, text: "", unavailable: "loading" };
      if (typeof slot?.key === "string" && slot.key && Number.isSafeInteger(slot.length) &&
          (slot.mime === undefined || typeof slot.mime === "string")) {
        slots.set(file, { key: slot.key, name, mime: slot.mime, length: slot.length });
      } else file.unavailable = "missing";
      return file;
    });
  }
  return prompts;
}

async function restoreFile({ name, mime, length }: Slot, value: unknown): Promise<Attachment> {
  const copy = value as Partial<Attachment> | undefined;
  if (copy?.name === name && typeof copy.text === "string" && !copy.text.includes("\0")) {
    const image = copy.image;
    if (image === undefined && mime === undefined && copy.text.length === length) return { name, text: copy.text };
    if (image && image.name === name && name.length <= 255 && typeof image.base64 === "string" && image.mime === mime &&
        image.base64.length === length && length <= 8 * 1024 * 1024 && ["image/jpeg", "image/png", "image/webp"].includes(image.mime)) {
      // Decoding a DOM image can wait for a paint in a background window.
      const raw = atob(image.base64);
      if (btoa(raw) !== image.base64) return { name, text: "", unavailable: "missing" };
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = raw.charCodeAt(i);
      const preview = await createImageBitmap(new Blob([bytes], { type: mime }), { resizeWidth: 1, resizeHeight: 1 });
      preview.close();
      return { name, text: "", image: { name, mime: image.mime, base64: image.base64 } };
    }
  }
  return { name, text: "", unavailable: "missing" };
}

export async function restoreCopies(initial: Prompts) {
  const pending = Object.values(initial).flatMap(p => p.attachments).filter(a => a.unavailable === "loading");
  const copies = await readCopies(pending.map(file => slots.get(file)!.key)).catch(() => new Map<string, unknown>());
  const restored = new Map<Attachment, Attachment>();
  for (const file of pending) {
    const slot = slots.get(file)!;
    const next = await restoreFile(slot, copies.get(slot.key)).catch((): Attachment =>
      ({ name: file.name, text: "", unavailable: "missing" }));
    slots.set(next, slot);
    restored.set(file, next);
  }
  // Only replace the very same slots. Text edits, moves, appends and removals
  // that happened while reading take precedence over the startup snapshot.
  return (current: Prompts) => mergeRestored(current, restored);
}

function mergeRestored(current: Prompts, restored: Map<Attachment, Attachment>) {
  const prompts = { ...current };
  for (const [id, prompt] of Object.entries(prompts)) {
    if (!prompt.attachments.some(a => restored.has(a))) continue;
    const attachments = [...prompt.attachments];
    attachments.forEach((file, i) => {
      const next = restored.get(file);
      if (!next) return;
      attachments[i] = next;
      try { checkLimits(attachments); }
      catch { attachments[i] = { name: file.name, text: "", unavailable: "missing" }; }
    });
    prompts[id] = { ...prompt, attachments };
  }
  return prompts;
}

function write(key: string, data: string | null) {
  try {
    if (data === null) localStorage.removeItem(key);
    else localStorage.setItem(key, data);
    return true;
  } catch { return false; }
}

let lastIndex: string | null | undefined;
let writes = Promise.resolve();
export function saveDrafts(prompts: Prompts, ids: Set<string>, prefs: Options, retry = false) {
  if (useDraftStatus.getState().readError || useDraftStatus.getState().preferencesError) return writes;
  const recent = prefs.rememberDrafts ? Object.entries(prompts).filter(([id]) => ids.has(id)).reverse() : [];
  const skipped = new Set<string>();
  const texts: [string, string][] = [];
  let remaining = 512 * 1024;
  for (const [id, { text }] of recent) {
    if (!text) continue;
    if (text.length > remaining) { skipped.add(id); continue; }
    remaining -= text.length;
    texts.push([id, text]);
  }
  const textError = !write(textKey, texts.length ? JSON.stringify(Object.fromEntries(texts.reverse())) : null);
  useDraftStatus.setState({ skipped, textError });

  // The small ordered index can survive a quota refusal for the actual file.
  // Never put attachment names or contents in text-only storage.
  const files = new Map<string, Attachment>();
  const index: Record<string, Slot[]> = Object.create(null);
  if (prefs.rememberDraftAttachments === true) {
    for (const [id, prompt] of recent.sort(([a], [b]) => a.localeCompare(b))) {
      if (!prompt.attachments.length) continue;
      index[id] = prompt.attachments.map(file => {
        const slot = slots.get(file) ?? {
          key: crypto.randomUUID(), name: file.name, mime: file.image?.mime,
          length: file.image?.base64.length ?? file.text.length,
        };
        slots.set(file, slot);
        files.set(slot.key, file);
        return slot;
      });
    }
  }
  const serialized = files.size ? JSON.stringify(index) : null;
  if (serialized === lastIndex && !retry) return writes;
  // Until the new index commits, the last successful index still owns its
  // files. A failed removeItem is just as significant as a failed setItem.
  if (!write(indexKey, serialized)) {
    lastIndex = undefined;
    useDraftStatus.setState({ indexError: true });
    return writes;
  }
  lastIndex = serialized;
  useDraftStatus.setState({ indexError: false, pending: true });
  // Serialize cleanup behind in-flight puts, and ignore stale completions.
  const task = writes.then(async () => {
    if (writes !== task) return;
    try {
      const failed = await syncCopies(files, () => {
        try { return writes === task && localStorage.getItem(indexKey) === serialized; }
        catch { return false; }
      });
      if (writes === task) useDraftStatus.setState({ failed, cleanupError: false, pending: false });
    } catch {
      if (writes === task) useDraftStatus.setState({ failed: new Set(files.values()), cleanupError: true, pending: false });
    }
  });
  writes = task;
  return writes;
}
