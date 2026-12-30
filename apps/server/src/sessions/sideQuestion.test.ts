import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { messageRevision } from "@flow/shared";
import { MockAgentAdapter } from "../adapters/cliAdapters.js";
import { PluginAgentBridge } from "../plugins/agentBridge.js";
import { createFlowServer, type FlowServerHandle } from "../server.js";

let runtime: FlowServerHandle | undefined;
let root: string;

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  vi.restoreAllMocks();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
});

async function setup() {
  root = mkdtempSync(join(tmpdir(), "flow-side-"));
  const repoPath = join(root, "project");
  mkdirSync(repoPath);
  const server = runtime = await createFlowServer({ dataDir: join(root, "runtime"), port: 0 });
  const run = server.executeCommand;
  const { mainWorktree } = await run({ type: "project.import", repoPath });
  const { session } = await run({
    type: "session.create", providerId: "mock", worktreeId: mainWorktree.id, surface: "chat", policy: "worktree_write",
  });
  const { store } = server;
  for (const [id, content] of [["before", "前文"], ["hidden", "系统内容"], ["anchor", "**摘录** 原回答 · 样本18"], ["later", "后文"]]) {
    store.insertSessionMessage({
      id, sessionId: session.id, role: id === "anchor" ? "assistant" : id === "hidden" ? "system" : "user", source: "chat", status: "completed",
      content, thinking: "隐藏思考", toolEvents: [], createdAt: new Date().toISOString(),
    });
  }
  const context = {
    sessionId: session.id, messageId: "anchor", excerpt: "摘录", providerId: "mock" as const, model: "side-test",
    history: [{ question: "第一问", answer: "第一答" }],
  };
  const ask = { ...context, type: "session.sideQuestion" as const, question: "再问" };
  const stream = (signal?: AbortSignal) => fetch("http://127.0.0.1:" + server.port + "/api/command", {
    method: "POST", headers: { Accept: "application/x-ndjson", "Content-Type": "application/json" },
    body: JSON.stringify({ ...ask, policy: "full-access", providerSessionId: session.providerSessionId }), signal,
  });
  return { server, store, run, session, context, ask, stream };
}

it("requires an explicit scope on the dedicated endpoint before invoking an adapter", async () => {
  const { server, ask, context, session, store } = await setup();
  const calls = vi.spyOn(MockAgentAdapter.prototype, "runTurn");
  const openPlugins = vi.spyOn(PluginAgentBridge.prototype, "open");
  const post = (command: object) => fetch("http://127.0.0.1:" + server.port + "/api/command/scoped", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command),
  });
  for (const cmd of [ask, { ...context, type: "session.promoteSideQuestion" },
    { type: "ticket.split.propose", projectId: session.projectId, worktreeId: session.worktreeId, sessionId: session.id },
    { type: "session.send", sessionId: session.id, prompt: "非范围请求" }]) {
    const response = await post(cmd);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ ok: false, error: "请选择有效的发送范围。" });
  }
  expect(calls).not.toHaveBeenCalled();
  expect(store.getSnapshot().agentSessions).toHaveLength(1);
  const valid = await post({ ...ask, scope: "excerpt" });
  expect(valid.status).toBe(200);
  expect(await valid.json()).toMatchObject({ ok: true });
  expect(calls).toHaveBeenCalledOnce();
  expect(openPlugins).not.toHaveBeenCalled();
  expect(calls.mock.calls[0][0].pluginMcp).toBeUndefined();
  expect(calls.mock.calls[0][0].prompt).not.toMatch(/前文|样本18|后文/);
});

it("streams only answer text in isolation while the main turn remains active", async () => {
  const { store, session, stream, run } = await setup();
  let finish!: () => void;
  const completed = new Promise<void>(resolve => { finish = resolve; });
  const calls = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementation(async (req, emit, signal) => {
    if (req.sessionId === session.id) {
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      throw new Error("stopped");
    }
    emit({ type: "thinking_delta", text: "隐藏思考" });
    emit({ type: "text_delta", text: "部分" });
    await Promise.race([completed, new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))]);
    emit({ type: "text_delta", text: "回答" });
    return { outputText: "部分回答", exitCode: 0, durationMs: 1 };
  });
  await run({ type: "session.send", sessionId: session.id, prompt: "主会话运行中" });
  const before = store.listSessionMessages(session.id);
  const reader = (await stream()).body!.pipeThrough(new TextDecoderStream()).getReader();
  const first = (await reader.read()).value!;
  finish();
  expect(JSON.parse(first)).toEqual({ delta: "部分" });
  let rest = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    rest += value;
  }
  expect(rest.trim().split("\n").map(line => JSON.parse(line))).toEqual([{ delta: "回答" }, { result: { answer: "部分回答" } }]);
  const side = calls.mock.calls[1][0];
  expect(side).toMatchObject({ policy: "plan_readonly", model: "side-test", ephemeral: true, readOnly: true });
  expect(side.sessionId).not.toBe(session.id);
  expect(side.providerSessionId).toBeUndefined();
  for (const text of ["摘录", "第一问", "第一答", "再问"]) expect(side.prompt).toContain(text);
  expect(side.prompt).not.toMatch(/前文|原回答|样本18|隐藏思考|后文|主会话运行中/);
  expect(store.listSessionMessages(session.id)).toEqual(before);
  expect(store.getAgentSession(session.id)).toMatchObject({ status: "running", providerSessionId: session.providerSessionId });
  expect(store.getSnapshot().agentSessions).toHaveLength(1);
});

