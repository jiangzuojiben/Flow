import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { contextUsage, type AgentStreamEvent } from "@flow/shared";
import { MockAgentAdapter } from "../adapters/cliAdapters.js";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { TranscriptResolver } from "./transcriptResolver.js";

let runtime: FlowServerHandle | undefined;
const roots: string[] = [];
function temp() {
  const root = mkdtempSync(join(tmpdir(), "flow-context-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
});

it("scopes live readings to one turn, restores snapshots, and invalidates on abort, model and surface changes", async () => {
  const dataDir = temp();
  vi.stubEnv("CODEX_HOME", dataDir);
  const server = runtime = await createFlowServer({ dataDir, port: 0 });
  const { mainWorktree } = await server.executeCommand({ type: "project.import", repoPath: temp() });
  const create = async () => (await server.sessions.createSession({ worktreeId: mainWorktree.id, providerId: "mock" })).session;
  const a = await create(), b = await create();
  const turns: { emit: (event: AgentStreamEvent) => void; finish: () => void }[] = [];
  vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementation((req, emit, signal) =>
    new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("stop")), { once: true });
      turns.push({ emit, finish: () => resolve({ outputText: "ok", exitCode: 0, durationMs: 1, providerSessionId: req.providerSessionId }) });
    }));
  const read = (id: string) => runtime!.store.getSnapshot().agentSessions.find(s => s.id === id)!;
  const usage = contextUsage(1234, 4000, false);
  const report = { type: "context_usage" as const, providerSessionId: a.providerSessionId!, usage };
  await server.sessions.sendMessage(a.id, "a");
  await server.sessions.sendMessage(b.id, "b");
  const published = vi.fn();
  const unsubscribe = server.store.subscribe(published);
  const withExtra = { ...usage!, metadata: "discard" };
  turns[0].emit({ ...report, usage: withExtra });
  turns[0].emit(report);
  turns[1].emit(report);
  expect(published).toHaveBeenCalledTimes(1);
  expect(server.store.db.prepare("SELECT context_usage_json FROM agent_sessions WHERE id = ?").get(a.id)?.context_usage_json)
    .toBe(JSON.stringify(usage));
  unsubscribe();
  expect(read(a.id).contextUsage).toEqual(usage);
  expect(read(b.id).contextUsage).toBeUndefined();
  turns[1].emit({ ...report, providerSessionId: b.providerSessionId! });
  server.sessions.abortTurn(b.id);
  turns[0].finish();
  await vi.waitFor(() => expect([read(a.id).status, read(b.id).status]).toEqual(["idle", "idle"]));
  expect(read(b.id).contextUsage).toBeUndefined();
  await server.sessions.sendMessage(a.id, "next");
  turns[0].emit(report);
  expect(read(a.id).contextUsage).toBeUndefined();
  turns[2].emit(report);
  turns[2].emit({ ...report, usage: undefined });
  expect(read(a.id).contextUsage).toBeUndefined();
  turns[2].emit(report);
  turns[2].finish();
  await vi.waitFor(() => expect(read(a.id).status).toBe("idle"));
  await server.close();
  runtime = await createFlowServer({ dataDir, port: 0 });
  expect(read(a.id).contextUsage).toEqual(usage);
  runtime.sessions.updateSession({ type: "session.update", sessionId: a.id, title: "new" });
  expect(read(a.id).contextUsage).toEqual(usage);
  runtime.sessions.updateSession({ type: "session.update", sessionId: a.id, model: "different" });
  expect(read(a.id).contextUsage).toBeUndefined();
  runtime.store.updateAgentSession(a.id, { contextUsage: usage });
  runtime.store.updateAgentSession(a.id, { surface: "cli" });
  expect(read(a.id).contextUsage).toBeUndefined();
});

