import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { AgentPermission, ChatImage, QueuedPrompt, SendNow } from "@flow/shared";
import { MockAgentAdapter } from "../adapters/cliAdapters.js";
import { AgentApprovals } from "../adapters/agentApprovals.js";
import type { AgentTurnRequest, Steer } from "../adapters/types.js";
import type { QueueOperation } from "../db/promptQueue.js";
import { createFlowServer, type FlowServerHandle } from "../server.js";

const image: ChatImage = {
  mime: "image/png", name: "截图.png",
  base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=",
};
let server: FlowServerHandle | undefined;
let root: string;
afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
});

async function setup(providerId: "mock" | "codex" = "mock", policy: AgentPermission = "plan_readonly") {
  root = mkdtempSync(join(tmpdir(), "flow-follow-up-"));
  const project = join(root, "project");
  const dataDir = join(root, "runtime");
  const log = join(root, "calls.jsonl");
  mkdirSync(project);
  vi.stubEnv("CODEX_HOME", join(root, "codex"));
  vi.stubEnv("TEST_FOLLOW_UP_LOG", log);
  server = await createFlowServer({ port: 0, dataDir });
  if (providerId === "codex") {
    const win = process.platform === "win32";
    const command = join(root, win ? "offline agent.cmd" : "offline agent");
    const script = fileURLToPath(new URL("../../../../scripts/fixtures/follow-up.mjs", import.meta.url));
    writeFileSync(command, win
      ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    await server.executeCommand({ type: "agents.update", change: { kind: "profile", id: providerId, patch: { command } } });
    expect(server.store.getSnapshot().installedAgents.find(a => a.providerId === providerId)?.binaryPath).toBe(command);
  }
  const { mainWorktree } = await server.executeCommand({ type: "project.import", repoPath: project });
  const { session: { id } } = await server.executeCommand({
    type: "session.create", providerId, worktreeId: mainWorktree.id, surface: "chat", policy,
  });
  const state = () => server!.store.getSnapshot().agentSessions.find(s => s.id === id)!;
  const queue = (operation: QueueOperation) => server!.executeCommand({ type: "session.queue", sessionId: id, operation });
  return {
    id, queue, state, messages: () => server!.sessions.listMessages(id),
    send: (prompt: string) => server!.executeCommand({ type: "session.send", sessionId: id, prompt }),
    calls: () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)),
    wait: (status: "idle" | "error") => vi.waitFor(() => expect(state().status).toBe(status), { timeout: 6000 }),
    restart: async () => {
      await server!.close();
      server = await createFlowServer({ port: 0, dataDir });
    },
  };
}

function select(item: QueuedPrompt, sendNow: SendNow): QueueOperation {
  return { action: "sendNow", id: item.id, revision: item.revision!, sendNow };
}

function interrupt(turnId: string): SendNow {
  return { kind: "interrupt", turnId, confirmed: true };
}

function control(input?: "interrupt" | Steer) {
  const runs: { req: AgentTurnRequest; signal: AbortSignal; finish: () => void }[] = [];
  vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementation((req, emit, signal) => new Promise((resolve, reject) => {
    runs.push({ req, signal, finish: () => resolve({ outputText: "完成", exitCode: 0, durationMs: 10 }) });
    signal.addEventListener("abort", () => reject(new Error("已停止")), { once: true });
    req.onInput?.(input);
    emit({ type: "thinking_delta", text: "思考中" });
    emit({ type: "text_delta", text: "正在执行" });
  }));
  return runs;
}

function holdWriter() {
  let release!: () => void;
  let signal!: AbortSignal;
  const stopped = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(MockAgentAdapter.prototype.runTurn).mockImplementationOnce(async (req, _emit, controller) => {
    signal = controller;
    req.onInput?.("interrupt");
    await stopped;
    throw new Error("已停止");
  });
  return { release, aborted: () => signal.aborted };
}

async function connectEditor() {
  const socket = new WebSocket("ws://127.0.0.1:" + server!.port + "/ws");
  const { connectionId } = JSON.parse(String((await once(socket, "message"))[0])) as { connectionId: string };
  expect(connectionId).toBeTruthy();
  return { connectionId, disconnect: async () => { socket.close(); await once(socket, "close"); } };
}

