import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import {
  agentAttachmentCapabilities, agentPermissions, agentSurface, applyTurnDelta, canLaunch, chooseAgent, DEFAULT_AGENTS, describeProgress, isAgentId,
  chatImageMime, progressLabels, supportsImages, validateImages, type AgentAttachmentCapabilities, type AgentSessionRecord, type AppStateSnapshot, type ChatImage,
  type FlowCommandResultMap, type SessionMessageRecord, type SessionSurfaceMode, type WorktreeRecord, type WsServerMessage,
} from "@flow/shared";
import type { Args } from "./args.js";
import type { Runtime } from "./client.js";
import { validateCommand } from "./contract.js";
import { check, CliError, objectValue, usage } from "./errors.js";
import { scopeFilter, selectedTree, session } from "./selectors.js";
import { frame } from "./output.js";

function surface(value: string): SessionSurfaceMode {
  if (value === "terminal" || value === "cli") return "cli";
  if (value === "chat") return "chat";
  return usage("--surface 仅支持 chat、terminal 或 cli。");
}

function formatLimitMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return Number.isInteger(mb) ? String(mb) : mb.toFixed(1).replace(/\.0$/, "");
}

function images(args: Args, capabilities?: AgentAttachmentCapabilities): ChatImage[] | undefined {
  if (!args.has("image") && !args.has("images")) return;
  check(!args.has("image") || !args.has("images"), "请选择 --image 或 --images。");
  if (capabilities && (!capabilities.inlineImages || capabilities.maxImages <= 0)) {
    return usage("当前智能体不支持图片。");
  }
  const maxCount = capabilities ? capabilities.maxImages : 4;
  const maxSingleBytes = capabilities ? capabilities.maxSingleImageBytes : 6 * 1024 * 1024;
  const maxTotalBytes = capabilities ? capabilities.maxTotalImageBytes : 6 * 1024 * 1024;
  const value = args.has("image") ? [args.require("image")] : args.flags.get("images");
  check(Array.isArray(value) && value.length >= 1 && value.length <= maxCount, `请提供 1 至 ${maxCount} 张图片。`);
  const singleMb = formatLimitMb(maxSingleBytes);
  const files = value.map(item => {
    if (typeof item !== "string") return item;
    const stat = statSync(item);
    check(stat.isFile() && stat.size <= maxSingleBytes, `请提供 ${singleMb} MB 以内的图片文件。`);
    const data = readFileSync(item);
    const mime = chatImageMime(data);
    check(mime, "只接受 PNG、JPEG 或 WebP。");
    return { name: basename(item), mime, base64: data.toString("base64") };
  });
  try {
    validateImages(files, 0, { maxCount, maxSingleBytes, maxTotalBytes });
  } catch (error) {
    return usage((error as Error).message);
  }
  return files;
}

function input(args: Args, capabilities?: AgentAttachmentCapabilities) {
  const prompt = args.text("prompt", "text");
  const attachments = images(args, capabilities);
  if (prompt === undefined && !attachments?.length) {
    check(!args.bool("wait") && !args.bool("stream"), "请先提供 --prompt。");
    return;
  }
  check(prompt?.trim() || attachments?.length, "消息不能为空。");
  return {
    prompt: prompt ?? "", images: attachments,
    nativeQuestions: args.has("native-questions") ? args.bool("native-questions") : undefined,
    sampleSuggestion: args.bool("sample-suggestion"),
  };
}

type Input = NonNullable<ReturnType<typeof input>>;

