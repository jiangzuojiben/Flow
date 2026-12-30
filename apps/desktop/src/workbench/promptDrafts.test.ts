import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { defaults, type Attachment, type PromptDraft } from "./desk";
import { pruneCopies, readCopies, stageCopies } from "./draftCopies";
import { readDraftSnapshot } from "./draftCommit";
import { draftTargets, retainedTabs } from "./draftOwnership";
import { draftsAtRisk, loadDrafts, markDraftChanged, restoreCopies, saveDrafts as persist, useDraftStatus } from "./promptDrafts";
import { emptyLayout, openTab } from "./tabs";
import { readWorkbench } from "./workbenchStorage";

vi.mock("./draftCopies", () => ({ readCopies: vi.fn(), stageCopies: vi.fn(), pruneCopies: vi.fn() }));
const all = { rememberDrafts: true, rememberDraftAttachments: true };
const textOnly = { ...all, rememberDraftAttachments: false };
const off = { ...textOnly, rememberDrafts: false };
const ids = new Set(["a", "b"]);
const data = new Map<string, string>();
const textKey = "flow.prompt-text.v1";
const indexKey = "flow.prompt-attachments.v1";
const disk = new Map<string, Attachment>();
function saveDrafts(prompts: Record<string, PromptDraft>, tabs: Set<string>, options: typeof all, retry = false) {
  const first = [...tabs].reduce((layout, id) => openTab(layout, { kind: "session", id }), emptyLayout());
  return persist(prompts, tabs, { prefs: { ...defaults, ...options }, layouts: { first } }, retry);
}
const draft = (text: string, ...attachments: Attachment[]): PromptDraft => ({ text, attachments });
const one = { name: "notes.txt", text: "第一段" };
const two = { name: "notes.txt", text: "第二段" };
const picture: Attachment = {
  name: "a.png", text: "", image: { name: "a.png", mime: "image/png", base64: "iVBORw0KGgoAAAANSUhEUg==" },
};

beforeEach(async () => {
  data.clear();
  disk.clear();
  useDraftStatus.setState(useDraftStatus.getInitialState());
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
  vi.stubGlobal("createImageBitmap", async () => ({ close() {} }));
  vi.mocked(stageCopies).mockImplementation(async files => {
    for (const [id, file] of files) disk.set(id, file);
    return new Set();
  });
  vi.mocked(pruneCopies).mockImplementation(async (keep, owns) => {
    expect(owns()).toBe(true);
    for (const key of disk.keys()) if (!keep.has(key)) disk.delete(key);
  });
  vi.mocked(readCopies).mockImplementation(async () => disk);
  await saveDrafts({}, ids, off, true);
  vi.clearAllMocks();
});

afterEach(() => { vi.unstubAllGlobals(); });

test("only keeps navigation metadata with remembered text, without displacing other drafts", async () => {
  const origin = { kind: "session" as const, projectId: "project", worktreeId: "first",
    conversationId: "source-id", messageId: "answer-id", revision: "version", from: 7, length: 2 };
  const review = { ...draft("复核原文"), handoffs: [origin] };
  const prompts = { a: review, b: draft("保留另一处") };
  await saveDrafts(prompts, ids, textOnly);
  expect(loadDrafts(textOnly)).toEqual(prompts);
  await saveDrafts(prompts, ids, off);
  expect([...data.values()].join("")).not.toMatch(/source-id|answer-id|复核原文/);
  const large = draft("x".repeat(512 * 1024 - review.text.length));
  await saveDrafts({ b: large, a: review }, ids, textOnly);
  expect(loadDrafts(textOnly)).toEqual({ a: draft(review.text), b: large });
});

test("legacy text survives; the default persists no file names, data or discarded tabs", async () => {
  data.set(textKey, JSON.stringify({ a: "旧草稿", b: 3 }));
  expect(loadDrafts(textOnly)).toEqual({ a: draft("旧草稿") });
  await saveDrafts({ a: draft("修改", one, picture), gone: draft("已删除", two) }, ids, textOnly);
  expect(data.get(textKey)).toEqual(JSON.stringify({ a: "修改" }));
  expect([...data.values()].join("")).not.toMatch(/notes.txt|a.png|第一段|已删除|iVBOR/);
  expect(stageCopies).not.toHaveBeenCalled();
});

test("attachment-only drafts, duplicate names and interleaved types round trip in order", async () => {
  const prompts = { a: draft("", one, picture, two), b: draft("存在", { name: "empty", text: "" }) };
  await saveDrafts(prompts, ids, all);
  expect(data.get(indexKey)).not.toContain(picture.image!.base64);
  expect(data.get(indexKey)).not.toContain(one.text);
  const initial = loadDrafts(all);
  expect(initial.a.attachments.every(a => a.unavailable === "loading")).toBe(true);
  const restored = (await restoreCopies(initial))(initial);
  expect(restored).toEqual(prompts);
  await saveDrafts({ ...restored, a: { ...restored.a, text: "更新正文" } }, ids, all);
  expect(stageCopies).toHaveBeenCalledTimes(1);
});

test("cold restore keeps inline and compressed labels, measures the bytes and ignores unrelated paths", async () => {
  const inline: Attachment = { ...one, delivery: "inline", sizeBytes: 9 };
  const img: Attachment = { ...picture, delivery: "inline", mediaKind: "image", sizeBytes: 16, originalSizeBytes: 16 };
  const compressed: Attachment = { ...img, delivery: "compressed", originalSizeBytes: 4200 };
  const prompts = { a: draft("保留附件", inline, img, compressed) };
  await saveDrafts(prompts, ids, all);
  for (const [key, file] of disk) disk.set(key, { ...file, sizeBytes: -3, stagedPath: "not-an-inline-field" });
  const cold = loadDrafts(all);
  const restored = (await restoreCopies(cold))(cold);
  expect(restored).toEqual(prompts);
  await saveDrafts(restored, ids, textOnly);
  await saveDrafts(restored, ids, all);
  const reopened = loadDrafts(all);
  expect((await restoreCopies(reopened))(reopened)).toEqual(prompts);
});

