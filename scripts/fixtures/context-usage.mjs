// One isolated CLI per turn. Include other sessions, old turns, billing totals
// and subagent activity so a wrong source cannot produce the expected reading.
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const input = createInterface({ input: process.stdin });
const write = frame => process.stdout.write(JSON.stringify(frame) + "\n");
const sessionId = "offline-thread";
const turnId = "current";
const model = { provider: "local", id: "small", contextWindow: 8000 };
if (args.includes("--version")) {
  console.log("1.0.4");
  input.close();
} else for await (const line of input) {
  const frame = JSON.parse(line);
  const { id, method, params } = frame;
  const reply = result => write({ id, result });
  if (args.includes("app-server")) {
    const notify = (method, data) => write({ method, params: { threadId: sessionId, turnId, ...data } });
    const count = (last, extra) => notify("thread/tokenUsage/updated", {
      tokenUsage: { last: { totalTokens: last }, total: { totalTokens: 710000 }, modelContextWindow: 128000 }, ...extra,
    });
    if (method === "initialize") reply({});
    if (method === "thread/start" || method === "thread/resume") reply({ thread: { id: sessionId }, model: "offline" });
    if (method === "turn/start") {
      count(112000);
      reply({ turn: { id: turnId } });
      notify("item/started", { item: { type: "contextCompaction" } });
      count(127000);
      notify("item/completed", { item: { type: "contextCompaction" } });
      count(12345);
      count(12345);
      count(90000, { turnId: "old" });
      count(91000, { threadId: "other" });
      notify("item/completed", { item: { type: "agentMessage", id: "reply", text: "已检查" } });
      notify("turn/completed", { turn: { id: turnId, status: "completed" } });
    }
  } else if (args.includes("--input-format")) {
    const root = { session_id: sessionId, parent_tool_use_id: null };
    write({ type: "assistant", session_id: "other", isSidechain: true, message: { model: "child" } });
    write({ ...root, type: "system", subtype: "init", model: "local" });
    const message = { id: "reply", model: "local", usage: { input_tokens: 10000, output_tokens: 0,
      cache_creation_input_tokens: 2000, cache_read_input_tokens: 5000 } };
    write({ ...root, type: "stream_event", event: { type: "message_start", message } });
    write({ ...root, type: "assistant", message });
    write({ ...root, type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 1000 } } });
    write({ ...root, type: "stream_event", event: { type: "message_stop" } });
    write({ ...root, type: "assistant", parent_tool_use_id: "agent", message: { ...message, model: "child" } });
    write({ ...root, type: "assistant", session_id: "other", message: { ...message, model: "child" } });
    write({ ...root, type: "result", result: "已检查", usage: { input_tokens: 60000 },
      modelUsage: { child: { contextWindow: 1000000 }, local: { contextWindow: 20000 } } });
  } else if (args.includes("rpc")) {
    const replyPi = data => write({ id, command: frame.type, type: "response", success: true, data });
    if (frame.type === "get_state") replyPi({ sessionFile: process.cwd() + "/pi.jsonl", model });
    if (frame.type === "get_available_models") replyPi({ models: [model] });
    if (frame.type === "prompt") {
      replyPi({});
      write({ type: "message_end", message: { role: "assistant", content: "已检查", provider: "local", model: "small",
        usage: { input: 900, output: 100, cacheRead: 1000, cacheWrite: 24 } } });
      write({ type: "agent_end" });
    }
  } else {
    const update = (update, owner = sessionId) => write({ method: "session/update", params: { sessionId: owner, update } });
    if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    if (method === "session/new" || method === "session/load") {
      update({ sessionUpdate: "usage_update", used: 3333, size: 4000 });
      reply({ sessionId });
    }
    if (method === "session/prompt") {
      update({ sessionUpdate: "compaction_update", compactionId: "one", status: "in_progress" });
      update({ sessionUpdate: "usage_update", used: 3999, size: 4000 });
      update({ sessionUpdate: "compaction_update", compactionId: "one", status: "completed" });
      update({ sessionUpdate: "usage_update", used: 512, size: params.prompt[0].text === "缺失" ? undefined : 4096 });
      if (params.prompt[0].text === "换模型") update({ sessionUpdate: "config_option_update",
        configOptions: [{ id: "model", currentValue: "other" }] });
      update({ sessionUpdate: "usage_update", used: 123, size: 456 }, "other");
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已检查" } });
      reply({ stopReason: "end_turn" });
    }
  }
}