function streamUpdate(previous: SessionMessageRecord | undefined, message: SessionMessageRecord, json: boolean) {
  const { phase, tool } = describeProgress(message);
  if (message.status === "streaming" && (!previous || describeProgress(previous).phase !== phase)) {
    frame({ kind: "progress", requestId: message.id, phase, tool }, json, progressLabels[phase]);
  }
  if (previous?.toolEvents !== message.toolEvents) {
    const before = new Map(previous?.toolEvents.map(t => [t.id, t]));
    for (const current of message.toolEvents) {
      const prior = before.get(current.id);
      if (prior === current || prior && JSON.stringify(prior) === JSON.stringify(current)) continue;
      if (json || !prior || current.status !== prior.status || current.summary !== prior.summary)
        frame({ kind: "tool", requestId: message.id, tool: current }, json,
          "[" + current.status + "] " + current.name + " · " + current.summary);
    }
  }
  if (json && message.thinking && message.thinking !== previous?.thinking) {
    const prefix = previous?.thinking ?? "";
    const append = message.thinking.startsWith(prefix);
    frame({ kind: "summary", requestId: message.id, append,
      text: append ? message.thinking.slice(prefix.length) : message.thinking }, true, "");
  }
  if (message.content !== previous?.content && message.content) {
    const append = message.content.startsWith(previous?.content ?? "");
    const text = append ? message.content.slice(previous?.content.length ?? 0) : message.content;
    frame({ kind: append ? "delta" : "replace", requestId: message.id, text }, json, text, true);
  }
}

type Reply = FlowCommandResultMap["session.turn"];

async function followReply(runtime: Runtime, first: Reply, deadline: number, observe: (message: SessionMessageRecord) => void) {
  const health = await runtime.health();
  if (!health.runtimeId) return;
  const id = first.message.id;
  const url = new URL("/ws", runtime.target.url);
  url.protocol = "ws:";
  url.search = new URLSearchParams({ turn: id, runtime: health.runtimeId }).toString();
  return new Promise<Reply | undefined>(resolve => {
    const socket = new WebSocket(url);
    let last = first;
    let active = true;
    function finish(reply?: Reply) {
      if (!active) return;
      active = false;
      clearTimeout(timer);
      socket.close();
      resolve(reply);
    }
    const timer = setTimeout(() => finish(), Math.max(0, deadline - Date.now()));
    socket.onmessage = event => {
      if (!active) return;
      try {
        const data = JSON.parse(String(event.data)) as WsServerMessage;
        if (data.kind === "turn.snapshot" && data.message.id === id) {
          last = { message: data.message, approvals: data.approvals };
        } else if (data.kind === "session.stream" && data.messageId === id) {
          const message = applyTurnDelta(last.message, data.event, data.revision);
          if (message === last.message) return;
          last = { ...last, message };
        } else return;
        observe(last.message);
        if (last.message.status !== "streaming" || last.approvals.length) finish(last);
      } catch { finish(); }
    };
    socket.onclose = socket.onerror = () => finish();
  });
}

async function waitForReply(runtime: Runtime, requestId: string) {
  const args = runtime.args;
  const deadline = Date.now() + args.int("timeout-ms", 60000, 1, 86400000);
  let previous: SessionMessageRecord | undefined;
  let subscribed = false;
  let messageId = requestId;
  let queued = false;
  if (((await runtime.health()).cliProtocol ?? 0) >= 2) {
    while (true) {
      const { receipt, approvals } = await runtime.command({ type: "session.receipt", requestId });
      if (!receipt) break; // Replies started in the desktop are addressed directly.
      if (receipt.delivery === "sent" && receipt.replyId) { messageId = receipt.replyId; break; }
      if (!queued && args.bool("stream")) {
        frame({ kind: "queued", requestId, receipt }, args.bool("json"), "待发消息 " + requestId);
        queued = true;
      }
      const remaining = deadline - Date.now();
      const outcome = receipt.delivery !== "queued" ? receipt.delivery : approvals.length ? "needs_input" :
        remaining <= 0 ? "timed_out" : undefined;
      if (outcome) return { ...receipt, requestId, outcome, approvals };
      await pause(Math.min(300, remaining));
    }
  }
  const read = () => runtime.command({ type: "session.turn", messageId });
  const observe = (message: SessionMessageRecord) => {
    if (args.bool("stream")) streamUpdate(previous, message.id === requestId ? message : { ...message, id: requestId }, args.bool("json"));
    previous = message;
  };
  let reply = await read();
  if (args.bool("stream")) frame({ kind: "accepted", requestId }, args.bool("json"), "请求 " + requestId);
  observe(reply.message);
  while (true) {
    const { message, approvals } = reply;
    const remaining = deadline - Date.now();
    const outcome = message.status === "completed" ? "success" : message.status === "error" ? "failed" :
      message.status === "aborted" ? "aborted" : approvals.length ? "needs_input" :
      remaining <= 0 ? "timed_out" : undefined;
    if (outcome) return { requestId, replyId: messageId, delivery: "sent", sessionId: message.sessionId, outcome, message, approvals };
    if (!subscribed) {
      subscribed = true;
      const pushed = await followReply(runtime, reply, deadline, observe);
      if (pushed) { reply = pushed; continue; }
    } else await pause(Math.min(remaining, 400));
    // A dropped socket or a wait deadline never cancels the underlying turn.
    reply = await read();
    observe(reply.message);
  }
}

