import { afterEach, describe, expect, it, vi } from "vitest";
import { hasReviewBody, hasReviewSource, reviewLocation, type ReviewNote, type WorktreeRecord } from "@flow/shared";
import type { PromptDraft } from "./desk";
import { reviewContext, reviewDraftStatus, reviewsForSend } from "./reviewDraft";
import { removeTab } from "./tabs";

const first: ReviewNote = {
  id: "one", revision: 1, wtId: "tree", path: "src/文件.ts", from: 7, to: 9, side: "before",
  excerpt: "  old()\n\n  return x;  ", text: "保留结果。\n请补充测试。",
};
const second: ReviewNote = { ...first, id: "two", side: "after", text: "保留结果。", excerpt: "new()" };
const all = [first, second];
const refs = all.map(({ id, wtId, revision }) => ({ id, wtId, revision }));
const original = { name: "笔记", text: "不改动" };
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
function append(notes: ReviewNote[], draft: PromptDraft = { text: "第一行", attachments: [original] }) {
  const { prompt, attachments, reviewRefs } = reviewContext(notes, draft);
  return { text: [draft.text, prompt].filter(Boolean).join("\n\n"), attachments: [...draft.attachments, ...attachments], reviewRefs };
}

describe("review draft handoff", () => {
  it("keeps existing text and files and attaches only the missing parts, even after a text-only restart", () => {
    const draft = append(all);
    expect(draft.text).toContain("第一行\n\n请逐条");
    expect(draft.text).toContain("1. src/文件.ts:7–9（修改前）\n" + first.text);
    expect(draft.text).toContain("2. src/文件.ts:7–9（修改后）\n" + second.text);
    expect(draft.text).not.toContain(first.excerpt);
    expect(draft.attachments).toEqual([original, ...all.map(note => ({ name: reviewLocation(note), text: note.excerpt }))]);
    expect(append(all, draft)).toEqual(draft);
    expect(reviewsForSend(draft, all)).toEqual(refs);
    const restored = { text: draft.text, attachments: [original] };
    expect(reviewDraftStatus(restored, first)).toBe("补回原文");
    expect(reviewsForSend(restored, all)).toBeUndefined();
    expect(append(all, restored)).toEqual(draft);
    expect(append(all, { ...draft, attachments: draft.attachments.slice(0, 2) })).toEqual(draft);
    expect(append(all, { ...draft, reviewRefs: undefined })).toEqual(draft);
    expect(append(all, append([first]))).toEqual(draft);
  });

  it("does not replay or acknowledge rewritten opinions and protects distinct notes and worktrees", () => {
    const initial = append(all);
    const edited = { ...initial, text: initial.text.replace(first.text, "我在草稿里改写了这条建议") };
    expect(append(all, edited)).toEqual(edited);
    expect(reviewsForSend(edited, all)).toEqual([refs[1]]);
    expect(reviewsForSend({ ...initial, attachments: initial.attachments.slice(1, 2) }, all)).toEqual([refs[0]]);
    expect(reviewsForSend(initial, [{ ...first, revision: 2 }, { ...second, wtId: "another" }])).toEqual([]);
    expect(append(all, { ...initial, text: initial.text + "\n我补充的要求" }).text).toBe(initial.text + "\n我补充的要求");
    expect(reviewDraftStatus({ text: "", attachments: [] }, first)).toBeUndefined();
    expect(reviewDraftStatus(edited, first)).toBe("草稿已改");
    const other = { ...second, path: "文件.ts" };
    expect(hasReviewBody(initial.text, other)).toBe(false);
    expect(hasReviewBody(initial.text, { ...second, text: "保留结果" })).toBe(false);
    expect(hasReviewSource("附件 " + reviewLocation(second) + "\nnew() plus", second)).toBe(false);
    expect(hasReviewSource("附件 " + reviewLocation(first) + "\n" + first.excerpt, first)).toBe(true);
  });

  it("distinguishes a missing opinion from a complete but unlinked draft without duplicating the source", () => {
    const draft = append([first]);
    const codeOnly = { ...draft, text: "" };
    expect(reviewDraftStatus(codeOnly, first)).toBe("补回意见");
    const restored = append([first], codeOnly);
    expect(restored.attachments).toEqual(draft.attachments);
    expect(reviewDraftStatus(restored, first)).toBe("已带入");
    const unlinked = { ...draft, reviewRefs: undefined };
    expect(reviewDraftStatus(unlinked, first)).toBe("确认带入");
    expect(reviewsForSend(unlinked, all)).toBeUndefined();
    expect(append([first], unlinked)).toEqual(draft);
  });

  it("preserves extra draft fields and the latest tab config, rejecting overflow, closed tabs and foreign targets", async () => {
    vi.stubGlobal("innerWidth", 1460);
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: vi.fn((key: string, value: string) => { map.set(key, value); }),
      removeItem: vi.fn((key: string) => { map.delete(key); }),
    };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", { localStorage: storage, addEventListener: vi.fn() });
    const { useBuffers, useDesk } = await import("./desk");
    const { useFlowStore } = await import("../store/useFlowStore");
    const { appendContext, isChatTarget } = await import("./ChatTarget");
    vi.useFakeTimers();
    const wt: WorktreeRecord = {
      id: first.wtId, projectId: "p", name: "tree", path: "tree", branch: "main", baseRef: "main", baseCommit: "one",
      status: "ready", createdAt: "", updatedAt: "", isMainCheckout: true,
    };
    const snapshot = { ...useFlowStore.getState().snapshot, worktrees: [wt] };
    useFlowStore.setState({ selectedWorktreeId: wt.id, snapshot });
    const tab = { ...useDesk.getState().createDraft(snapshot), title: "新标题" };
    useDesk.getState().open(wt.id, tab);
    const draft = { text: "用户输入", attachments: [original], quotes: [{ messageId: "m1", author: "Flow", text: "保留引用" }] };
    useBuffers.getState().setPrompt(tab.id, draft);
    expect(appendContext(wt.id, reviewContext(all, draft), { ...tab, title: "旧标题" })).toBe(true);
    expect(useDesk.getState().layouts[wt.id].groups[0].tabs[0]).toEqual(tab);
    const buffer = () => useBuffers.getState().prompts[tab.id];
    const combined = buffer();
    expect(combined).toEqual({ ...draft, ...append(all, draft) });
    const oversized = { ...reviewContext(all), attachments: Array(20).fill(original) };
    expect(appendContext(wt.id, oversized, tab)).toBe(false);
    expect(buffer()).toBe(combined);
    vi.runOnlyPendingTimers();
    expect(JSON.stringify(storage.setItem.mock.calls)).not.toContain("old()");
    useDesk.getState().update(wt.id, layout => removeTab(layout, tab.id));
    expect(appendContext(wt.id, reviewContext(all), tab)).toBe(false);
    expect(buffer()).toBe(combined);
    expect(isChatTarget(wt.id, { kind: "session", id: "other" }, { ...snapshot, agentSessions: [{
      id: "other", worktreeId: "unrelated", projectId: "p", title: "other", surface: "chat", status: "idle",
      providerId: "mock", policy: "plan_readonly", createdAt: "", updatedAt: "",
    }] })).toBe(false);
    expect(isChatTarget(wt.id, { ...tab, recoveryOnly: true }, snapshot)).toBe(false);
  });

  it("treats unavailable attachments as missing sources and replaces missing review slots in place", async () => {
    vi.stubGlobal("innerWidth", 1460);
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: vi.fn((key: string, value: string) => { map.set(key, value); }),
      removeItem: vi.fn((key: string) => { map.delete(key); }),
    };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", { localStorage: storage, addEventListener: vi.fn() });
    const { useBuffers, useDesk } = await import("./desk");
    const { useFlowStore } = await import("../store/useFlowStore");
    const { appendContext } = await import("./ChatTarget");
    const emptyLine: ReviewNote = { ...first, id: "empty", from: 12, to: 12, side: undefined, excerpt: "", text: "空行备注" };
    const base = append([emptyLine, second], { text: "", attachments: [] });
    const missing: PromptDraft = {
      text: base.text,
      attachments: [
        { name: reviewLocation(emptyLine), text: "", unavailable: "missing" },
        { name: reviewLocation(second), text: second.excerpt },
      ],
      reviewRefs: base.reviewRefs,
    };
    expect(reviewDraftStatus(missing, emptyLine)).toBe("补回原文");
    expect(reviewDraftStatus(missing, second)).toBe("已带入");
    expect(reviewsForSend(missing, [emptyLine, second])).toEqual([
      { id: second.id, wtId: second.wtId, revision: second.revision },
    ]);
    const wt: WorktreeRecord = {
      id: first.wtId, projectId: "p", name: "tree", path: "tree", branch: "main", baseRef: "main", baseCommit: "one",
      status: "ready", createdAt: "", updatedAt: "", isMainCheckout: true,
    };
    const snapshot = { ...useFlowStore.getState().snapshot, worktrees: [wt] };
    useFlowStore.setState({ selectedWorktreeId: wt.id, snapshot });
    const tab = { ...useDesk.getState().createDraft(snapshot), title: "已恢复的草稿" };
    useDesk.getState().open(wt.id, tab);
    const fillers = Array.from({ length: 18 }, (_, i) => ({ name: `f${i}.txt`, text: "x" }));
    const full = { ...missing, attachments: [...fillers, ...missing.attachments] };
    useBuffers.getState().setPrompt(tab.id, full);
    expect(appendContext(wt.id, reviewContext([emptyLine, second], full), tab)).toBe(true);
    const repaired = useBuffers.getState().prompts[tab.id];
    expect(repaired.attachments).toHaveLength(20);
    expect(repaired.attachments[18]).toEqual({ name: reviewLocation(emptyLine), text: "" });
    expect(repaired.attachments.some(file => file.unavailable)).toBe(false);
  });

  it("ignores late reads from another workspace and keeps the last good list when refreshing fails", async () => {
    const { useFlowStore } = await import("../store/useFlowStore");
    const { refreshReviews, useReviews } = await import("./review");
    let release!: (value: { notes: ReviewNote[] }) => void;
    const pending = new Promise<{ notes: ReviewNote[] }>(done => { release = done; });
    const dispatchCommand = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce({ notes: [second] })
      .mockRejectedValueOnce(new Error("offline"));
    useFlowStore.setState({ selectedWorktreeId: "previous", dispatchCommand });
    const old = refreshReviews("previous");
    useFlowStore.setState({ selectedWorktreeId: "tree" });
    await refreshReviews("tree");
    release({ notes: [{ ...first, wtId: "previous" }] });
    await old;
    expect(useReviews.getState().notes).toEqual([second]);
    await refreshReviews("tree");
    expect(useReviews.getState()).toMatchObject({ failed: "tree", notes: [second] });
  });
});
