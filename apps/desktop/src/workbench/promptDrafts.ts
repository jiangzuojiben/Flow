import { create } from "zustand";
import { checkLimits } from "./attachments";
import type { Attachment, PromptDraft } from "./desk";
import { pruneCopies, readCopies, stageCopies } from "./draftCopies";
import { DraftWriteError, ownersOf, prepareDraftCommit, readDraftSnapshot, sameOwners, type DraftSnapshot } from "./draftCommit";
import type { Workbench } from "./workbenchStorage";

type Prompts = Record<string, PromptDraft>;
type Options = { rememberDrafts: boolean; rememberDraftAttachments: boolean };
type Slot = { key: string; name: string; mime?: string; length: number; digest?: string };
const slots = new WeakMap<Attachment, Slot>();

export const useDraftStatus = create(() => ({
  skipped: new Set<string>(), failed: new Set<Attachment>(),
  textError: false, indexError: false, cleanupError: false, preferencesError: false, readError: false, pending: false,
  recovered: false, legacy: false,
}));

export function draftsAtRisk() {
  const s = useDraftStatus.getState();
  return !!(s.pending || s.skipped.size || s.failed.size || s.textError || s.indexError || s.cleanupError || s.preferencesError || s.readError);
}

function read(raw: string | null): [string, unknown][] {
  const data = JSON.parse(raw ?? "{}");
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("草稿数据无效");
  return Object.entries(data);
}

// Restore the index synchronously. Even an attachment-only welcome tab must
// count as edited while IndexedDB opens, and unavailable files keep their slot.
export function loadDrafts(prefs: Partial<Options>, snapshot?: DraftSnapshot): Prompts {
  const prompts: Prompts = Object.create(null);
  if (typeof window === "undefined") return prompts;
  snapshot ??= readDraftSnapshot().snapshot;
  // Legacy text-only preferences have no attachment switch and no index.
  if (prefs.rememberDraftAttachments !== true && read(snapshot.index).length) throw new Error("草稿附件偏好不匹配");
  if (prefs.rememberDrafts === false) {
    if (read(snapshot.text).length) throw new Error("草稿文字偏好不匹配");
    return prompts;
  }
  for (const [id, text] of read(snapshot.text)) {
    if (typeof text === "string" && text) prompts[id] = { text, attachments: [] };
  }
  if (prefs.rememberDraftAttachments !== true) return prompts;
  for (const [id, entries] of read(snapshot.index)) {
    if (!Array.isArray(entries) || !entries.length || entries.length > 20) {
      throw new Error("草稿附件索引无效");
    }
    const prompt = prompts[id] ??= { text: "", attachments: [] };
    prompt.attachments = entries.map(slot => {
      const name = typeof slot?.name === "string" && slot.name || "未知附件";
      const file: Attachment = { name, text: "", unavailable: "loading" };
      if (typeof slot?.key === "string" && slot.key && Number.isSafeInteger(slot.length) &&
          (slot.mime === undefined || typeof slot.mime === "string")) {
        slots.set(file, { key: slot.key, name, mime: slot.mime, length: slot.length, digest: slot.digest });
        if (snapshot.owners && !slot.digest) file.unavailable = "missing";
      } else file.unavailable = "missing";
      return file;
    });
  }
  return prompts;
}

async function fingerprint(contents: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(contents));
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

async function restoreFile({ name, mime, length, digest }: Slot, value: unknown): Promise<Attachment> {
  const copy = value as Partial<Attachment> | undefined;
  if (copy?.name === name && typeof copy.text === "string" && !copy.text.includes("\0")) {
    const image = copy.image;
    if (image === undefined && mime === undefined && copy.text.length === length &&
        (!digest || await fingerprint(copy.text) === digest)) return { name, text: copy.text };
    if (image && image.name === name && name.length <= 255 && typeof image.base64 === "string" && image.mime === mime &&
        image.base64.length === length && length <= 8 * 1024 * 1024 && ["image/jpeg", "image/png", "image/webp"].includes(image.mime)) {
      // Decoding a DOM image can wait for a paint in a background window.
      if (digest && await fingerprint(image.base64) !== digest) return { name, text: "", unavailable: "missing" };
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
      catch {
        attachments[i] = { name: file.name, text: "", unavailable: "missing" };
        slots.set(attachments[i], slots.get(file)!);
      }
    });
    prompts[id] = { ...prompt, attachments };
  }
  return prompts;
}

function additive(previous: DraftSnapshot, text: string | null, index: Record<string, Slot[]>) {
  if (!previous.text && !previous.index) return true;
  if (text !== previous.text) return false;
  return read(previous.index).every(([id, slots]) =>
    Array.isArray(slots) && slots.every((slot, i) => slot.key === index[id]?.[i]?.key));
}