async function deliver(runtime: Runtime, chat: AgentSessionRecord, content: Input, token: string) {
  const { args } = runtime;
  const sessionId = chat.id;
  if (args.has("retry-request")) {
    const requestId = args.require("retry-request");
    const { receipt } = await runtime.command({ type: "session.receipt", sessionId, requestId,
      prompt: content.prompt, images: content.images });
    if (!receipt) throw new CliError("receipt_missing", "未找到原发送回执，未重新发送。");
    return { ...receipt, replayed: true };
  }
  check(!(args.bool("now") && args.bool("interrupt")), "--now 和 --interrupt 不能同时使用。");
  check(chat.surface === "chat", "原生终端会话请先用 flow agent switch <ID> chat 返回聊天。");
  check(!args.has("turn-id") || args.bool("now") || args.bool("interrupt"), "--turn-id 需要配合 --now 或 --interrupt。");
  check(!args.has("turn-id") || args.require("turn-id") === chat.turn?.id, "指定的回合已结束或发生变化。");
  if (args.bool("queue") || args.bool("interrupt") || (args.bool("now") && chat.status === "running")) {
    check(!args.bool("queue") || !(args.bool("now") || args.bool("interrupt")),
      "--queue 不能和立即发送选项同时使用。");
    check(!args.has("native-questions") && !args.has("sample-suggestion"), "补充或排队的消息沿用会话偏好。");
    const interrupt = args.bool("interrupt");
    if (interrupt && !args.bool("yes")) throw new CliError("confirmation_required", "打断当前回合需要 --turn-id 和 --yes。");
    if (!args.bool("queue")) check(chat.turn?.action === (interrupt ? "interrupt" : "steer"),
      "该回合不能按此方式立即发送，可用 --queue 添加待发消息。");
    const response = await runtime.command({ type: "session.queue", sessionId, operation: {
      action: "add", requestId: token, prompt: content.prompt, images: content.images,
      sendNow: args.bool("queue") ? undefined : interrupt ?
        { kind: "interrupt", turnId: args.require("turn-id"), confirmed: true } :
        { kind: "steer", turnId: chat.turn!.id },
    } });
    if (response.deliveryError) throw new CliError("delivery_failed", response.deliveryError, { sessionId, token });
    return { sessionId, token, ...response, requestId: response.requestId ?? response.queuedId };
  }
  if (((await runtime.health()).cliProtocol ?? 0) >= 2)
    return runtime.command({ type: "session.submit", sessionId, token, ...content,
      nativeQuestions: content.nativeQuestions ?? chat.providerId === "codex" });
  const { assistantMessage, userMessage } = await runtime.command({ type: "session.send", sessionId, ...content,
    nativeQuestions: content.nativeQuestions ?? chat.providerId === "codex" });
  return { sessionId, userMessageId: userMessage.id, requestId: assistantMessage.id };
}

