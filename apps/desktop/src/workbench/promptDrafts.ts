import { create } from "zustand";
import { mediaType } from "@flow/shared";
import { checkLimits } from "./attachments";
import type { Attachment, PromptDraft } from "./desk";
import { pruneCopies, readCopies, stageCopies } from "./draftCopies";
import { DraftWriteError, ownersOf, prepareDraftCommit, readDraftSnapshot, sameOwners, type DraftSnapshot } from "./draftCommit";
import { retainedTabs, withoutRemoved, type DraftTargets } from "./draftOwnership";
import { copyQueueRequest, handoffsKey, loadPromptTexts, pasteIndexKey, queueRequestsKey, quotesKey, savePromptTexts } from "./pastedText";
import type { Workbench } from "./workbenchStorage";

type Prompts = Record<string, PromptDraft>;
type Options = { rememberDrafts: boolean; rememberDraftAttachments: boolean };
type Slot = { key: string; name: string; mime?: string; length: number; digest?: string };
const slots = new WeakMap<Attachment, Slot>();
// An indexed slot may be missing. A number identifies a write in flight.
// Only a verified read or a completed transaction in the current consent
// period proves that the bytes are saved.
let copyState = new WeakMap<Attachment, number | "indexed" | "saved">();
// Completed puts can outlive a failed publication. Reuse those exact files
// only until a successful publication can start a new sweep.
let staged = new WeakSet<Attachment>();
const reading = new WeakSet<Attachment>();

export const useDraftStatus = create(() => ({
  skipped: new Set<string>(), failed: new Set<Attachment>(),
  textError: false, indexError: false, cleanupError: false, preferencesError: false, readError: false, pending: false,
  restoring: false, recovered: false, legacy: false, isolated: new Set<string>(),
}));

export function draftsAtRisk() {
  const s = useDraftStatus.getState();
  return !!(s.pending || s.restoring || s.skipped.size || s.failed.size || s.textError ||
    s.indexError || s.cleanupError || s.preferencesError || s.readError);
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
  for (const [id, draft] of Object.entries(loadPromptTexts(snapshot.text ?? "{}"))) {
    const prompt: PromptDraft = { ...draft, attachments: [] };
    copyQueueRequest(draft, prompt);
    prompts[id] = prompt;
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
      copyState.set(file, "indexed");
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
    if (mime === "workspace-media" && copy.media === true && copy.text && mediaType(copy.text) &&
        copy.text.length === length && digest && await fingerprint(copy.text) === digest) {
      return { name, text: copy.text, media: true };
    }
    if (image === undefined && mime === undefined && copy.text.length === length &&
        (!digest || await fingerprint(copy.text) === digest)) {
      const text = copy.text;
      return copy.delivery === "inline"
        ? { name, text, delivery: "inline", sizeBytes: new TextEncoder().encode(text).byteLength }
        : { name, text };
    }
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
      const file: Attachment = { name, text: "", image: { name, mime: image.mime, base64: image.base64 } };
      // Keep the delivery label across a cold restore and a subsequent save.
      // Recompute the payload size and never import paths from an inline copy.
      if (copy.delivery === "inline" || copy.delivery === "compressed") {
        file.delivery = copy.delivery;
        file.mediaKind = "image";
        file.sizeBytes = raw.length;
        if (copy.delivery === "inline") file.originalSizeBytes = raw.length;
        else if (typeof copy.originalSizeBytes === "number" && Number.isSafeInteger(copy.originalSizeBytes) &&
            copy.originalSizeBytes >= raw.length) file.originalSizeBytes = copy.originalSizeBytes;
      }
      return file;
    }
  }
  return { name, text: "", unavailable: "missing" };
}

export async function restoreCopies(initial: Prompts) {
  // A second ownership check must not race the original read with another
  // one after the database was cleared. Only the first batch merges the slot.
  const pending = Object.values(initial).flatMap(p => p.attachments).filter(a => a.unavailable === "loading" && !reading.has(a));
  if (!pending.length) return (current: Prompts) => current;
  for (const file of pending) reading.add(file);
  const evidence = copyState;
  const copies = await readCopies(pending.map(file => slots.get(file)!.key)).catch(() => new Map<string, unknown>());
  const restored = new Map<Attachment, Attachment>();
  for (const file of pending) {
    const slot = slots.get(file)!;
    const next = await restoreFile(slot, copies.get(slot.key)).catch((): Attachment =>
      ({ name: file.name, text: "", unavailable: "missing" }));
    slots.set(next, slot);
    // The bytes are still useful in memory after opt-out, but neither early
    // nor late results of this batch can certify a copy after cleanup.
    if (evidence.has(file)) evidence.set(next, next.unavailable ? "indexed" : "saved");
    restored.set(file, next);
  }
  for (const file of pending) reading.delete(file);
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
        if (copyState.has(file)) copyState.set(attachments[i], "indexed");
      }
    });
    const next = { ...prompt, attachments };
    copyQueueRequest(prompt, next);
    prompts[id] = next;
  }
  return prompts;
}

