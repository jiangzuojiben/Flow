import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ForkReviewRequired, HistoryForkRequired, isForkReply, supportsSessionFork, type AgentPermission, type ChatImage, type SessionMessageRecord } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { throughReply } from "./sessionFork.js";
import { encodeClaudeCwd } from "./transcriptResolver.js";
import { GeminiCliAdapter } from "../adapters/cliAdapters.js";

let runtime: FlowServerHandle | undefined;
let root: string;

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

async function setup(providerId: "codex" | "mock" = "mock", policy: AgentPermission = "plan_readonly") {
  root = mkdtempSync(join(tmpdir(), "flow-fork-"));
  const project = join(root, "project"), home = join(root, "home"), dataDir = join(root, "runtime");
  mkdirSync(project);
  mkdirSync(home);
  vi.stubEnv("CODEX_HOME", home);
  const mode = (name: string) => writeFileSync(join(home, "fork-fixture-mode"), name);
  const calls = () => readFileSync(join(home, "calls.jsonl"), "utf8").split("\n").slice(0, -1).map(row => JSON.parse(row));
  const saved = () => calls().filter(c => c.method === "fork.saved");
  const native = (id: string) => readFileSync(join(home, id + ".jsonl"), "utf8");
  mode("normal");
  const server = runtime = await createFlowServer({ dataDir, port: 0 });
  const cmd = server.executeCommand;
  const { mainWorktree } = await cmd({ type: "project.import", repoPath: project });
  if (providerId === "codex") {
    const win = process.platform === "win32";
    const file = join(root, "Offline Codex" + (win ? ".cmd" : ""));
    const script = fileURLToPath(new URL("../../../../scripts/fixtures/codex-fork.mjs", import.meta.url));
    writeFileSync(file, win
      ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    const { agents } = await cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch: { command: file } } });
    expect(agents.find(a => a.providerId === "codex")?.binaryPath).toBe(file);
  }
  const { session } = await cmd({
    type: "session.create", worktreeId: mainWorktree.id, providerId, policy, surface: "chat",
    title: "原聊天", model: "offline", effort: "high",
  });
  return { server, cmd, session, store: server.store, calls, mode, dataDir, saved, native };
}

async function send(sessionId: string, prompt: string, images?: ChatImage[]) {
  const server = runtime!;
  const { assistantMessage } = await server.executeCommand({ type: "session.send", sessionId, prompt, images });
  await vi.waitFor(() => expect(server.store.getAgentSession(sessionId)?.status).not.toBe("running"),
    { timeout: 8000, interval: 20 });
  const row = server.store.listSessionMessages(sessionId).find(m => m.id === assistantMessage.id)!;
  expect(row.status, row.content).toBe("completed");
  return row;
}

const fork = (reply: SessionMessageRecord) => ({
  type: "session.fork" as const, sessionId: reply.sessionId, messageId: reply.id, requestId: randomUUID(),
});

async function review(result: Promise<unknown>, action: "recover" | "retry") {
  const error: unknown = await result.then(() => undefined, e => e);
  expect(error).toBeInstanceOf(ForkReviewRequired);
  const warning = error as ForkReviewRequired;
  expect(warning.message).toContain("Codex 会话历史");
  expect(warning.message).toContain("最后一轮回答");
  expect(JSON.stringify(warning) + warning.message).not.toContain("untrusted-provider-output");
  expect(warning.message).not.toContain(root);
  expect(!!warning.review.retryToken).toBe(action === "retry");
  return warning.review;
}

