import { isAbsolute, relative } from "node:path";
import type { SessionMessageRecord } from "@flow/shared";
import { nativeUserText } from "../sessions/nativePrompt.js";
import { resolveProgram } from "./agentLaunch.js";
import { record, records, startAgentRpc, stringValue, type AgentRpc, type ObjectValue } from "./agentRpc.js";
import type { AgentSettingsService } from "./agentSettings.js";
import type { ForkRequest } from "./types.js";

function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unverified Codex history");
}

// exec --json and older Flow databases don't carry native turn IDs. Match every
// prompt and reply in order from the start, never a text search for the selected reply.
function matchesText(turn: ObjectValue, prompts: SessionMessageRecord[], reply: SessionMessageRecord) {
  const items = records(turn.items);
  const users = items.filter(item => item.type === "userMessage");
  const answers = items.filter(item => item.type === "agentMessage" || item.type === "plan");
  return users.length === prompts.length && users.every((user, i) => {
    const blocks = records(user.content);
    // codex exec receives Flow's workspace instructions inline on Git projects.
    const text = blocks.filter(b => b.type === "text").map(b => b.text).join("");
    const unwrapped = nativeUserText(text);
    const legacy = text.replace(/^\[System Instructions\]\r?\n[\s\S]*?\r?\n\r?\n\[User Request\]\r?\n/, "");
    return (text === prompts[i].content || unwrapped === prompts[i].content || legacy === prompts[i].content) &&
      blocks.filter(b => b.type === "image" || b.type === "localImage").length === (prompts[i].imageCount ?? 0);
  }) && answers.map(item => item.text).join("\n") === reply.content;
}

// The source may continue while we read. For the child, insist on seeing the
// exact end too, in case an older app-server silently ignored lastTurnId.
async function* turns(rpc: AgentRpc, threadId: string, full: boolean) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await rpc.call("thread/turns/list", {
      threadId, cursor, sortDirection: "asc", limit: full ? 10 : 100, itemsView: full ? "full" : "notLoaded",
    });
    requireMatch(Array.isArray(page.data));
    for (const turn of records(page.data)) yield turn;
    if (page.nextCursor === null) return;
    cursor = stringValue(page.nextCursor);
    requireMatch(cursor && !seen.has(cursor) && page.data.length);
    seen.add(cursor);
  } while (cursor);
}

export async function forkCodex({ source, cwd, history, signal, verifiedId, beforeCreate }: ForkRequest, settings: AgentSettingsService) {
  if (history.some(m => m.source !== "chat" || m.status !== "completed"))
    throw new Error("Codex 暂不支持分叉含有未完成回合或 CLI 导入消息的记录。");
  const { file, base, env, custom } = resolveProgram("codex", source.policy, "chat", settings);
  const threadId = source.providerSessionId!;
  const rpc = startAgentRpc({
    file, cwd, env, args: [...base, ...custom, "app-server", "--listen", "stdio://"],
  }, {
    notify() {},
    async request() { throw new Error("Forking cannot approve or execute tools"); },
  }, AbortSignal.any([signal, AbortSignal.timeout(60_000)]), "codex");
  let recording = false;
  try {
    await rpc.call("initialize", {
      clientInfo: { name: "flow", title: "Flow", version: "0.1.0" }, capabilities: { experimentalApi: true },
    });
    rpc.notify("initialized", {});
    const parent = record((await rpc.call("thread/read", { threadId, includeTurns: false })).thread);
    const sameDir = (path: unknown) => typeof path === "string" && isAbsolute(path) && !relative(cwd, path);
    requireMatch(parent.id === threadId && sameDir(parent.cwd) && stringValue(parent.modelProvider));
    const full = history.some(m => m.role === "assistant" && !m.externalId);
    const original = turns(rpc, threadId, full);
    const ids: string[] = [];
    let prompts: SessionMessageRecord[] = [];
    for (const message of history) {
      if (message.role === "user") { prompts.push(message); continue; }
      requireMatch(message.role === "assistant" && prompts.length);
      const { value: turn } = await original.next();
      requireMatch(turn && turn.status === "completed" && stringValue(turn.id));
      requireMatch(message.externalId ? message.externalId === turn.id : matchesText(turn, prompts, message));
      ids.push(String(turn.id));
      prompts = [];
    }
    requireMatch(ids.length && !prompts.length && new Set(ids).size === ids.length);
    // Copying history never needs workspace writes, tool approvals or a model turn.
    // The regular resume path applies the session's policy when the user sends.
    const permission = { sandbox: "read-only", approvalPolicy: "never", approvalsReviewer: "user" };
    // Recovery only reads the child whose original fork response already
    // passed the permission checks. Never resume or modify an uncertain ID.
    if (!verifiedId) {
      recording = true;
      beforeCreate();
      recording = false;
    }
    const fork = verifiedId
      ? await rpc.call("thread/read", { threadId: verifiedId, includeTurns: false })
      : await rpc.call("thread/fork", {
        threadId, lastTurnId: ids.at(-1), excludeTurns: true, cwd, model: source.model, ...permission,
      });
    const child = record(fork.thread);
    const id = stringValue(child.id);
    const sandbox = record(fork.sandbox).type ?? fork.sandbox;
    requireMatch(/^[a-zA-Z0-9][\w.-]{0,200}$/.test(id) && id.toLowerCase() !== threadId.toLowerCase() && child.forkedFromId === threadId &&
      child.ephemeral === false && sameDir(child.cwd) && child.modelProvider === parent.modelProvider);
    if (verifiedId) requireMatch(id === verifiedId);
    else requireMatch((sandbox === permission.sandbox || sandbox === "readOnly") &&
      fork.approvalPolicy === permission.approvalPolicy && fork.approvalsReviewer === permission.approvalsReviewer);
    let count = 0;
    for await (const turn of turns(rpc, id, false)) {
      requireMatch(count < ids.length && turn.id === ids[count] && turn.status === "completed");
      count++;
    }
    requireMatch(count === ids.length);
    return { providerSessionId: id };
  } catch {
    // Never return raw CLI diagnostics (they may echo launch secrets or paths).
    if (recording) throw new Error("原回答、工作区或智能体设置已变更，或无法保存分叉请求。未向 Codex 发起分叉。");
    throw new Error("Codex 无法核验分叉的回合或权限。请确认 CLI 支持按回合分叉，且本地聊天记录完整。");
  } finally {
    await rpc.close();
  }
}