test("late reads never overwrite edits, removals, replacements or moves", async () => {
  await saveDrafts({ a: draft("", one, two), b: draft("", picture) }, ids, all);
  const initial = loadDrafts(all);
  const merge = await restoreCopies(initial);
  expect(merge({ newId: draft("新输入", initial.a.attachments[1], one) }))
    .toEqual({ newId: draft("新输入", two, one) });
});

// Hold the last decode after the text file has already been verified. Both
// results belong to the same read, including the file before the await.
async function pauseDecode() {
  const old = { a: draft("原文", one, picture), b: draft("另一工作区") };
  await saveDrafts(old, ids, all);
  const loading = loadDrafts(all);
  let pause!: () => void, release!: () => void;
  const decoded = new Promise<void>(resolve => { pause = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.stubGlobal("createImageBitmap", async () => {
    pause();
    await held;
    return { close() {} };
  });
  vi.mocked(readCopies).mockImplementation(async () => new Map(disk));
  const restored = restoreCopies(loading);
  await decoded;
  await saveDrafts(loading, ids, all);
  expect(draftsAtRisk()).toBe(false);
  vi.mocked(stageCopies).mockClear();
  return { old, loading, resume: async () => { release(); return restored; } };
}

test.each(["before", "during", "after", "twice", "off"])("a cold decode completing %s opt-out cannot certify cleared copies", async when => {
  const { old, loading, resume } = await pauseDecode();
  let prompts = loading;
  if (when === "before") prompts = (await resume())(prompts);
  await saveDrafts(prompts, ids, textOnly);
  expect(disk.size).toBe(0);
  expect(data.has(indexKey)).toBe(false);
  if (when === "during" || when === "off") {
    prompts = (await resume())(prompts);
    await saveDrafts(prompts, ids, textOnly);
  }
  expect(stageCopies).not.toHaveBeenCalled();
  if (when === "off") {
    expect(prompts).toEqual(old);
    expect(draftsAtRisk()).toBe(false);
    expect(disk.size).toBe(0);
    return;
  }
  await saveDrafts(prompts, ids, all);
  if (when === "after" || when === "twice") {
    if (when === "twice") {
      await saveDrafts(prompts, ids, textOnly);
      expect(draftsAtRisk()).toBe(false);
      await saveDrafts(prompts, ids, all);
    }
    expect(draftsAtRisk()).toBe(true);
    expect(stageCopies).not.toHaveBeenCalled();
    prompts = (await resume())(prompts);
    await saveDrafts(prompts, ids, all);
  }
  expect(draftsAtRisk()).toBe(false);
  expect([...disk.values()]).toEqual(old.a.attachments);
  await saveDrafts(prompts, ids, all, true);
  expect(stageCopies).toHaveBeenCalledOnce();
  const cold = loadDrafts(all);
  expect((await restoreCopies(cold))(cold)).toEqual(old);
});

test("a failed rewrite after restoring keeps only that file at risk and retries it once", async () => {
  const { loading, resume } = await pauseDecode();
  await saveDrafts(loading, ids, textOnly);
  await saveDrafts(loading, ids, all);
  const edited = { ...loading, a: { ...loading.a, text: "读取中编辑" } };
  await saveDrafts(edited, ids, all);
  const prompts = (await resume())(edited);
  vi.mocked(stageCopies).mockImplementationOnce(async files => {
    for (const [key, file] of files) if (!file.image) disk.set(key, file);
    return new Set([prompts.a.attachments[1]]);
  });
  await saveDrafts(prompts, ids, all);
  expect([...disk.values()]).toEqual([one]);
  expect(useDraftStatus.getState().failed).toEqual(new Set([prompts.a.attachments[1]]));
  expect(draftsAtRisk()).toBe(true);
  await saveDrafts(prompts, ids, all, true);
  expect(draftsAtRisk()).toBe(false);
  expect(vi.mocked(stageCopies).mock.calls.map(([files]) => [...files.values()])).toEqual([[one, picture], [picture]]);
  const cold = loadDrafts(all);
  expect((await restoreCopies(cold))(cold)).toEqual(prompts);
});

test.each(["put", "publication"])("a %s failure during re-enable reuses only completed puts before the next sweep", async fault => {
  const { loading, resume } = await pauseDecode();
  await saveDrafts(loading, ids, textOnly);
  const { a } = (await resume())(loading);
  const edited = { a: { ...a, text: "修改正文" } };
  const before = readDraftSnapshot().snapshot;
  const set = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (fault === "publication" && key === "flow.draft-checkpoint.v1" && !JSON.parse(value).interrupted) {
      throw new Error("denied");
    }
    data.set(key, value);
  });
  if (fault === "put") vi.mocked(stageCopies).mockImplementationOnce(async files => {
    for (const [key, file] of files) if (!file.image) disk.set(key, file);
    return new Set([a.attachments[1]]);
  });
  await saveDrafts(edited, ids, all);
  set.mockRestore();
  expect(draftsAtRisk()).toBe(true);
  expect(readDraftSnapshot().snapshot).toEqual(before);
  expect(disk.size).toBe(fault === "put" ? 1 : 2);
  await saveDrafts(edited, ids, all, true);
  expect(draftsAtRisk()).toBe(false);
  const writes = vi.mocked(stageCopies).mock.calls.flatMap(([files]) => [...files.values()]);
  expect(writes).toEqual(fault === "put" ? [one, picture, picture] : [one, picture]);
  expect([...disk.values()]).toEqual([one, picture]);
  await saveDrafts({}, ids, all);
  expect(disk.size).toBe(0);
  await saveDrafts(edited, ids, all);
  const cold = loadDrafts(all);
  expect((await restoreCopies(cold))(cold)).toEqual(edited);
});