async function send(runtime: Runtime, chat: AgentSessionRecord, content: Input) {
  const token = randomUUID();
  const result = await deliver(runtime, chat, content, token).catch(error => {
    if (error instanceof CliError && ["timeout", "runtime_unavailable"].includes(error.code) && !runtime.args.has("retry-request"))
      throw new CliError(error.code, error.message + " 可使用 flow agent receipt " + token + " 查询原请求。",
        { sessionId: chat.id, token });
    throw error;
  });
  const { requestId } = result;
  if (!requestId) return result;
  if (!runtime.args.bool("wait") && !runtime.args.bool("stream")) return result;
  try { return { ...result, ...await waitForReply(runtime, requestId) }; }
  catch (error) {
    throw new CliError("wait_failed", "消息已接收，请使用 flow agent wait " + requestId + " 重新查看。" +
      (error instanceof Error ? " " + error.message : ""), result);
  }
}

export function prepareLaunch(args: Args, state: AppStateSnapshot) {
  const hasImages = args.has("image") || args.has("images");
  const bot = args.has("bot") ? state.roleBots.find(b => b.id === args.require("bot")) : undefined;
  if (args.has("bot")) check(bot, "找不到指定的 Bot。");
  const requested = args.optional("agent") ?? bot?.providerId;
  const config = state.agentSettings ?? DEFAULT_AGENTS;
  const chatRequired = bot || hasImages || args.bool("wait") || args.bool("stream") ||
    args.has("native-questions") || args.has("sample-suggestion");
  const mode = args.has("surface") ? surface(args.require("surface")) : chatRequired ? "chat" : undefined;
  if (mode === "cli") {
    check(!hasImages && !args.bool("stream") && !args.bool("wait") &&
      !args.has("sample-suggestion") && !args.has("native-questions"),
      "原生终端首条消息仅支持文本，启动后请用 terminal read 或 terminal wait。");
    check(!bot, "角色 Bot 需要聊天模式。");
  }
  const agent = requested ? state.installedAgents.find(a => a.providerId === requested) :
    chooseAgent(state.installedAgents, config.preferred, mode);
  check(agent && canLaunch(agent, mode), "智能体不存在、已禁用或不支持此模式。请运行 flow agent installed。");
  check(!hasImages || supportsImages(agent.providerId, agent), "当前智能体不支持图片。");
  check(!bot || agent.providerId === bot.providerId, "Bot 与智能体不匹配。");
  const capabilities = agentAttachmentCapabilities(agent.providerId, agent);
  const content = input(args, capabilities);
  const selected = mode ?? agentSurface(config, agent);
  if (content && selected === "cli") {
    check(["codex", "claude", "antigravity", "gemini"].includes(agent.providerId),
      "此智能体暂不支持终端首条消息，请先启动后使用 terminal send。");
    check(content.prompt.length <= 16000 && !content.prompt.includes("\0"), "终端首条消息最长 16000 个字符。");
  }
  const policy = args.optional("policy");
  const match = agentPermissions(agent.providerId, selected).find(p => p === policy);
  check(!policy || match, "该智能体或模式不支持所选权限。");
  check(!args.has("fast") || !args.has("no-fast"), "--fast 与 --no-fast 不能并用。");
  const settings = {
    providerId: agent.providerId, surface: selected, title: args.optional("title"),
    initialPrompt: selected === "cli" ? content?.prompt : undefined,
    model: args.optional("model"), effort: args.optional("effort"), botId: bot?.id,
    fast: args.has("fast") ? args.bool("fast") : args.bool("no-fast") ? false : undefined,
    policy: match, confirmFullAccess: args.bool("confirm-full-access"),
  };
  return { content: selected === "chat" ? content : undefined, settings };
}