// The text budget applies to all tabs together. If it is exceeded, change
// only consent in the previous complete version. Never pair old text with
// a new layout, a subset of edits or newly selected files.
function retainVersion(previous: DraftSnapshot, keepFiles: boolean, workbench: string) {
  if (!previous.text && !previous.index) return { workbench, text: null, index: null, owners: {} };
  if (!previous.workbench || !previous.owners) throw new Error("无法核验草稿归属");
  const saved = JSON.parse(previous.workbench);
  const { prefs, layouts } = saved.state as Workbench;
  const texts = read(previous.text);
  const files = read(previous.index);
  const textIds = new Set(texts.map(([id]) => id));
  const allIds = new Set([...textIds, ...files.map(([id]) => id)]);
  if (saved.version !== 0 || prefs.rememberDrafts !== true ||
      (files.length > 0 && prefs.rememberDraftAttachments !== true) ||
      files.some(([, list]) => !Array.isArray(list) || !list.length ||
        list.some(slot => typeof slot?.key !== "string" || !slot.key)) ||
      texts.some(([, value]) => typeof value !== "string" || !value) ||
      !sameOwners(ownersOf(layouts, allIds), previous.owners)) throw new Error("无法核验草稿版本");
  prefs.rememberDraftAttachments = keepFiles;
  return {
    workbench: JSON.stringify(saved), text: previous.text, index: keepFiles ? previous.index : null,
    owners: keepFiles ? previous.owners : ownersOf(layouts, textIds),
  };
}

let lastAttempt: string | undefined;
let sequence = 0;
let writes = Promise.resolve();
let needsSweep: boolean | undefined;

export function saveDrafts(prompts: Prompts, ids: Set<string>, { prefs, layouts }: Workbench, retry = false) {
  const status = useDraftStatus.getState();
  if (status.readError) return writes;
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
  const overflow = skipped.size > 0;
  const text = !overflow && texts.length ? JSON.stringify(Object.fromEntries(texts.reverse())) : null;
  const files = new Map<string, Attachment>();
  const index: Record<string, Slot[]> = Object.create(null);
  if (!overflow && prefs.rememberDraftAttachments) {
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

  const workbench = JSON.stringify({ state: { prefs, layouts }, version: 0 });
  const order = Object.entries(index).map(([id, list]) => [id, list.map(slot => slot.key)]);
  const signature = JSON.stringify([workbench, text, order, [...skipped]]);
  if (!retry && signature === lastAttempt) return writes;
  lastAttempt = signature;
  const turn = ++sequence;
  const current = () => turn === sequence;
  useDraftStatus.setState({ pending: true, skipped });
  const execute = async () => {
    if (!current()) return;
    let published = false;
    let removingFiles = false;
    let failed = new Set<Attachment>();
    try {
      for (const file of files.values()) {
        const slot = slots.get(file)!;
        if (!file.unavailable && !slot.digest) {
          slot.digest = await fingerprint(file.image?.base64 ?? file.text);
          if (!current()) return;
        }
      }
      const commit = prepareDraftCommit(previous => {
        removingFiles = !prefs.rememberDraftAttachments && previous.index !== null;
        if (overflow) return retainVersion(previous, prefs.rememberDraftAttachments, workbench);
        return {
          workbench, text, index: files.size ? JSON.stringify(index) : null,
          owners: ownersOf(layouts, new Set([...texts.map(([id]) => id), ...Object.keys(index)])),
        };
      });
      const oldKeys = new Set(read(commit.previous.index).flatMap(([, list]) =>
        Array.isArray(list) ? list.map(slot => slot.key) : []));
      const fresh = new Map([...files].filter(([key, file]) =>
        !file.unavailable && (!oldKeys.has(key) || status.failed.has(file))));
      if (fresh.size) {
        failed = await stageCopies(fresh, current).catch(() => new Set(fresh.values()));
        if (!current()) return;
      }
      // An append can record missing slots without replacing any prior data.
      // A failed replacement must keep the entire old version instead.
      if (!failed.size || additive(commit.previous, text, index)) {
        commit.publish();
        published = true;
        // Closing or a newer edit can interrupt a sweep after publication.
        // Resume it on the next successful commit, including a cold restore.
        needsSweep = (needsSweep ?? commit.previous.workbench !== null) ||
          commit.previous.index !== commit.index || retry || commit.interrupted;
        if (!failed.size && needsSweep) {
          const keep = commit.index === commit.previous.index ? oldKeys : new Set(files.keys());
          await pruneCopies(keep, () => current() && commit.ownsFiles());
          if (current()) needsSweep = false;
        }
      }
      if (current()) useDraftStatus.setState({
        failed, pending: false, indexError: false, textError: false, cleanupError: false, preferencesError: false,
      });
    } catch (error) {
      const part = error instanceof DraftWriteError ? error.part : "workbench";
      if (current()) useDraftStatus.setState({
        pending: false, cleanupError: published || removingFiles, failed,
        textError: !published && part === "text", indexError: !published && part === "index",
        preferencesError: !published && part === "workbench",
      });
    }
  };
  // Publish revocations synchronously, even if a previous open is stalled
  // and the user closes immediately. Already-issued file transactions finish
  // before the cleanup transaction on the same object store.
  writes = status.pending && prefs.rememberDraftAttachments && !overflow ? writes.then(execute) : execute();
  return writes;
}
