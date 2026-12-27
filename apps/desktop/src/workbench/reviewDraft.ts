import { hasReviewBody, reviewBody, reviewLocation, type ReviewNote, type ReviewRef } from "@flow/shared";
import type { PromptDraft } from "./desk";

const intro = "请逐条检查以下评审意见，说明建议的修改和验证方法。";
const matches = (ref: ReviewRef, note: ReviewNote) =>
  ref.wtId === note.wtId && ref.id === note.id && ref.revision === note.revision;

function hasSource(draft: PromptDraft, note: ReviewNote) {
  return draft.attachments.some(file => !file.image && !file.unavailable && file.name === reviewLocation(note) && file.text === note.excerpt);
}

function entry(draft: PromptDraft, note: ReviewNote) {
  if (hasReviewBody(draft.text, note)) return "original";
  // The user may have edited the opinion in the composer. Keep that edit
  // intact on a second click. Only the unchanged body qualifies for delivery.
  if (draft.reviewRefs?.some(ref => matches(ref, note)) &&
      draft.text.split("\n").some(line => /^\d+\. /.test(line) && line.replace(/^\d+\. /, "") === reviewLocation(note))) {
    return "edited";
  }
}

export function reviewDraftStatus(draft: PromptDraft, note: ReviewNote) {
  const body = entry(draft, note);
  const linked = draft.reviewRefs?.some(ref => matches(ref, note));
  if (!body) return linked && hasSource(draft, note) ? "补回意见" : undefined;
  if (!hasSource(draft, note)) return "补回原文";
  if (body === "edited") return "草稿已改";
  return linked ? "已带入" : "确认带入";
}

// Draft settings may restore just the text. Reattach the original code only
// on an explicit user action, without replaying the instructions or comments.
export function reviewContext(notes: ReviewNote[], draft?: PromptDraft) {
  const missing = notes.flatMap((note, i) => draft && entry(draft, note) ? [] : [(i + 1) + ". " + reviewBody(note)]);
  const prompt = [
    ...(missing.length && !draft?.text.includes(intro) ? [intro] : []),
    ...missing,
  ].join("\n\n");
  const attachments = notes.filter(note => !draft || !hasSource(draft, note))
    .map(note => ({ name: reviewLocation(note), text: note.excerpt }));
  const reviewRefs = [
    ...(draft?.reviewRefs ?? []).filter(ref => !notes.some(note => note.id === ref.id)),
    ...notes.map(({ id, wtId, revision }) => ({ id, wtId, revision })),
  ];
  return { title: "代码评审", prompt, attachments, reviewRefs };
}

export function reviewsForSend(draft: PromptDraft, notes: ReviewNote[]) {
  return draft.reviewRefs?.filter(ref => notes.some(note =>
    matches(ref, note) && hasReviewBody(draft.text.trim(), note) && hasSource(draft, note)));
}
