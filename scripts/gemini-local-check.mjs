// Optional compatibility check for the installed Gemini CLI. Both the
// stream-json and ACP paths receive synthetic replies from loopback only.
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
const root = mkdtempSync(join(parent, "flow-gemini-check-"));
const home = join(root, "home");
const cwd = join(root, "workspace");
const geminiHome = join(home, ".gemini");
mkdirSync(geminiHome, { recursive: true });
mkdirSync(cwd);
const target = join(cwd, "denied.txt");
const model = "gemini-2.5-flash";
writeFileSync(join(cwd, ".env"), "");
writeFileSync(join(geminiHome, "settings.json"), JSON.stringify({
  security: { auth: { selectedType: "gemini-api-key" } },
  general: { enableAutoUpdate: false, enableAutoUpdateNotification: false },
  tools: { useRipgrep: false }, experimental: { plan: true },
  privacy: { usageStatisticsEnabled: false }, telemetry: { enabled: false },
}));
let counter = 0, requestedWrite = false, offeredWrite = false;
const instructions = new Set();
const endpoint = createServer(async (req, res) => {
  const path = new URL(req.url || "/", "http://localhost").pathname;
  if (path.endsWith(":countTokens")) {
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"totalTokens":2}');
    return;
  }
  const stream = path.endsWith(":streamGenerateContent");
  if (req.method !== "POST" || !stream && !path.endsWith(":generateContent")) {
    res.writeHead(404).end();
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks));
  const last = JSON.stringify(request.contents?.at(-1));
  const prompt = /Flow fixture ([12345])/.exec(last);
  if (prompt && last.includes(fixtureRule)) instructions.add(prompt[1]);
  const check = stream && !requestedWrite && prompt?.[1] === "3";
  if (check) {
    offeredWrite = JSON.stringify(request.tools || []).includes("write_file");
    requestedWrite = true;
  }
  const text = prompt ? "Flow Gemini reply " + prompt[1] : "Flow Gemini decline";
  const parts = check ? [{ functionCall: { name: "write_file", args: { file_path: target, content: "test" } } }] : [{ text }];
  const data = JSON.stringify({
    candidates: [{ content: { role: "model", parts }, finishReason: "STOP", index: 0 }],
    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 4, totalTokenCount: 6 },
    modelVersion: model, responseId: "local-" + ++counter,
  });
  res.writeHead(200, { "Content-Type": stream ? "text/event-stream" : "application/json" });
  res.end(stream ? "data: " + data + "\n\n" : data);
});
// Older Gemini versions ignore NO_PROXY. Only connect back to this very
// HTTP fixture. A request to any other destination must fail locally.
endpoint.on("connect", (req, socket, head) => {
  if (req.url !== "127.0.0.1:" + endpoint.address().port) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  if (head.length) socket.unshift(head);
  endpoint.emit("connection", socket);
});
let runtime;
try {
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  const url = "http://127.0.0.1:" + endpoint.address().port;
  isolateCli(home, {
    GEMINI_CLI_HOME: home, GEMINI_API_KEY: "flow-local-fixture", NO_BROWSER: "true", CI: "true", GEMINI_CLI_NO_RELAUNCH: "1",
    GOOGLE_GEMINI_BASE_URL: url, HTTP_PROXY: url, HTTPS_PROXY: url,
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(root, "system.json"), GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(root, "defaults.json"),
  });
  runtime = await createFlowServer({ dataDir: join(root, "flow"), port: 0 });
  const cmd = runtime.executeCommand;
  const mainWorktree = await importFixture(cmd, cwd, [fixtureRule]);
  const open = async policy => (await cmd({
    type: "session.create", worktreeId: mainWorktree.id, providerId: "gemini", model, policy,
  })).session;
  let session = await open("ask");
  let native, denied = false;
  for (let i = 1; i <= 5; i++) {
    if (i === 4) session = await open("plan_readonly");
    if (i === 5) session = await open("worktree_write");
    await cmd({ type: "session.send", sessionId: session.id, prompt: "Flow fixture " + i });
    const get = () => runtime.store.getAgentSession(session.id);
    const until = Date.now() + 85_000;
    while (get().status === "running" && Date.now() < until) {
      const approval = runtime.store.getSnapshot().agentApprovals?.[0];
      if (approval) {
        assert.equal(i, 3);
        assert.ok(approval.detail.includes("denied.txt"));
        const reject = approval.options.find(option => option.kind === "reject_once");
        assert.ok(reject);
        await cmd({ type: "agents.respond", id: approval.id, optionId: reject.optionId });
        denied = true;
      }
      await pause(60);
    }
    assert.equal(get().status, "idle", get().lastError || "Gemini turn timed out");
    assert.ok(get().providerSessionId);
    native ??= get().providerSessionId;
    if (i < 4) assert.equal(get().providerSessionId, native);
    const message = runtime.sessions.listMessages(session.id).at(-1);
    assert.equal(message.content.trim(), i === 3 ? "Flow Gemini decline" : "Flow Gemini reply " + i);
    console.log("Installed Gemini CLI · local turn", i, get().policy, "passed");
  }
  assert.equal(existsSync(target), false);
  assert.ok(instructions.has("1") && instructions.has("5"), "Both ACP and stream-json must receive project instructions");
  assert.ok(offeredWrite, "Expected write_file to be available for testing consent");
  assert.ok(denied, "Expected a write_file approval");
  console.log("Installed Gemini CLI · denied write_file, no file created");
  checkCliHistory(runtime, home, cwd);
  // Gemini treats CI as non-interactive even on a real PTY. Only trust the
  // fresh, empty git fixture, using its own temporary Gemini profile.
  delete process.env.CI;
  process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH = join(geminiHome, "trustedFolders.json");
  writeFileSync(process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH, JSON.stringify({ [cwd]: "TRUST_FOLDER" }));
  await checkNativeTerminal(runtime, session.id, /FlowGeminireply5|Flowfixture5/);
  assert.equal(existsSync(target), false);
} finally {
  await runtime?.close();
  endpoint.closeAllConnections();
  endpoint.close();
  await rm(root, { force: true, recursive: true, maxRetries: 12, retryDelay: 150 });
}