describe("queue preview and edit pauses", () => {
  it.each(["idle", "manual", "running"] as const)("preserves durable pauses and stops interrupted delivery on restart (%s)", async mode => {
    const { send, queue, state, restart } = await setup();
    const runs = control();
    if (mode !== "idle") await send("处理中");
    await queue({ action: "add", prompt: "保留顺序", images: [image] });
    await queue({ action: "add", prompt: "第二条" });
    if (mode === "manual") await queue({ action: "pause" });
    const before = state().queue!;
    expect(before.paused).toBe(mode !== "running");
    await restart();
    expect(state().queue).toEqual({ ...before, paused: true, pauseReason: mode === "running" ? "restart" : mode });
    expect(runs).toHaveLength(mode === "idle" ? 0 : 1);
  });

  it("allows normal automatic delivery during a read-only preview", async () => {
    const { send, queue, state, wait } = await setup();
    const runs = control();
    await send("处理中");
    await queue({ action: "add", prompt: "看完也不暂停" });
    const { id, revision } = state().queue!.items[0];
    await expect(queue({ action: "view", id, revision })).resolves.toMatchObject({ prompt: "看完也不暂停" });
    runs[0].finish();
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    expect(runs[1].req.prompt).toBe("看完也不暂停");
    await expect(queue({ action: "view", id, revision })).rejects.toThrow("已发送");
    runs[1].finish();
    await wait("idle");
    expect(state().queue).toBeUndefined();
  });

  it("reads the full text without a write, then resumes only the original queue on explicit cancel or save", async () => {
    const { send, queue, state, wait } = await setup();
    const { connectionId } = await connectEditor();
    const runs = control();
    await send("正在处理");
    const original = "正文".repeat(150) + "末尾";
    await queue({ action: "add", prompt: original, images: [image] });
    await queue({ action: "add", prompt: "第二条" });
    const [first, second] = state().queue!.items;
    expect(first.preview).not.toContain("末尾");
    const before = state().queue;
    const events = vi.spyOn(server!.store, "appendEvent");
    await expect(queue({ action: "view", id: first.id, revision: 0 })).resolves.toEqual({
      prompt: original, revision: 0, imageCount: 1,
    });
    expect(events).not.toHaveBeenCalled();
    expect(state().queue).toEqual(before);
    const edit = { action: "edit", id: first.id, revision: 0, connectionId } as const;
    const firstToken = (await queue(edit)).editToken!;
    expect(firstToken).toBeTruthy();
    expect(state().queue).toMatchObject({ paused: true, pauseReason: "edit" });
    expect(JSON.stringify(server!.store.getSnapshot())).not.toContain(firstToken);
    await expect(queue({ action: "cancel", id: second.id, editToken: firstToken, resume: true })).rejects.toThrow();
    await queue({ action: "cancel", id: first.id, editToken: firstToken, resume: true });
    expect(state().queue).toEqual(before);
    const { editToken } = await queue(edit);
    expect(editToken).toBeTruthy();
    await queue({ action: "cancel", id: first.id, editToken: firstToken });
    expect(state().queue?.pauseReason).toBe("edit");
    const save = { action: "save", id: first.id, prompt: "已修改", original, revision: 0, resume: true } as const;
    await expect(queue(save)).rejects.toThrow();
    await expect(queue({ ...save, editToken: firstToken })).rejects.toThrow();
    await expect(queue({ ...save, editToken, original: "过期" })).rejects.toThrow("更新");
    expect(state().queue?.paused).toBe(true);
    await queue({ ...save, editToken });
    await expect(queue({ ...save, editToken })).rejects.toThrow();
    expect(state().queue).toMatchObject({ paused: false, items: [
      { id: first.id, preview: "已修改", imageCount: 1, revision: 1 }, { id: second.id, preview: "第二条" },
    ] });
    expect(runs).toHaveLength(1);
    runs[0].finish();
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    expect(runs[1].req).toMatchObject({ prompt: "已修改", images: [image] });
    runs[1].finish();
    await vi.waitFor(() => expect(runs).toHaveLength(3));
    expect(runs[2].req.prompt).toBe("第二条");
    runs[2].finish();
    await wait("idle");
    expect(state().queue).toBeUndefined();
  });

  it.each(["manual", "reorder", "another editor", "disconnect", "restart", "stop", "completed", "settings", "approval", "add", "unknown receipt"])(
    "rejects both stale continuations after %s without saving or sending", async change => {
      const { send, queue, state, wait, restart, id: sessionId } = await setup();
      const { connectionId, disconnect } = await connectEditor();
      const runs = control(async () => { throw new Error("回执丢失"); });
      await send("等待中");
      await queue({ action: "add", prompt: "原文" });
      await queue({ action: "add", prompt: "后续" });
      const [{ id }, other] = state().queue!.items;
      const { editToken } = await queue({ action: "edit", id, connectionId });
      expect(editToken).toBeTruthy();
      switch (change) {
        case "manual": await queue({ action: "pause" }); break;
        case "reorder": await queue({ action: "down", id }); await queue({ action: "up", id }); break;
        case "another editor": expect((await queue({ action: "edit", id, connectionId })).editToken).toBeUndefined(); break;
        case "disconnect": await disconnect(); expect((await connectEditor()).connectionId).not.toBe(connectionId); break;
        case "restart": await restart(); expect(state().queue?.pauseReason).toBe("restart"); break;
        case "stop":
          await server!.executeCommand({ type: "session.abort", sessionId });
          await wait("idle");
          expect(state().queue?.pauseReason).toBe("stopped");
          break;
        case "completed": runs[0].finish(); await wait("idle"); break;
        case "settings":
          await server!.executeCommand({ type: "agents.update", change: { kind: "defaults", patch: { permission: "ask" } } });
          break;
        case "approval": {
          const list = vi.spyOn(AgentApprovals.prototype, "list");
          const snapshot = () => server!.store.getSnapshot().agentApprovals!;
          expect(snapshot()).toHaveLength(0);
          const approvals = list.mock.contexts[0] as AgentApprovals;
          const pending = approvals.request({ sessionId, title: "需要确认", options: [
            { optionId: "no", name: "拒绝", kind: "deny" },
          ] }, runs[0].signal);
          await server!.executeCommand({ type: "agents.respond", id: snapshot()[0].id, optionId: "no" });
          await pending;
          expect(snapshot()).toHaveLength(0);
          break;
        }
        case "add": await queue({ action: "add", prompt: "新增" }); break;
        case "unknown receipt":
          await queue(select(other, { kind: "steer", turnId: state().turn!.id }));
          expect(state().queue?.items[1].unconfirmed).toBe(true);
          expect((await queue({ action: "view", id: other.id })).prompt).toBe("后续");
          await expect(queue({ action: "resume" })).rejects.toThrow("核对");
          break;
      }
      await expect(queue({ action: "save", id, prompt: "绝不发送", original: "原文", editToken, resume: true })).rejects.toThrow();
      await expect(queue({ action: "cancel", id, editToken: editToken!, resume: true })).rejects.toThrow();
      expect(state().queue?.paused).toBe(true);
      expect(state().queue?.items[0].preview).toBe("原文");
      expect(runs).toHaveLength(1);
    });

  it("never grants continuation for a pre-existing pause, a missing connection or a failed turn", async () => {
    const { send, queue, state, wait } = await setup();
    const { connectionId } = await connectEditor();
    let fail!: () => void;
    const turn = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementation(() => new Promise((_, reject) => {
      fail = () => reject(new Error("离线失败"));
    }));
    await send("开始");
    await queue({ action: "add", prompt: "待发送" });
    const { id } = state().queue!.items[0];
    const edit = { action: "edit", id, connectionId } as const;
    expect((await queue({ ...edit, connectionId: "offline" })).editToken).toBeUndefined();
    await queue({ action: "pause" });
    expect((await queue(edit)).editToken).toBeUndefined();
    expect(state().queue?.pauseReason).toBe("manual");
    await queue({ action: "resume" });
    const { editToken } = await queue(edit);
    await queue({ action: "cancel", id, editToken: editToken! });
    expect(state().queue).toMatchObject({ paused: true, pauseReason: "manual" });
    await queue({ action: "resume" });
    const temporary = await queue(edit);
    fail();
    await wait("error");
    expect(state().queue?.pauseReason).toBe("failed");
    await expect(queue({ action: "cancel", id, editToken: temporary.editToken!, resume: true })).rejects.toThrow();
    expect((await queue(edit)).editToken).toBeUndefined();
    await queue({ action: "save", id, original: "待发送", prompt: "改后仍暂停" });
    expect(state().queue).toMatchObject({ paused: true, pauseReason: "failed" });
    expect(turn).toHaveBeenCalledOnce();
  });
});

