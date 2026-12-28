import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reviewBody, reviewLocation, type FlowCommand, type ReviewNote, type ReviewOperation, type ReviewSource } from "@flow/shared";
import { MockAgentAdapter } from "../adapters/cliAdapters.js";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { renameReviewNotes } from "./reviewNotes.js";

const before: ReviewSource = {
  path: "src/工作 记录.ts", side: "before", from: 2, to: 3, excerpt: "  const i = 1;\n  return values[i];  ",
};
const after: ReviewSource = { ...before, side: "after", excerpt: "  return values[0];\n" };
const result = { outputText: "检查完毕", exitCode: 0, durationMs: 1 };
let root: string, runtime: FlowServerHandle, worktreeId: string, sessionId: string;
const start = () => createFlowServer({ port: 0, dataDir: join(root, "data") });
async function restart() {
  await runtime.close();
  runtime = await start();
}
async function project(name: string) {
  const repoPath = join(root, name);
  mkdirSync(repoPath);
  return (await runtime.executeCommand({ type: "project.import", repoPath })).mainWorktree;
}
const notes = async (operation: ReviewOperation = { action: "list" }, owner = worktreeId) =>
  (await runtime.executeCommand({ type: "review.notes", worktreeId: owner, operation })).notes;
const add = (source = before, text = "确认原来的顺序", id = randomUUID()) =>
  ({ action: "add", source, text, id } as const);
const queue = (operation: Extract<FlowCommand, { type: "session.queue" }>["operation"]) =>
  runtime.executeCommand({ type: "session.queue", sessionId, operation });
const state = () => runtime.store.getSnapshot().agentSessions.find(s => s.id === sessionId)!;
const send = (items: ReviewNote[], prompt = content(items)) =>
  runtime.executeCommand({ type: "session.send", sessionId, prompt, reviewRefs: refs(items) });