test("an interrupted opt-in cannot hide a pending rewrite or lose the previous text-only checkpoint", async () => {
  const { old, loading, resume } = await pauseDecode();
  await saveDrafts(loading, ids, textOnly);
  const prior = readDraftSnapshot().snapshot;
  const set = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key === indexKey) throw new Error("denied");
    data.set(key, value);
  });
  await saveDrafts(loading, ids, all);
  expect(useDraftStatus.getState()).toMatchObject({ restoring: true, indexError: true });
  const restored = (await resume())(loading);
  await saveDrafts(restored, ids, all);
  expect(draftsAtRisk()).toBe(true);
  expect(readDraftSnapshot().snapshot).toEqual(prior);
  expect(stageCopies).not.toHaveBeenCalled();
  set.mockRestore();
  await saveDrafts(restored, ids, all, true);
  expect(draftsAtRisk()).toBe(false);
  expect([...disk.values()]).toEqual(old.a.attachments);
  expect(stageCopies).toHaveBeenCalledOnce();
});

test("a clear retry while decoding invalidates the whole batch even after the first sweep failed", async () => {
  const { old, loading, resume } = await pauseDecode();
  vi.mocked(pruneCopies).mockRejectedValueOnce(new Error("blocked"));
  await saveDrafts(loading, ids, textOnly);
  expect(useDraftStatus.getState().cleanupError).toBe(true);
  expect(disk.size).toBe(2);
  await saveDrafts(loading, ids, textOnly, true);
  expect(disk.size).toBe(0);
  expect(draftsAtRisk()).toBe(false);
  await saveDrafts(loading, ids, all);
  const restored = (await resume())(loading);
  await saveDrafts(restored, ids, all);
  expect([...disk.values()]).toEqual(old.a.attachments);
  expect(stageCopies).toHaveBeenCalledOnce();
  expect(draftsAtRisk()).toBe(false);
});

test("rechecking ownership during a revoked read keeps its results private until the owner returns", async () => {
  const { old, loading, resume } = await pauseDecode();
  await saveDrafts(loading, ids, textOnly);
  await saveDrafts(loading, ids, all);
  const duplicate = await restoreCopies(loading);
  expect(duplicate(loading)).toBe(loading);
  expect(readCopies).toHaveBeenCalledOnce();
  useDraftStatus.setState({ isolated: new Set(["a"]) });
  await saveDrafts(loading, ids, all);
  const restored = (await resume())(loading);
  await saveDrafts(restored, ids, all, true);
  expect(data.has(indexKey)).toBe(false);
  expect(disk.size).toBe(0);
  expect(stageCopies).not.toHaveBeenCalled();
  useDraftStatus.setState({ isolated: new Set() });
  await saveDrafts(restored, ids, all);
  expect([...disk.values()]).toEqual(old.a.attachments);
  expect(stageCopies).toHaveBeenCalledOnce();
});

test("an isolated owner cannot start a rewrite of a failed copy until reverified", async () => {
  const { loading, resume } = await pauseDecode();
  await saveDrafts(loading, ids, textOnly);
  await saveDrafts(loading, ids, all);
  const prompts = (await resume())(loading);
  vi.mocked(stageCopies).mockResolvedValueOnce(new Set(prompts.a.attachments));
  await saveDrafts(prompts, ids, all);
  const index = data.get(indexKey);
  expect(JSON.parse(index!).a).toHaveLength(2);
  useDraftStatus.setState({ isolated: new Set(["a"]) });
  await saveDrafts(prompts, ids, all, true);
  expect(data.get(indexKey)).toBe(index);
  expect(stageCopies).toHaveBeenCalledOnce();
  expect(draftsAtRisk()).toBe(true);
  useDraftStatus.setState({ isolated: new Set() });
  await saveDrafts(prompts, ids, all);
  expect(draftsAtRisk()).toBe(false);
  expect([...disk.values()]).toEqual(prompts.a.attachments);
});

test.each(["remove", "replace", "move"])("late decode after opt-in saves only retained slots after %s", async action => {
  const { loading, resume } = await pauseDecode();
  await saveDrafts(loading, ids, off);
  await saveDrafts(loading, ids, all);
  const [text, png] = loading.a.attachments;
  const replacement = { ...one, text: "新内容" };
  const edits: Record<string, PromptDraft> = action === "remove" ? { a: draft("只保留文字") }
    : action === "replace" ? { a: draft("改附件", replacement, png) } : { b: draft("已转移", text) };
  await saveDrafts(edits, ids, all);
  expect(draftsAtRisk()).toBe(action !== "remove");
  const restored = (await resume())(edits);
  await saveDrafts(restored, ids, all);
  expect(draftsAtRisk()).toBe(false);
  const expected = action === "remove" ? [] : action === "replace" ? [replacement, picture] : [one];
  expect([...disk.values()]).toEqual(expected);
  expect(vi.mocked(stageCopies).mock.calls.flatMap(([files]) => [...files.values()])).toEqual(expected);
  const cold = loadDrafts(all);
  expect((await restoreCopies(cold))(cold)).toEqual(restored);
});

