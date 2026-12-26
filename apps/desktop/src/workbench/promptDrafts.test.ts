import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { defaults, type Attachment, type PromptDraft } from "./desk";
import { readCopies, syncCopies } from "./draftCopies";
import { draftsAtRisk, loadDrafts, restoreCopies, saveDrafts, useDraftStatus } from "./promptDrafts";
import { emptyLayout, openTab } from "./tabs";
import { readWorkbench } from "./workbenchStorage";

vi.mock("./draftCopies", () => ({ readCopies: vi.fn(), syncCopies: vi.fn() }));
const all = { rememberDrafts: true, rememberDraftAttachments: true };
const textOnly = { ...all, rememberDraftAttachments: false };
const off = { ...all, rememberDrafts: false };
const ids = new Set(["a", "b"]);
const data = new Map<string, string>();
const textKey = "flow.prompt-text.v1";
const indexKey = "flow.prompt-attachments.v1";
let disk = new Map<string, Attachment>();
const draft = (text: string, ...attachments: Attachment[]): PromptDraft => ({ text, attachments });
const one = { name: "notes.txt", text: "第一段" };
const two = { name: "notes.txt", text: "第二段" };
const picture: Attachment = {
  name: "a.png", text: "", image: { name: "a.png", mime: "image/png", base64: "iVBORw0KGgoAAAANSUhEUg==" },
};

beforeEach(async () => {
  data.clear();
  useDraftStatus.setState(useDraftStatus.getInitialState());
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
  vi.stubGlobal("createImageBitmap", async () => ({ close() {} }));
  vi.mocked(syncCopies).mockImplementation(async files => {
    disk = new Map([...files].filter(([, file]) => !file.unavailable));
    return new Set();
  });
  vi.mocked(readCopies).mockImplementation(async () => disk);
  await saveDrafts({}, ids, off, true);
  vi.clearAllMocks();
});

afterEach(() => { vi.unstubAllGlobals(); });

test("legacy text survives; the default persists no file names, data or discarded tabs", async () => {
  data.set(textKey, JSON.stringify({ a: "旧草稿", b: 3 }));
  expect(loadDrafts(textOnly)).toEqual({ a: draft("旧草稿") });
  await saveDrafts({ a: draft("修改", one, picture), gone: draft("已删除", two) }, ids, textOnly);
  expect([...data]).toEqual([[textKey, JSON.stringify({ a: "修改" })]]);
  expect(syncCopies).not.toHaveBeenCalled();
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
  expect(syncCopies).toHaveBeenCalledTimes(1);
});

test("late reads never overwrite edits, removals, replacements or moves", async () => {
  await saveDrafts({ a: draft("", one, two), b: draft("", picture) }, ids, all);
  const initial = loadDrafts(all);
  const merge = await restoreCopies(initial);
  expect(merge({ newId: draft("新输入", initial.a.attachments[1], one) }))
    .toEqual({ newId: draft("新输入", two, one) });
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
  const set = vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new Error("full"); });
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
  expect(syncCopies).not.toHaveBeenCalled();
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
  const remove = vi.spyOn(localStorage, "removeItem").mockImplementation(refuse);
  await saveDrafts({ a: draft("新正文", two) }, ids, all);
  await saveDrafts({}, ids, off);
  expect(useDraftStatus.getState().indexError).toBe(true);
  expect(data.get(indexKey)).toBe(index);
  expect([...disk.values()]).toEqual([one, picture]);
  expect(syncCopies).toHaveBeenCalledTimes(1);
  set.mockRestore();
  remove.mockRestore();
  await saveDrafts({}, ids, off, true);
  expect(draftsAtRisk()).toBe(false);
  expect(disk.size).toBe(0);
});

test("partial quota failure warns without losing current input; a retry can commit it", async () => {
  const prompts = { a: draft("保留", one, picture, two) };
  vi.mocked(syncCopies).mockResolvedValueOnce(new Set([picture]));
  await saveDrafts(prompts, ids, all);
  expect(useDraftStatus.getState().failed).toEqual(new Set([picture]));
  expect(prompts.a.attachments[1].image).toBeDefined();
  expect(loadDrafts(all).a.attachments.map(a => a.name)).toEqual([one.name, picture.name, two.name]);
  await saveDrafts(prompts, ids, all, true);
  expect(draftsAtRisk()).toBe(false);
  expect(disk.size).toBe(3);
});

test("disable waits out an in-flight write, clears only draft data and surfaces cleanup failures", async () => {
  const prompts = { a: draft("原文", one) };
  let finish!: (failed: Set<Attachment>) => void;
  vi.mocked(syncCopies).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const saving = saveDrafts(prompts, ids, all);
  await Promise.resolve();
  expect(draftsAtRisk()).toBe(true);
  const cleanup = saveDrafts(prompts, ids, textOnly);
  finish(new Set([one]));
  await Promise.all([saving, cleanup]);
  expect(draftsAtRisk()).toBe(false);
  expect(data.has(indexKey)).toBe(false);
  expect(loadDrafts(textOnly)).toEqual({ a: draft("原文") });
  await saveDrafts(prompts, ids, all);
  vi.mocked(syncCopies).mockRejectedValueOnce(new Error("read-only"));
  await saveDrafts(prompts, ids, off);
  expect(useDraftStatus.getState().cleanupError).toBe(true);
  await saveDrafts(prompts, ids, off, true);
  expect(draftsAtRisk()).toBe(false);
  expect(disk.size).toBe(0);
  expect(data.size).toBe(0);
  expect(prompts.a.attachments).toEqual([one]);
});