describe("immediate queued messages", () => {
  it("keeps one submission per token across concurrent sends, a paused queue and a restart", async () => {
    const { state, queue, restart, messages, wait } = await setup();
    const sessionId = state().id;
    const runs = control();
    const submit = (token: string, prompt: string) =>
      server!.executeCommand({ type: "session.submit", sessionId, token, prompt });
    const first = randomUUID(), later = randomUUID();
    const [direct, retry] = await Promise.all([submit(first, "第一条"), submit(first, "第一条")]);
    expect(retry.replyId).toBe(direct.replyId);
    expect(direct.delivery).toBe("sent");
    const queued = await submit(later, "第二条");
    expect(queued.delivery).toBe("queued");
    expect((await submit(later, "第二条")).queuedId).toBe(queued.queuedId);
    await expect(submit(later, "其他内容")).rejects.toThrow(/不符/);
    await queue({ action: "pause" });
    runs[0].finish();
    await wait("idle");
    await restart();
    expect((await submit(first, "第一条")).requestId).toBe(direct.requestId);
    expect((await submit(later, "第二条")).delivery).toBe("paused");
    expect(runs).toHaveLength(1);
    await queue({ action: "resume" });
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    runs[1].finish();
    await wait("idle");
    const receipt = (await server!.executeCommand({ type: "session.receipt", requestId: queued.requestId })).receipt;
    expect(receipt).toMatchObject({ sessionId, token: later, delivery: "sent", replyId: messages().at(-1)!.id });
    expect((await submit(later, "第二条")).replyId).toBe(receipt?.replyId);
    expect(messages().filter(m => m.role === "user").map(m => m.content)).toEqual(["第一条", "第二条"]);
  });

  it("upgrades old messages and paused attachments without replay or overwriting unrelated fields", async () => {
    const { queue, state, messages, send, restart, wait } = await setup();
    const runs = control();
    await send("历史对话");
    runs[0].finish();
    await wait("idle");
    await queue({ action: "add", prompt: "旧消息", images: [image] });
    const id = state().queue!.items[0].id;
    const history = messages();
    // Only the fixture's private database is changed, to match the old schema.
    server!.store.db.exec(`
      DROP TABLE queue_receipts;
      ALTER TABLE queued_prompts DROP COLUMN revision;
      ALTER TABLE queued_prompts DROP COLUMN unconfirmed;
      ALTER TABLE queued_prompts DROP COLUMN pause_reason;
      ALTER TABLE session_messages DROP COLUMN steered_to;
      ALTER TABLE queued_prompts ADD COLUMN extra TEXT DEFAULT 'kept';
    `);
    await restart();
    expect(messages()).toEqual(history);
    expect(state().queue).toMatchObject({ paused: true, items: [{ id, preview: "旧消息", imageCount: 1, revision: 0 }] });
    expect(runs).toHaveLength(1);
    await queue({ action: "save", id, original: "旧消息", prompt: "升级后" });
    expect(server!.store.db.prepare("SELECT extra FROM queued_prompts WHERE id = ?").get(id)?.extra).toBe("kept");
    await queue(select(state().queue!.items[0], { kind: "send" }));
    expect(runs[1].req).toMatchObject({ prompt: "升级后", images: [image] });
    expect(state().queue).toBeUndefined();
  });

  it("offers only queueing without a live transport and never accepts a forged action", async () => {
    const { send, state, queue, id } = await setup();
    const runs = control();
    const { assistantMessage } = await send("运行中");
    const turnId = assistantMessage.id;
    expect(state().turn).toMatchObject({ id: turnId, action: undefined });
    const add = { action: "add", prompt: "保留", requestId: randomUUID() } as const;
    for (const sendNow of [interrupt(turnId), { kind: "steer", turnId } as const, { kind: "send" } as const])
      await expect(queue({ ...add, sendNow })).rejects.toThrow("回合");
    expect(state().queue).toBeUndefined();
    await queue(add);
    await expect(queue(add)).resolves.toMatchObject({ duplicate: true });
    expect(state().queue?.items).toHaveLength(1);
    await queue({ action: "remove", id: state().queue!.items[0].id });
    await queue(add);
    expect(state().queue).toBeUndefined();
    expect(runs[0].signal.aborted).toBe(false);
    expect(await server!.executeCommand({ type: "session.abort", sessionId: id, turnId: "other" })).toEqual({ aborted: false });
    expect(runs[0].signal.aborted).toBe(false);
  });

  it("requires confirmation and the exact queued version before aborting, then sends only the chosen item", async () => {
    const { send, state, queue, wait, messages } = await setup();
    const runs = control("interrupt");
    const { assistantMessage } = await send("旧任务");
    const target = interrupt(assistantMessage.id);
    await queue({ action: "add", prompt: "以后处理" });
    await queue({ action: "add", prompt: "原文", images: [image] });
    const [, original] = state().queue!.items;
    await expect(queue(select(original, { ...target, confirmed: false } as unknown as SendNow))).rejects.toThrow("确认停止");
    await expect(queue({ action: "add", requestId: randomUUID(), prompt: "bad", images: [{ ...image, base64: "bad" }],
      sendNow: target })).rejects.toThrow("图片");
    await queue({ action: "edit", id: original.id });
    await queue({ action: "save", id: original.id, prompt: "新内容", original: "原文" });
    await expect(queue(select(original, target))).rejects.toThrow("已变更");
    expect(runs[0].signal.aborted).toBe(false);
    const selected = select(state().queue!.items[1], target);
    const delivery = queue(selected);
    await expect(queue(selected)).rejects.toThrow();
    await delivery;
    expect(runs[0].signal.aborted).toBe(true);
    expect(runs[1].req).toMatchObject({ prompt: "新内容", images: [image], policy: "plan_readonly" });
    expect(messages().find(m => m.id === assistantMessage.id)).toMatchObject({ status: "aborted", content: "正在执行" });
    runs[1].finish();
    await wait("idle");
    expect(state().queue).toMatchObject({ paused: true, items: [{ preview: "以后处理" }] });
    expect(runs).toHaveLength(2);
    const sent = messages().find(m => m.content === "新内容")!;
    expect(server!.store.getMessageImages(sent.id)).toEqual([image]);
  });

  it("waits for the old writer, rejects resume during interruption and deduplicates composer retries after restart", async () => {
    const { id, send, queue, state, messages, restart, wait } = await setup();
    const runs = control("interrupt");
    const writer = holdWriter();
    await send("旧任务");
    await queue({ action: "add", prompt: "后续" });
    const op = { action: "add", requestId: randomUUID(), prompt: "立即执行", sendNow: interrupt(state().turn!.id) } as const;
    const delivery = queue(op);
    try {
      expect(writer.aborted()).toBe(true);
      expect(state().turn!.sendingId).toBeTruthy();
      await expect(queue(op)).resolves.toMatchObject({ duplicate: true });
      await expect(queue({ action: "resume" })).rejects.toThrow("正在发送");
      await expect(server!.executeCommand({ type: "session.switchSurface", sessionId: id, targetSurface: "cli" })).rejects.toThrow();
      expect(runs).toHaveLength(0);
    } finally { writer.release(); }
    await delivery;
    expect(runs.map(r => r.req.prompt)).toEqual(["立即执行"]);
    runs[0].finish();
    await wait("idle");
    await restart();
    await expect(queue(op)).resolves.toMatchObject({ duplicate: true });
    expect(messages().filter(m => m.content === "立即执行")).toHaveLength(1);
    expect(state().queue).toMatchObject({ paused: true, items: [{ preview: "后续" }] });
    await server!.executeCommand({ type: "session.delete", sessionId: id });
    expect(server!.store.db.prepare("SELECT count(*) AS n FROM queue_receipts").get()?.n).toBe(0);
  });

  it("leaves the replacement paused if launch settings change while the old process exits", async () => {
    const { send, state, queue } = await setup();
    const runs = control("interrupt");
    const writer = holdWriter();
    await send("原任务");
    const op: QueueOperation = {
      action: "add", requestId: randomUUID(), prompt: "新任务", images: [image], sendNow: interrupt(state().turn!.id),
    };
    const delivery = queue(op);
    try {
      expect(writer.aborted()).toBe(true);
      await server!.executeCommand({ type: "agents.update", change: { kind: "defaults", patch: { permission: "ask" } } });
    } finally { writer.release(); }
    expect((await delivery).deliveryError).toContain("保留");
    expect((await queue(op)).duplicate).toBe(true);
    expect(runs).toHaveLength(0);
    expect(state()).toMatchObject({
      status: "idle", policy: "plan_readonly", queue: { paused: true, items: [{ preview: "新任务", imageCount: 1 }] },
    });
    await queue(select(state().queue!.items[0], { kind: "send" }));
    expect(runs[0].req).toMatchObject({ prompt: "新任务", policy: "plan_readonly", images: [image] });
  });

  it("rejects old confirmations when natural completion drains the queue or a CLI takes over", async () => {
    const { send, state, queue, wait, id } = await setup();
    const runs = control("interrupt");
    await send("自然结束");
    const turnId = state().turn!.id;
    await queue({ action: "add", prompt: "新回合" });
    await queue({ action: "add", prompt: "仍在排队" });
    const [next, remaining] = state().queue!.items;
    runs[0].finish();
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    for (const item of [next, remaining]) await expect(queue(select(item, interrupt(turnId)))).rejects.toThrow("回合");
    expect(runs[1].signal.aborted).toBe(false);
    await queue({ action: "pause" });
    runs[1].finish();
    await wait("idle");
    server!.store.updateAgentSession(id, { surface: "cli", activeTerminalId: "offline-terminal" });
    const close = vi.spyOn(server!.ptys, "closeSession");
    const write = vi.spyOn(server!.ptys, "write");
    await expect(queue(select(remaining, interrupt(turnId)))).rejects.toThrow("聊天");
    await expect(queue(select(remaining, { kind: "send" }))).rejects.toThrow("聊天");
    expect(close).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(runs.map(r => r.req.prompt)).toEqual(["自然结束", "新回合"]);
  });

  it("rolls back queue consumption, pictures and message rows together and keeps the remaining queue paused", async () => {
    const { state, queue, messages, wait } = await setup();
    const runs = control();
    await queue({ action: "add", prompt: "稍后" });
    await queue({ action: "add", prompt: "", images: [image] });
    const selected = select(state().queue!.items[1], { kind: "send" });
    server!.store.db.exec(`CREATE TEMP TRIGGER fail_reply BEFORE INSERT ON session_messages WHEN NEW.role = 'assistant'
      BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
    expect((await queue(selected)).deliveryError).toContain("保留");
    expect(messages()).toEqual([]);
    expect(server!.store.db.prepare("SELECT count(*) AS n FROM session_images").get()?.n).toBe(0);
    expect(state().queue!.items).toHaveLength(2);
    server!.store.db.exec("DROP TRIGGER fail_reply");
    await expect(queue(selected)).rejects.toThrow("已变更");
    await queue(select(state().queue!.items[1], { kind: "send" }));
    expect(runs[0].req).toMatchObject({ prompt: "请查看附图。", images: [image] });
    runs[0].finish();
    await wait("idle");
    expect(state().queue).toMatchObject({ paused: true, items: [{ preview: "稍后" }] });
  });

  it("keeps in-flight input exclusive and waits for its acknowledgement when completion wins the race", async () => {
    const { queue, send, state, messages } = await setup();
    let accept!: (result: "accepted") => void;
    const reply = new Promise<"accepted">(resolve => { accept = resolve; });
    const steer = vi.fn(() => reply);
    const runs = control(steer);
    const { assistantMessage } = await send("继续工作");
    await queue({ action: "add", prompt: "等下一个回合" });
    await queue({ action: "add", prompt: "补充", images: [image] });
    const item = state().queue!.items[1];
    const op = select(item, { kind: "steer", turnId: assistantMessage.id });
    const delivery = queue(op);
    try {
      for (const action of ["remove", "edit", "resume"] as const)
        await expect(queue({ action, id: item.id })).rejects.toThrow("正在发送");
      await expect(queue(op)).rejects.toThrow("正在发送");
      runs[0].finish();
      await new Promise(resolve => setImmediate(resolve));
      expect(runs).toHaveLength(1);
    } finally { accept("accepted"); }
    await delivery;
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    expect(steer).toHaveBeenCalledTimes(1);
    expect(runs.map(r => r.req.prompt)).toEqual(["继续工作", "等下一个回合"]);
    const steered = messages().filter(m => m.steeredTo === assistantMessage.id);
    expect(steered).toMatchObject([{ content: "补充", imageCount: 1 }]);
    expect(state().queue).toBeUndefined();
  });

  it("does not replay a delivered instruction when recording its receipt fails", async () => {
    const { queue, send, state, messages, restart } = await setup();
    const steer = vi.fn<Steer>(async () => "accepted");
    control(steer);
    await send("原任务");
    server!.store.db.exec(`CREATE TEMP TRIGGER fail_steer BEFORE INSERT ON session_messages WHEN NEW.steered_to IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
    const op: QueueOperation = {
      action: "add", requestId: randomUUID(), prompt: "补充", images: [image],
      sendNow: { kind: "steer", turnId: state().turn!.id },
    };
    expect((await queue(op)).deliveryError).toContain("核对");
    await restart();
    expect((await queue(op)).duplicate).toBe(true);
    expect(state().queue).toMatchObject({ paused: true, items: [{ preview: "补充", unconfirmed: true, imageCount: 1 }] });
    await expect(queue({ action: "resume" })).rejects.toThrow("核对");
    expect(steer).toHaveBeenCalledTimes(1);
    expect(messages()).toHaveLength(2);
  });
});

describe("offline Codex transports", () => {
  it("steers only the matched app-server turn, preserving the partial reply, images, sandbox and manual approval", async () => {
    const { id, state, send, queue, messages, calls, wait } = await setup("codex", "ask");
    const { assistantMessage } = await send("等待审批");
    const turnId = assistantMessage.id;
    const target: SendNow = { kind: "steer", turnId };
    const approvals = () => server!.store.getSnapshot().agentApprovals!;
    await vi.waitFor(() => expect(approvals()).toHaveLength(1), { timeout: 6000 });
    const approval = approvals()[0];
    expect(state().turn?.action).toBeUndefined();
    const op: QueueOperation = { action: "add", prompt: "继续检查", images: [image], requestId: randomUUID(), sendNow: target };
    await expect(queue(op)).rejects.toThrow("回合");
    await expect(queue({ ...op, sendNow: interrupt(turnId) })).rejects.toThrow("回合");
    await queue({ action: "add", prompt: "稍后处理" });
    await queue({ action: "pause" });
    expect(approvals()).toEqual([approval]);
    await server!.executeCommand({ type: "agents.respond", id: approval.id, optionId: "decline" });
    await vi.waitFor(() => expect(state().turn?.action).toBe("steer"));
    await expect(queue({ ...op, sendNow: { kind: "steer", turnId: "other" } })).rejects.toThrow("回合");
    await expect(queue({ ...op, sendNow: interrupt(turnId) })).rejects.toThrow("回合");
    await queue(op);
    expect((await queue(op)).duplicate).toBe(true);
    expect(state()).toMatchObject({ status: "running", policy: "ask", turn: { id: turnId, action: "steer" } });
    expect(messages()).toMatchObject([
      { content: "等待审批" }, { content: "继续检查", steeredTo: turnId, imageCount: 1 },
      { id: turnId, status: "streaming", content: "已开始，已拒绝" },
    ]);
    expect(server!.store.getMessageImages(messages()[1].id)).toEqual([image]);
    const snap = server!.store.getSnapshot();
    expect(JSON.stringify(snap)).not.toContain(image.base64);
    expect(JSON.stringify(snap.recentEvents)).not.toContain("继续检查");
    await queue({ action: "add", prompt: "先结束后回执", requestId: randomUUID(), sendNow: target });
    await wait("idle");
    expect(state().queue).toMatchObject({ paused: true, items: [{ preview: "稍后处理" }] });
    expect(messages().at(-1)).toMatchObject({ id: turnId, status: "completed" });
    expect(state().lastMessage).toBe(messages().at(-1)?.content);
    expect(messages().filter(m => m.steeredTo === turnId)).toHaveLength(2);
    const frames = calls();
    expect(frames.filter(f => f.method === "turn/start")).toHaveLength(1);
    expect(frames.find(f => f.method === "thread/start").params).toMatchObject({
      sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user",
    });
    const steers = frames.filter(f => f.method === "turn/steer");
    expect(steers).toHaveLength(2);
    expect(steers[0].params).toEqual({
      threadId: "offline-thread", expectedTurnId: "offline-turn", clientUserMessageId: expect.any(String),
      input: [{ type: "text", text: "继续检查", text_elements: [] }, { type: "image", url: "data:image/png;base64," + image.base64 }],
    });
    expect(steers[0].params.clientUserMessageId).not.toBe(steers[1].params.clientUserMessageId);
  });

  it("leaves a rejected steer paused and editable without starting another turn or changing read-only policy", async () => {
    const { send, state, queue, messages, calls } = await setup("codex");
    await send("只读检查");
    await vi.waitFor(() => expect(state().turn?.action).toBe("steer"), { timeout: 6000 });
    const op: QueueOperation = {
      action: "add", prompt: "拒收", images: [image], requestId: randomUUID(),
      sendNow: { kind: "steer", turnId: state().turn!.id },
    };
    expect((await queue(op)).deliveryError).toContain("未接受");
    expect((await queue(op)).duplicate).toBe(true);
    expect(state()).toMatchObject({ status: "running", policy: "plan_readonly", queue: {
      paused: true, items: [{ preview: "拒收", imageCount: 1 }],
    } });
    const item = state().queue!.items[0];
    expect(item.unconfirmed).toBeUndefined();
    expect((await queue({ action: "edit", id: item.id })).prompt).toBe("拒收");
    expect(messages()).toHaveLength(2);
    expect(calls().filter(f => f.method === "turn/steer")).toHaveLength(1);
    expect(calls().find(f => f.method === "thread/start").params).toMatchObject({ approvalPolicy: "never", sandbox: "read-only" });
  });

  it("times out only the steer and lets the original task keep running", async () => {
    const { queue, state, send, calls } = await setup("codex");
    await send("继续处理");
    await vi.waitFor(() => expect(state().turn?.action).toBe("steer"), { timeout: 6000 });
    const turnId = state().turn!.id;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const delivery = queue({ action: "add", prompt: "无回执", requestId: randomUUID(), sendNow: { kind: "steer", turnId } });
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await delivery).deliveryError).toContain("核对");
    } finally { vi.useRealTimers(); }
    await vi.waitFor(() => expect(calls().filter(f => f.method === "turn/steer")).toHaveLength(1));
    expect(state()).toMatchObject({
      status: "running", turn: { id: turnId, action: undefined },
      queue: { paused: true, items: [{ preview: "无回执", unconfirmed: true }] },
    });
  });

  it("allows pause and explicit stop while a receipt is outstanding, without replaying either item", async () => {
    const { id, queue, state, send, wait, calls } = await setup("codex");
    await send("尚在运行");
    await vi.waitFor(() => expect(state().turn?.action).toBe("steer"), { timeout: 6000 });
    const turnId = state().turn!.id;
    await queue({ action: "add", prompt: "等候" });
    const delivery = queue({ action: "add", prompt: "无回执", requestId: randomUUID(), sendNow: { kind: "steer", turnId } });
    await vi.waitFor(() => expect(calls().filter(f => f.method === "turn/steer")).toHaveLength(1));
    await queue({ action: "pause" });
    expect(state().queue?.paused).toBe(true);
    expect(await server!.executeCommand({ type: "session.abort", sessionId: id, turnId })).toEqual({ aborted: true });
    expect((await delivery).deliveryError).toContain("核对");
    await wait("idle");
    expect(state().queue).toMatchObject({ paused: true, items: [{ preview: "等候" }, { preview: "无回执", unconfirmed: true }] });
    expect(calls().filter(f => f.method === "turn/start")).toHaveLength(1);
  });

  it.each(["错误回执", "断开连接"])("quarantines an ambiguous receipt across restart until checked (%s)", async prompt => {
    const { queue, send, id, state, messages, calls, restart, wait } = await setup("codex");
    await send("检查");
    await vi.waitFor(() => expect(state().turn?.action).toBe("steer"), { timeout: 6000 });
    const op: QueueOperation = {
      action: "add", requestId: randomUUID(), prompt, images: [image],
      sendNow: { kind: "steer", turnId: state().turn!.id },
    };
    expect((await queue(op)).deliveryError).toContain("回执");
    if (prompt === "断开连接") await wait("error");
    else expect(state().status).toBe("running");
    await restart();
    expect((await queue(op)).duplicate).toBe(true);
    expect(state().queue).toMatchObject({ paused: true, items: [{ preview: prompt, imageCount: 1, unconfirmed: true }] });
    const item = state().queue!.items[0];
    await expect(queue({ action: "resume" })).rejects.toThrow("核对");
    await expect(queue(select(item, { kind: "send" }))).rejects.toThrow("已变更");
    await expect(queue({ action: "edit", id: item.id })).rejects.toThrow("核对");
    expect(calls().filter(f => f.method === "turn/steer")).toHaveLength(1);
    expect(messages().filter(m => m.content === prompt)).toHaveLength(0);
    await queue({ action: "requeue", id: item.id, revision: item.revision!, confirmed: true });
    expect(state().queue?.paused).toBe(true);
    await expect(queue(select(item, { kind: "send" }))).rejects.toThrow("已变更");
    await queue({ action: "save", id: item.id, original: prompt, prompt: "直接完成" });
    await queue({ action: "resume" });
    await wait("idle");
    const recovered = messages().find(m => m.content === "直接完成")!;
    expect(server!.store.getMessageImages(recovered.id)).toEqual([image]);
    expect(state().queue).toBeUndefined();
    expect(server!.store.getAgentSession(id)?.providerSessionId).toBe("offline-thread");
  });

  it("does not steer or alter permissions on exec and waits for the original child to close", async () => {
    const { send, state, queue, messages, calls, wait } = await setup("codex", "worktree_write");
    await send("等待中断");
    await vi.waitFor(() => expect(state().providerSessionId).toBe("offline-thread"), { timeout: 6000 });
    const turnId = state().turn!.id;
    expect(state().turn?.action).toBe("interrupt");
    await queue({ action: "add", prompt: "只发一次" });
    const item = state().queue!.items[0];
    await expect(queue(select(item, { kind: "steer", turnId }))).rejects.toThrow("回合");
    await queue(select(item, interrupt(turnId)));
    await wait("idle");
    expect(calls().map(f => f.prompt)).toEqual(["等待中断", "只发一次"]);
    expect(calls()[1].args).toEqual(expect.arrayContaining(["exec", "workspace-write", "resume", "offline-thread"]));
    expect(messages().map(m => m.status)).toEqual(["completed", "aborted", "completed", "completed"]);
    expect(state().policy).toBe("worktree_write");
  });
});