test("late decode completing while another draft exceeds the text limit still writes retained slots and retries refusals", async () => {
  const { old, loading, resume } = await pauseDecode();
  await saveDrafts(loading, ids, textOnly);
  await saveDrafts(loading, ids, all);
  const oversized = { a: loading.a, b: draft("x".repeat(524289)) };
  await saveDrafts(oversized, ids, all);
  expect(useDraftStatus.getState().restoring).toBe(true);
  expect(useDraftStatus.getState().skipped).toEqual(new Set(["b"]));
  const decoded = (await resume())(oversized);
  const extra = { name: "extra.txt", text: "超限时新增" };
  const withExtra = { ...decoded, a: { ...decoded.a, attachments: [...decoded.a.attachments, extra] } };
  vi.mocked(stageCopies).mockImplementationOnce(async files => {
    for (const [key, file] of files) if (!file.image) disk.set(key, file);
    return new Set([decoded.a.attachments[1]]);
  });
  await saveDrafts(withExtra, ids, all);
  expect([...disk.values()]).toEqual([one]);
  expect(useDraftStatus.getState().restoring).toBe(false);
  expect(useDraftStatus.getState().failed).toEqual(new Set([decoded.a.attachments[1]]));
  expect(draftsAtRisk()).toBe(true);
  // Typing again while still oversized must not spam retries or stage the new file.
  await saveDrafts({ ...withExtra, b: draft("y".repeat(524290)) }, ids, all);
  expect(stageCopies).toHaveBeenCalledTimes(1);
  // Explicit retry while still oversized writes only the refused retained copy.
  await saveDrafts(withExtra, ids, all, true);
  expect(useDraftStatus.getState().failed.size).toBe(0);
  expect([...disk.values()]).toEqual([one, picture]);
  expect(vi.mocked(stageCopies).mock.calls.map(([files]) => [...files.values()])).toEqual([[one, picture], [picture]]);
  // Discarding the oversized edit still leaves the retained version 2/2 readable.
  const cold = loadDrafts(all);
  expect((await restoreCopies(cold))(cold)).toEqual(old);
});

test("a same-name, same-size replacement cannot silently supply different attachment bytes", async () => {
  await saveDrafts({ a: draft("正文", one, picture) }, ids, all);
  const [first, second] = [...disk.keys()];
  disk.set(first, { ...one, text: "另一段" });
  disk.set(second, { ...picture, image: { ...picture.image!, base64: picture.image!.base64.replace("iVB", "jVB") } });
  const initial = loadDrafts(all);
  const restored = (await restoreCopies(initial))(initial);
  expect(restored.a.attachments).toEqual([
    { name: one.name, text: "", unavailable: "missing" },
    { name: picture.name, text: "", unavailable: "missing" },
  ]);
});

test("a refused file replacement keeps the old complete version until a successful retry", async () => {
  const old = { a: draft("原正文", one, picture) };
  const updated = { a: draft("新正文", two) };
  await saveDrafts(old, ids, all);
  const original = new Map(disk);
  vi.mocked(stageCopies).mockResolvedValueOnce(new Set([two]));
  await saveDrafts(updated, ids, all);
  expect(useDraftStatus.getState().failed.has(two)).toBe(true);
  expect(disk).toEqual(original);
  const interrupted = loadDrafts(all);
  expect((await restoreCopies(interrupted))(interrupted)).toEqual(old);
  await saveDrafts(updated, ids, all, true);
  const committed = loadDrafts(all);
  expect((await restoreCopies(committed))(committed)).toEqual(updated);
  expect([...disk.values()]).toEqual([two]);
});

test("when the text does not fit, do not substitute a new set of attachments under the old text", async () => {
  const old = { a: draft("原文", one) };
  await saveDrafts(old, ids, all);
  const baseline = new Map(data);
  await saveDrafts({ a: draft("大".repeat(512 * 1024 + 1), picture) }, ids, all);
  expect(useDraftStatus.getState().skipped.has("a")).toBe(true);
  expect(data).toEqual(baseline);
  expect([...disk.values()]).toEqual([one]);
});

const limit = 512 * 1024;
const tooLong = "大".repeat(limit + 1);

async function abortAppend(file: Attachment) {
  const initial = draft("原文", one);
  await saveDrafts({ a: initial }, ids, all);
  vi.mocked(stageCopies).mockResolvedValueOnce(new Set([file]));
  const current = draft(initial.text, one, file);
  await saveDrafts({ a: current }, ids, all);
  expect(loadDrafts(all).a.attachments).toHaveLength(2);
  expect([...disk.values()]).toEqual([one]);
  expect(useDraftStatus.getState().failed).toEqual(new Set([file]));
  vi.mocked(stageCopies).mockClear();
  return current;
}

test.each(["prepare", "text", "publish"])("an aborted append survives a second error at %s", async phase => {
  const a = await abortAppend(picture);
  const deny = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (phase === "text" ? key === textKey :
        key === "flow.draft-checkpoint.v1" && JSON.parse(value).interrupted === (phase === "prepare")) {
      throw new Error("denied");
    }
    data.set(key, value);
  });
  await saveDrafts({ a: { ...a, text: "改动" } }, ids, all);
  expect(draftsAtRisk()).toBe(true);
  expect(useDraftStatus.getState().failed.has(picture)).toBe(phase !== "publish");
  expect(disk.size).toBe(phase === "publish" ? 2 : 1);
  deny.mockRestore();
  if (phase === "text") await saveDrafts({ a: { ...a, text: "改动" } }, ids, all, true);
  await saveDrafts({ a }, ids, all);
  expect(stageCopies).toHaveBeenCalledTimes(1);
  expect(draftsAtRisk()).toBe(false);
  const initial = loadDrafts(all);
  expect((await restoreCopies(initial))(initial)).toEqual({ a });
});