function additive(previous: DraftSnapshot, text: string | null, index: Record<string, Slot[]>) {
  if (!previous.text && !previous.index) return true;
  if (text !== previous.text) return false;
  return read(previous.index).every(([id, slots]) =>
    Array.isArray(slots) && slots.every((slot, i) => slot.key === index[id]?.[i]?.key));
}

// Apply only consent and confirmed deletions to the last complete version.
// Never pair old text with a new layout, partial edits or newly selected files.
function retainVersion(previous: DraftSnapshot, keepFiles: boolean, workbench: string, targets?: DraftTargets) {
  if (!previous.text && !previous.index) return { workbench, text: null, index: null, owners: {} };
  if (!previous.workbench || !previous.owners) throw new Error("无法核验草稿归属");
  const saved = JSON.parse(previous.workbench);
  const { prefs, layouts } = saved.state as Workbench;
  const rawTexts = read(previous.text);
  const prevTexts = previous.text ? loadPromptTexts(previous.text) : {};
  const files = read(previous.index);
  const allIds = new Set([...Object.keys(prevTexts), ...files.map(([id]) => id)]);
  if (saved.version !== 0 || prefs.rememberDrafts !== true ||
      (files.length > 0 && prefs.rememberDraftAttachments !== true) ||
      files.some(([, list]) => !Array.isArray(list) || !list.length ||
        list.some(slot => typeof slot?.key !== "string" || !slot.key)) ||
      rawTexts.some(([id, value]) => ![pasteIndexKey, queueRequestsKey, quotesKey, handoffsKey].includes(id) && (typeof value !== "string" || !value)) ||
      !sameOwners(ownersOf(layouts, allIds), previous.owners)) throw new Error("无法核验草稿版本");
  prefs.rememberDraftAttachments = keepFiles;
  const next = targets ? withoutRemoved(layouts, targets) : layouts;
  saved.state.layouts = next;
  if (targets && prefs.pinned) prefs.pinned = prefs.pinned.filter(id => !targets.removedWorktrees.has(id));
  const kept = retainedTabs(next);
  const retainedText = savePromptTexts(Object.entries(prevTexts), kept);
  if (retainedText.skipped) throw new Error("无法核验草稿版本");
  const index = keepFiles ? files.filter(([id]) => kept.has(id)) : [];
  return {
    workbench: JSON.stringify(saved),
    text: retainedText.empty ? null : retainedText.serialized,
    index: index.length ? JSON.stringify(Object.fromEntries(index)) : null,
    owners: ownersOf(next, new Set([...retainedText.savedIds, ...index.map(([id]) => id)])),
  };
}

function indexedSlots(index: string | null) {
  return new Map<string, Slot>(read(index).flatMap(([, list]) =>
    Array.isArray(list) ? list.map(slot => [slot.key, slot] as const) : []));
}

let lastAttempt: string | undefined;
let sequence = 0;
let writes = Promise.resolve();
let needsSweep: boolean | undefined;

export function markDraftChanged() {
  lastAttempt = undefined;
}

