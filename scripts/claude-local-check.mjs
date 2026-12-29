// Optional compatibility check. Claude Code's Messages API is served only
// by this loopback fixture, with a disposable home and a dummy API key.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { createFlowServer } from "../apps/server/dist/server.js";
import { checkCliHistory, checkNativeTerminal, fixtureRule, importFixture, isolateCli } from "./fixtures/isolatedCli.mjs";

const parent = resolve("output");
mkdirSync(parent, { recursive: true });
const root = mkdtempSync(join(parent, "flow-claude-check-"));
const home = join(root, "home");
const cwd = join(root, "workspace");
const claudeHome = join(home, ".claude");
mkdirSync(claudeHome, { recursive: true });
mkdirSync(cwd);
// The disposable profile has completed the appearance wizard and only
// trusts this test's empty directory. No user settings are read or changed.
writeFileSync(join(claudeHome, ".claude.json"), JSON.stringify({
  hasCompletedOnboarding: true, theme: "dark",
  projects: { [cwd.replaceAll("\\", "/")]: { hasTrustDialogAccepted: true } },
}));
const target = join(cwd, "denied.txt");
let counter = 0, requestedWrite = false, offeredWrite = false;
let receivedFlowInstructions = false;
let requestedQuestion = false, answered = false, sawAnswer = false;
const question = { header: "Scope", question: "Which fixture should we use?", multiSelect: false,
  options: [{ label: "Apple", description: "The first fixture" }, { label: "Pear", description: "The second fixture" }] };
const endpoint = createServer(async (req, res) => {
  const path = new URL(req.url || "/", "http://localhost").pathname;
  if (req.method !== "POST" || path !== "/v1/messages") {
    res.writeHead(404).end();
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks));
  if (JSON.stringify(request.system ?? "").includes(fixtureRule)) receivedFlowInstructions = true;
  // Plan mode can append a system reminder after the last user message.
  const latest = JSON.stringify(request.messages?.findLast(m => m.role === "user"));
  const prompt = /Flow fixture ([1234])/.exec(latest);
  const write = !requestedWrite && prompt?.[1] === "3";
  const ask = !requestedQuestion && prompt?.[1] === "4";
  const check = write || ask;
  if (write) {
    offeredWrite = request.tools?.some(tool => tool.name === "Write");
    requestedWrite = true;
  }
  if (ask) requestedQuestion = true;
  else if (requestedQuestion && latest?.includes("Pear")) sawAnswer = true;
  const text = requestedQuestion ? "Flow Claude answered" : requestedWrite ? "Flow Claude decline" : "Flow Claude reply " + (prompt?.[1] || "extra");
  const message = {
    id: "msg_flow_" + ++counter, type: "message", role: "assistant", model: request.model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 },
  };
  const block = check ? { type: "tool_use", id: "toolu_fixture_" + counter, name: ask ? "AskUserQuestion" : "Write", input: {} }
    : { type: "text", text: "" };
  if (!request.stream) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ...message, content: [{ type: "text", text }], stop_reason: "end_turn" }));
    return;
  }
  const event = (type, data) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  event("message_start", { message });
  event("content_block_start", { index: 0, content_block: block });
  event("content_block_delta", { index: 0, delta: check
    ? { type: "input_json_delta", partial_json: JSON.stringify(ask ? { questions: [question] } : { file_path: target, content: "Test only" }) }
    : { type: "text_delta", text } });
  event("content_block_stop", { index: 0 });
  event("message_delta", { delta: { stop_reason: check ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 6 } });
  event("message_stop", {});
  res.end();
});
let runtime;
try {
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  const gitBash = join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe");
  isolateCli(home, {
    CLAUDE_CONFIG_DIR: claudeHome, ANTHROPIC_AUTH_TOKEN: "flow-local-fixture",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:" + endpoint.address().port, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    ...(process.platform === "win32" && existsSync(gitBash) ? { CLAUDE_CODE_GIT_BASH_PATH: gitBash } : {}),
  });
  runtime = await createFlowServer({ dataDir: join(root, "flow"), port: 0 });
  const cmd = runtime.executeCommand;
  const mainWorktree = await importFixture(cmd, cwd, [fixtureRule]);
  await cmd({ type: "agents.update", change: { kind: "profile", id: "claude", patch: {
    args: "--setting-sources user --strict-mcp-config --tools Read,Write,AskUserQuestion", permission: "ask",
  } } });
  const { session } = await cmd({ type: "session.create", worktreeId: mainWorktree.id, providerId: "claude" });
  let native, denied = false;
  for (let i = 1; i <= 4; i++) {
    if (i === 4) await cmd({ type: "session.update", sessionId: session.id, policy: "plan_readonly" });
    await cmd({ type: "session.send", sessionId: session.id, prompt: "Flow fixture " + i });
    const get = () => runtime.store.getAgentSession(session.id);
    const until = Date.now() + 30_000;
    while (get().status === "running" && Date.now() < until) {
      const approval = runtime.store.getSnapshot().agentApprovals?.[0];
      if (approval?.questions) {
        assert.equal(i, 4);
        assert.equal(approval.questions[0].question, question.question);
        await cmd({ type: "agents.answer", id: approval.id, answers: [["Pear"]] });
        answered = true;
      } else if (approval) {
        assert.equal(i, 3);
        assert.ok(approval.detail.includes("denied.txt"));
        await cmd({ type: "agents.respond", id: approval.id, optionId: "deny" });
        denied = true;
      }
      await pause(60);
    }
    assert.equal(get().status, "idle", get().lastError || "Claude turn timed out");
    assert.ok(get().providerSessionId);
    native ??= get().providerSessionId;
    assert.equal(get().providerSessionId, native);
    const message = runtime.sessions.listMessages(session.id).at(-1);
    assert.equal(message.content.trim(), i < 3 ? "Flow Claude reply " + i : i === 3 ? "Flow Claude decline" : "Flow Claude answered");
    console.log("Installed Claude Code · local turn", i, "passed");
  }
  assert.equal(existsSync(target), false);
  assert.ok(receivedFlowInstructions, "Claude must receive the multiline project instructions in its system prompt");
  assert.ok(offeredWrite, "Expected Write to be available for testing consent");
  assert.equal(denied, true, "Expected a Write approval");
  assert.ok(answered && sawAnswer, "Expected Claude to deliver the chosen answer to the local fixture");
  console.log("Installed Claude Code · AskUserQuestion answer received");
  console.log("Installed Claude Code · denied Write, no file created");
  checkCliHistory(runtime, home, cwd);
  await checkNativeTerminal(runtime, session.id, /FlowClaudeanswered|FlowClaudereply1/);
  assert.equal(existsSync(target), false);
} finally {
  await runtime?.close();
  endpoint.closeAllConnections();
  endpoint.close();
  await rm(root, { force: true, recursive: true, maxRetries: 12, retryDelay: 150 });
}