test.each([false, true])("a late retry completion only certifies the original transaction (revoke = %s)", async revoke => {
  const a = await abortAppend(picture);
  let complete!: () => void;
  vi.mocked(stageCopies).mockImplementationOnce(files => new Promise(resolve => {
    for (const [key, file] of files) disk.set(key, file);
    complete = () => resolve(new Set());
  }));
  const pending = saveDrafts({ a }, ids, all, true);
  await vi.waitFor(() => expect(stageCopies).toHaveBeenCalledOnce());
  if (revoke) {
    await saveDrafts({ a }, ids, textOnly);
    expect(disk.size).toBe(0);
    vi.mocked(stageCopies).mockImplementationOnce(async files => {
      for (const [key, file] of files) if (file !== picture) disk.set(key, file);
      return new Set([picture]);
    });
    await saveDrafts({ a }, ids, all);
    complete();
    await pending;
    expect(useDraftStatus.getState().failed.has(picture)).toBe(true);
  }
  const next = { a: { ...a, text: "新的正文" } };
  const edited = saveDrafts(next, ids, all);
  if (!revoke) complete();
  await Promise.all([pending, edited]);
  expect(stageCopies).toHaveBeenCalledTimes(revoke ? 3 : 1);
  expect(draftsAtRisk()).toBe(false);
  const saved = loadDrafts(all);
  expect((await restoreCopies(saved))(saved)).toEqual(next);
});

test.each(["retry", "return", "replace", "delete", "off"])("an aborted text file remains tracked through overflow and %s", async action => {
  const a = await abortAppend(two);
  const over = { a, b: draft(tooLong, picture) };
  await saveDrafts(over, ids, all);
  expect(useDraftStatus.getState()).toMatchObject({ skipped: new Set(["b"]), failed: new Set([two]) });
  expect(stageCopies).not.toHaveBeenCalled();
  if (action === "off") {
    await saveDrafts(over, ids, textOnly);
    expect(useDraftStatus.getState().failed.size).toBe(0);
    expect(disk.size).toBe(0);
    return;
  }
  if (action === "retry") {
    await saveDrafts(over, ids, all, true);
    expect(useDraftStatus.getState().failed.size).toBe(0);
    expect(draftsAtRisk()).toBe(true);
    expect([...disk.values()]).toEqual([one, two]);
  } else if (action === "return") {
    vi.mocked(stageCopies).mockResolvedValueOnce(new Set([two]));
    await saveDrafts({ a }, ids, all);
    await saveDrafts(over, ids, all);
    expect(useDraftStatus.getState().failed.has(two)).toBe(true);
  } else {
    a.attachments = action === "replace" ? [one, { ...two, text: "同名新内容" }] : [one];
    await saveDrafts(over, ids, all);
    expect(useDraftStatus.getState().failed.size).toBe(0);
    expect(stageCopies).not.toHaveBeenCalled();
  }
  await saveDrafts({ a }, ids, all);
  expect(stageCopies).toHaveBeenCalledTimes(action === "return" ? 2 : action === "delete" ? 0 : 1);
  expect([...disk.values()]).toEqual(a.attachments);
  expect(draftsAtRisk()).toBe(false);
});

test("attachment opt-out strips an overflowing draft and an attachment-only owner, retaining the previous text", async () => {
  await saveDrafts({ a: draft("旧正文", one), b: draft("", picture) }, ids, all);
  const edits = { a: draft(tooLong, two), b: draft("", picture) };
  await saveDrafts(edits, ids, textOnly);
  expect(loadDrafts(textOnly)).toEqual({ a: draft("旧正文") });
  const { snapshot, interrupted } = readDraftSnapshot();
  expect(interrupted).toBe(false);
  expect(snapshot.owners).toEqual({ a: { kind: "session", worktreeId: "first" } });
  expect(snapshot.index).toBeNull();
  expect([...data.values()].join("")).not.toMatch(/notes.txt|a.png|digest/);
  expect(disk.size).toBe(0);
  expect(edits.a).toEqual(draft(tooLong, two));
  expect(useDraftStatus.getState().skipped.has("a")).toBe(true);
  expect(draftsAtRisk()).toBe(true);
  await saveDrafts(edits, ids, off);
  expect([...data.keys()]).toEqual(["flow.workbench.v1"]);
  expect(draftsAtRisk()).toBe(false);
});

test("a queued save cannot publish or put after opt-out while opening IndexedDB, even before unload", async () => {
  const old = { a: draft("原稿", one, picture), b: draft("乙".repeat(limit - 2)) };
  await saveDrafts(old, ids, all);
  const original = data.get(textKey);
  let resume!: () => void;
  vi.mocked(stageCopies).mockImplementationOnce((files, current) => new Promise(resolve => {
    resume = () => {
      if (current()) for (const [id, file] of files) disk.set(id, file);
      resolve(new Set());
    };
  }));
  const pending = saveDrafts({ ...old, a: draft("原稿", one, picture, two) }, ids, all);
  await vi.waitFor(() => expect(stageCopies).toHaveBeenCalledTimes(2));
  const queued = saveDrafts({ ...old, a: draft("新稿", two) }, ids, all);
  const edits = { a: draft("原稿x", one, picture, two), b: draft(old.b.text + "y") };
  const cleanup = saveDrafts(edits, ids, textOnly);
  // The preference and checkpoint must be durable before the first await.
  const { snapshot, interrupted } = readDraftSnapshot();
  expect(interrupted).toBe(false);
  expect(JSON.parse(snapshot.workbench!).state.prefs.rememberDraftAttachments).toBe(false);
  expect(snapshot.index).toBeNull();
  expect(snapshot.text === original).toBe(true);
  const committed = new Map(data);
  resume();
  await Promise.all([pending, queued, cleanup]);
  expect(data).toEqual(committed);
  expect(stageCopies).toHaveBeenCalledTimes(2);
  expect(disk.size).toBe(0);
  expect(useDraftStatus.getState().pending).toBe(false);
  expect(draftsAtRisk()).toBe(true);
});

