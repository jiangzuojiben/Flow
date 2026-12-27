// Optional offline protocol check against a Codex executable supplied explicitly.
// No inherited credentials, shared daemon, real checkout or model endpoint.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { createFlowServer } from "../apps/server/dist/server.js";
import { importFixture, isolateCli } from "./fixtures/isolatedCli.mjs";

const executable = process.argv[2];
assert.ok(executable && isAbsolute(executable) && !/["%\r\n]/.test(executable), "Pass an absolute path to the native Codex executable");
const parent = resolve("output");
mkdirSync(parent, { recursive: true });
const root = mkdtempSync(join(parent, "flow-codex-fork-check-"));
const home = join(root, "home"), cwd = join(root, "fixture"), codex = join(home, ".codex");
mkdirSync(codex, { recursive: true });
mkdirSync(cwd);
const inputs = [];
const endpoint = createServer(async (request, response) => {
  if (request.method !== "POST" || !request.url.endsWith("/responses")) return response.writeHead(404).end();
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const { input } = JSON.parse(Buffer.concat(chunks));
  inputs.push(JSON.stringify(input));
  const id = "resp_" + inputs.length;
  const item = { id: "msg_" + id, type: "message", role: "assistant", content: [] };
  const text = "offline_reply_" + inputs.length;
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const event = (type, fields) => response.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n");
  event("response.created", { response: { id, status: "in_progress" } });
  event("response.output_item.added", { output_index: 0, item });
  event("response.output_text.delta", { output_index: 0, item_id: item.id, content_index: 0, delta: text });
  item.content.push({ type: "output_text", text });
  event("response.output_item.done", { output_index: 0, item });
  event("response.completed", { response: { id, status: "completed", output: [item],
    usage: { input_tokens: 2, output_tokens: 4, total_tokens: 6 } } });
  response.end();
});
let runtime;
try {
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  isolateCli(home, { CODEX_HOME: codex });
  writeFileSync(join(codex, "config.toml"), `model_provider = "flow-local"
model = "gpt-5.3-codex"
check_for_update_on_startup = false
[model_providers.flow-local]
name = "Offline fixture"
base_url = "http://127.0.0.1:${endpoint.address().port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[analytics]
enabled = false
[projects.${JSON.stringify(cwd)}]
trust_level = "trusted"
`);
  const win = process.platform === "win32";
  const file = join(root, win ? "isolated.cmd" : "isolated");
  writeFileSync(file, win
    ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${executable}" --no-daemon %*\r\n`
    : `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' --no-daemon "$@"\n`, { mode: 0o755 });
  runtime = await createFlowServer({ port: 0, dataDir: join(root, "runtime") });
  const cmd = runtime.executeCommand;
  const wt = await importFixture(cmd, cwd);
  const { agents } = await cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch: { command: file } } });
  assert.equal(agents.find(a => a.providerId === "codex").binaryPath, file);
  async function send(sessionId, prompt) {
    const count = inputs.length;
    const { assistantMessage } = await cmd({ type: "session.send", sessionId, prompt });
    const current = () => runtime.store.getAgentSession(sessionId);
    const deadline = Date.now() + 25_000;
    while (current().status === "running" && Date.now() < deadline) await pause(50);
    assert.equal(current().status, "idle", current().lastError ?? "Turn did not finish");
    assert.equal(inputs.length, count + 1);
    return assistantMessage.id;
  }
  // --auto additionally requires an already provisioned workspace-write
  // sandbox. An unconfigured Windows app-server can only return readOnly.
  const policies = ["ask", "worktree_write", "plan_readonly"];
  if (process.argv.includes("--auto")) policies.push("auto");
  for (const policy of policies) {
    const { session } = await cmd({ type: "session.create", worktreeId: wt.id, surface: "chat", providerId: "codex", policy });
    await send(session.id, "keep_one");
    const firstReply = runtime.sessions.listMessages(session.id).at(-1).content;
    assert.ok(firstReply);
    const messageId = await send(session.id, "keep_two");
    const reply = runtime.sessions.listMessages(session.id).at(-1).content;
    assert.ok(reply);
    await send(session.id, "only_parent");
    const later = runtime.sessions.listMessages(session.id).at(-1).content;
    const count = inputs.length;
    const request = { type: "session.fork", sessionId: session.id, messageId, requestId: crypto.randomUUID() };
    let verifiedId;
    if (policy === "ask") {
      runtime.store.db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON session_forks
        BEGIN SELECT RAISE(ABORT, 'test rollback'); END`);
      await assert.rejects(cmd(request), /重新核验该副本/);
      runtime.store.db.exec("DROP TRIGGER fail_receipt");
      verifiedId = runtime.store.db.prepare("SELECT verified_id FROM codex_fork_attempts WHERE request_id = ?")
        .get(request.requestId)?.verified_id;
      assert.ok(verifiedId);
    }
    const { session: child } = await cmd(request);
    if (verifiedId) assert.equal(child.providerSessionId, verifiedId);
    assert.equal(inputs.length, count, "Forking should not send a model request");
    assert.notEqual(child.providerSessionId, runtime.store.getAgentSession(session.id).providerSessionId);
    assert.equal(runtime.sessions.syncTranscriptFromDisk(child.id).importedCount, 0);
    await send(child.id, "only_child");
    assert.equal(runtime.store.getAgentSession(child.id).providerSessionId, child.providerSessionId);
    assert.equal(runtime.sessions.syncTranscriptFromDisk(child.id).importedCount, 0);
    const input = inputs.at(-1);
    assert.ok(input.includes("keep_one") && input.includes(firstReply) && input.includes("keep_two") &&
      input.includes(reply) && input.includes("only_child"));
    assert.ok(!input.includes("only_parent") && !input.includes(later));
    await send(session.id, "parent_continues");
    assert.ok(inputs.at(-1).includes("only_parent") && !inputs.at(-1).includes("only_child"));
    console.log("Codex local fork passed ·", policy, "· verified both model inputs");
  }
} finally {
  await runtime?.close();
  endpoint.closeAllConnections();
  endpoint.close();
  await rm(root, { force: true, recursive: true, maxRetries: 12, retryDelay: 150 });
}
