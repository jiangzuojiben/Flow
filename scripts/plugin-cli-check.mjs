// Optional protocol test with the installed executables, isolated profiles and
// loopback Responses/Messages fixtures. No user account or model traffic.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { importFixture, isolateCli } from "./fixtures/isolatedCli.mjs";

const packaged = process.argv.includes("--packaged");
const server = packaged ? pathToFileURL(resolve(process.env.FLOW_PACKAGE_DIR || "release/win-unpacked",
  "resources/server/dist/server.js")) : new URL("../apps/server/dist/server.js", import.meta.url);
const { createFlowServer } = await import(server.href);
const claude = process.argv.includes("--claude");
const readonly = process.argv.includes("--readonly");
const providerId = claude ? "claude" : "codex";
const root = mkdtempSync(join(tmpdir(), "flow-mcp-" + providerId + "-"));
const home = join(root, "home"), codex = join(home, ".codex"), cwd = join(root, "project");
const secret = "local-credential-for-offline-test";
let runtime, called = 0, received = 0, requested = 0;
const pluginFetch = async (url, init) => {
  assert.equal(url, "https://mcp.meshy.ai/mcp");
  assert.equal(init.headers.authorization, "Bearer " + secret);
  const { id, method, params } = JSON.parse(init.body);
  const reply = result => Response.json({ id, jsonrpc: "2.0", result });
  if (method === "initialize") return reply({ protocolVersion: "2025-11-25" });
  if (method === "notifications/initialized") return new Response(null, { status: 202 });
  if (method === "tools/list") return reply({ tools: ["get_balance", "text_to_3d_preview"].map(name =>
    ({ name, inputSchema: { type: "object", properties: {} } })) });
  assert.equal(method, "tools/call");
  assert.equal(params.name, "get_balance");
  called++;
  return reply({ structuredContent: { balance: 318 } });
};
function messages(request, res) {
  const tool = request.tools?.find(t => t.name?.endsWith("meshy__get_balance"));
  const first = request.stream && tool && !requested;
  if (first) { console.log("Exposed", tool.name); requested++; }
  if (JSON.stringify(request.messages).includes('"balance"') || JSON.stringify(request.messages).includes("318")) {
    const blocks = request.messages.flatMap(m => Array.isArray(m.content) ? m.content : []);
    if (blocks.some(b => b.type === "tool_result" && JSON.stringify(b).includes("318"))) received++;
  }
  const text = received ? "已读取离线余额 318" : "未收到工具结果";
  const message = { id: "msg_flow_" + requested, model: request.model, role: "assistant", type: "message", content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 } };
  if (!request.stream) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ...message, content: [{ type: "text", text }], stop_reason: "end_turn" }));
  }
  const block = first ? { type: "tool_use", id: "toolu_balance", name: tool.name, input: {} } : { type: "text", text: "" };
  const event = (type, data) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  event("message_start", { message });
  event("content_block_start", { index: 0, content_block: block });
  event("content_block_delta", { index: 0, delta: first ? { type: "input_json_delta", partial_json: "{}" } : { type: "text_delta", text } });
  event("content_block_stop", { index: 0 });
  event("message_delta", { delta: { stop_reason: first ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 6 } });
  event("message_stop", {});
  res.end();
}
const endpoint = createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  if (req.method !== "POST" || path !== (claude ? "/v1/messages" : "/v1/responses")) return res.writeHead(404).end();
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString();
  const request = JSON.parse(raw);
  assert(!raw.includes(secret));
  if (claude) return messages(request, res);
  const id = "resp_local_" + (++requested);
  const tools = (request.tools ?? []).flatMap(t => t.type === "namespace"
    ? t.tools.map(inner => ({ ...inner, namespace: t.name })) : t);
  const tool = tools.find(t => t.name?.endsWith("meshy__get_balance"));
  if (readonly) assert(!tools.some(t => t.name?.endsWith("meshy__text_to_3d_preview")));
  const output = request.input.find(entry => entry.type === "function_call_output" && entry.call_id === "balance_call");
  if (output && JSON.stringify(output).includes("318")) received++;
  if (requested === 1) console.log("Exposed", tools.filter(t => t.name?.includes("meshy")).map(t => [t.namespace, t.name]));
  const first = tool && !output && requested === 1;
  const item = first ? { type: "function_call", id: "fc_" + id, name: tool.name, namespace: tool.namespace,
    call_id: "balance_call", arguments: "{}" } : { type: "message", id: "msg_" + id, role: "assistant", content: [] };
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const event = (type, data) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
  event("response.created", { response: { id, status: "in_progress" } });
  if (!first) {
    const text = received ? "已读取离线余额 318" : "未收到工具结果";
    event("response.output_item.added", { output_index: 0, item });
    event("response.output_text.delta", { output_index: 0, item_id: item.id, content_index: 0, delta: text });
    item.content.push({ type: "output_text", text });
  }
  event("response.output_item.done", { output_index: 0, item });
  event("response.completed", { response: { id, status: "completed", output: [item],
    usage: { input_tokens: 2, output_tokens: 4, total_tokens: 6 } } });
  res.end();
});