test("a failed cleanup can be retried while oversized, and re-enabling waits for a complete new draft", async () => {
  await saveDrafts({ a: draft("原文", one) }, ids, all);
  const edits = { a: draft(tooLong, two) };
  vi.mocked(pruneCopies).mockRejectedValueOnce(new Error("read-only"));
  await saveDrafts(edits, ids, textOnly);
  expect(useDraftStatus.getState()).toMatchObject({ cleanupError: true, skipped: new Set(["a"]) });
  expect([...disk.values()]).toEqual([one]);
  expect(readDraftSnapshot().snapshot.index).toBeNull();
  await saveDrafts(edits, ids, textOnly, true);
  expect(useDraftStatus.getState()).toMatchObject({ cleanupError: false, skipped: new Set(["a"]) });
  expect(disk.size).toBe(0);
  await saveDrafts(edits, ids, all);
  expect(readWorkbench(defaults)?.prefs.rememberDraftAttachments).toBe(true);
  expect(loadDrafts(all)).toEqual({ a: draft("原文") });
  expect(disk.size).toBe(0);
  await saveDrafts({ a: draft("缩短", two) }, ids, all);
  expect([...disk.values()]).toEqual([two]);
  expect(draftsAtRisk()).toBe(false);
});

test("refuse overflow cleanup if the committed text no longer has verified ownership", async () => {
  await saveDrafts({ a: draft("原文", one) }, ids, all);
  const key = "flow.draft-checkpoint.v1";
  const marker = JSON.parse(data.get(key)!);
  marker.snapshot.owners.a.worktreeId = "second";
  data.set(key, JSON.stringify(marker));
  const corrupted = new Map(data);
  await saveDrafts({ a: draft(tooLong) }, ids, textOnly);
  expect(data).toEqual(corrupted);
  expect([...disk.values()]).toEqual([one]);
  expect(useDraftStatus.getState().preferencesError).toBe(true);
});

test("oversized cleanup filters only confirmed deletions and keeps every old file until publication", async () => {
  const prefs = { ...defaults, ...all, pinned: ["first", "gone"] };
  const first = openTab(openTab(emptyLayout(), { id: "a", kind: "session" }), { id: "room", kind: "room" });
  const withBot = openTab(first, { id: "draft:bot", kind: "draft", providerId: "mock", policy: "plan_readonly", botId: "old-bot" });
  const offline = openTab(emptyLayout(), { id: "b", kind: "session" });
  const gone = openTab(emptyLayout(), { id: "c", kind: "session" });
  const layouts = { first: withBot, offline, gone };
  const old = { a: draft("旧正文", one), b: draft("暂缺", two), c: draft("已移除", picture),
    room: draft("群聊"), "draft:bot": draft("Bot", { ...one, text: "不再使用" }) };
  await persist(old, retainedTabs(layouts), { prefs, layouts }, true);
  const before = readDraftSnapshot().snapshot;
  const originalFiles = new Map(disk);
  const targets = draftTargets({
    projects: [{ id: "p" }], worktrees: [{ id: "first", projectId: "p" }],
    agentSessions: [{ id: "a", worktreeId: "first", projectId: "p" }], teamRooms: [], roleBots: [],
    recentEvents: [
      { type: "project.removed", entityId: "old", payload: { projectId: "old", worktreeIds: ["gone"] } },
      { type: "bot.deleted", entityId: "old-bot", payload: { botId: "old-bot" } },
      { type: "team.room.deleted", entityId: "room", payload: { roomId: "room" } },
    ],
  } as unknown as Parameters<typeof draftTargets>[0]);
  const edits = { a: draft(tooLong, picture), b: old.b };
  const retry = () => persist(edits, ids, { prefs, layouts: { first, offline } }, true, targets);
  const fail = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key === indexKey) throw new Error("denied");
    data.set(key, value);
  });
  await retry();
  expect(useDraftStatus.getState().indexError).toBe(true);
  expect(readDraftSnapshot().snapshot).toEqual(before);
  expect(disk).toEqual(originalFiles);
  fail.mockRestore();
  await retry();
  const saved = readWorkbench(defaults)!;
  expect(saved.prefs.pinned).toEqual(["first"]);
  expect([...retainedTabs(saved.layouts)]).toEqual(["a", "b"]);
  expect((await restoreCopies(saved.prompts))(saved.prompts)).toEqual({ a: old.a, b: old.b });
  expect([...disk.values()]).toEqual([one, two]);
  expect(useDraftStatus.getState().skipped.has("a")).toBe(true);
});