it.each(["excerpt", "history"] as const)("uses %s for the first question, follow-up, promotion and continuation", async scope => {
  const { run, store, session, ask, context } = await setup();
  const calls = vi.spyOn(MockAgentAdapter.prototype, "runTurn");
  const source = { projectId: session.projectId, worktreeId: session.worktreeId, revision: messageRevision(store.getReply("anchor")) };
  const outside = /系统内容|后文|隐藏思考|主草稿/;
  const check = (text: string) => {
    expect(text).toContain("摘录");
    expect(text).not.toMatch(outside);
    expect(text.includes("前文")).toBe(scope === "history");
    expect(text.includes("样本18")).toBe(scope === "history");
  };
  const first = { ...ask, scope, source, history: [], question: "第一问", draft: "主草稿" };
  const loadTranscript = vi.spyOn(store, "listSessionMessages");
  const { answer } = await run(first);
  if (scope === "excerpt") expect(loadTranscript).not.toHaveBeenCalledWith(session.id);
  check(calls.mock.calls[0][0].prompt);
  const history = [{ scope, question: first.question, answer }];
  await run({ ...ask, scope, source, history });
  check(calls.mock.calls[1][0].prompt);
  expect(calls.mock.calls[1][0].prompt).toContain("第一问");
  expect(calls.mock.calls[0][0].sessionId).not.toBe(calls.mock.calls[1][0].sessionId);
  expect(readdirSync(join(root, "runtime", "mock-transcripts")).filter(file => file.endsWith(".jsonl"))).toEqual([]);
  const { session: child } = await run({ ...context, scope, source, history, type: "session.promoteSideQuestion" });
  if (scope === "excerpt") expect(loadTranscript).not.toHaveBeenCalledWith(session.id);
  const records = store.listSessionMessages(child.id);
  check(records.map(m => m.content).join("\n"));
  expect(records.every(m => !m.thinking && !m.toolEvents.length && !m.imageCount)).toBe(true);
  expect(child.providerSessionId).toBeUndefined();
  expect(calls).toHaveBeenCalledTimes(2);
  await run({ type: "session.send", sessionId: child.id, prompt: "升级后续问" });
  check(calls.mock.calls[2][0].prompt);
  expect(calls.mock.calls[2][0].policy).toBe("plan_readonly");
});

it("fails closed on a changed or foreign selection, scope mismatch and non-completed anchors", async () => {
  const { run, store, session, ask } = await setup();
  const calls = vi.spyOn(MockAgentAdapter.prototype, "runTurn");
  const source = { projectId: session.projectId, worktreeId: session.worktreeId, revision: messageRevision(store.getReply("anchor")) };
  await expect(run({ ...ask, source: { ...source, projectId: "other" } })).rejects.toThrow("原聊天");
  await expect(run({ ...ask, excerpt: "主草稿" })).rejects.toThrow("原消息");
  await expect(run({ ...ask, scope: "all" as "history" })).rejects.toThrow("范围");
  await expect(run({ ...ask, history: [{ question: "此前", answer: "样本18", scope: "history" }] })).rejects.toThrow("记录");
  store.updateSessionMessage("anchor", { content: "**摘录** 改动" });
  await expect(run({ ...ask, source })).rejects.toThrow("原消息");
  await expect(run({ ...ask, source, type: "session.promoteSideQuestion" })).rejects.toThrow("原消息");
  store.updateSessionMessage("anchor", { status: "streaming" });
  await expect(run(ask)).rejects.toThrow("原消息");
  expect(calls).not.toHaveBeenCalled();
  expect(store.getSnapshot().agentSessions).toHaveLength(1);
});

it("rejects invalid anchors and unsupported policies, cancels on disconnect, and promotes only on explicit request", async () => {
  const { run, store, session, ask, context, stream } = await setup();
  const calls = vi.spyOn(MockAgentAdapter.prototype, "runTurn");
  await expect(run({ ...ask, messageId: "foreign" })).rejects.toThrow("原消息");
  await expect(run({ ...ask, providerId: "antigravity" })).rejects.toThrow("只读");
  await expect(run({ ...ask, question: " " })).rejects.toThrow("追问");
  await expect(run({ ...ask, model: "--unsafe" })).rejects.toThrow("模型");
  expect(calls).not.toHaveBeenCalled();
  calls.mockImplementationOnce(async (_, emit, signal) => {
    emit({ type: "text_delta", text: "未完成" });
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    throw new Error("stopped");
  });
  const cancel = new AbortController();
  await stream(cancel.signal);
  cancel.abort();
  await vi.waitFor(() => expect(calls.mock.calls[0][2].aborted).toBe(true));
  const before = store.listSessionMessages(session.id);
  const { session: child } = await run({ ...context, type: "session.promoteSideQuestion" });
  expect(child.id).not.toBe(session.id);
  expect(child).toMatchObject({ policy: "plan_readonly", surface: "chat", model: context.model });
  const promoted = store.listSessionMessages(child.id);
  expect(promoted.map(m => m.role)).toEqual(["user", "assistant"]);
  expect(promoted[0].content).toContain("摘录");
  expect(promoted[0].content).not.toMatch(/前文|样本18|后文/);
  expect(promoted[1].content).toBe("第一答");
  await run({ type: "session.send", sessionId: child.id, prompt: "续聊" });
  expect(calls.mock.calls.at(-1)![0].prompt).toMatch(/第一问.*第一答[\s\S]*续聊/);
  expect(store.listSessionMessages(session.id)).toEqual(before);
});
