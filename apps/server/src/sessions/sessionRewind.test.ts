import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { MockAgentAdapter } from "../adapters/cliAdapters.js";

let runtime: FlowServerHandle;
let root: string;
afterEach(async () => {
  vi.restoreAllMocks();
  await runtime?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 6 });
});

async function setup(repo = false) {
  root = mkdtempSync(join(tmpdir(), "flow-rewind-"));
  const cwd = join(root, "project"), dataDir = join(root, "data");
  mkdirSync(cwd);
  const file = (path: string) => join(cwd, path);
  const write = (path: string, data: string | Buffer) => writeFileSync(file(path), data);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" });
  if (repo) {
    git("init", "-q");
    write(".gitignore", "ignored\n");
    write("staged", "staged");
    git("add", ".gitignore", "staged");
  }
  runtime = await createFlowServer({ port: 0, dataDir });
  const { executeCommand: cmd, store } = runtime;
  const { mainWorktree } = await cmd({ type: "project.import", repoPath: cwd });
  const { session } = await cmd({ type: "session.create", providerId: "mock", worktreeId: mainWorktree.id,
    surface: "chat", policy: "worktree_write" });
  const sessionId = session.id;
  const send = async (prompt: string) => {
    const result = await runtime.executeCommand({ type: "session.send", sessionId, prompt });
    await runtime.sessions.waitForTurnIdle(sessionId);
    expect(runtime.store.getAgentSession(sessionId)?.status).toBe("idle");
    return result.userMessage;
  };
  const preview = (messageId: string) => cmd({ type: "session.rewind.preview", messageId, sessionId });
  const rewind = (messageId: string, revision: string, restoreFiles = false) => ({
    type: "session.rewind" as const, messageId, revision, sessionId, requestId: randomUUID(), restoreFiles,
  });
  return { cmd, store, file, git, write, sessionId, send, preview, rewind, dataDir };
}

it("truncates at the user input, rebinds the provider to just the prefix and replays receipts across restarts", async () => {
  const { store, cmd, sessionId, file, send, preview, rewind, dataDir } = await setup();
  await send("重复");
  const target = await send("重复");
  await send("[MOCK_EDIT:keep.txt] 后续");
  const before = store.getAgentSession(sessionId)!;
  await cmd({ type: "session.queue", sessionId, operation: { action: "add", prompt: "稍后再发" } });
  const state = await preview(target.id);
  expect(state).toMatchObject({ context: "native", conflict: expect.stringContaining("Git") });
  const request = rewind(target.id, state.revision);
  const [first, repeat] = await Promise.all([cmd(request), cmd(request)]);
  expect(repeat).toEqual(first);
  expect(first.session.id).toBe(sessionId);
  expect(first.session.providerSessionId).not.toEqual(before.providerSessionId);
  expect(first.session.lastTurnCompletedAt).toBeUndefined();
  expect(first.session.contextUsage).toBeUndefined();
  expect(store.listSessionMessages(sessionId)).toHaveLength(2);
  expect(store.getSnapshot().agentSessions[0].queue?.paused).toBe(true);
  expect(existsSync(file("keep.txt"))).toBe(true);
  expect(readFileSync(before.transcriptPath!, "utf8")).toContain("后续");
  expect(readFileSync(first.session.transcriptPath!, "utf8")).not.toContain("后续");
  expect(runtime.sessions.syncTranscriptFromDisk(sessionId).importedCount).toBe(0);
  await runtime.close();
  runtime = await createFlowServer({ port: 0, dataDir });
  await send("从这里继续");
  expect(runtime.store.listSessionMessages(sessionId).at(-1)?.thinking).toContain("已加载 2 条历史消息");
  expect((await runtime.executeCommand(request)).session.providerSessionId).toEqual(first.session.providerSessionId);
  expect(runtime.store.listSessionMessages(sessionId)).toHaveLength(4);
  await expect(runtime.executeCommand({ ...request, restoreFiles: true })).rejects.toThrow("不匹配");
});

it("rejects a stale preview, wrong boundary, running turn and a database error without losing history", async () => {
  const { store, cmd, sessionId, send, preview, rewind } = await setup();
  const { assistantMessage, userMessage } = await cmd({ type: "session.send", sessionId, prompt: "保留" });
  await expect(preview(userMessage.id)).rejects.toThrow("停止");
  await runtime.sessions.waitForTurnIdle(sessionId);
  await expect(preview(assistantMessage.id)).rejects.toThrow("原始问题");
  const state = await preview(userMessage.id);
  await send("中间又发了一轮");
  await expect(cmd(rewind(userMessage.id, state.revision))).rejects.toThrow("已变化");
  const rows = store.listSessionMessages(sessionId);
  const original = store.getAgentSession(sessionId);
  const request = rewind(rows[2].id, (await preview(rows[2].id)).revision);
  store.db.exec("CREATE TEMP TRIGGER fail_rewind BEFORE DELETE ON session_messages BEGIN SELECT RAISE(ABORT,'fail'); END");
  await expect(cmd(request)).rejects.toThrow("fail");
  expect(store.listSessionMessages(sessionId)).toEqual(rows);
  expect(store.getAgentSession(sessionId)).toEqual(original);
  store.db.exec("DROP TRIGGER fail_rewind");
  await cmd(request);
  expect(store.listSessionMessages(sessionId)).toEqual(rows.slice(0, 2));
});

