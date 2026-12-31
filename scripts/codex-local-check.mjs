// Optional compatibility check. Runs the installed Codex CLI with temporary
// storage, no inherited credentials and a loopback-only Responses fixture.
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
const root = mkdtempSync(join(parent, "flow-codex-check-"));
const home = join(root, "home");
const cwd = join(root, "workspace");
mkdirSync(home);
mkdirSync(cwd);
const calls = [];
let receivedExecInstructions = false;
let phaseProbe = false;
let planProbe = false, defaultProbe = false, questionSent = false, answerSeen = false, offeredQuestion = false;
const endpoint = createServer(async (req, res) => {
  if (req.method !== "POST" || !req.url?.endsWith("/responses")) {
    res.writeHead(404).end();
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks));
  if (request.input.some(item => item.role === "user" && JSON.stringify(item.content).includes("Local exec check") &&
    JSON.stringify(item.content).includes(fixtureRule))) receivedExecInstructions = true;
  const id = "resp_local_" + (calls.length + 1);
  calls.push(id);
  const probe = calls.length === 3;
  const ask = (planProbe || defaultProbe) && !questionSent;
  if (defaultProbe && ask) offeredQuestion = JSON.stringify(request.tools ?? []).includes("request_user_input");
  if ((planProbe || defaultProbe) && !ask) {
    answerSeen = request.input.some(entry => entry.type === "function_call_output" && entry.call_id === "ask_fixture" &&
      JSON.stringify(entry.output).includes("Pear"));
  }
  const shell = request.tools?.find(t => t.name === "exec_command" || t.name === "shell_command");
  const cmd = "echo Flow-Approval-Test > denied.txt";
  const item = ask ? {
    type: "function_call", id: "fc_" + id, namespace: "message_user", name: "request_user_input", call_id: "ask_fixture",
    arguments: JSON.stringify({ questions: [{ header: "Scope", id: "scope", question: "Which fixture?",
      options: [{ label: "Apple", description: "A" }, { label: "Pear", description: "B" }] }] }),
  } : probe ? {
    type: "function_call", id: "fc_" + id, name: shell?.name, call_id: "check_permission",
    arguments: JSON.stringify({
      [shell?.name === "exec_command" ? "cmd" : "command"]: cmd, workdir: cwd,
      sandbox_permissions: "require_escalated", justification: "Should this local test command be rejected?",
    }),
  } : { type: "message", id: "msg_" + id, role: "assistant", content: [] };
  if (ask) questionSent = true;
  const sample = JSON.stringify(request.input).includes("Predict the user's next message");
  const text = sample ? "请检查窄窗口中标签的位置" :
    planProbe ? "<proposed_plan>\n# Flow local plan\n</proposed_plan>" : "Flow local reply " + calls.length;
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const event = (type, data) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
  event("response.created", { response: { id, status: "in_progress" } });
  const output = [];
  function send(entry, value) {
    const output_index = output.length;
    if (entry.type === "message") {
      event("response.output_item.added", { output_index, item: entry });
      event("response.output_text.delta", { output_index, item_id: entry.id, content_index: 0, delta: value });
      entry.content.push({ type: "output_text", text: value });
    }
    event("response.output_item.done", { output_index, item: entry });
    output.push(entry);
  }
  if (phaseProbe) {
    send({ ...item, id: item.id + "_progress", phase: "commentary", content: [] }, "Checking locally.");
    item.phase = "final_answer";
  }
  send(item, text);
  event("response.completed", { response: { id, status: "completed", output,
    usage: { input_tokens: 2, output_tokens: 4, total_tokens: 6 } } });
  res.end();
});
let runtime;
try {
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  const base = "http://127.0.0.1:" + endpoint.address().port + "/v1";
  const codexHome = join(home, ".codex");
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, "config.toml"), `model_provider = "flow-local"
model = "gpt-5.3-codex"
check_for_update_on_startup = false
[model_providers.flow-local]
name = "Flow Local Fixture"
base_url = "${base}"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[analytics]
enabled = false
${process.platform === "win32" && process.argv.includes("--predictions") ? '[windows]\nsandbox = "unelevated"' : ""}
[projects.${JSON.stringify(cwd)}]
trust_level = "trusted"
`);
  // An empty Codex home can trigger Git HTTPS helpers during first-run
  // discovery. Keep the offline checkout local even while its TUI starts.
  isolateCli(home, { CODEX_HOME: codexHome, GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0" });
  runtime = await createFlowServer({ dataDir: join(root, "flow"), port: 0 });
  const cmd = runtime.executeCommand;
  const mainWorktree = await importFixture(cmd, cwd, [fixtureRule]);
  const { session } = await cmd({ type: "session.create", worktreeId: mainWorktree.id,
    providerId: "codex", surface: "chat", policy: "ask", model: "gpt-5.3-codex", effort: "medium" });
  let thread;
  for (let i = 1; i <= 2; i++) {
    await cmd({ type: "session.send", sessionId: session.id, prompt: "Local protocol check " + i });
    const get = () => runtime.store.getAgentSession(session.id);
    const until = Date.now() + 20_000;
    while (get().status === "running" && Date.now() < until) await pause(50);
    assert.equal(get().status, "idle", get().lastError || "Local turn did not finish");
    assert.ok(get().providerSessionId);
    thread ??= get().providerSessionId;
    assert.equal(get().providerSessionId, thread);
    const message = runtime.sessions.listMessages(session.id).at(-1);
    assert.equal(message.content.trim(), "Flow local reply " + i);
    console.log("Installed Codex CLI · local response", i, "passed");
  }
  assert.equal(calls.length, 2);
  await cmd({ type: "session.send", sessionId: session.id, prompt: "Check approval in the disposable test folder" });
  const until = Date.now() + 20_000;
  let declined;
  while (runtime.store.getAgentSession(session.id).status === "running" && Date.now() < until) {
    const approval = runtime.store.getSnapshot().agentApprovals?.[0];
    if (approval) {
      assert.ok(approval.detail.includes("denied.txt"));
      declined = approval.options.find(o => o.kind === "reject_once")?.optionId;
      assert.ok(declined, "Expected a reject/cancel option");
      await cmd({ type: "agents.respond", id: approval.id, optionId: declined });
    }
    await pause(50);
  }
  assert.equal(existsSync(join(cwd, "denied.txt")), false);
  const last = runtime.sessions.listMessages(session.id).at(-1);
  assert.ok(declined, "No approval request received. " + last.content.slice(0, 400));
  if (declined === "decline") assert.equal(last.content.trim(), "Flow local reply 4");
  else assert.equal(declined, "cancel");
  assert.notEqual(runtime.store.getAgentSession(session.id).status, "running");
  assert.equal(runtime.store.getSnapshot().agentApprovals.length, 0);
  console.log("Installed Codex CLI · command approval declined and no file written");
  planProbe = true;
  const { session: plan } = await cmd({ type: "session.create", worktreeId: mainWorktree.id,
    providerId: "codex", surface: "chat", policy: "plan_readonly" });
  await cmd({ type: "session.send", sessionId: plan.id, prompt: "Plan the local fixture" });
  const deadline = Date.now() + 20_000;
  let answered = false;
  while (runtime.store.getAgentSession(plan.id).status === "running" && Date.now() < deadline) {
    const approval = runtime.store.getSnapshot().agentApprovals?.[0];
    if (approval) {
      assert.equal(approval.questions?.[0]?.question, "Which fixture?");
      await cmd({ type: "agents.answer", id: approval.id, answers: [["Pear"]] });
      answered = true;
    }
    await pause(50);
  }
  const planning = runtime.store.getAgentSession(plan.id);
  assert.equal(planning.status, "idle", planning.lastError || "Plan did not finish");
  assert.ok(answered, "Expected a native plan question");
  assert.ok(answerSeen, "Codex did not receive the chosen answer");
  assert.equal(runtime.sessions.listMessages(plan.id).at(-1).content.trim(), "# Flow local plan");
  assert.equal(runtime.store.getSnapshot().agentApprovals.length, 0);
  console.log("Installed Codex CLI · native plan, question, returned answer and plan content passed");
  planProbe = false;
  await cmd({ type: "session.update", sessionId: plan.id, policy: "ask" });
  const next = calls.length + 1;
  await cmd({ type: "session.send", sessionId: plan.id, prompt: "Return to default mode" });
  const resumeTimeout = Date.now() + 20_000;
  while (runtime.store.getAgentSession(plan.id).status === "running" && Date.now() < resumeTimeout) await pause(50);
  const resumed = runtime.store.getAgentSession(plan.id);
  assert.equal(resumed.status, "idle", resumed.lastError || "Resume after planning failed");
  assert.ok(planning.providerSessionId);
  assert.equal(resumed.providerSessionId, planning.providerSessionId);
  assert.equal(runtime.sessions.listMessages(plan.id).at(-1).content.trim(), "Flow local reply " + next);
  console.log("Installed Codex CLI · resumed the same plan in default mode");
  // Also check Flow's legacy exec transport. Global flags must not be moved
  // across the resume subcommand, and model + effort must work on both turns.
  const { session: direct } = await cmd({
    type: "session.create", worktreeId: mainWorktree.id, providerId: "codex",
    policy: "worktree_write", model: "gpt-5.3-codex", effort: "high",
  });
  let directId;
  for (const prompt of ["Local exec check", "Local exec resume check"]) {
    const expected = calls.length + 1;
    await cmd({ type: "session.send", sessionId: direct.id, prompt });
    const get = () => runtime.store.getAgentSession(direct.id);
    const timeout = Date.now() + 20_000;
    while (get().status === "running" && Date.now() < timeout) await pause(50);
    assert.equal(get().status, "idle", get().lastError || "Local exec did not finish");
    assert.equal(calls.length, expected);
    assert.ok(get().providerSessionId);
    directId ??= get().providerSessionId;
    assert.notEqual(directId, thread);
    assert.equal(get().providerSessionId, directId);
    assert.equal(runtime.sessions.listMessages(direct.id).at(-1).content.trim(), "Flow local reply " + expected);
  }
  assert.ok(receivedExecInstructions, "Codex exec must receive the project instructions");
  console.log("Installed Codex CLI · exec and resume with explicit model and effort passed");
  if (process.platform === "win32" && !process.argv.includes("--predictions")) {
    const expected = calls.length + 1;
    await cmd({ type: "session.send", sessionId: direct.id, prompt: "Unconfigured Windows workspace", nativeQuestions: true });
    const timeout = Date.now() + 20_000;
    while (runtime.store.getAgentSession(direct.id).status === "running" && Date.now() < timeout) await pause(50);
    const current = runtime.store.getAgentSession(direct.id);
    assert.equal(current.status, "idle", current.lastError || "Unconfigured workspace turn did not finish");
    assert.equal(current.providerSessionId, directId);
    assert.equal(current.policy, "worktree_write");
    assert.equal(calls.length, expected);
    assert.equal(runtime.sessions.listMessages(direct.id).at(-1).content.trim(), "Flow local reply " + expected);
    console.log("Installed Codex CLI · unconfigured Windows workspace sent exactly once");
  }
  if (process.argv.includes("--predictions")) {
    defaultProbe = true;
    questionSent = answerSeen = false;
    await cmd({ type: "session.send", sessionId: direct.id, prompt: "Ask before choosing a fixture", nativeQuestions: true });
    const limit = Date.now() + 20_000;
    while (runtime.store.getAgentSession(direct.id).status === "running" && Date.now() < limit) {
      const question = runtime.store.getSnapshot().agentApprovals?.find(item => item.sessionId === direct.id);
      if (question) {
        assert.equal(question.questions?.[0]?.question, "Which fixture?");
        await cmd({ type: "agents.answer", id: question.id, answers: [["Pear"]] });
      }
      await pause(50);
    }
    const current = runtime.store.getAgentSession(direct.id);
    assert.equal(current.status, "idle", current.lastError || "Interactive workspace turn did not finish");
    assert.equal(current.providerSessionId, directId);
    assert.equal(current.policy, "worktree_write");
    assert.ok(offeredQuestion, "Default mode did not advertise request_user_input");
    assert.ok(answerSeen, "Default mode did not return the selected answer");
    defaultProbe = false;
    console.log("Installed Codex CLI · exec history resumed with interactive workspace questions");
    const expected = calls.length + 1;
    await cmd({ type: "session.send", sessionId: plan.id, prompt: "Show a small test preview", sampleSuggestion: true });
    const latest = () => runtime.sessions.listMessages(plan.id).at(-1);
    const deadline = Date.now() + 25_000;
    while (!latest().promptSuggestion && Date.now() < deadline) await pause(50);
    assert.equal(latest().content, "Flow local reply " + expected);
    assert.equal(calls.length, expected + 1, "Expected one additional local sample");
    assert.equal(latest().promptSuggestion, "请检查窄窗口中标签的位置");
    assert.equal(runtime.store.listSessionMessages(plan.id).at(-1).promptSuggestion, undefined);
    console.log("Installed Codex CLI · thread/sample returned an ephemeral suggestion");

    // This disposable session talks only to the text-only loopback fixture.
    // A sampled turn must resume the original exec thread without changing its policy.
    const { session: full } = await cmd({ type: "session.create", worktreeId: mainWorktree.id,
      providerId: "codex", surface: "chat", policy: "full-access", confirmFullAccess: true, model: "gpt-5.3-codex" });
    const getFull = () => runtime.store.getAgentSession(full.id);
    let nativeId;
    for (const sampleSuggestion of [false, true, false]) {
      const expected = calls.length + 1;
      await cmd({ type: "session.send", sessionId: full.id, prompt: "Check the isolated preview " + expected,
        nativeQuestions: true, sampleSuggestion });
      await runtime.sessions.waitForTurnIdle(full.id);
      const current = getFull();
      assert.equal(current.status, "idle", current.lastError);
      nativeId ??= current.providerSessionId;
      assert.ok(nativeId);
      assert.equal(current.providerSessionId, nativeId);
      assert.equal(current.policy, "full-access");
      const reply = () => runtime.sessions.listMessages(full.id).at(-1);
      const deadline = Date.now() + 12_000;
      while (sampleSuggestion && !reply().promptSuggestion && Date.now() < deadline) await pause(50);
      assert.equal(reply().content, "Flow local reply " + expected);
      assert.equal(calls.length, expected + Number(sampleSuggestion));
      assert.equal(reply().promptSuggestion, sampleSuggestion ? "请检查窄窗口中标签的位置" : undefined);
    }
    console.log("Installed Codex CLI · full-access exec, native prediction and exec resume stayed on one thread");
  }
  if (process.argv.includes("--phases")) {
    phaseProbe = true;
    for (const policy of ["ask", "worktree_write"]) {
      const { session: probe } = await cmd({ type: "session.create", worktreeId: mainWorktree.id,
        providerId: "codex", policy, surface: "chat", model: "gpt-5.3-codex" });
      await cmd({ type: "session.send", sessionId: probe.id, prompt: "Check reply phases" });
      await runtime.sessions.waitForTurnIdle(probe.id);
      const reply = runtime.store.listSessionMessages(probe.id).at(-1);
      assert.equal(reply.status, "completed");
      assert.equal(reply.content, "Checking locally.\nFlow local reply " + calls.length);
      assert.deepEqual(reply.replyParts?.map(p => [p.phase, p.offset]), [
        ["commentary", 0], ["final_answer", "Checking locally.".length],
      ]);
      console.log("Installed Codex CLI · reply phases preserved", policy);
    }
    phaseProbe = false;
  }
  checkCliHistory(runtime, home, cwd);
  await checkNativeTerminal(runtime, session.id, /Flow-Approval-Test|Flowlocalreply|Localprotocolcheck/);
  assert.equal(existsSync(join(cwd, "denied.txt")), false);
} finally {
  await runtime?.close();
  endpoint.closeAllConnections();
  endpoint.close();
  await rm(root, { force: true, recursive: true, maxRetries: 12, retryDelay: 150 });
}