it("opens old databases, ignores malformed readings and clears interrupted turns", async () => {
  const dataDir = temp();
  vi.stubEnv("CODEX_HOME", dataDir);
  runtime = await createFlowServer({ dataDir, port: 0 });
  const { mainWorktree } = await runtime.executeCommand({ type: "project.import", repoPath: temp() });
  const { session } = await runtime.sessions.createSession({ worktreeId: mainWorktree.id, providerId: "mock" });
  await runtime.close();
  const old = new DatabaseSync(join(dataDir, "state.sqlite"));
  old.exec("ALTER TABLE agent_sessions DROP COLUMN context_usage_json");
  old.close();
  runtime = await createFlowServer({ dataDir, port: 0 });
  const { store } = runtime;
  expect(store.getAgentSession(session.id)?.contextUsage).toBeUndefined();
  store.db.exec("UPDATE agent_sessions SET context_usage_json = 'broken'");
  expect(store.getAgentSession(session.id)?.contextUsage).toBeUndefined();
  const published = vi.fn();
  const unsubscribe = store.subscribe(published);
  const extra = { usedTokens: 20, windowTokens: 1000, estimated: true, providerData: "discard" };
  store.updateAgentSession(session.id, { contextUsage: extra });
  expect(published.mock.calls[0][0].payload).toEqual({ contextUsage: contextUsage(20, 1000, true) });
  unsubscribe();
  const invalid = store.updateAgentSession(session.id, { contextUsage: { ...extra, windowTokens: 0 } });
  expect(invalid.contextUsage).toBeUndefined();
  store.updateAgentSession(session.id, { status: "running", contextUsage: contextUsage(21, 1000, true) });
  store.recoverInterruptedWork(() => {});
  expect(store.getAgentSession(session.id)?.contextUsage).toBeUndefined();
});

it("takes only the matching fresh Codex rollout reading and forgets it at compaction", () => {
  const root = temp(), cwd = temp();
  mkdirSync(join(root, "sessions"));
  const file = join(root, "sessions", "session.jsonl");
  const resolver = new TranscriptResolver(root);
  const startedAt = Date.now();
  const currentTurn = { prompt: "continue", model: "offline", startedAt };
  const params = { providerId: "codex" as const, cwd, providerSessionId: "session", currentTurn, env: { CODEX_HOME: root } };
  const rows = [
    { type: "session_meta", payload: { id: "session", cwd } },
    { type: "turn_context", payload: { model: "offline" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ text: "continue" }] } },
    { type: "event_msg", payload: { type: "token_count", info: {
      total_token_usage: { total_tokens: 800000 }, last_token_usage: { total_tokens: 555 }, model_context_window: 1000,
    } } },
  ];
  const write = (extra: object[] = []) => writeFileSync(file, [...rows, ...extra].map(row =>
    JSON.stringify({ timestamp: new Date(startedAt).toISOString(), ...row })).join("\n"));
  write();
  expect(resolver.resolveAndParse(params)?.contextUsage).toEqual(contextUsage(555, 1000, false));
  for (const patch of [{ prompt: "other" }, { model: "changed" }, { startedAt: startedAt + 1 }]) {
    expect(resolver.resolveAndParse({ ...params, currentTurn: { ...currentTurn, ...patch } })?.contextUsage).toBeUndefined();
  }
  expect(resolver.resolveAndParse({ ...params, cwd: root })).toBeNull();
  expect(resolver.resolveAndParse({ ...params, currentTurn: undefined })?.contextUsage).toBeUndefined();
  write([{ type: "turn_context", payload: { model: "offline", cwd: root } }, rows[2], rows[3]]);
  expect(resolver.resolveAndParse(params)?.contextUsage).toBeUndefined();
  write([{ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 3000 } } } }]);
  expect(resolver.resolveAndParse(params)?.contextUsage).toBeUndefined();
  write([{ type: "event_msg", payload: { type: "context_compacted" } }]);
  expect(resolver.resolveAndParse(params)?.contextUsage).toBeUndefined();
});
