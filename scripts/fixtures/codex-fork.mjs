// An offline, persisted app-server. Each launch starts with no in-memory thread.
// The next reply can only see history read from the id supplied on resume.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";

const home = process.env.CODEX_HOME;
const mode = readFileSync(join(home, "fork-fixture-mode"), "utf8");
const write = value => console.log(JSON.stringify(value));
const audit = value => appendFileSync(join(home, "calls.jsonl"), JSON.stringify(value) + "\n");
const path = id => {
  assert.match(id, /^[a-f0-9-]{36}$/);
  return join(home, id + ".jsonl");
};
// A concurrent fork can still read the previous committed snapshot while the
// parent appends its next one. Never truncate or replace an open Windows file.
function load(id) {
  const lines = readFileSync(path(id), "utf8").split("\n");
  return JSON.parse(lines.at(-2));
}
const save = t => appendFileSync(path(t.id), JSON.stringify(t) + "\n");
function fresh() {
  const id = randomUUID();
  return { id, sessionId: id, cwd: process.cwd(), modelProvider: "offline", ephemeral: false, turns: [] };
}
function answer(thread, prompt) {
  const before = thread.turns.map(t => t.items[0].content[0].text);
  audit({ threadId: thread.id, before, prompt });
  const text = "已收到 " + prompt;
  const turn = { id: randomUUID(), status: "completed", items: [
    { type: "userMessage", content: [{ type: "text", text: prompt }] },
    { type: "agentMessage", text },
  ] };
  thread.turns.push(turn);
  save(thread);
  return turn;
}

const args = process.argv.slice(2);
if (args.includes("exec")) {
  const thread = args.includes("resume") ? load(args.at(-2)) : fresh();
  assert.equal(args[args.indexOf("-s") + 1], "workspace-write");
  let prompt = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) prompt += chunk;
  if (mode === "wrong-resume") {
    write({ type: "thread.started", thread_id: thread.forkedFromId });
    write({ type: "item.completed", item: { type: "agent_message", text: "unrelated reply" } });
  } else {
    write({ type: "thread.started", thread_id: thread.id });
    const turn = answer(thread, prompt);
    write({ type: "item.completed", item: { type: "agent_message", text: turn.items[1].text } });
    write({ type: "turn.completed" });
  }
} else {
  assert.deepEqual(args, ["app-server", "--listen", "stdio://"]);
  let thread;
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id, params } = JSON.parse(line);
    if (method === "initialized") continue;
    const respond = result => write({ id, result });
    const open = t => respond({
      thread: { ...t, turns: [] }, model: "offline", approvalPolicy: params.approvalPolicy,
      approvalsReviewer: params.approvalsReviewer, sandbox: {
        type: method === "thread/fork" && mode === "unsafe" ? "dangerFullAccess" :
          params.sandbox === "read-only" ? "readOnly" : "workspaceWrite",
      },
    });
    if (method === "initialize") respond({});
    else if (method === "model/list") respond({ data: [{ model: "offline", isDefault: true }] });
    else if (method === "thread/start" || method === "thread/resume") {
      thread = params.threadId ? load(params.threadId) : fresh();
      const { sandbox, approvalPolicy, approvalsReviewer } = params;
      const policy = { sandbox, approvalPolicy, approvalsReviewer };
      if (thread.forkedFromId) assert.deepEqual(policy, thread.policy);
      thread.policy = policy;
      open(thread);
    } else if (method === "turn/start") {
      assert.equal(params.threadId, thread.id);
      const prompt = params.input[0].text;
      if (prompt === "等待审批") {
        const turnId = randomUUID();
        respond({ turn: { id: turnId } });
        write({ id: 700, method: "item/commandExecution/requestApproval", params: {
          threadId: thread.id, turnId, command: "offline-only", availableDecisions: ["decline", "accept"],
        } });
        continue;
      }
      const turn = answer(thread, prompt);
      respond({ turn: { id: turn.id } });
      write({ method: "item/completed", params: { threadId: thread.id, turnId: turn.id,
        item: { ...turn.items[1], id: "reply" } } });
      write({ method: "turn/completed", params: { threadId: thread.id, turn } });
    } else if (method === "thread/read") {
      if (mode === "read-error") {
        write({ id, error: { message: "untrusted-provider-output " + home } });
        continue;
      }
      const parent = load(params.threadId);
      if (parent.forkedFromId) audit({ method, threadId: parent.id });
      if (mode === "wrong-workspace") parent.cwd = home;
      respond({ thread: { ...parent, turns: [] } });
    } else if (method === "thread/turns/list") {
      const current = load(params.threadId);
      if (mode === "changed-child" && current.forkedFromId) current.turns.push(load(current.forkedFromId).turns.at(-1));
      assert.equal(params.sortDirection, "asc");
      const start = Number(params.cursor || 0);
      const data = current.turns.slice(start, start + 1);
      if (params.itemsView !== "full") for (const t of data) t.items = [];
      if (mode === "mismatch" && !current.forkedFromId && data.length) data[0].id = randomUUID();
      respond({ data, nextCursor: mode === "loop" ? "1" : start + 1 < current.turns.length ? String(start + 1) : null });
    } else if (method === "thread/fork") {
      audit({ method, params });
      if (mode === "unsupported") {
        write({ id, error: { message: "untrusted-provider-output " + home } });
        continue;
      }
      const parent = load(params.threadId);
      const index = parent.turns.findIndex(t => t.id === params.lastTurnId);
      assert.ok(index >= 0 && params.excludeTurns === true);
      const child = { ...fresh(), sessionId: parent.id, forkedFromId: parent.id, policy: parent.policy,
        turns: parent.turns.slice(0, mode === "overrun" ? undefined : index + 1) };
      if (mode === "altered") child.turns[0].id = randomUUID();
      if (mode === "short") child.turns.pop();
      if (mode === "wrong-origin") child.forkedFromId = randomUUID();
      save(child);
      audit({ method: "fork.saved", id: child.id, parentId: parent.id, turns: child.turns.map(t => t.id) });
      if (mode === "no-ack") {
        console.error("untrusted-provider-output " + home);
        process.exit(1);
      }
      if (mode === "delay") {
        const deadline = Date.now() + 10000;
        while (readFileSync(join(home, "fork-fixture-mode"), "utf8") !== "normal") {
          assert.ok(Date.now() < deadline);
          await pause(20);
        }
      }
      open(mode === "same-id" ? { ...child, id: parent.id } : child);
    } else {
      audit({ method: "unexpected", attempted: method });
      throw new Error("Unexpected fixture call");
    }
  }
}