try {
  mkdirSync(codex, { recursive: true });
  mkdirSync(cwd);
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  writeFileSync(join(codex, "config.toml"), `model_provider = "local"
model = "gpt-5.3-codex"
check_for_update_on_startup = false
[model_providers.local]
name = "Local fixture"
base_url = "http://127.0.0.1:${endpoint.address().port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[analytics]
enabled = false
[projects.${JSON.stringify(cwd)}]
trust_level = "trusted"
`);
  const claudeHome = join(home, ".claude");
  mkdirSync(claudeHome);
  writeFileSync(join(claudeHome, ".claude.json"), JSON.stringify({
    hasCompletedOnboarding: true, theme: "dark", projects: { [cwd.replaceAll("\\", "/")]: { hasTrustDialogAccepted: true } },
  }));
  const gitBash = join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe");
  isolateCli(home, { CODEX_HOME: codex, GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0",
    CLAUDE_CONFIG_DIR: claudeHome, ANTHROPIC_AUTH_TOKEN: "flow-local-fixture",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:" + endpoint.address().port, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", ENABLE_TOOL_SEARCH: "false",
    ...(process.platform === "win32" && existsSync(gitBash) ? { CLAUDE_CODE_GIT_BASH_PATH: gitBash } : {}),
  });
  runtime = await createFlowServer({ port: 0, dataDir: join(root, "runtime"), pluginFetch });
  const cmd = runtime.executeCommand;
  const wt = await importFixture(cmd, cwd);
  const { endpoint: url, fingerprint } = await cmd({ type: "plugin.enable", id: "meshy" });
  const auth = await fetch("http://127.0.0.1:" + runtime.port + "/api/plugins/key", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "meshy", key: secret, fingerprint, endpoint: url }),
  });
  assert.equal((await auth.json()).ok, true);
  if (claude) await cmd({ type: "agents.update", change: { kind: "profile", id: providerId, patch: {
    args: "--setting-sources user --strict-mcp-config", permission: "ask",
  } } });
  const { session } = await cmd({ type: "session.create", worktreeId: wt.id, providerId, surface: "chat",
    policy: readonly ? "plan_readonly" : process.argv.includes("--exec") ? "worktree_write" : "ask",
    ...(!claude && { model: "gpt-5.3-codex", effort: "medium" }) });
  await cmd({ type: "session.send", sessionId: session.id, prompt: "仅查询测试余额" });
  const get = () => runtime.store.getAgentSession(session.id);
  const until = Date.now() + 30000;
  while (get().status === "running" && Date.now() < until) {
    const approval = runtime.store.getSnapshot().agentApprovals?.[0];
    if (approval) {
      assert(claude && approval.title.includes("mcp__flow_plugins__meshy__get_balance"));
      await cmd({ type: "agents.respond", id: approval.id, optionId: "allow" });
    }
    await pause(50);
  }
  assert.equal(get().status, "idle", get().lastError || "CLI did not finish");
  assert.equal(called, 1, "Expected exactly one Meshy call");
  assert.ok(received, "CLI did not relay the result");
  assert.match(runtime.sessions.listMessages(session.id).at(-1).content, /318/);
  const { logs } = await cmd({ type: "plugin.logs", id: "meshy" });
  assert.equal(logs[0].sessionId, session.id);
  assert.equal(logs[0].worktreeId, wt.id);
  assert.equal(logs[0].status, "ok");
  console.log("Installed", providerId, session.policy, packaged ? "→ packaged" : "→ development",
    "Flow stdio MCP → offline Meshy → chat passed.");
} finally {
  await runtime?.close();
  endpoint.closeAllConnections();
  endpoint.close();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