test.each(["preferences", "index", "publication"])("an interrupted %s opt-out keeps the old version until retry", async fault => {
  const old = { a: draft("原文", one), b: draft("旧内容", picture) };
  await saveDrafts(old, ids, all);
  const before = readDraftSnapshot().snapshot;
  const set = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (fault === "preferences" && key === "flow.workbench.v1" ||
        fault === "publication" && key === "flow.draft-checkpoint.v1" && !JSON.parse(value).interrupted) {
      throw new Error("read-only");
    }
    data.set(key, value);
  });
  const remove = vi.spyOn(localStorage, "removeItem").mockImplementation(key => {
    if (fault === "index" && key === indexKey) throw new Error("read-only");
    data.delete(key);
  });
  // A prior recovery moved the original draft to a new id in memory.
  const current = { a: draft(tooLong), recovered: old.a, b: draft("新内容") };
  const tabs = new Set(Object.keys(current));
  await saveDrafts(current, tabs, textOnly);
  expect(readDraftSnapshot().snapshot).toEqual(before);
  expect([...disk.values()]).toEqual([one, picture]);
  expect(useDraftStatus.getState().skipped.has("a")).toBe(true);
  expect(useDraftStatus.getState()[fault === "index" ? "indexError" : "preferencesError"]).toBe(true);
  set.mockRestore();
  remove.mockRestore();
  await saveDrafts(current, tabs, textOnly, true);
  const restored = readWorkbench(defaults)!;
  expect(restored.prompts).toEqual({ a: draft("原文"), b: draft("旧内容") });
  expect(restored.layouts).toEqual(JSON.parse(before.workbench!).state.layouts);
  expect(restored.prefs.rememberDraftAttachments).toBe(false);
  expect(disk.size).toBe(0);
  expect(useDraftStatus.getState()).toMatchObject({ skipped: new Set(["a"]), preferencesError: false, indexError: false });
});

test("missing, malformed and oversized payloads retain their slots without exposing data to send", async () => {
  await saveDrafts({ a: draft("正文", one, picture, two, { name: "end", text: "末尾" }) }, ids, all);
  const [first, second, third] = [...disk.keys()];
  disk.delete(first);
  disk.set(second, { ...picture, image: { ...picture.image!, mime: "image/svg+xml" as "image/png" } });
  disk.set(third, { ...two, text: "文".repeat(100_000) });
  const initial = loadDrafts(all);
  const restored = (await restoreCopies(initial))(initial);
  expect(restored.a.attachments.map(file => [file.name, file.unavailable, file.text])).toEqual([
    ["notes.txt", "missing", ""], ["a.png", "missing", ""], ["notes.txt", "missing", ""], ["end", undefined, "末尾"],
  ]);
  expect(restored.a.text).toBe("正文");
});

test("reports each skipped draft and failed text write, then clears the warning after retry", async () => {
  await saveDrafts({ a: draft("太长"), b: draft("b".repeat(512 * 1024)) }, ids, textOnly);
  expect(useDraftStatus.getState().skipped).toEqual(new Set(["a"]));
  expect(draftsAtRisk()).toBe(true);
  const set = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key === textKey) throw new Error("full");
    data.set(key, value);
  });
  await saveDrafts({ a: draft("可重试") }, ids, all);
  expect(useDraftStatus.getState().textError).toBe(true);
  set.mockRestore();
  await saveDrafts({ a: draft("可重试") }, ids, all, true);
  expect(draftsAtRisk()).toBe(false);
  expect(loadDrafts(all)).toEqual({ a: draft("可重试") });
});

test("an unreadable index does not trigger an empty startup save that removes old copies", async () => {
  const layout = openTab(emptyLayout(), { id: "a", kind: "session" });
  data.set("flow.workbench.v1", JSON.stringify({ state: { prefs: all, layouts: { first: layout } } }));
  data.set(indexKey, "{");
  data.set(textKey, JSON.stringify({ a: "正文" }));
  expect(readWorkbench(defaults)).toBeUndefined();
  await saveDrafts({}, ids, all);
  await saveDrafts({}, ids, off, true);
  expect(useDraftStatus.getState().readError).toBe(true);
  expect(data.get(indexKey)).toBe("{");
  expect(data.get(textKey)).toBe(JSON.stringify({ a: "正文" }));
  expect(stageCopies).not.toHaveBeenCalled();
  expect(pruneCopies).not.toHaveBeenCalled();
  data.set(indexKey, "{}");
  expect(readWorkbench(defaults)?.prompts.a.text).toBe("正文");
});

test("refused index replacement and removal keep every previously referenced file until retry commits", async () => {
  await saveDrafts({ a: draft("旧正文", one, picture) }, ids, all);
  const index = data.get(indexKey);
  const write = localStorage.setItem;
  const refuse = () => { throw new DOMException("denied", "SecurityError"); };
  const set = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) =>
    key === indexKey ? refuse() : write(key, value));
  const remove = vi.spyOn(localStorage, "removeItem").mockImplementation(key => key === indexKey ? refuse() : data.delete(key));
  await saveDrafts({ a: draft("新正文", two) }, ids, all);
  await saveDrafts({}, ids, off);
  expect(useDraftStatus.getState().indexError).toBe(true);
  expect(data.get(indexKey)).toBe(index);
  expect([...disk.values()]).toEqual([one, picture]);
  expect(stageCopies).toHaveBeenCalledTimes(1);
  expect(pruneCopies).toHaveBeenCalledTimes(1);
  set.mockRestore();
  remove.mockRestore();
  await saveDrafts({}, ids, off, true);
  expect(draftsAtRisk()).toBe(false);
  expect(disk.size).toBe(0);
});

test("partial quota failure warns without losing current input; a retry can commit it", async () => {
  const prompts = { a: draft("保留", one, picture, two) };
  vi.mocked(stageCopies).mockImplementationOnce(async files => {
    for (const [id, file] of files) if (file !== picture) disk.set(id, file);
    return new Set([picture]);
  });
  await saveDrafts(prompts, ids, all);
  expect(useDraftStatus.getState().failed).toEqual(new Set([picture]));
  expect(prompts.a.attachments[1].image).toBeDefined();
  expect(loadDrafts(all).a.attachments.map(a => a.name)).toEqual([one.name, picture.name, two.name]);
  await saveDrafts(prompts, ids, all, true);
  expect(draftsAtRisk()).toBe(false);
  expect(disk.size).toBe(3);
});