export function saveDrafts(prompts: Prompts, ids: Set<string>, { prefs, layouts }: Workbench, retry = false,
  targets?: DraftTargets) {
  const status = useDraftStatus.getState();
  if (status.readError) return writes;
  const entries = prefs.rememberDrafts ? Object.entries(prompts).filter(([id]) => ids.has(id)) : [];
  const savedText = savePromptTexts(entries, ids);
  const skipped = savedText.skippedIds;
  const overflow = savedText.skipped;
  const text = !overflow && !savedText.empty ? savedText.serialized : null;
  const textIds = !overflow ? savedText.savedIds : [];
  const files = new Map<string, Attachment>();
  const isolated = new Set<Attachment>();
  const waiting: string[] = [];
  const index: Record<string, Slot[]> = Object.create(null);
  if (prefs.rememberDraftAttachments) {
    for (const [id, prompt] of [...entries].sort(([a], [b]) => a.localeCompare(b))) {
      // Keep already indexed files for absent owners, but do not recreate
      // revoked copies until their workspace and tab can be verified again.
      const held = status.isolated.has(id);
      // A File picked outside the checkout has a transient object URL only.
      // Never turn a local preview into a broken attachment on restart.
      const attachments = prompt.attachments.filter(file => held
        ? copyState.has(file) || status.failed.has(file)
        : !file.media || !!file.text || !!file.unavailable);
      if (!attachments.length) continue;
      index[id] = attachments.map(file => {
        const slot = slots.get(file) ?? {
          key: crypto.randomUUID(), name: file.name, mime: file.media ? "workspace-media" : file.image?.mime,
          length: file.image?.base64.length ?? file.text.length,
        };
        slots.set(file, slot);
        files.set(slot.key, file);
        if (held) isolated.add(file);
        if (file.unavailable === "loading" && !copyState.has(file)) waiting.push(slot.key);
        return slot;
      });
    }
  }

  const workbench = JSON.stringify({ state: { prefs, layouts }, version: 0 });
  const order = Object.entries(index).map(([id, list]) => [id, status.isolated.has(id), list.map(slot => slot.key)]);
  // Loading and ready can have identical keys and text. Once copies have
  // been cleared that transition must run a new save, even on pagehide.
  const signature = JSON.stringify([workbench, text, order, [...skipped], waiting]);
  if (!retry && signature === lastAttempt) return writes;
  lastAttempt = signature;
  const turn = ++sequence;
  const current = () => turn === sequence;
  const restoring = waiting.length > 0;
  useDraftStatus.setState({ pending: true, skipped, restoring: restoring || status.restoring && files.size > 0 });
  const execute = async () => {
    if (!current()) return;
    let published = false;
    let removingFiles = false;
    // A failed checkpoint/text write or an over-budget edit never touches
    // the outstanding copies. Forget only removed/replaced or opted-out files.
    const failed = new Set([...files.values()].filter(file => status.failed.has(file) && copyState.get(file) !== "saved"));
    try {
      for (const file of files.values()) {
        const slot = slots.get(file)!;
        if (!overflow && !file.unavailable && !slot.digest) {
          slot.digest = await fingerprint(file.image?.base64 ?? file.text);
          if (!current()) return;
        }
      }
      const commit = prepareDraftCommit(previous => {
        removingFiles = !prefs.rememberDraftAttachments && previous.index !== null;
        if (overflow) return retainVersion(previous, prefs.rememberDraftAttachments, workbench, targets);
        return {
          workbench, text, index: files.size ? JSON.stringify(index) : null,
          owners: ownersOf(layouts, new Set([...textIds, ...Object.keys(index)])),
        };
      });
      const old = indexedSlots(commit.previous.index);
      const kept = commit.index === commit.previous.index ? old : indexedSlots(commit.index);
      const fresh = new Map([...files].filter(([key, file]) => {
        if (file.unavailable || isolated.has(file)) return false;
        if (!overflow) return copyState.get(file) !== "saved" || !old.has(key) && !staged.has(file);
        // While oversized, write only the exact bytes already referenced by
        // the retained version: newly decoded copies or an explicit retry.
        const slot = kept.get(key);
        return (retry || !failed.has(file)) && copyState.get(file) !== "saved" &&
          !!slot?.digest && slot.digest === slots.get(file)?.digest;
      }));
      if (fresh.size) {
        const batch = staged;
        for (const file of fresh.values()) copyState.set(file, turn);
        const refused = await stageCopies(fresh, current).catch(() => new Set(fresh.values()));
        // A text edit can supersede this publication while a completed put's
        // callback is pending. Credit only that file's latest transaction.
        for (const file of fresh.values()) {
          if (copyState.get(file) !== turn) continue;
          if (refused.has(file)) {
            copyState.delete(file);
            failed.add(file);
          } else {
            copyState.set(file, "saved");
            batch.add(file);
            failed.delete(file);
          }
        }
        if (!current()) return;
      }
      // An append can record missing slots without replacing any prior data.
      // A failed replacement must keep the entire old version instead.
      if (overflow || !failed.size || additive(commit.previous, text, index)) {
        commit.publish();
        published = true;
        staged = new WeakSet();
        if (!prefs.rememberDraftAttachments) copyState = new WeakMap();
        // Closing or a newer edit can interrupt a sweep after publication.
        // Resume it on the next successful commit, including a cold restore.
        needsSweep = (needsSweep ?? commit.previous.workbench !== null) ||
          commit.previous.index !== commit.index || retry || commit.interrupted;
        if (!failed.size && needsSweep) {
          await pruneCopies(new Set(kept.keys()), () => current() && commit.ownsFiles());
          if (current()) needsSweep = false;
        }
      }
      if (current()) useDraftStatus.setState({
        failed, pending: false, restoring, indexError: false, textError: false, cleanupError: false, preferencesError: false,
      });
    } catch (error) {
      const part = error instanceof DraftWriteError ? error.part : "workbench";
      if (current()) {
        useDraftStatus.setState({
          pending: false, restoring, cleanupError: published || removingFiles, failed,
          textError: !published && part === "text", indexError: !published && part === "index",
          preferencesError: !published && part === "workbench",
        });
      }
    }
  };
  // Publish revocations synchronously, even if a previous open is stalled
  // and the user closes immediately. Already-issued file transactions finish
  // before the cleanup transaction on the same object store.
  writes = status.pending && prefs.rememberDraftAttachments && !overflow ? writes.then(execute) : execute();
  return writes;
}
