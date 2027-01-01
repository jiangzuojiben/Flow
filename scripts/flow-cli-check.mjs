// Real subprocesses, a private server and a disposable checkout. No account or agent login.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { createFlowServer } from "../apps/server/dist/server.js";

const cli = resolve(process.argv[2] || "apps/cli/dist/flow.mjs");
const root = mkdtempSync(join(tmpdir(), "flow-cli-check-"));
const repo = join(root, "项目 with spaces");
const dataDir = join(root, "runtime");
mkdirSync(repo);
const git = (...args) => execFileSync("git", args, { cwd: repo, windowsHide: true, stdio: "pipe" });
git("init", "-b", "main");
git("config", "user.name", "Flow CLI");
git("config", "user.email", "test@flow.invalid");
writeFileSync(join(repo, "README.md"), "测试内容\n");
git("add", ".");
git("commit", "-m", "initial");
const env = { ...process.env, FLOW_DATA_DIR: dataDir };
for (const key of ["FLOW_SERVER_URL", "FLOW_SERVER_PORT", "FLOW_RUNTIME_ID", "FLOW_WORKTREE_ID", "FLOW_SESSION_ID", "FLOW_TERMINAL_ID"])
  delete env[key];
const run = promisify(execFile);
async function invoke(args, failure, cwd = repo) {
  const { stdout, code } = await run(process.execPath, [cli, ...args, "--json"], {
    env, cwd, windowsHide: true, timeout: 30000, maxBuffer: 4096 * 1024,
  }).catch(e => e);
  const frames = stdout.trim().split("\n").map(row => JSON.parse(row));
  const response = frames.at(-1);
  if (failure) {
    assert.ok(code > 0, "expected nonzero exit for " + args);
    assert.equal(response.error?.code, failure, stdout);
  } else {
    assert.ok(!code && response.ok, "flow " + args.join(" ") + " " + stdout.slice(-900));
  }
  return { ...response, frames };
}
const flow = (...args) => invoke(args).then(r => r.result);
const fail = (code, ...args) => invoke(args, code);