test("a newer text edit resumes interrupted cleanup without deleting any referenced files", async () => {
  await saveDrafts({ a: draft("原文", one, picture) }, ids, all);
  let cancel!: () => void;
  vi.mocked(pruneCopies).mockImplementationOnce((_keep, owns) => new Promise((_resolve, reject) => {
    cancel = () => {
      expect(owns()).toBe(false);
      reject(new Error("superseded"));
    };
  }));
  const first = saveDrafts({ a: draft("原文", picture) }, ids, all);
  const second = saveDrafts({ a: draft("更新", picture) }, ids, all);
  cancel();
  await Promise.all([first, second]);
  expect([...disk.values()]).toEqual([picture]);
  expect(draftsAtRisk()).toBe(false);
  const initial = loadDrafts(all);
  expect((await restoreCopies(initial))(initial)).toEqual({ a: draft("更新", picture) });
});

test("disable waits out an in-flight write, clears only draft data and surfaces cleanup failures", async () => {
  const prompts = { a: draft("原文", one) };
  let finish!: (failed: Set<Attachment>) => void;
  vi.mocked(stageCopies).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const saving = saveDrafts(prompts, ids, all);
  await vi.waitFor(() => expect(stageCopies).toHaveBeenCalled());
  expect(draftsAtRisk()).toBe(true);
  const cleanup = saveDrafts(prompts, ids, textOnly);
  finish(new Set([one]));
  await Promise.all([saving, cleanup]);
  expect(draftsAtRisk()).toBe(false);
  expect(data.has(indexKey)).toBe(false);
  expect(loadDrafts(textOnly)).toEqual({ a: draft("原文") });
  await saveDrafts(prompts, ids, all);
  vi.mocked(pruneCopies).mockRejectedValueOnce(new Error("read-only"));
  await saveDrafts(prompts, ids, off);
  expect(useDraftStatus.getState().cleanupError).toBe(true);
  await saveDrafts(prompts, ids, off, true);
  expect(draftsAtRisk()).toBe(false);
  expect(disk.size).toBe(0);
  expect([...data.keys()]).toEqual(["flow.workbench.v1"]);
  expect([...data.values()].join("")).not.toContain("原文");
  expect(prompts.a.attachments).toEqual([one]);
});

test("paste ranges and pasteMissing participate in whole-version commits, ownership and overflow retention", async () => {
  const long = Array.from({ length: 14 }, (_, i) => "日志行 " + i).join("\n");
  const pasted: PromptDraft = { text: "前" + long + "后", pastes: [{ from: 1, to: 1 + long.length }], attachments: [one] };
  const missing: PromptDraft = { text: "", pasteMissing: true, attachments: [] };
  await saveDrafts({ a: pasted, b: missing }, ids, all);
  const { snapshot } = readDraftSnapshot();
  expect(snapshot.owners).toEqual({
    a: { kind: "session", worktreeId: "first" },
    b: { kind: "session", worktreeId: "first" },
  });
  const loaded = readWorkbench(defaults)!;
  expect((await restoreCopies(loaded.prompts))(loaded.prompts)).toEqual({ a: pasted, b: missing });
  // Overflow retains both previous paste ranges and verified ownership without promoting new attachments.
  await saveDrafts({ a: { text: tooLong, attachments: [picture] }, b: missing }, ids, all);
  expect(useDraftStatus.getState().skipped).toEqual(new Set(["a"]));
  const retained = readWorkbench(defaults)!;
  expect((await restoreCopies(retained.prompts))(retained.prompts)).toEqual({ a: pasted, b: missing });
  expect([...disk.values()]).toEqual([one]);
  // Attachment opt-out while oversized still preserves previous paste ranges and strips files.
  await saveDrafts({ a: { text: tooLong, attachments: [picture] }, b: missing }, ids, textOnly);
  expect(disk.size).toBe(0);
  expect(readWorkbench(defaults)?.prompts).toEqual({ a: { ...pasted, attachments: [] }, b: missing });
});

test("a failed save does not repeat on unchanged passive flushes, but retries after a user edit-and-undo", async () => {
  const prompts = { a: { text: "草稿正文", attachments: [] } };
  const first = [...ids].reduce((layout, id) => openTab(layout, { kind: "session", id }), emptyLayout());
  const workbench = { prefs: { ...defaults, ...textOnly }, layouts: { first } };
  let writes = 0;
  let block = true;
  const original = localStorage.setItem;
  localStorage.setItem = (key: string, value: string) => {
    if (key === "flow.prompt-text.v1") {
      writes++;
      if (block) throw new DOMException("Full", "QuotaExceededError");
    }
    original(key, value);
  };
  try {
    await persist(prompts, ids, workbench, false);
    expect(writes).toBe(1);
    expect(useDraftStatus.getState().textError).toBe(true);
    // Passive flushes (e.g. beforeunload/pagehide) with identical content must not hammer quota again.
    await persist(prompts, ids, workbench, false);
    expect(writes).toBe(1);
    // Once storage recovers and the user edits then undoes back to the same text, saving clears the error.
    block = false;
    markDraftChanged();
    await persist(prompts, ids, workbench, false);
    expect(writes).toBe(2);
    expect(useDraftStatus.getState().textError).toBe(false);
    expect(draftsAtRisk()).toBe(false);
  } finally {
    localStorage.setItem = original;
  }
});