it("restores raw staged, unstaged and untracked bytes for multiple turns without touching the index or unrelated edits", async () => {
  const { cmd, store, git, file, write, sessionId, send, preview, rewind } = await setup(true);
  const staged = git("ls-files", "--stage"), refs = git("for-each-ref");
  write("staged", "my unstaged changes\r\n");
  const original = Buffer.from([0, 255, 34, 80]);
  write("原 文件", original);
  write("ignored", "secret");
  const edit = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementation(async req => {
    write("staged", req.prompt);
    if (req.prompt === "one") {
      unlinkSync(file("原 文件"));
      write("new", "new");
      write("ignored", "changed");
    } else write("new", "modified");
    return { outputText: "done", providerSessionId: req.providerSessionId, exitCode: 0, durationMs: 2 };
  });
  const first = await send("one");
  write("unrelated", "outside the turn");
  await send("two");
  edit.mockRestore();
  const state = await preview(first.id);
  expect(state.conflict).toBeUndefined();
  expect(state.files.sort()).toEqual(["staged", "原 文件", "new"].sort());
  const request = rewind(first.id, state.revision, true);
  const result = await cmd(request);
  expect(result.restoredFiles).toBe(3);
  expect(result.session.providerSessionId).toBeUndefined();
  expect(result.session.transcriptPath).toBeUndefined();
  expect(store.listSessionMessages(sessionId)).toEqual([]);
  expect(runtime.sessions.syncTranscriptFromDisk(sessionId).importedCount).toBe(0);
  expect(readFileSync(file("staged"), "utf8")).toBe("my unstaged changes\r\n");
  expect(readFileSync(file("原 文件"))).toEqual(original);
  expect(existsSync(file("new"))).toBe(false);
  expect(readFileSync(file("ignored"), "utf8")).toBe("changed");
  expect(readFileSync(file("unrelated"), "utf8")).toBe("outside the turn");
  expect(git("ls-files", "--stage")).toBe(staged);
  expect(git("for-each-ref")).toBe(refs);
  expect(store.db.prepare("SELECT * FROM session_checkpoints").all()).toEqual([]);
  write("new", "later user edit");
  await cmd(request);
  expect(readFileSync(file("new"), "utf8")).toBe("later user edit");
});

it("blocks conflicting edits even after confirmation, yet still permits a chat-only rewind", async () => {
  const { cmd, store, file, write, sessionId, send, preview, rewind } = await setup(true);
  const first = await send("[MOCK_EDIT:new.txt]");
  const state = await preview(first.id);
  expect(state.files).toEqual(["new.txt"]);
  write("new.txt", "manual");
  await expect(cmd(rewind(first.id, state.revision, true))).rejects.toThrow("冲突");
  expect((await preview(first.id)).conflict).toContain("new.txt");
  expect(store.listSessionMessages(sessionId)).toHaveLength(2);
  await cmd(rewind(first.id, state.revision));
  expect(readFileSync(file("new.txt"), "utf8")).toBe("manual");
  expect(store.listSessionMessages(sessionId)).toHaveLength(0);
});

it("detects staging changes and never interprets a missing checkpoint as an empty workspace", async () => {
  const { cmd, store, git, send, preview, rewind, file } = await setup(true);
  const target = await send("[MOCK_EDIT:staged-later]");
  git("add", "staged-later");
  const state = await preview(target.id);
  expect(state.conflict).toContain("暂存区");
  await expect(cmd(rewind(target.id, state.revision, true))).rejects.toThrow("暂存区");
  store.db.exec("DELETE FROM session_checkpoints");
  expect((await preview(target.id)).conflict).toContain("缺少");
  expect(existsSync(file("staged-later"))).toBe(true);
});

it("compensates earlier file writes and rolls back SQLite when a late editor wins the race", async () => {
  const { cmd, store, send, preview, rewind, write, file, sessionId } = await setup(true);
  vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementation(async req => {
    write("one.txt", "added");
    write("two.txt", "added");
    return { outputText: "done", providerSessionId: req.providerSessionId, exitCode: 0, durationMs: 1 };
  });
  const first = await send("添加两个文件");
  const state = await preview(first.id);
  expect(state.files).toEqual(["one.txt", "two.txt"]);
  store.db.function("edit_during_rewind", () => {
    write("two.txt", "manual");
    return 1;
  });
  store.db.exec(`CREATE TEMP TRIGGER concurrent_edit AFTER UPDATE OF state ON session_rewinds
    WHEN NEW.state = 'completed' BEGIN SELECT edit_during_rewind(); END`);
  await expect(cmd(rewind(first.id, state.revision, true))).rejects.toThrow("冲突");
  expect(readFileSync(file("one.txt"), "utf8")).toBe("added");
  expect(readFileSync(file("two.txt"), "utf8")).toBe("manual");
  expect(store.listSessionMessages(sessionId)).toHaveLength(2);
  expect(store.db.prepare("SELECT state FROM session_rewinds").get()?.state).toBe("prepared");
});