export async function launch(runtime: Runtime, tree: WorktreeRecord, options: ReturnType<typeof prepareLaunch>) {
  const created = await runtime.command({ type: "session.create", worktreeId: tree.id, ...options.settings });
  const { session: chat, terminal } = created;
  const receipt = {
    session: chat, sessionId: chat.id, terminal, handle: terminal?.id ?? "flow_session_id:" + chat.id,
    sessionHandle: "flow_session_id:" + chat.id, terminalHandle: terminal?.id,
    worktreeId: tree.id, surface: chat.surface,
  };
  try {
    const navigation = runtime.args.bool("activate") ? await runtime.command({
      type: "desktop.request", worktreeId: tree.id, request: { action: "session", sessionId: chat.id },
    }) : undefined;
    return { ...receipt, ...navigation, ...options.content && await send(runtime, chat, options.content) };
  } catch (error) {
    if (error instanceof CliError && (error.code === "wait_failed" || error.details && objectValue(error.details) && error.details.token)) throw error;
    throw new CliError("session_created", "已创建会话 " + chat.id + "，后续操作未确认。请先检查会话。" +
      (error instanceof Error ? " " + error.message : ""), receipt);
  }
}

function describeSession(state: AppStateSnapshot, session: AgentSessionRecord) {
  const pending = state.agentApprovals?.find(a => a.sessionId === session.id);
  const phase = pending?.questions ? "waiting" : pending || session.status === "waiting_gate" ? "blocked" :
    session.status === "running" ? "working" : session.status === "error" ? "failed" : "done";
  return { ...session, state: phase, handle: "flow_session_id:" + session.id,
    sessionHandle: "flow_session_id:" + session.id, terminalHandle: session.activeTerminalId };
}

