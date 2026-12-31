// Local CLI/ACP stand-in for testing the real child-process, PTY and GUI paths.
// No SDK, HTTP requests, credentials or provider accounts are needed.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";

const args = process.argv.slice(2);
const mode = args[0];
const log = (row) => {
  if (process.env.TEST_INVOCATIONS) appendFileSync(process.env.TEST_INVOCATIONS, JSON.stringify(row) + "\n");
};
log({ args, cwd: process.cwd(), test: process.env.AGENT_TEST_COLOR });
const write = frame => process.stdout.write(JSON.stringify(frame) + "\n");
const sessionId = "offline-session";
const samplePng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const questions = [
  { id: "scope", header: "修改范围", question: "需要检查哪些部分？", multiSelect: true, options: [
    { label: "登录页面", description: "检查表单和错误提示" }, { label: "会话管理", description: "检查登录状态和过期处理" },
  ] },
  { id: "notes", header: "补充信息", question: "还有哪些验收要求？" },
];
if (args.includes("--test-recommended")) {
  questions[0].isOther = false;
  questions[0].options[0].label += " (Recommended)";
}
const input = createInterface({ input: process.stdin });
const chat = mode === "acp" || mode === "--acp" || args.includes("acp") || args.includes("stdio");
if (args.includes("--test-credential-error")) {
  console.error("test error " + process.env.AGENT_TEST_KEY);
  process.exitCode = 1;
  input.close();
} else if (mode === "--help") {
  console.log("Options: --acp");
  input.close();
} else if (mode === "--version") {
  console.log(process.env.TEST_VERSION || "1.0.4");
  input.close();
} else if (mode === "--mode" && args[1] === "rpc") {
  const sessionFile = join(process.cwd(), "pi-session.jsonl");
  const model = { provider: "local", id: "test", name: "Local Pi", reasoning: true };
  for await (const raw of input) {
    const frame = JSON.parse(raw);
    const { id, type: command } = frame;
    log({ frame });
    const reply = data => write({ id, type: "response", command, success: true, data });
    switch (command) {
      case "get_state":
        reply({ sessionFile, model, thinkingLevel: "low" });
        break;
      case "get_available_models":
        reply({ models: [model, { ...model, id: "pro", name: "Local Pro" }] });
        break;
      case "set_model":
        reply({ provider: frame.provider, id: frame.modelId });
        break;
      case "set_thinking_level":
        reply({});
        break;
      case "prompt":
        write({ type: "response", command, success: true });
        if (args.includes("--test-exit")) process.exit(3);
        write({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "检查…" } });
        write({ type: "tool_execution_start", toolCallId: "read", toolName: "read", args: { path: "demo.ts" } });
        write({ type: "tool_execution_end", toolCallId: "read", isError: false, result: { content: "文字" } });
        write({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "已检查" } });
        write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "已检查完毕" }] } });
        write({ type: "agent_end" });
        break;
    }
  }
} else if (mode === "exec" && !chat) {
  let prompt = "";
  for await (const line of input) prompt += line;
  write({ type: "thread.started", thread_id: sessionId });
  write({ type: "item.completed", item: { type: "agent_message", text: "离线回复 · " + prompt } });
} else if (args.includes("app-server")) {
  const turnId = "turn-42";
  const threadId = sessionId;
  const command = "git status --short";
  const item = { id: "tool-1", type: "commandExecution", command };
  const notify = (method, params) => write({ method, params: { threadId, turnId, ...params } });
  for await (const raw of input) {
    const { id, method, params, result } = JSON.parse(raw);
    if (method) log({ method, params });
    switch (method) {
      case "initialize":
        write({ id, result: {} });
        break;
      case "model/list":
        write({ id, result: { data: [{ model: "offline", defaultReasoningEffort: "medium", isDefault: true }] } });
        break;
      case "thread/start": case "thread/resume":
        write({ id, result: { thread: { id: threadId }, model: "offline",
          ...(method === "thread/resume" ? { model: "test-pro", reasoningEffort: "high" } : {}), ...params, sandbox: {
          type: args.includes("--test-mismatch") ? (params.sandbox === "danger-full-access" ? "readOnly" : "dangerFullAccess")
            : params.sandbox === "danger-full-access" ? "dangerFullAccess" : params.sandbox === "workspace-write" ? "workspaceWrite" : "readOnly",
        } } });
        break;
      case "thread/sample":
        if (!args.includes("--test-slow-sample")) write({ id, result: { responseId: "guess",
          text: args.includes("--test-abstain") ? "NO_PREDICTION" : "请补充图片预览测试" } });
        break;
      case "turn/start":
        write({ id, result: { turn: { id: turnId, status: "inProgress" } } });
        if (args.includes("--test-live-progress")) {
          notify("turn/plan/updated", { plan: [
            { step: "定位工作区", status: "completed" }, { step: "核对文件变更", status: "inProgress" },
          ] });
          notify("item/started", { item: { type: "reasoning", id: "summary" } });
          notify("item/reasoning/summaryTextDelta", { itemId: "summary", delta: "检查当前分支" });
          notify("item/completed", { item: { type: "reasoning", id: "summary", summary: ["检查当前分支和文件状态"] } });
          notify("item/started", { item: { type: "agentMessage", id: "first", phase: "commentary" } });
          notify("item/agentMessage/delta", { itemId: "first", delta: "我会先检查工作区" });
          notify("item/completed", { item: { type: "agentMessage", id: "first", text: "我会先检查工作区的改动。" } });
          notify("item/started", { item });
          notify("item/commandExecution/outputDelta", { itemId: item.id, delta: " M src/" });
          notify("item/commandExecution/outputDelta", { itemId: item.id, delta: "index.ts" });
          if (args.includes("--test-hold-activity")) break;
        }
        if (args.includes("--test-chat-output")) {
          notify("item/completed", { item: { id: "img", type: "imageGeneration", result: samplePng } });
          notify("turn/completed", { turn: { id: turnId, status: "completed" } });
          break;
        }
        if (args.includes("--test-exit")) process.exit(3);
        if (args.includes("--test-questions")) {
          write({ id: 813, method: "item/tool/requestUserInput", params: { threadId, turnId, questions } });
          break;
        }
        if (args.includes("--test-permissions")) {
          write({ id: 814, method: "item/permissions/requestApproval", params: {
            threadId, turnId, reason: "查询文档", permissions: { network: { enabled: true } },
          } });
          break;
        }
        notify("item/started", { item });
        write({ id: 812, method: "item/commandExecution/requestApproval", params: {
          threadId, turnId, command, itemId: item.id, availableDecisions: ["accept", "decline"],
        } });
        break;
      default: {
        if (id === 813 || id === 814) {
          log({ result });
          const text = id === 813 ? "已收到回答" : "已收到权限决定";
          notify("item/completed", { item: { id: "m", type: "agentMessage", text } });
          if (id === 813) {
            notify("item/plan/delta", { itemId: "p", delta: "## 计划" });
            notify("item/completed", { item: { id: "p", type: "plan", text: "## 计划" } });
          }
          notify("turn/completed", { turn: { id: turnId, status: "completed" } });
          break;
        }
        if (id !== 812) break;
        log({ decision: result.decision });
        const ok = result.decision === "accept";
        notify("item/completed", { item: { ...item, status: ok ? "completed" : "declined", aggregatedOutput: ok ? "clean" : "" } });
        const text = ok ? "没有改动" : "已取消";
        notify("item/reasoning/summaryTextDelta", { itemId: "t", delta: "检查状态" });
        notify("item/agentMessage/delta", { itemId: "m", delta: text });
        notify("item/completed", { item: { type: "agentMessage", id: "m", text, phase: "final_answer" } });
        notify("turn/completed", { turn: { id: turnId, status: "completed" } });
      }
    }
  }
} else if (args.includes("--input-format")) {
  const inputData = { file_path: "demo.ts", content: "export const i = 1;" };
  const request_id = "permission-test";
  for await (const raw of input) {
    const frame = JSON.parse(raw);
    log({ frame });
    if (frame.type === "user") {
      write({ type: "system", subtype: "init", session_id: sessionId, ...(args.includes("--test-catalog") ? {
        slash_commands: ["compact", "review", "write", process.env.AGENT_TEST_COLOR], skills: ["review", "hidden"],
      } : {}) });
      if (args.includes("--test-chat-output")) {
        write({ type: "assistant", session_id: sessionId, message: { content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: samplePng } },
          { type: "text", text: "图片已生成" },
        ] } });
        write({ type: "result", result: "图片已生成" });
        write({ type: "prompt_suggestion", session_id: sessionId, suggestion: "请补充图片预览测试" });
        write({ type: "prompt_suggestion", session_id: "wrong-chat", suggestion: "不应显示" });
        continue;
      }
      const question = args.includes("--test-questions");
      write({ type: "control_request", request_id, request: {
        subtype: "can_use_tool", tool_name: question ? "AskUserQuestion" : "Write", input: question ? { questions } : inputData,
      } });
    } else if (frame.type === "control_response" && frame.response.request_id === request_id) {
      const ok = frame.response.response.behavior === "allow";
      write({ type: "result", result: ok ? "已编辑" : "已拒绝" });
      if (args.includes("--test-suggestion"))
        write({ type: "prompt_suggestion", session_id: sessionId, suggestion: "请补充登录状态过期的测试" });
    }
  }
} else if (chat) {
  let promptId;
  const reply = (id, result) => write({ jsonrpc: "2.0", id, result });
  const update = payload => write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: payload } });
  const text = text => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const read = { toolCallId: "read-1", title: "读取项目文件", kind: "read", locations: [{ path: "src/index.ts" }] };
  for await (const raw of input) {
    const { id, method, params, result } = JSON.parse(raw);
    if (method) log({ method, params });
    switch (method) {
      case "initialize":
        reply(id, { protocolVersion: 1, agentCapabilities: {
          loadSession: true, promptCapabilities: { image: !args.includes("--text-only") },
          ...(args.includes("--test-fork") ? { sessionCapabilities: { fork: {} } } : {}),
        } });
        break;
      case "session/fork":
        reply(id, { sessionId: "offline-fork" });
        break;
      case "session/load":
      case "session/new":
        if (method === "session/load") text("不应再次显示的旧消息");
        if (args.includes("--test-catalog")) update({ sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "acp-command", description: "检查工作区 " + (process.env.AGENT_TEST_COLOR || "") },
            { name: "skill:acp-skill" }, { name: "plan", description: "制定计划" }] });
        reply(id, { sessionId, configOptions: [
          { id: "mode", category: "mode", currentValue: "default" },
          { id: "model", category: "model", currentValue: method === "session/load" ? "test-pro" : "offline", options: [
            { value: "offline", name: "本地模型" },
            { group: "more", options: [{ value: "test-pro", name: "Test Pro", description: "private-metadata" }] },
          ] },
          { id: "thinking_level", category: "thought_level", currentValue: method === "session/load" ? "high" : "low",
            options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
        ] });
        break;
      case "session/set_config_option":
        if (params.configId === "model" && args.includes("--test-dynamic-effort")) {
          reply(id, { configOptions: [{ id: "model", currentValue: params.value },
            { id: "thought_level", currentValue: "max", options: [{ value: "none" }, { value: "low" }, { value: "max" }] }] });
          break;
        }
        reply(id, { configOptions: [{ id: params.configId, currentValue: params.value }] });
        break;
      case "session/prompt":
        promptId = id;
        if (args.includes("--test-live-progress")) {
          update({ sessionUpdate: "compaction_update", status: "in_progress" });
          update({ sessionUpdate: "compaction_update", status: "completed" });
          update({ sessionUpdate: "plan", entries: [
            { content: "检查项目结构", status: "completed" }, { content: "读取入口文件", status: "in_progress" },
          ] });
          text("我会检查入口文件。");
        }
        if (args.includes("--test-chat-output")) {
          update({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: samplePng } });
          reply(promptId, { stopReason: "end_turn" });
          break;
        }
        if (args.includes("--test-questions")) {
          write({ jsonrpc: "2.0", id: "acp-question", method: "session/request_permission", params: {
            sessionId, toolCall: args.includes("--qwen") ? { toolCallId: "q", _meta: {
              qwenInteractionKind: "user_question", qwenQuestions: questions,
            } } : { toolCallId: "interaction_1", title: "选一个主题" },
            options: [{ kind: "allow_once", name: "浅色", optionId: "light" }, { kind: "allow_once", name: "深色", optionId: "dark" }],
          } });
          break;
        }
        if (args.includes("--test-catalog")) write({ method: "session/update", params: {
          sessionId: "other", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "foreign" }] },
        } });
        update({ sessionUpdate: "agent_thought_chunk", content: { type: "text",
          text: args.includes("--test-live-progress") ? "正在检查入口文件的依赖关系" : "正在检查…" } });
        update({ ...read, sessionUpdate: "tool_call", status: "in_progress" });
        if (args.includes("--test-hold-activity")) break;
        write({ jsonrpc: "2.0", id: "permission-1", method: "session/request_permission", params: {
          sessionId, toolCall: { ...read, rawInput: { path: "src/index.ts" } },
          options: [
            { kind: "reject_once", name: "拒绝", optionId: "no" },
            { kind: "allow_once", name: "允许一次", optionId: "yes" },
          ],
        } });
        break;
      default: {
        if (id === "acp-question") {
          log({ result });
          text("已收到回答");
          reply(promptId, { stopReason: "end_turn" });
          break;
        }
        if (id !== "permission-1") break;
        const ok = result.outcome?.optionId === "yes";
        update({ sessionUpdate: "tool_call_update", toolCallId: read.toolCallId, status: ok ? "completed" : "failed" });
        text(ok ? "已读取 " : "已取消 ");
        text("src/index.ts");
        reply(promptId, { stopReason: "end_turn" });
      }
    }
  }
} else {
  console.log("Flow offline CLI ready  " + JSON.stringify(args));
  for await (const line of input) {
    if (line === "exit") break;
    console.log("offline: " + line);
  }
}