describe("session.fork", () => {
  it("copies the selected Claude turn with its tool exchange, without rewriting the parent or inheriting a suffix", async () => {
    const { session, store, cmd } = await setup();
    const cwd = store.getWorktree(session.worktreeId)!.path;
    const home = join(root, "claude"), folder = join(home, "projects", encodeClaudeCwd(cwd));
    mkdirSync(folder, { recursive: true });
    vi.stubEnv("CLAUDE_CONFIG_DIR", home);
    await cmd({ type: "agents.update", change: { kind: "profile", id: "claude", patch: { command: process.execPath } } });
    const first = await send(session.id, "重复");
    const selected = await send(session.id, "重复");
    const providerSessionId = randomUUID(), transcriptPath = join(folder, providerSessionId + ".jsonl");
    store.updateAgentSession(session.id, { providerId: "claude", providerSessionId, transcriptPath });
    const line = (type: string, content: unknown) => JSON.stringify({
      sessionId: providerSessionId, cwd, type, uuid: randomUUID(), message: { content },
    });
    const log = [line("user", "重复"), line("assistant", first.content), line("user", "重复"),
      line("assistant", [{ type: "tool_use", id: "test" }]), line("user", [{ type: "tool_result", tool_use_id: "test" }]),
      line("assistant", [{ type: "text", text: selected.content }]), line("user", "后续"), line("assistant", "后续回复")].join("\n");
    writeFileSync(transcriptPath, log);
    const { session: child } = await cmd(fork(selected));
    expect(child.providerSessionId).not.toBe(providerSessionId);
    const raw = readFileSync(child.transcriptPath!, "utf8");
    expect(raw).not.toContain("后续");
    expect(raw).toContain("tool_result");
    expect(raw.trim().split("\n").map(l => JSON.parse(l).sessionId)).toEqual(Array(6).fill(child.providerSessionId));
    expect(readFileSync(transcriptPath, "utf8")).toBe(log);
    store.updateSessionMessage(first.id, { content: "不匹配" });
    await expect(cmd(fork(selected))).rejects.toBeInstanceOf(HistoryForkRequired);
    store.updateSessionMessage(first.id, { content: first.content });
    const target = { sessionId: session.id, messageId: store.listSessionMessages(session.id)[2].id };
    const { revision } = await cmd({ type: "session.rewind.preview", ...target });
    const result = await cmd({ type: "session.rewind", ...target, requestId: randomUUID(), revision, restoreFiles: false });
    expect(readFileSync(result.session.transcriptPath!, "utf8").trim().split("\n")).toHaveLength(2);
    expect(readFileSync(transcriptPath, "utf8")).toBe(log);
  });

  it("uses session/fork only at the Antigravity tip, passing no prompt or tools", async () => {
    const { session, store, cmd } = await setup();
    const first = await send(session.id, "第一轮");
    const second = await send(session.id, "后续");
    const log = join(root, "acp.jsonl");
    vi.stubEnv("TEST_INVOCATIONS", log);
    const win = process.platform === "win32";
    const file = join(root, "offline-agy" + (win ? ".cmd" : ""));
    const script = fileURLToPath(new URL("../../../../scripts/fixtures/agent.mjs", import.meta.url));
    writeFileSync(file, win ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    const update = (args: string) => cmd({ type: "agents.update", change: {
      kind: "profile", id: "antigravity", patch: { command: file, args },
    } });
    await update("--test-fork");
    store.updateAgentSession(session.id, { providerId: "antigravity", policy: "ask", providerSessionId: "parent" });
    await expect(cmd(fork(first))).rejects.toBeInstanceOf(HistoryForkRequired);
    const { session: child } = await cmd(fork(second));
    expect(child.providerSessionId).toBe("offline-fork");
    expect(child.transcriptPath).toBeUndefined();
    await update("");
    await expect(cmd(fork(second))).rejects.toBeInstanceOf(HistoryForkRequired);
    const calls = readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l)).filter(c => c.method);
    expect(calls.filter(c => c.method !== "initialize")).toEqual([
      { method: "session/fork", params: { sessionId: "parent", cwd: store.getWorktree(session.worktreeId)!.path, mcpServers: [] } },
    ]);
  });

  it("requires explicit downgrade and seeds just the allowed text once on a fresh transport", async () => {
    const { session, store, cmd } = await setup();
    const first = await send(session.id, "保留的问题");
    await send(session.id, "绝不能复制");
    await cmd({ type: "agents.update", change: { kind: "profile", id: "gemini", patch: { command: process.execPath } } });
    store.updateAgentSession(session.id, { providerId: "gemini" });
    const request = fork(first);
    await expect(cmd(request)).rejects.toBeInstanceOf(HistoryForkRequired);
    const { session: child } = await cmd({ ...request, historyOnly: true });
    expect(child.forkedFrom?.historyOnly).toBe(true);
    expect(child.providerSessionId).toBeUndefined();
    expect(child.transcriptPath).toBeUndefined();
    const run = vi.spyOn(GeminiCliAdapter.prototype, "runTurn").mockResolvedValue({
      outputText: "reply", providerSessionId: "gemini-child", exitCode: 0, durationMs: 0,
    });
    await send(child.id, "新问题");
    await send(child.id, "又一轮");
    const [seed, resumed] = run.mock.calls.map(c => c[0]);
    expect(seed.providerSessionId).toBeUndefined();
    expect(seed.prompt).toContain("保留的问题");
    expect(seed.prompt).not.toContain("绝不能复制");
    expect(seed.prompt).not.toContain(first.thinking);
    expect(resumed.providerSessionId).toBe("gemini-child");
    expect(resumed.prompt).toBe("又一轮");
    const target = { sessionId: child.id, messageId: store.listSessionMessages(child.id)[4].id };
    const { revision, context } = await cmd({ type: "session.rewind.preview", ...target });
    expect(context).toBe("history");
    await cmd({ type: "session.rewind", ...target, requestId: randomUUID(), revision, restoreFiles: false });
    await send(child.id, "替换");
    expect(run.mock.calls[2][0].providerSessionId).toBeUndefined();
    expect(run.mock.calls[2][0].prompt).toContain("新问题");
    expect(run.mock.calls[2][0].prompt).not.toContain("又一轮");
  });

  it("matches the exact prompt inside the Flow system envelope when rewinding a Codex exec transcript", async () => {
    const { session, cmd, store, calls } = await setup("codex", "worktree_write");
    const project = store.getProject(session.projectId)!;
    store.updateProject(project.id, { memoryRules: ["检查本地规则"] });
    await send(session.id, "保留");
    await send(session.id, "移除");
    const target = { sessionId: session.id, messageId: store.listSessionMessages(session.id)[2].id };
    const { revision } = await cmd({ type: "session.rewind.preview", ...target });
    await cmd({ type: "session.rewind", ...target, requestId: randomUUID(), revision, restoreFiles: false });
    await send(session.id, "替换");
    expect(calls().at(-1).before).toEqual([expect.stringContaining("[Flow User Request]\n保留")]);
  });

  it("rewinds Codex by resuming the verified prefix, even after a failed SQLite commit", async () => {
    const { session, cmd, store, calls, saved } = await setup("codex", "ask");
    await send(session.id, "保留");
    await send(session.id, "丢弃");
    const target = { sessionId: session.id, messageId: store.listSessionMessages(session.id)[2].id };
    const { revision } = await cmd({ type: "session.rewind.preview", ...target });
    const request = { ...target, type: "session.rewind" as const, requestId: randomUUID(), revision, restoreFiles: false };
    store.db.exec("CREATE TEMP TRIGGER fail_rewind BEFORE DELETE ON session_messages BEGIN SELECT RAISE(ABORT,'fail'); END");
    await expect(cmd(request)).rejects.toThrow("fail");
    expect(store.listSessionMessages(session.id)).toHaveLength(4);
    store.db.exec("DROP TRIGGER fail_rewind");
    const result = await cmd(request);
    expect(saved()).toHaveLength(1);
    expect(result.session.providerSessionId).toBe(saved()[0].id);
    await send(session.id, "替换");
    expect(calls().at(-1)).toEqual({ threadId: saved()[0].id, prompt: "替换", before: ["保留"] });
  });

  it("copies a committed prefix including images and tools, keeping both independent across restart and deletion", async () => {
    const { server, store, cmd, session, dataDir } = await setup();
    const image: ChatImage = { mime: "image/png", name: "图片.png",
      base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=" };
    await send(session.id, "一", [image]);
    const selected = await send(session.id, "二");
    await send(session.id, "仅在原会话");
    const original = store.listSessionMessages(session.id);
    await cmd({ type: "session.queue", sessionId: session.id, operation: { action: "add", prompt: "原待发", images: [image] } });
    const before = store.getSnapshot().agentSessions[0];
    const published: number[] = [];
    const unsubscribe = store.subscribe(event => {
      if (event.type === "session.created") published.push(store.listSessionMessages(event.entityId).length);
    });
    const request = fork(selected);
    const [{ session: child }, duplicate] = await Promise.all([cmd(request), cmd(request)]);
    unsubscribe();
    expect(published).toEqual([4]);
    expect(duplicate.session.id).toBe(child.id);
    expect(child).toMatchObject({
      policy: "plan_readonly", providerId: "mock", worktreeId: session.worktreeId, model: "offline",
      status: "idle", surface: "chat", forkedFrom: { sessionId: session.id, messageId: selected.id },
    });
    expect(child.providerSessionId).not.toBe(before.providerSessionId);
    expect(child.transcriptPath).not.toBe(before.transcriptPath);
    const rows = store.listSessionMessages(child.id);
    expect(rows.map(m => m.content)).toEqual(original.slice(0, 4).map(m => m.content));
    expect(rows[1].toolEvents).toEqual(original[1].toolEvents);
    expect(rows[1].thinking).toBe(original[1].thinking);
    expect(rows[3].id).toBe(child.forkedFrom?.inheritedMessageId);
    expect(rows.every(m => m.sessionId === child.id && !original.some(other => other.id === m.id))).toBe(true);
    expect(store.getMessageImages(rows[0].id)).toEqual([image]);
    expect(store.getSnapshot().agentSessions.find(s => s.id === session.id)).toEqual(before);
    expect(store.getSnapshot().agentSessions.find(s => s.id === child.id)?.queue).toBeUndefined();
    expect(store.listSessionMessages(session.id)).toEqual(original);
    expect(server.sessions.syncTranscriptFromDisk(child.id).importedCount).toBe(0);
    expect(readFileSync(child.transcriptPath!, "utf8")).not.toMatch(/仅在原会话|原待发/);
    await server.close();
    runtime = await createFlowServer({ port: 0, dataDir });
    const after = runtime.executeCommand;
    expect((await after(request)).session).toEqual(child);
    await expect(after({ ...request, messageId: original[1].id })).rejects.toThrow("不匹配");
    expect(runtime.store.getSnapshot().agentSessions.find(s => s.id === child.id)?.forkedFrom).toEqual(child.forkedFrom);
    await after({ type: "session.delete", sessionId: session.id });
    expect(runtime.store.getMessageImages(rows[0].id)).toEqual([image]);
    const continued = await send(child.id, "分叉后第一轮");
    expect(continued.thinking).toContain("已加载 4 条历史消息");
    expect(runtime.sessions.syncTranscriptFromDisk(child.id).importedCount).toBe(0);
    const nested = await after(fork(rows[1]));
    expect(nested.session.forkedFrom?.sessionId).toBe(child.id);
    expect(runtime.store.listSessionMessages(nested.session.id)).toHaveLength(2);
  });

  it("uses insertion order and includes acknowledged inputs belonging to the chosen response only", async () => {
    const { session, store, cmd } = await setup();
    const target = await send(session.id, "重复");
    const later = await send(session.id, "重复");
    const [one, , two] = store.listSessionMessages(session.id);
    const steer = { ...one, id: "supplement", content: "本轮补充", steeredTo: target.id };
    const other = { ...two, id: "unrelated", content: "后续补充", steeredTo: later.id };
    expect(throughReply([two, other, target, one, later, steer], [one.id, target.id]))
      .toEqual([one, steer, target]);
    expect(() => throughReply([one, target, { ...steer, status: "streaming" }], [one.id, target.id]))
      .toThrow("尚不完整");
    store.db.prepare("UPDATE session_messages SET created_at = ? WHERE id IN (?, ?)").run(one.createdAt, two.id, later.id);
    const { session: child } = await cmd(fork(target));
    expect(store.listSessionMessages(child.id).map(m => m.content)).toEqual([one.content, target.content]);
  });

  it("remaps late turn inputs to the new reply without accepting launch or queue metadata from the caller", async () => {
    const { session, store, cmd } = await setup();
    const reply = await send(session.id, "本轮输入");
    const later = await send(session.id, "后续输入");
    // Provide the optional turn links at the store boundary on schemas that
    // predate follow-up messages. Both inputs were saved after their replies.
    const [user] = store.listSessionMessages(session.id);
    const supplement = { ...user, id: randomUUID(), content: "已接收的补充", steeredTo: reply.id };
    const excluded = { ...user, id: randomUUID(), content: "下一轮补充", steeredTo: later.id };
    const list = store.listSessionMessages.bind(store);
    vi.spyOn(store, "listSessionMessages").mockImplementation(id =>
      id === session.id ? [...list(id), supplement, excluded] : list(id));
    const insert = vi.spyOn(store, "insertSessionMessage");
    const request = { ...fork(reply), worktreeId: randomUUID(), providerSessionId: "untrusted",
      model: "override", policy: "full-access", confirmFullAccess: true, queue: { paused: false } };
    const { session: child } = await cmd(request);
    expect(child).toMatchObject({ worktreeId: session.worktreeId, policy: session.policy, model: session.model });
    expect(child.providerSessionId).not.toBe("untrusted");
    expect(child.queue).toBeUndefined();
    const rows = insert.mock.calls.map(([row]) => row);
    expect(rows.map(row => row.content)).toEqual([user.content, supplement.content, reply.content]);
    expect(rows[1]).toMatchObject({ steeredTo: rows[2].id });
    expect(rows[2].id).not.toBe(reply.id);
    const log = readFileSync(child.transcriptPath!, "utf8");
    expect(log).toContain(supplement.content);
    expect(log).not.toContain(excluded.content);
  });

  it("rejects cross-session, unsupported, user, imported, incomplete and failed replies without creating a session", async () => {
    const { session, store, cmd } = await setup();
    const reply = await send(session.id, "原消息");
    const [user] = store.listSessionMessages(session.id);
    expect(supportsSessionFork({ ...session, surface: "cli" })).toBe(false);
    expect(supportsSessionFork({ ...session, providerId: "claude" })).toBe(true);
    expect(supportsSessionFork({ ...session, providerId: "antigravity", policy: "ask" })).toBe(true);
    expect(supportsSessionFork({ ...session, providerId: "gemini" })).toBe(true);
    expect(supportsSessionFork({ ...session, providerId: "codex", policy: "full-access" })).toBe(false);
    expect(isForkReply({ ...reply, content: "" })).toBe(false);
    expect(isForkReply({ ...reply, source: "cli_imported" })).toBe(false);
    await expect(cmd(fork(user))).rejects.toThrow("已完成");
    const other = await cmd({ type: "session.create", providerId: "mock", surface: "chat", worktreeId: session.worktreeId });
    await expect(cmd({ ...fork(reply), sessionId: other.session.id })).rejects.toThrow("已完成");
    for (const status of ["error", "aborted", "streaming"] as const) {
      store.updateSessionMessage(reply.id, { status });
      await expect(cmd(fork(reply))).rejects.toThrow("已完成");
    }
    store.updateSessionMessage(reply.id, { status: "completed" });
    store.updateAgentSession(session.id, { providerId: "gemini" });
    await expect(cmd(fork(reply))).rejects.toThrow("不支持");
    expect(store.getSnapshot().agentSessions).toHaveLength(2);
  });

  it("rolls back a partial copy including mock history, then accepts the same request on retry", async () => {
    const { session, store, dataDir, cmd } = await setup();
    const request = fork(await send(session.id, "原消息"));
    const files = () => readdirSync(join(dataDir, "mock-transcripts"));
    const before = files();
    store.db.exec(`CREATE TEMP TRIGGER fail_copy BEFORE INSERT ON session_messages WHEN NEW.role = 'assistant'
      BEGIN SELECT RAISE(ABORT, 'copy rejected'); END`);
    await expect(cmd(request)).rejects.toThrow("copy rejected");
    expect(store.getSnapshot().agentSessions).toHaveLength(1);
    expect(store.db.prepare("SELECT count(*) AS n FROM session_messages").get()?.n).toBe(2);
    expect(files()).toEqual(before);
    store.db.exec("DROP TRIGGER fail_copy");
    expect((await cmd(request)).session.forkedFrom?.messageId).toBe(request.messageId);
  });

  it.each(["ask", "plan_readonly", "auto", "worktree_write"] as const)(
    "creates and resumes a verified, independently persisted Codex fork under %s", async policy => {
      const { session, cmd, calls, store, dataDir, server } = await setup("codex", policy);
      await send(session.id, "第一轮");
      const selected = await send(session.id, "重复");
      await send(session.id, "重复");
      const source = store.getAgentSession(session.id)!;
      const request = fork(selected);
      const [opened, next] = await Promise.allSettled([cmd(request), send(session.id, "原会话仍可继续")]);
      if (next.status === "rejected") throw next.reason;
      if (opened.status === "rejected") throw opened.reason;
      const { session: child } = opened.value;
      expect(child.providerSessionId).toBeTruthy();
      expect(child.providerSessionId).not.toBe(source.providerSessionId);
      expect(child.transcriptPath).toBeUndefined();
      expect(child.policy).toBe(policy);
      expect(child.effort).toBe("high");
      expect(store.listSessionMessages(child.id)).toHaveLength(4);
      expect(store.listSessionMessages(session.id)).toHaveLength(8);
      const [{ params }] = calls().filter(c => c.method === "thread/fork");
      expect(params.threadId).toBe(source.providerSessionId);
      if (policy !== "worktree_write") expect(params.lastTurnId).toBe(selected.externalId);
      expect(params).toMatchObject({ sandbox: "read-only", approvalsReviewer: "user", approvalPolicy: "never" });
      await server.close();
      runtime = await createFlowServer({ port: 0, dataDir });
      await send(child.id, "分叉第一次续聊");
      await send(session.id, "原会话再续聊");
      expect(calls().slice(-2)).toEqual([
        { threadId: child.providerSessionId, prompt: "分叉第一次续聊", before: ["第一轮", "重复"] },
        { threadId: source.providerSessionId, prompt: "原会话再续聊", before: ["第一轮", "重复", "重复", "原会话仍可继续"] },
      ]);
    });

  it("does not inherit or settle a running turn, approval, queue or native handle", async () => {
    const { session, cmd, store } = await setup("codex", "ask");
    const reply = await send(session.id, "开头");
    const { assistantMessage } = await cmd({ type: "session.send", sessionId: session.id, prompt: "等待审批" });
    await vi.waitFor(() => expect(store.getSnapshot().agentApprovals).toHaveLength(1), { timeout: 6000 });
    await cmd({ type: "session.queue", sessionId: session.id, operation: { action: "add", prompt: "待发" } });
    await expect(cmd(fork(assistantMessage))).rejects.toThrow("已完成");
    const before = store.getSnapshot();
    const { session: child } = await cmd(fork(reply));
    const after = store.getSnapshot();
    expect(after.agentApprovals).toEqual(before.agentApprovals);
    expect(after.agentSessions.find(s => s.id === session.id)).toEqual(before.agentSessions[0]);
    expect(after.agentSessions.find(s => s.id === child.id)).toMatchObject({ status: "idle", queue: undefined });
    expect(child.lastTurnCompletedAt).toBeUndefined();
    expect(child.activeTerminalId).toBeUndefined();
    expect(store.listSessionMessages(child.id)).toHaveLength(2);
    await cmd({ type: "session.abort", sessionId: session.id });
    await send(child.id, "不等待原会话审批");
  });

  it("upgrades a database without fork records or checkpoint ids and refuses a changed legacy prefix", async () => {
    const { server, session, dataDir } = await setup("codex", "ask");
    const first = await send(session.id, "一");
    const selected = await send(session.id, "二");
    await send(session.id, "三");
    await server.close();
    const legacy = new DatabaseSync(join(dataDir, "state.sqlite"));
    legacy.exec("DROP TABLE session_forks; DROP TABLE codex_fork_attempts; UPDATE session_messages SET external_id = NULL");
    legacy.close();
    runtime = await createFlowServer({ port: 0, dataDir });
    const { store, executeCommand } = runtime;
    expect(store.getAgentSession(session.id)?.forkedFrom).toBeUndefined();
    store.updateSessionMessage(first.id, { content: "不一致的较早回答" });
    await expect(executeCommand(fork(selected))).rejects.toThrow("无法核验");
    store.updateSessionMessage(first.id, { content: first.content });
    const { session: child } = await executeCommand(fork(selected));
    expect(store.listSessionMessages(child.id)).toHaveLength(4);
  });

  it("keeps the verified child identity if exec reports the parent's id on the next turn", async () => {
    const { session, store, mode, cmd } = await setup("codex", "worktree_write");
    const { session: child } = await cmd(fork(await send(session.id, "保留这轮")));
    mode("wrong-resume");
    await cmd({ type: "session.send", sessionId: child.id, prompt: "不应续接原会话" });
    await vi.waitFor(() => expect(store.getAgentSession(child.id)?.status).toBe("error"), { timeout: 6000 });
    expect(store.getAgentSession(child.id)?.providerSessionId).toBe(child.providerSessionId);
    expect(store.listSessionMessages(child.id).at(-1)?.content).not.toContain("unrelated reply");
    expect(store.listSessionMessages(session.id)).toHaveLength(2);
  });

  it("allows preflight retries and never dispatches without a durable intent", async () => {
    const { session, cmd, store, mode, calls, saved } = await setup("codex");
    await send(session.id, "第一轮");
    const request = fork(await send(session.id, "第二轮"));
    await send(session.id, "后续轮次");
    for (const scenario of ["wrong-workspace", "read-error", "mismatch"]) {
      mode(scenario);
      const error = await cmd(request).then(() => "", err => err.message);
      expect(error, scenario).toContain("无法核验");
      expect(error).not.toContain("untrusted-provider-output");
      expect(error).not.toContain(root);
      expect(store.getSnapshot().agentSessions).toHaveLength(1);
    }
    mode("normal");
    store.db.exec(`CREATE TEMP TRIGGER fail_intent BEFORE INSERT ON codex_fork_attempts
      BEGIN SELECT RAISE(ABORT, 'untrusted-provider-output'); END`);
    await expect(cmd(request)).rejects.toThrow("未向 Codex 发起");
    store.db.exec("DROP TRIGGER fail_intent");
    expect(calls().filter(c => c.method === "thread/fork")).toHaveLength(0);
    expect(store.db.prepare("SELECT * FROM codex_fork_attempts").all()).toHaveLength(0);
    const { session: child } = await cmd(request);
    expect(store.listSessionMessages(child.id)).toHaveLength(4);
    expect(saved()).toHaveLength(1);
  });

  it.each(["overrun", "no-ack", "unsafe"])("persists %s uncertainty and requires fresh consent after restart", async modeName => {
    const { session, cmd, store, mode, saved, native, calls, server, dataDir } = await setup("codex");
    const first = await send(session.id, "开头");
    const selected = await send(session.id, "分叉点");
    const later = await send(session.id, "只留在原会话");
    const sourceId = store.getAgentSession(session.id)!.providerSessionId!;
    const original = native(sourceId), history = store.listSessionMessages(session.id);
    const request = fork(selected);
    mode(modeName);
    const prior = await review(cmd(request), "retry");
    expect(saved()).toHaveLength(1);
    const [unverified] = saved();
    const prefix = [first.externalId, selected.externalId];
    expect(unverified.turns).toEqual(modeName === "overrun" ? [...prefix, later.externalId] : prefix);
    const untouched = native(unverified.id);
    expect((await review(cmd(request), "retry")).retryToken).toBe(prior.retryToken);
    expect(store.getSnapshot().agentSessions).toHaveLength(1);
    expect(store.db.prepare("SELECT verified_id FROM codex_fork_attempts").get()?.verified_id).toBeNull();
    await server.close();
    runtime = await createFlowServer({ port: 0, dataDir });
    const after = runtime.executeCommand;
    mode("normal");
    expect(await review(after(fork(selected)), "retry")).toEqual(prior);
    expect(await review(after(request), "retry")).toEqual(prior);
    await expect(after({ ...request, retryToken: randomUUID() })).rejects.toThrow("已失效");
    await expect(after({ ...request, messageId: first.id, retryToken: prior.retryToken })).rejects.toThrow("不匹配");
    expect(calls().filter(c => c.method === "thread/fork")).toHaveLength(1);
    expect(runtime.store.getSnapshot().agentSessions).toHaveLength(1);
    const confirm = { ...request, retryToken: prior.retryToken };
    const [{ session: child }, duplicate] = await Promise.all([after(confirm), after(confirm)]);
    expect(duplicate.session.id).toBe(child.id);
    expect((await after(confirm)).session.id).toBe(child.id);
    expect((await after(request)).session.id).toBe(child.id);
    expect(saved()).toHaveLength(2);
    expect(saved()[1]).toMatchObject({ id: child.providerSessionId, parentId: sourceId, turns: prefix });
    expect(child.providerSessionId).not.toBe(unverified.id);
    expect(native(unverified.id)).toBe(untouched);
    expect(native(sourceId)).toBe(original);
    expect(runtime.store.listSessionMessages(session.id)).toEqual(history);
    expect(runtime.store.listSessionMessages(child.id)).toHaveLength(4);
    expect(calls().some(c => c.method === "unexpected")).toBe(false);
    expect(runtime.store.db.prepare("SELECT * FROM codex_fork_attempts").all()).toHaveLength(0);
  });

  it("rotates confirmation once per dispatch and never attaches an invalid or unrelated id", async () => {
    const { session, cmd, store, mode, saved, calls } = await setup("codex");
    await send(session.id, "第一轮");
    const request = fork(await send(session.id, "第二轮"));
    await send(session.id, "后续轮次");
    let retryToken: string | undefined;
    const failures = ["unsupported", "same-id", "short", "altered", "loop", "wrong-origin"];
    for (const scenario of failures) {
      mode(scenario);
      const warning = await review(cmd({ ...request, retryToken }), "retry");
      expect(warning.retryToken).not.toBe(retryToken);
      if (retryToken) await expect(cmd({ ...request, retryToken })).rejects.toThrow("已失效");
      expect(await review(cmd(request), "retry")).toEqual(warning);
      retryToken = warning.retryToken;
      expect(store.getSnapshot().agentSessions).toHaveLength(1);
    }
    expect(calls().filter(c => c.method === "thread/fork")).toHaveLength(failures.length);
    expect(saved()).toHaveLength(failures.length - 1);
  });

  it("recovers the exact verified native copy after a database rollback and restart without reforking", async () => {
    const { session, cmd, store, saved, calls, native, server, dataDir } = await setup("codex", "ask");
    const first = await send(session.id, "第一轮");
    const selected = await send(session.id, "第二轮");
    await send(session.id, "后续");
    const request = fork(selected);
    const before = store.listSessionMessages(session.id);
    const parent = store.getAgentSession(session.id)!.providerSessionId!;
    const original = native(parent);
    store.db.exec(`CREATE TEMP TRIGGER fail_copy BEFORE INSERT ON session_forks
      BEGIN SELECT RAISE(ABORT, 'untrusted-provider-output'); END`);
    const warning = await review(cmd(request), "recover");
    expect(await review(cmd(request), "recover")).toEqual(warning);
    expect(saved()).toHaveLength(1);
    const [copy] = saved();
    expect(copy.turns).toEqual([first.externalId, selected.externalId]);
    expect(store.getSnapshot().agentSessions).toHaveLength(1);
    expect(store.db.prepare("SELECT * FROM session_forks").all()).toHaveLength(0);
    expect(store.db.prepare("SELECT verified_id FROM codex_fork_attempts").get()?.verified_id).toBe(copy.id);
    await server.close();
    runtime = await createFlowServer({ port: 0, dataDir });
    const after = runtime.executeCommand;
    expect(await review(after(fork(selected)), "recover")).toEqual(warning);
    const { session: child } = await after(request);
    expect(child.providerSessionId).toBe(copy.id);
    expect((await after(request)).session.id).toBe(child.id);
    expect(runtime.store.getSnapshot().agentSessions).toHaveLength(2);
    expect(runtime.store.listSessionMessages(child.id)).toHaveLength(4);
    expect(runtime.store.listSessionMessages(session.id)).toEqual(before);
    expect(native(parent)).toBe(original);
    expect(calls().filter(c => c.method === "thread/read" && c.threadId === copy.id)).toHaveLength(2);
    expect(calls().filter(c => c.method === "thread/fork")).toHaveLength(1);
    await send(child.id, "仅分叉续聊");
    expect(calls().at(-1)).toMatchObject({ threadId: copy.id, before: ["第一轮", "第二轮"] });
  });

  it("keeps the intent if the verified id cannot be saved, without trusting an id supplied on retry", async () => {
    const { session, cmd, store, saved } = await setup("codex");
    const request = fork(await send(session.id, "分叉边界"));
    store.db.exec(`CREATE TEMP TRIGGER reject_checkpoint BEFORE UPDATE OF verified_id ON codex_fork_attempts
      BEGIN SELECT RAISE(ABORT, 'untrusted-provider-output'); END`);
    const warning = await review(cmd(request), "retry");
    store.db.exec("DROP TRIGGER reject_checkpoint");
    const spoofed = { ...request, verifiedId: saved()[0].id, confirmed: true };
    expect(await review(cmd(spoofed), "retry")).toEqual(warning);
    expect(store.db.prepare("SELECT verified_id FROM codex_fork_attempts").get()?.verified_id).toBeNull();
    expect(saved()).toHaveLength(1);
    expect(store.getSnapshot().agentSessions).toHaveLength(1);
  });

  it("rechecks a verified copy and refuses a later suffix or an identity already in use", async () => {
    const { session, cmd, store, mode, saved, native } = await setup("codex");
    const request = fork(await send(session.id, "原始"));
    await send(session.id, "不可继承");
    store.db.exec(`CREATE TEMP TRIGGER fail_copy BEFORE INSERT ON agent_sessions
      BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
    await review(cmd(request), "recover");
    store.db.exec("DROP TRIGGER fail_copy");
    const [copy] = saved(), original = native(copy.id);
    mode("changed-child");
    await review(cmd(request), "retry");
    mode("normal");
    const { session: other } = await cmd({ type: "session.create", providerId: "codex", worktreeId: session.worktreeId, surface: "chat" });
    store.updateAgentSession(other.id, { providerSessionId: copy.id });
    await review(cmd(request), "retry");
    expect(saved()).toHaveLength(1);
    expect(store.getAgentSession(other.id)?.providerSessionId).toBe(copy.id);
    expect(store.getSnapshot().agentSessions).toHaveLength(2);
    expect(store.db.prepare("SELECT * FROM session_forks").all()).toHaveLength(0);
    expect(native(copy.id)).toBe(original);
  });

  it("records a settings change after native creation and will not silently create or adopt a second copy", async () => {
    const { session, cmd, store, mode, saved } = await setup("codex", "ask");
    const request = fork(await send(session.id, "第一轮"));
    mode("delay");
    const result = review(cmd(request), "retry");
    await vi.waitFor(() => expect(saved()).toHaveLength(1), { timeout: 6000 });
    await cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch: { model: "different" } } });
    mode("normal");
    const warning = await result;
    expect(warning.changed).toBe(true);
    expect(await review(cmd(request), "retry")).toEqual(warning);
    expect(saved()).toHaveLength(1);
    expect(store.getSnapshot().agentSessions).toHaveLength(1);
  });

  it("refuses races on the selected prefix, permission, settings and source existence", async () => {
    const { session, store, cmd } = await setup("codex", "ask");
    const reply = await send(session.id, "边界");
    const request = fork(reply);
    const changed = cmd(request);
    store.updateSessionMessage(reply.id, { content: "编辑过" });
    await expect(changed).rejects.toThrow("已变更");
    store.updateSessionMessage(reply.id, { content: reply.content });
    const restricted = cmd(request);
    await cmd({ type: "session.update", sessionId: session.id, policy: "plan_readonly" });
    await expect(restricted).rejects.toThrow("已变更");
    const reconfigured = cmd(request);
    await cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch: { enabled: false } } });
    await expect(reconfigured).rejects.toThrow("已变更");
    await expect(cmd(request)).rejects.toThrow("已停用");
    await cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch: { enabled: true } } });
    const deleted = cmd(request);
    await cmd({ type: "session.delete", sessionId: session.id });
    await expect(deleted).rejects.toThrow("已变更");
    expect(store.getSnapshot().agentSessions).toHaveLength(0);
  });
});