export async function agents(runtime: Runtime): Promise<unknown> {
  const args = runtime.args;
  const path = args.path;
  if (path === "agent wait") return waitForReply(runtime, args.require("request-id", "id"));
  if (path === "agent receipt") {
    const response = await runtime.command({ type: "session.receipt", requestId: args.require("request-id", "id"),
      sessionId: args.optional("session") });
    if (!response.receipt) throw new CliError("receipt_missing", "未找到该请求的回执。");
    return response;
  }
  if (path === "agent refresh") return runtime.command({ type: "agents.refresh" });
  if (path === "approval respond") {
    return runtime.command({ type: "agents.respond", id: args.require("id"), optionId: args.require("option") });
  }
  if (path === "approval answer") {
    const answers = args.flags.get("answers");
    check(Array.isArray(answers) && answers.every(a => Array.isArray(a) && a.every(v => typeof v === "string")),
      "--answers 需要按问题顺序排列的答案，例如 [[\"浅色\"]]。");
    return runtime.command({ type: "agents.answer", id: args.require("id"), answers });
  }
  const state = await runtime.state();
  const provider = args.optional("agent");
  if (provider) check(isAgentId(provider), "未知的智能体 " + provider);
  const limit = args.int("limit", 20, 1, 1000);
  const available = state.installedAgents.filter(a => !provider || a.providerId === provider);
  if ((path === "agent installed" || path === "agent models") && args.has("worktree"))
    selectedTree(args, state);
  switch (path) {
    case "skills installed": {
      const chat = args.has("session") ? session(state, args.require("session")) : undefined;
      const worktreeId = chat && !args.has("worktree") && !args.has("project") && !args.has("repo") ?
        chat.worktreeId : selectedTree(args, state).id;
      const providerId = provider ?? chat?.providerId ??
        chooseAgent(available, state.agentSettings?.preferred ?? DEFAULT_AGENTS.preferred, "chat")?.providerId;
      check(providerId && isAgentId(providerId), "请用 --agent 指定可用的聊天智能体。");
      check(!chat || chat.worktreeId === worktreeId && chat.providerId === providerId, "会话与所选智能体或工作区不匹配。");
      const catalog = await runtime.command({ type: "agents.discover", worktreeId, providerId, sessionId: chat?.id });
      return { providerId, worktreeId, skills: catalog.entries.filter(e => e.kind === "skill"), partial: catalog.partial };
    }
    case "agent installed": {
      const preferred = chooseAgent(state.installedAgents, state.agentSettings?.preferred ?? DEFAULT_AGENTS.preferred);
      return { agents: available.filter(a => args.bool("all") || a.installed && (args.bool("include-disabled") || a.enabled !== false))
        .map(a => ({ ...a, id: a.providerId, default: preferred?.providerId === a.providerId })) };
    }
    case "agent settings": return state.agentSettings;
    case "agent models": return { agents: available.filter(a => a.installed).map(a => ({
      providerId: a.providerId, models: a.models ?? [], defaultModel: a.defaultModel, defaultEffort: a.defaultEffort,
    })) };
    case "agent quota": {
      const quotas = args.bool("fresh") ? (await runtime.command({ type: "agents.refreshQuotas", manual: true })).quotas : state.agentQuotas ?? [];
      return { quotas: quotas.filter(q => !provider || q.providerId === provider) };
    }
    case "agent list": {
      const selected = args.optional("state");
      check(!selected || ["working", "waiting", "blocked", "done", "failed"].includes(selected),
        "--state 支持 working、waiting、blocked、done 或 failed。");
      return { sessions: state.agentSessions.filter(scopeFilter(args, state))
        .filter(s => (!provider || s.providerId === provider) && (!args.bool("running") || s.status === "running"))
        .map(s => describeSession(state, s)).filter(s => !selected || s.state === selected)
        .slice(0, args.has("limit") ? limit : undefined) };
    }
    case "agent launch": return launch(runtime, selectedTree(args, state), prepareLaunch(args, state));
    case "approval list": {
      const id = args.has("session") && session(state, args.require("session")).id;
      return { approvals: (state.agentApprovals ?? []).filter(a => !id || a.sessionId === id) };
    }
  }
  const chat = session(state, args.optional("id", "session"));
  const sessionId = chat.id;
  switch (path) {
    case "agent show": return { session: describeSession(state, chat), worktree: state.worktrees.find(w => w.id === chat.worktreeId),
      approvals: state.agentApprovals?.filter(a => a.sessionId === sessionId) ?? [] };
    case "agent read": return { sessionId, state: chat.status, messages: (await runtime.messages(sessionId)).slice(-limit) };
    case "agent send": {
      const agent = state.installedAgents.find(a => a.providerId === chat.providerId);
      const capabilities = agentAttachmentCapabilities(chat.providerId, agent);
      const content = input(args, capabilities);
      check(content, "请输入消息或使用 --prompt-file。");
      return send(runtime, chat, content);
    }
    case "agent stop": {
      const requestId = args.optional("request-id");
      const receipt = requestId && ((await runtime.health()).cliProtocol ?? 0) >= 2 ?
        (await runtime.command({ type: "session.receipt", requestId, sessionId })).receipt : undefined;
      return runtime.command({ type: "session.abort", sessionId, turnId: receipt?.replyId ?? requestId ?? chat.turn?.id });
    }
    case "agent rename": return runtime.command({ type: "session.update", sessionId, title: args.require("title", "name") });
    case "agent rm": return runtime.command({ type: "session.delete", sessionId });
    case "agent sync": return runtime.command({ type: "session.syncTranscript", sessionId });
    case "agent activate": return runtime.command({ type: "desktop.request", worktreeId: chat.worktreeId,
      request: { action: "session", sessionId } });
    case "agent switch": return runtime.command({ type: "session.switchSurface", sessionId,
      targetSurface: surface(args.require("surface")), sourceTerminalId: chat.activeTerminalId,
      confirmTerminalClose: args.optional("confirm-terminal-close") });
    case "agent fork": return runtime.command({ type: "session.fork", sessionId, messageId: args.require("message-id"),
      requestId: args.optional("request-id") ?? randomUUID(), retryToken: args.optional("retry-token"),
      historyOnly: args.bool("history-only") || undefined });
    case "agent queue": {
      const prompt = args.text("prompt");
      if (prompt === undefined && !args.has("operation")) return { sessionId, queue: chat.queue ?? { paused: false, items: [] } };
      check(prompt === undefined || !args.has("operation"), "不能同时指定 --operation 和消息。");
      const command: unknown = { type: "session.queue", sessionId, operation: args.has("operation") ? args.flags.get("operation") :
        { action: "add", prompt, requestId: args.optional("request-id") ?? randomUUID() } };
      validateCommand(command, "session.queue");
      return runtime.command(command);
    }
    default: return usage("未知的会话命令。");
  }
}