const refs = (items: ReviewNote[]) => items.map(({ id, wtId, revision }) => ({ id, wtId, revision }));
const content = (items: ReviewNote[]) => ["保留输入", ...items.map((n, i) => (i + 1) + ". " + reviewBody(n)),
  ...items.map(n => "附件 " + reviewLocation(n) + "\n" + n.excerpt)].join("\n\n");

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "flow-review-"));
  runtime = await start();
  worktreeId = (await project("one")).id;
  sessionId = (await runtime.executeCommand({ type: "session.create", worktreeId, providerId: "mock" })).session.id;
});
afterEach(async () => {
  await runtime.close();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe("worktree review notes", () => {
  it("upgrades an existing database and preserves exact excerpts, sides, ranges and identities across restarts", async () => {
    runtime.store.db.exec("DROP TABLE review_notes");
    await restart();
    expect(state().worktreeId).toBe(worktreeId);
    expect(await notes()).toEqual([]);
    const first = add();
    await notes(first);
    await notes(first);
    await notes(add(after, "补充边界测试"));
    const saved = await notes(add({ path: before.path, excerpt: "", from: 5, to: 5 }, "编辑器空行"));
    expect(saved).toHaveLength(3);
    expect(saved[0]).toMatchObject({ ...before, wtId: worktreeId, revision: 1, id: first.id, text: first.text });
    expect(saved[1]).toMatchObject(after);
    expect(saved[2].side).toBeUndefined();
    expect(JSON.stringify(runtime.store.getSnapshot())).not.toContain(first.text);
    expect(JSON.stringify(runtime.store.getSnapshot())).not.toContain(before.excerpt.split("\n")[0]);
    const other = await project("two");
    const [second] = await notes(add(before, "同名文件"), other.id);
    await restart();
    expect(await notes()).toEqual(saved);
    expect(await notes(undefined, other.id)).toEqual([second]);
    await expect(notes({ action: "remove", id: second.id, revision: 1 })).rejects.toThrow(/更新或移除/);
    await expect(send([second])).rejects.toThrow(/工作区/);
    await expect(queue({ action: "add", prompt: content([second]), reviewRefs: refs([second]) })).rejects.toThrow(/工作区/);
    expect(runtime.sessions.listMessages(sessionId)).toEqual([]);
    expect(state().queue).toBeUndefined();
    await runtime.executeCommand({ type: "project.remove", projectId: other.projectId });
    await expect(notes(undefined, other.id)).rejects.toThrow(/工作区/);
    expect(runtime.store.db.prepare("SELECT count(*) AS n FROM review_notes").get()?.n).toBe(3);
  });

  it("rejects invalid locations, out-of-date mutations and a failed write without changing saved notes", async () => {
    for (const source of [{ path: "../x" }, { path: "C:\\x" }, { path: ".git/config" }, { from: 0 }, { to: 1 },
      { side: "left" }, { excerpt: "a".repeat(4001) }]) {
      await expect(notes(add({ ...before, ...source } as ReviewSource))).rejects.toThrow(/位置或原文/);
    }
    await expect(notes(add(before, "  "))).rejects.toThrow(/填写/);
    const [note] = await notes(add());
    const edit = { action: "edit", id: note.id, revision: 1, text: "只改意见" } as const;
    runtime.store.db.exec("PRAGMA query_only = ON");
    await expect(notes(edit)).rejects.toThrow(/未能保存评审意见/);
    expect(await notes()).toEqual([note]);
    runtime.store.db.exec("PRAGMA query_only = OFF");
    const [changed] = await notes(edit);
    expect(changed).toEqual({ ...note, text: edit.text, revision: 2 });
    await expect(notes({ ...edit, text: "迟到的旧版本" })).rejects.toThrow(/已更新/);
    await expect(notes({ action: "remove", id: note.id, revision: 1 })).rejects.toThrow(/已更新/);
    await restart();
    expect(await notes()).toEqual([changed]);
    expect(await notes({ action: "remove", id: changed.id, revision: 2 })).toEqual([]);
    await restart();
    expect(await notes()).toEqual([]);
  });
});

describe("delivery receipts", () => {
  it("waits for the exact reply and keeps newer edits, partial drafts and unrelated notes", async () => {
    let resolve!: () => void;
    const gate = new Promise<void>(done => { resolve = done; });
    const spy = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementation(async () => { await gate; return result; });
    await notes(add());
    await notes(add(after, "完整投递"));
    const batch = await notes(add({ ...after, from: 7, to: 8 }, "缺少代码"));
    const prompt = content(batch).replace("附件 " + reviewLocation(batch[2]), "已删附件");
    const { assistantMessage } = await send(batch, prompt);
    expect(assistantMessage.status).toBe("streaming");
    const pending = await notes();
    expect(pending.map(n => n.delivery?.status)).toEqual(["sending", "sending", undefined]);
    await notes({ action: "edit", id: batch[0].id, revision: 1, text: "发送时编辑" });
    await notes(add(after, "刚添加"));
    resolve();
    await vi.waitFor(() => expect(state().status).toBe("idle"));
    expect((await notes()).map(n => n.text)).toEqual(["发送时编辑", "缺少代码", "刚添加"]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(runtime.sessions.listMessages(sessionId)[0].content).toBe(prompt);
    await restart();
    expect((await notes())[0]).toMatchObject({ ...before, revision: 2, text: "发送时编辑" });
  });

  it("never guesses a delivery by content alone or from a changed draft or stale revision", async () => {
    vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockResolvedValue(result);
    const saved = await notes(add());
    await runtime.executeCommand({ type: "session.send", sessionId, prompt: content(saved) });
    await vi.waitFor(() => expect(state().status).toBe("idle"));
    await send(saved, content(saved).replace(saved[0].text, saved[0].text + "已改写"));
    await vi.waitFor(() => expect(state().status).toBe("idle"));
    expect(await notes()).toEqual(saved);
    const changed = await notes({ action: "edit", id: saved[0].id, revision: 1, text: "已更新" });
    await send(saved, content(changed));
    await vi.waitFor(() => expect(state().status).toBe("idle"));
    expect(await notes()).toEqual(changed);
  });

  it("keeps the successful receipt and prevents resending when cleanup cannot be committed", async () => {
    const saved = await notes(add());
    const spy = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockResolvedValue(result);
    runtime.store.db.exec(`CREATE TEMP TRIGGER fail_cleanup BEFORE DELETE ON review_notes
      BEGIN SELECT RAISE(ABORT, 'cleanup unavailable'); END`);
    await send(saved);
    await vi.waitFor(() => expect(state().status).toBe("idle"));
    expect(runtime.sessions.listMessages(sessionId).at(-1)?.status).toBe("completed");
    await restart();
    expect((await notes())[0].delivery).toEqual({ sessionId, status: "delivered" });
    await expect(send(saved)).rejects.toThrow(/已经发送/);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await notes({ action: "remove", id: saved[0].id, revision: 1 })).toEqual([]);
  });

  it("restores on failure and abort, retries successfully, and never replays on startup", async () => {
    const saved = await notes(add());
    const spy = vi.spyOn(MockAgentAdapter.prototype, "runTurn")
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce((_req, _emit, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("stop")));
      })).mockResolvedValue(result);
    await send(saved);
    await vi.waitFor(() => expect(state().status).toBe("error"));
    expect((await notes())[0]).toMatchObject({ ...before, delivery: { status: "failed", sessionId } });
    await restart();
    expect(spy).toHaveBeenCalledTimes(1);
    await send(saved);
    await runtime.executeCommand({ type: "session.abort", sessionId });
    await vi.waitFor(() => expect(state().status).toBe("idle"));
    expect((await notes())[0].delivery?.status).toBe("aborted");
    await send(saved);
    await vi.waitFor(() => expect(state().status).toBe("idle"));
    expect(await notes()).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("keeps the original opinion when shutdown interrupts a running turn", async () => {
    const saved = await notes(add());
    const spy = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementation((_req, _emit, signal) =>
      new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("shutdown")))));
    await send(saved);
    expect((await notes())[0].delivery?.status).toBe("sending");
    await restart();
    expect(await notes()).toEqual([{ ...saved[0], delivery: { status: "aborted", sessionId } }]);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("keeps paused queue ownership on restart, releases canceled and edited items, and acknowledges only the remaining notes", async () => {
    const spy = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockResolvedValue(result);
    await notes(add());
    const saved = await notes(add(after, "待发"));
    const op = { action: "add", prompt: content(saved), reviewRefs: refs(saved) } as const;
    await queue(op);
    await expect(queue(op)).rejects.toThrow(/已在队列/);
    expect(state().queue?.items).toHaveLength(1);
    await queue({ action: "remove", id: state().queue!.items[0].id });
    expect(await notes()).toEqual(saved);
    await queue(op);
    await restart();
    expect(state().queue?.paused).toBe(true);
    expect((await notes()).map(n => n.delivery?.status)).toEqual(["queued", "queued"]);
    expect(spy).not.toHaveBeenCalled();
    const id = state().queue!.items[0].id;
    await queue({ action: "save", id, original: op.prompt, prompt: op.prompt.replace(saved[1].text, "用户改写") });
    expect((await notes()).map(n => n.delivery?.status)).toEqual(["queued", undefined]);
    await queue({ action: "resume" });
    await vi.waitFor(() => expect(state().status).toBe("idle"));
    expect(await notes()).toEqual([saved[1]]);
    expect(spy).toHaveBeenCalledTimes(1);
    await queue({ action: "add", prompt: content(saved), reviewRefs: refs([saved[1]]) });
    await runtime.executeCommand({ type: "session.delete", sessionId });
    expect(await notes()).toEqual([saved[1]]);
  });

  it("recovers a failed queued turn and leaves a newer opinion intact when the old queue item succeeds", async () => {
    const spy = vi.spyOn(MockAgentAdapter.prototype, "runTurn")
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValue(result);
    const saved = await notes(add());
    const op = { action: "add", prompt: content(saved), reviewRefs: refs(saved) } as const;
    await queue(op);
    await queue({ action: "resume" });
    await vi.waitFor(() => expect(state().status).toBe("error"));
    expect(state().queue).toBeUndefined();
    await restart();
    expect((await notes())[0]).toMatchObject({ ...before, delivery: { status: "failed", sessionId } });
    await queue(op);
    const changed = await notes({ action: "edit", id: saved[0].id, revision: 1, text: "新的意见" });
    await queue({ action: "resume" });
    await vi.waitFor(() => expect(state().status).toBe("idle"));
    expect(await notes()).toEqual(changed);
    expect(spy.mock.calls.map(([req]) => req.prompt)).toEqual([op.prompt, op.prompt]);
  });

  it("remaps persisted review_notes paths on file and directory renames across restarts without breaking workspace isolation or active deliveries", async () => {
    const wt = runtime.store.getWorktree(worktreeId)!;
    const other = await project("two");
    mkdirSync(join(wt.path, "src/nested"), { recursive: true });
    mkdirSync(join(wt.path, "src-old"), { recursive: true });
    writeFileSync(join(wt.path, "src/first.md"), "first\n");
    writeFileSync(join(wt.path, "src/nested/second.ts"), "second\n");
    writeFileSync(join(wt.path, "src/queued.ts"), "queued\n");
    writeFileSync(join(wt.path, "src-old/keep.ts"), "keep\n");
    writeFileSync(join(wt.path, "unrelated.ts"), "unrelated\n");

    const fileNote = { ...before, path: "src/first.md" };
    const nestedNote = { ...after, path: "src/nested/second.ts" };
    const siblingNote = { ...before, path: "src-old/keep.ts" };
    const queuedNote = { ...before, path: "src/queued.ts" };
    await notes(add(fileNote, "单文件意见"));
    await notes(add(nestedNote, "目录内意见"));
    await notes(add(siblingNote, "兄弟目录意见"));
    const all = await notes(add(queuedNote, "已入队意见"));
    const queuedItem = all.find(n => n.path === "src/queued.ts")!;
    await notes(add(fileNote, "其他工作区意见"), other.id);

    // Queue one note before renaming its parent directory.
    const queuedPrompt = content([queuedItem]);
    await queue({ action: "add", prompt: queuedPrompt, reviewRefs: refs([queuedItem]) });

    const reviewEventCount = () =>
      runtime.store.getSnapshot().recentEvents.filter(e => e.type === "review.changed" && e.entityId === worktreeId).length;
    const eventsBeforeUnrelated = reviewEventCount();
    await runtime.executeCommand({
      type: "files.rename", worktreeId, path: "unrelated.ts", name: "still-unrelated.ts", directory: false,
    });
    expect(reviewEventCount()).toBe(eventsBeforeUnrelated);

    // Single-file rename updates exact path and emits review.changed.
    await runtime.executeCommand({
      type: "files.rename", worktreeId, path: "src/first.md", name: "第一份.md", directory: false,
    });
    expect(reviewEventCount()).toBe(eventsBeforeUnrelated + 1);
    expect((await notes()).map(n => [n.text, n.path])).toEqual([
      ["单文件意见", "src/第一份.md"],
      ["目录内意见", "src/nested/second.ts"],
      ["兄弟目录意见", "src-old/keep.ts"],
      ["已入队意见", "src/queued.ts"],
    ]);

    // Directory rename updates only src/ descendants for draftable notes, keeping src-old/ and queued notes intact.
    await runtime.executeCommand({
      type: "files.rename", worktreeId, path: "src", name: "笔记", directory: true,
    });
    expect(reviewEventCount()).toBe(eventsBeforeUnrelated + 2);
    expect((await notes()).map(n => [n.text, n.path])).toEqual([
      ["单文件意见", "笔记/第一份.md"],
      ["目录内意见", "笔记/nested/second.ts"],
      ["兄弟目录意见", "src-old/keep.ts"],
      ["已入队意见", "src/queued.ts"],
    ]);
    // Other worktree is isolated.
    expect((await notes(undefined, other.id)).map(n => n.path)).toEqual(["src/first.md"]);

    // Survives server restart and still acknowledges the queued note on dequeue & prevents duplicate send.
    await restart();
    const afterRestart = await notes();
    expect(afterRestart.map(n => [n.text, n.path, n.delivery?.status])).toEqual([
      ["单文件意见", "笔记/第一份.md", undefined],
      ["目录内意见", "笔记/nested/second.ts", undefined],
      ["兄弟目录意见", "src-old/keep.ts", undefined],
      ["已入队意见", "src/queued.ts", "queued"],
    ]);
    expect((await notes(undefined, other.id)).map(n => n.path)).toEqual(["src/first.md"]);

    const queuedAfterRestart = afterRestart.find(n => n.text === "已入队意见")!;
    await expect(send([queuedAfterRestart], queuedPrompt)).rejects.toThrow(/已在队列/);

    // Editing the paused queue item preserves the link, and resuming delivers & deletes the queued note.
    const spy = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockResolvedValue(result);
    const qid = state().queue!.items[0].id;
    await queue({ action: "save", id: qid, original: queuedPrompt, prompt: queuedPrompt + "\n\n补充说明" });
    expect((await notes()).find(n => n.text === "已入队意见")?.delivery?.status).toBe("queued");
    await queue({ action: "resume" });
    await vi.waitFor(() => expect(state().status).toBe("idle"));
    expect(spy).toHaveBeenCalledTimes(1);
    expect((await notes()).map(n => [n.text, n.path])).toEqual([
      ["单文件意见", "笔记/第一份.md"],
      ["目录内意见", "笔记/nested/second.ts"],
      ["兄弟目录意见", "src-old/keep.ts"],
    ]);

    // Failed/aborted notes remain draftable and follow subsequent renames.
    const draftNote = (await notes())[0];
    vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockRejectedValueOnce(new Error("offline"));
    await send([draftNote]);
    await vi.waitFor(() => expect(state().status).toBe("error"));
    expect((await notes())[0].delivery?.status).toBe("failed");
    await runtime.executeCommand({
      type: "files.rename", worktreeId, path: "笔记/第一份.md", name: "第二份.md", directory: false,
    });
    expect((await notes())[0]).toMatchObject({ path: "笔记/第二份.md", delivery: { status: "failed" } });
  });

  it("applies case-insensitive matching on Windows paths and preserves sending/delivered receipts", async () => {
    await notes(add({ ...before, path: "SRC/CaseFile.ts" }, "大小写路径"));
    expect(renameReviewNotes(runtime.store, worktreeId, "C:\\demo", {
      from: "src", path: "Renamed", directory: true,
    })).toBe(1);
    expect((await notes())[0].path).toBe("Renamed/CaseFile.ts");

    expect(renameReviewNotes(runtime.store, worktreeId, "C:\\demo", {
      from: "renamed/casefile.ts", path: "Renamed/final.ts", directory: false,
    })).toBe(1);
    expect((await notes())[0].path).toBe("Renamed/final.ts");

    // A delivered note retained after cleanup failure keeps its path so duplicate sends stay blocked.
    const saved = await notes();
    const spy = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockResolvedValue(result);
    runtime.store.db.exec(`CREATE TEMP TRIGGER fail_cleanup_rename BEFORE DELETE ON review_notes
      BEGIN SELECT RAISE(ABORT, 'cleanup unavailable'); END`);
    await send(saved);
    await vi.waitFor(() => expect(state().status).toBe("idle"));
    expect(renameReviewNotes(runtime.store, worktreeId, "C:\\demo", {
      from: "Renamed/final.ts", path: "Renamed/moved.ts", directory: false,
    })).toBe(0);
    expect((await notes())[0]).toMatchObject({ path: "Renamed/final.ts", delivery: { status: "delivered" } });
    await expect(send(saved)).rejects.toThrow(/已经发送/);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
