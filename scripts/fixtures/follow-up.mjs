// Offline Codex transport for the queue tests. No model, account or network.
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const write = frame => process.stdout.write(JSON.stringify(frame) + "\n");
const log = data => {
  if (process.env.TEST_FOLLOW_UP_LOG) appendFileSync(process.env.TEST_FOLLOW_UP_LOG, JSON.stringify(data) + "\n");
};
const threadId = "offline-thread";
const turnId = "offline-turn";
const input = createInterface({ input: process.stdin });
if (args[0] === "exec") {
  const lines = [];
  for await (const line of input) lines.push(line);
  const prompt = lines.join("\n");
  log({ method: "exec", prompt, args });
  write({ type: "thread.started", thread_id: threadId });
  if (prompt === "等待中断") setInterval(() => {}, 5000);
  else if (prompt === "模拟执行失败") write({ type: "turn.failed", error: { message: "模拟失败" } });
  else write({ type: "item.completed", item: { type: "agent_message", text: "离线回复 · " + prompt } });
} else {
  assert.ok(args.includes("app-server"));
  const notify = (method, params) => write({ method, params: { threadId, turnId, ...params } });
  const complete = () => notify("turn/completed", { turn: { id: turnId, status: "completed" } });
  for await (const line of input) {
    const frame = JSON.parse(line);
    log(frame);
    const { id, method, params } = frame;
    if (method === "initialize") write({ id, result: {} });
    if (method === "model/list") write({ id, result: { data: [{ model: "offline", isDefault: true }] } });
    if (method === "thread/start" || method === "thread/resume") {
      write({ id, result: { ...params, model: "offline", thread: { id: threadId } } });
    }
    if (method === "turn/start") {
      write({ id, result: { turn: { id: turnId, status: "inProgress" } } });
      notify("item/agentMessage/delta", { itemId: "message", delta: "已开始" });
      const prompt = params.input[0].text;
      if (prompt === "等待审批") write({
        id: 810, method: "item/commandExecution/requestApproval",
        params: { threadId, turnId, itemId: "test", command: "git status", availableDecisions: ["decline", "accept"] },
      });
      if (prompt === "直接完成") complete();
    }
    if (id === 810) {
      assert.equal(frame.result.decision, "decline");
      notify("item/agentMessage/delta", { itemId: "message", delta: "，已拒绝" });
    }
    if (method === "turn/steer") {
      assert.equal(params.expectedTurnId, turnId);
      assert.equal(params.threadId, threadId);
      const prompt = params.input[0].text;
      if (prompt === "拒收") {
        write({ id, error: { code: -32601, message: "Unsupported method" } });
        continue;
      }
      if (prompt === "断开连接") process.exit(3);
      if (prompt === "无回执") continue;
      if (prompt === "先结束后回执") complete();
      write({ id, result: { turnId: prompt === "错误回执" ? "another-turn" : turnId } });
      if (prompt === "结束") complete();
    }
  }
}