let server;
try {
  const context = await flow("agent-context");
  assert.ok(context.commands.length >= 150);
  assert.ok(Object.keys(context.rpc.schemas).length > 100);
  assert.ok(context.rpc.schemas["session.send"].required.includes("prompt"));
  assert.equal((await flow("version")), context.version);
  await fail("unknown_command", "not-a-command");
  await fail("unknown_method", "rpc", "unsafe.fake");
  await fail("invalid_argument", "worktree", "list", "--invalid");
  await fail("invalid_argument", "agent", "send", "a", "--prompt", "--json=false");
  await fail("invalid_argument", "agent", "list", "--server", "https://example.org");
  await fail("invalid_argument", "rpc", "worktree.remove", "--input-json", '{"type":"project.remove"}');
  await fail("invalid_argument", "rpc", "ticket.create", "--input-json", '{"title":"无效"}');
  await fail("invalid_argument", "agent", "list", "--worktree=");
  if (process.platform === "win32") {
    await fail("confirmation_required", "cli", "install");
    assert.equal((await flow("cli", "install", "--dry-run")).changed, false);
  }
  console.log("Offline discovery, validation and local-only targets passed");

  server = await createFlowServer({ dataDir, port: 0 });
  const original = server.sessions.createSession.bind(server.sessions);
  server.sessions.createSession = request => {
    assert.equal(request.providerId, "mock");
    return original(request);
  };
  const health = await flow("status");
  assert.equal(health.runtime.running, true);
  assert.equal(health.runtime.url, "http://127.0.0.1:" + server.port);
  assert.equal(health.runtime.version, context.version);
  assert.equal(health.app.running, false);
  const stale = await fetch(health.runtime.url + "/api/command", { method: "POST",
    headers: { "Content-Type": "application/json", "X-Flow-Runtime": "different-runtime" },
    body: JSON.stringify({ type: "project.import", repoPath: repo }) });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "runtime_mismatch");
  assert.equal(server.store.getSnapshot().projects.length, 0);
  await fail("runtime_mismatch", "status", "--port", String(server.port), "--data-dir", join(root, "other"));
  const { project, mainWorktree: tree } = await flow("repo", "add", ".", "--name", "测试项目");
  assert.equal((await flow("project", "list")).projects[0].id, project.id);
  assert.equal((await flow("workspace", "current")).worktree.id, tree.id);
  assert.equal((await flow("worktree", "show", "branch:main")).worktree.id, tree.id);
  assert.deepEqual((await flow("repo", "search-refs", "--query", "MAI")).refs, [{ name: "main", current: true }]);
  await fail("invalid_argument", "file", "open", "README.md", "--column", "2");
  await fail("invalid_argument", "file", "open-changed", "--mode", "invalid");
  await fail("not_found", "worktree", "show", "id:missing");
  await fail("confirmation_required", "worktree", "rm", tree.id);
  await fail("confirmation_required", "rpc", "project.remove", "--project-id", project.id);
  await fail("desktop_unavailable", "worktree", "create", "--name", "no-side-effects", "--activate");
  assert.equal((await flow("worktree", "list")).worktrees.length, 1);
  const { worktree } = await flow("worktree", "create", "--name", "cli-test", "--parent-worktree", "active");
  assert.equal(worktree.parentWorktreeId, tree.id);
  await flow("worktree", "set", worktree.id, "--comment", "阶段一", "--stage", "in-review");
  assert.equal((await flow("worktree", "list", "--stage", "in-review")).worktrees[0].comment, "阶段一");
  assert.equal((await invoke(["worktree", "current"], undefined, worktree.path)).result.worktree.id, worktree.id);
  assert.ok((await flow("worktree", "branches")).branches.includes("main"));
  assert.ok((await flow("file", "list")).paths.includes("README.md"));
  assert.ok((await flow("file", "search", "测试")).matches.length > 0);
  const { file } = await flow("file", "read", "README.md");
  await flow("file", "write", file.path, "--text", "改动", "--file-version", file.version);
  await fail("command_failed", "file", "write", file.path, "--text", "不应覆盖", "--file-version", file.version);
  assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "改动");
  assert.ok((await flow("worktree", "diff")).diff.unifiedDiff.includes("改动"));
  assert.match((await flow("file", "diff", file.path)).patch, /改动/);
  assert.equal((await flow("file", "diff", file.path, "--staged")).patch, "");
  const index = await flow("worktree", "status");
  await flow("worktree", "stage", file.path, "--revision", index.revision, "--staged");
  assert.match((await flow("file", "diff", file.path, "--staged")).patch, /改动/);
  await flow("worktree", "stage", file.path, "--revision", (await flow("worktree", "index")).revision, "--staged=false");
  const note = await flow("review", "add", file.path, "请注明目的", "--line", "1");
  assert.equal(note.notes[0].excerpt, "改动");
  const edited = await flow("review", "edit", note.id, "目的已说明", "--revision", "1");
  assert.equal(edited.notes[0].revision, 2);
  await fail("confirmation_required", "review", "rm", note.id, "--revision", "2");
  await fail("command_failed", "review", "rm", note.id, "--revision", "1", "--yes");
  await flow("review", "rm", note.id, "--revision", "2", "--yes");
  const rpcInput = join(root, "params.json");
  writeFileSync(rpcInput, JSON.stringify({ worktreeId: tree.id, path: file.path }));
  assert.equal((await flow("rpc", "files.read", "--input-file", rpcInput)).file.text, "改动");
  const initialEvents = await flow("events");
  assert.ok(initialEvents.events.length);
  for (let i = 0; i < 53; i++) server.store.appendEvent("cli.fixture", tree.id, { i });
  const cursor = String(initialEvents.nextSince);
  assert.equal((await flow("events", "--limit", "51")).events.length, 51);
  const firstPage = await flow("events", "--since", cursor, "--limit", "8");
  assert.ok(firstPage.more);
  assert.equal(firstPage.events[0].payload.i, 0);
  const follow = invoke(["events", "--since", cursor, "--limit", "7", "--follow", "--timeout-ms", "1600"]);
  await pause(700);
  server.store.appendEvent("cli.fixture", tree.id, { i: 53 });
  const watched = await follow;
  const fixture = watched.frames.filter(f => f.kind === "event" && f.event.type === "cli.fixture");
  assert.deepEqual(fixture.map(f => f.event.payload.i), Array.from({ length: 54 }, (_, i) => i));
  assert.equal((await flow("events", "--since", String(watched.result.since))).events.length, 0);
  assert.ok((await flow("doctor")).gitAvailable);
  assert.deepEqual((await flow("review", "list")).notes, []);
  assert.ok(Array.isArray((await flow("ticket", "list")).teamTickets));
  console.log("Workspace discovery, Git, selectors, confirmations, events, RPC and file versions passed");

  assert.ok((await flow("agent", "installed")).agents.some(a => a.providerId === "mock"));
  await fail("invalid_argument", "agent", "launch", "--agent", "mock", "--images", '[{"mime":"image/png","base64":"bad","name":"bad.png"}]');
  assert.equal((await flow("agent", "list")).sessions.length, 0);
  const question = join(root, "question.txt");
  writeFileSync(question, "测试 Flow CLI\n第二行");
  const start = await flow("agent", "launch", "--agent", "mock", "--prompt-file", question);
  assert.ok(start.requestId && start.sessionId);
  const reply = await flow("agent", "wait", start.requestId);
  assert.equal(reply.outcome, "success");
  assert.match(reply.message.content, /Mock/);
  assert.ok(reply.message.durationMs >= 0);
  const chat = start.sessionId;
  assert.equal((await flow("agent", "receipt", start.token)).receipt.replyId, start.requestId);
  const replay = await flow("agent", "send", chat, "--prompt-file", question, "--retry-request", start.requestId);
  assert.equal(replay.replayed, true);
  assert.equal(replay.requestId, start.requestId);
  await fail("command_failed", "agent", "send", chat, "不一样的内容", "--retry-request", start.token);
  await fail("receipt_missing", "agent", "send", chat, "不会发送", "--retry-request", "missing");
  assert.equal((await flow("agent", "read", chat)).messages.length, 2);
  assert.equal((await flow("agent", "read", start.handle)).messages[0].content, readFileSync(question, "utf8"));
  assert.ok((await flow("search", "第二行")).matches.length);
  const streamed = await invoke(["agent", "send", chat, "核对文件", "--stream"]);
  assert.equal(streamed.frames[0].kind, "accepted");
  assert.equal(streamed.result.outcome, "success");
  assert.ok(streamed.frames.some(f => f.kind === "delta"));
  assert.equal((await flow("agent", "wait", start.requestId)).message.content, reply.message.content);
  assert.equal((await flow("agent", "rename", "--session", chat, "新的名称")).session.title, "新的名称");
  await fail("command_failed", "agent", "wait", "no-such-request");

  const adapter = server.sessions.adapters.get("mock");
  const originalTurn = adapter.runTurn;
  const inbox = server.sessions.adapters.approvals;
  let complete;
  adapter.runTurn = async () => new Promise(done => { complete = done; });
  const leading = await flow("agent", "send", chat, "占用当前会话");
  const auto = await flow("agent", "send", chat, "自动排队的请求");
  assert.equal(auto.delivery, "queued");
  assert.equal((await flow("agent", "wait", auto.requestId, "--timeout-ms", "100")).outcome, "timed_out");
  assert.equal((await flow("agent", "send", chat, "自动排队的请求", "--retry-request", auto.token)).queuedId, auto.queuedId);
  assert.equal((await flow("agent", "queue", chat)).queue.items.length, 1);
  adapter.runTurn = originalTurn;
  complete({ outputText: "前一轮结束", durationMs: 1, exitCode: 0 });
  const later = await flow("agent", "wait", auto.requestId);
  assert.equal(later.outcome, "success");
  assert.notEqual(later.message.id, leading.requestId);
  assert.equal((await flow("agent", "receipt", auto.token)).receipt.replyId, later.message.id);
  assert.equal((await flow("agent", "read", chat)).messages.filter(m => m.role === "user" && m.content === "自动排队的请求").length, 1);
  console.log("Idempotent send, automatic queueing and following a queued reply passed");
  adapter.runTurn = async (req, emit, signal) => {
    await pause(650);
    for (const status of ["running", "done"]) {
      emit({ type: "tool_activity", tool: { id: "rapid", name: "read", summary: "README.md", status } });
    }
    emit({ type: "thinking_delta", text: "检查选项" });
    emit({ type: "text_delta", text: "请确认" });
    const choice = await inbox.request({
      sessionId: req.sessionId, title: "是否同意？",
      options: [{ optionId: "decline", name: "拒绝", kind: "reject_once" }],
    }, signal);
    const answer = await inbox.ask(req.sessionId, [{ header: "范围", question: "要看哪部分？",
      multiple: false, allowOther: false, options: [{ label: "登录", description: "登录页" }] }], signal);
    return { outputText: "请确认 · " + choice + " · " + answer?.[0]?.[0], durationMs: 1, exitCode: 0 };
  };
  const waiting = await invoke(["agent", "send", "--session", chat, "审批", "--stream", "--timeout-ms", "7000"]);
  assert.equal(waiting.result.outcome, "needs_input");
  assert.deepEqual(waiting.frames.filter(f => f.kind === "tool").map(f => f.tool.status), ["running", "done"]);
  assert.equal(waiting.frames.filter(f => f.kind === "summary").map(f => f.text).join(""), "检查选项");
  assert.equal(waiting.frames.filter(f => f.kind === "delta").map(f => f.text).join(""), "请确认");
  const approval = (await flow("approval", "list", "--session", chat)).approvals[0];
  assert.equal((await flow("agent", "list", "--state", "blocked")).sessions[0].id, chat);
  assert.equal(approval.id, waiting.result.approvals[0].id);
  await fail("command_failed", "approval", "respond", approval.id, "invalid");
  assert.ok((await flow("approval", "respond", approval.id, "decline")).resolved);
  const nextQuestion = await flow("agent", "wait", waiting.result.requestId);
  assert.equal(nextQuestion.outcome, "needs_input");
  assert.equal((await flow("agent", "list", "--state", "waiting")).sessions[0].id, chat);
  const questionId = nextQuestion.approvals[0].id;
  await fail("command_failed", "approval", "answer", questionId, '[["其他"]]');
  assert.ok((await flow("approval", "answer", questionId, '[["登录"]]')).resolved);
  const answered = await flow("agent", "wait", waiting.result.requestId);
  assert.equal(answered.message.content, "请确认 · decline · 登录");
  assert.equal(answered.outcome, "success");
  console.log("Real-time tool transitions, summary, approvals, questions and resuming the same request passed");
  adapter.runTurn = (request, emit, signal) => new Promise((resolveTurn, reject) => {
    request.onInput?.(async () => "accepted");
    emit({ type: "thinking_delta", text: "检查入口文件" });
    emit({ type: "tool_activity", tool: { id: "tool", name: "read", summary: "README.md", status: "running" } });
    emit({ type: "text_delta", text: "部分结果" });
    signal.addEventListener("abort", () => reject(new Error("stop")), { once: true });
  });
  const pending = await flow("agent", "send", chat, "长任务", "--wait", "--timeout-ms", "350");
  assert.equal(pending.outcome, "timed_out");
  const partial = (await flow("agent", "read", chat)).messages.at(-1);
  assert.equal(partial.content, "部分结果");
  assert.equal(partial.thinking, "检查入口文件");
  assert.equal(partial.toolEvents[0].status, "running");
  const extra = await flow("agent", "send", chat, "也检查入口文件", "--now", "--turn-id", pending.requestId);
  assert.equal(extra.requestId, pending.requestId);
  const history = (await flow("agent", "read", chat)).messages;
  assert.equal(history.at(-2).steeredTo, pending.requestId);
  assert.equal(history.at(-1).content, "部分结果");
  await fail("invalid_argument", "agent", "send", chat, "过期", "--now", "--turn-id", start.requestId);
  const queued = await flow("agent", "send", chat, "稍后处理", "--queue");
  assert.ok(queued.queuedId);
  assert.equal((await flow("agent", "queue", chat)).queue.items[0].id, queued.queuedId);
  assert.equal((await flow("agent", "stop", chat, "--request-id", start.requestId)).aborted, false);
  assert.equal((await flow("agent", "stop", chat, "--request-id", pending.requestId)).aborted, true);
  const stopped = await flow("agent", "wait", pending.requestId);
  assert.equal(stopped.outcome, "aborted");
  assert.equal(stopped.message.content, "部分结果");
  assert.equal(stopped.message.toolEvents[0].status, "error");
  assert.equal((await flow("agent", "wait", queued.requestId)).outcome, "paused");
  const remove = JSON.stringify({ action: "remove", id: queued.queuedId });
  await fail("confirmation_required", "agent", "queue", chat, "--operation", remove);
  await flow("agent", "queue", chat, "--operation", remove, "--yes");
  assert.equal((await flow("agent", "wait", queued.requestId)).outcome, "removed");
  assert.equal((await flow("agent", "send", chat, "稍后处理", "--retry-request", queued.token)).delivery, "removed");
  assert.equal((await flow("agent", "queue", chat)).queue.items.length, 0);
  console.log("Chat launch, streaming, precise wait, timeout and stop passed");

  const plan = { requestId: "dispatch-cli", title: "CLI 分派", goal: "检查代码",
    tasks: [{ id: "one", title: "检查入口", prompt: "检查入口", providerId: "mock", policy: "plan_readonly", dependsOn: [] }] };
  const pinnedPlan = JSON.stringify({ ...plan, worktreeId: tree.id });
  await fail("not_found", "orchestration", "dispatch", "--plan", pinnedPlan, "--repo", "id:missing");
  await fail("invalid_argument", "orchestration", "dispatch", "--plan", pinnedPlan, "--worktree", worktree.id);
  const { run } = await flow("orchestration", "dispatch", "--plan", JSON.stringify(plan));
  assert.equal((await flow("orchestration", "task-list", run.id)).tasks[0].id, "one");
  assert.equal((await flow("orchestration", "run-show", run.id)).run.id, run.id);
  assert.equal((await flow("orchestration", "dispatch", "--plan", JSON.stringify(plan))).run.id, run.id);
  assert.equal((await flow("orchestration", "pause", run.id)).run.state, "paused");
  await fail("command_failed", "orchestration", "resume", run.id, "--control-version", "0");
  assert.equal((await flow("orchestration", "resume", run.id)).run.state, "running");
  assert.equal((await flow("orchestration", "wait", run.id, "--timeout", "0.1")).outcome, "timed_out");
  await fail("confirmation_required", "orchestration", "cancel", run.id);
  await flow("orchestration", "cancel", run.id, "--yes");
  assert.equal((await flow("orchestration", "wait", run.id, "--timeout", "8")).outcome, "canceled");
  adapter.runTurn = originalTurn;
  console.log("Dispatch idempotence, control versions, pause, resume, timeout and cancel passed");

  const term = await flow("terminal", "create", "--title", "终端一",
    "--command", "echo Ready > flow-first-command.txt");
  const id = term.handle;
  assert.equal((await flow("terminal", "rename", "--id", id, "终端二")).terminal.title, "终端二");
  const idle = await flow("terminal", "wait", id, "--for", "idle", "--idle-ms", "1200");
  assert.equal(idle.outcome, "success");
  // Check the command's effect, not the input echoed by the shell.
  const marker = join(repo, "flow-first-command.txt");
  const markerDeadline = Date.now() + 8000;
  // Redirection may create an empty file before the shell writes its first line.
  let written = "";
  while (!written.includes("Ready") && Date.now() < markerDeadline) {
    if (existsSync(marker)) written = readFileSync(marker, "utf8").replaceAll("\0", "");
    if (!written.includes("Ready")) await pause(100);
  }
  assert.match(written, /Ready/);
  const sent = await flow("terminal", "send", id, "--text", "flow --version", "--enter");
  assert.equal(sent.accepted, true);
  const result = await flow("terminal", "wait", id, "--for", "output", "--text", context.version, "--cursor", String(sent.cursor), "--timeout-ms", "9000");
  assert.equal(result.met, true, JSON.stringify(await flow("terminal", "read", id, "--screen")));
  const read = await flow("terminal", "read", id, "--cursor", "0", "--limit", "32");
  assert.ok(read.limited && read.nextCursor <= 32 && read.latestCursor > read.nextCursor);
  assert.ok((await flow("terminal", "read", id, "--screen")).data.includes(context.version));
  const memory = await flow("diagnostics", "memory");
  assert.equal(memory.server.pid, process.pid);
  assert.ok(memory.server.rss > 0 && memory.terminals.some(t => t.id === id && t.scrollbackBytes > 0));
  assert.equal((await flow("terminal", "wait", id, "--for", "tui-idle", "--idle-ms", "250", "--timeout", "5")).met, true);
  await fail("invalid_argument", "terminal", "wait", id, "--for", "idle", "--cursor", "1");
  await fail("command_failed", "terminal", "resize", id, "1001", "24");
  assert.equal((await flow("terminal", "resize", id, "120", "30")).terminal.cols, 120);
  await fail("invalid_argument", "terminal", "read", id, "--screen", "--cursor", "1");
  await fail("confirmation_required", "terminal", "close", id);
  await flow("terminal", "send", id, "--text", "exit", "--enter");
  assert.equal((await flow("terminal", "wait", id, "--for", "exit", "--timeout-ms", "10000")).outcome, "success");
  await flow("terminal", "close", id, "--yes");
  assert.equal((await flow("terminal", "list")).terminals.length, 0);
  await flow("worktree", "rm", worktree.id, "--yes");
  assert.equal((await flow("worktree", "list")).worktrees.length, 1);
  const probe = join(root, "native-args.mjs");
  const log = join(repo, "native-args.json");
  writeFileSync(probe, [
    'import {writeFileSync} from "node:fs";',
    'const e=process.env;',
    'writeFileSync("native-args.json", JSON.stringify({args: process.argv.slice(2), session: e.FLOW_SESSION_ID,',
    '  worktree: e.FLOW_WORKTREE_ID, terminal: e.FLOW_TERMINAL_ID, cli: e.FLOW_CLI_COMMAND, url: e.FLOW_SERVER_URL}));',
  ].join("\n"));
  assert.equal((await flow("skills", "install", "flow-cli", "--local", "--yes")).changed, 1);
  for (const providerId of ["codex", "antigravity"]) {
    await flow("agents", "update", "--change", JSON.stringify({ kind: "profile", id: providerId, patch: {
      enabled: true, command: process.execPath, args: '"' + probe.replaceAll("\\", "/") + '"',
    } }));
    const installed = await flow("skills", "installed", "--agent", providerId);
    const token = providerId === "codex" ? "$flow-cli" : "/flow-cli";
    assert.ok(installed.skills.some(s => s.token === token));
    server.sessions.createSession = request => {
      const agent = server.store.getSnapshot().installedAgents.find(a => a.providerId === providerId);
      assert.equal(request.providerId, providerId);
      assert.equal(agent.binaryPath, process.execPath);
      assert.equal(request.surface, "cli");
      return original(request);
    };
    const prompt = '中文 "arg" & (test) %TEMP% | --help';
    const session = await flow("agent", "launch", "--agent", providerId, "--surface", "terminal", "--prompt", prompt);
    const exit = await flow("terminal", "wait", session.handle, "--for", "exit", "--timeout", "10");
    assert.equal(exit.terminal.exitCode, 0);
    const observed = JSON.parse(readFileSync(log, "utf8"));
    assert.equal(observed.session, session.sessionId);
    assert.equal(observed.worktree, tree.id);
    assert.equal(observed.terminal, session.handle);
    assert.equal(observed.url, health.runtime.url);
    assert.ok(existsSync(observed.cli));
    if (providerId === "codex") assert.deepEqual(observed.args.slice(-2), ["--", prompt]);
    else assert.equal(observed.args.at(-1), "--prompt-interactive=" + prompt);
    await flow("terminal", "close", session.handle, "--yes");
  }
  console.log("Native launch passes prompt as one argument and injects the active instance, worktree, session and terminal");
  const catalog = await flow("rpc", "workflow.catalog.list");
  assert.ok(catalog.nodes.find(n => n.type.id === "flow.check"));
  const visual = catalog.templates.find(t => t.id === "opencv-acceptance");
  assert.equal(visual.graph.nodes.find(n => n.id === "check").params.maxChangedPercent, 0.1);
  assert.equal(catalog.nodes.find(n => n.type.id === "flow.opencv-measure").previewPort, "diff");
  const { workflow } = await flow("rpc", "workflow.save", "--input-json", JSON.stringify({
    projectId: project.id, name: "CLI graph", kind: "graph_v2", graph: catalog.example,
  }));
  const graphArgs = { workflowId: workflow.id, expectedVersion: workflow.version, worktreeId: tree.id,
    plan: { range: { scope: "through", nodeId: "check" } } };
  const { plan: preview } = await flow("rpc", "workflow.run.plan", "--input-json", JSON.stringify(graphArgs));
  assert.ok(preview.excluded.includes("review"));
  const { run: execution } = await flow("rpc", "workflow.run.start", "--input-json",
    JSON.stringify({ ...graphArgs, digest: preview.digest }));
  const { attempts } = await flow("rpc", "workflow.history.list", workflow.id, "check");
  assert.equal(attempts[0].runId, execution.id);
  const frozen = await flow("rpc", "workflow.attempt.get", workflow.id, attempts[0].id);
  assert.equal(frozen.node.params.ignoreCase, true);
  const { value } = await flow("rpc", "workflow.artifact.read", workflow.id, attempts[0].outputs[0].id);
  assert.equal(value.title, "已覆盖 3 / 3 项");
  console.log("Node graph discovery, scoped plan, run, history and immutable artifact read passed");
  if (process.env.FLOW_OPENCV_TEST === "1") {
    const { workflow: cv } = await flow("rpc", "workflow.save", "--input-json", JSON.stringify({
      projectId: project.id, name: visual.title, kind: "graph_v2", graph: visual.graph,
    }));
    const input = { workflowId: cv.id, expectedVersion: cv.version, worktreeId: tree.id, plan: { range: { scope: "all" } } };
    const { plan } = await flow("rpc", "workflow.run.plan", "--input-json", JSON.stringify(input));
    assert.deepEqual(plan.blocked, []);
    assert.match(plan.environments.measure, /^OpenCV /);
    const { run } = await flow("rpc", "workflow.run.start", "--input-json", JSON.stringify({ ...input, digest: plan.digest }));
    const end = Date.now() + 15000;
    let record;
    do {
      await pause(150);
      record = (await flow("rpc", "workflow.graph.get", cv.id, "--run-id", run.id)).run;
    } while (record.status === "running" && Date.now() < end);
    assert.equal(record.status, "completed");
    assert.equal(record.nodes.find(n => n.nodeId === "check").verdict, "fail");
    const artifact = record.nodes.find(n => n.nodeId === "measure").artifacts.find(a => a.port === "metrics");
    const { value: metrics } = await flow("rpc", "workflow.artifact.read", cv.id, artifact.id);
    assert.equal(metrics.changedPixels, 7170);
    console.log("CLI OpenCV example: completed run, independent failed verdict and 7,170 changed pixels");
  }
  await server.close();
  server = undefined;
  assert.equal(existsSync(join(dataDir, "cli-runtime.json")), false);
  console.log("PTY, CLI inside Flow, cursor reads, screen, exit, cleanup and discovery lifecycle passed");
} finally {
  await server?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
