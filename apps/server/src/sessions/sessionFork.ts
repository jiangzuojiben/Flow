import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  HistoryForkRequired, isForkReply, nativeForkAvailable, supportsSessionFork,
  type AgentSessionRecord, type FlowCommand, type SessionMessageRecord,
} from "@flow/shared";
import type { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { CodexForkAttempt } from "./codexForkAttempt.js";

type Fork = Extract<FlowCommand, { type: "session.fork" }>;
type HistoryRow = SessionMessageRecord & { steeredTo?: string };

// The assistant placeholder is inserted with the initial prompt. Later inputs
// acknowledged by that turn can be stored *after* it. Timestamps and the order
// in the renderer are not sufficient evidence of turn membership.
export function throughReply(messages: HistoryRow[], storedIds: string[]) {
  const byId = new Map(messages.map(m => [m.id, m]));
  const reply = byId.get(storedIds.at(-1) ?? "");
  if (!reply || !isForkReply(reply)) throw new Error("请选择当前聊天中已完成的回答。");
  const inputs = new Map<string, HistoryRow[]>();
  for (const message of messages) {
    if (!message.steeredTo) continue;
    const group = inputs.get(message.steeredTo) ?? [];
    group.push(message);
    inputs.set(message.steeredTo, group);
  }
  const history: HistoryRow[] = [];
  for (const id of storedIds) {
    const row = byId.get(id);
    if (!row) throw new Error("聊天记录已变更，请重试。");
    if (row.steeredTo) continue;
    history.push(...(inputs.get(id) ?? []), row);
  }
  if (history.at(-1) !== reply || history.some(m => m.sessionId !== reply.sessionId ||
    (m.steeredTo && (m.role !== "user" || m.status !== "completed" || byId.get(m.steeredTo)?.role !== "assistant")) ||
    m.status === "streaming" || m.toolEvents.some(t => t.status === "running"))) {
    throw new Error("所选回合的记录尚不完整。");
  }
  return history;
}

function readHistory(store: FlowSqliteStore, { sessionId, messageId }: Fork) {
  const rows = store.db.prepare(`SELECT id FROM session_messages WHERE session_id = ?
    AND rowid <= (SELECT rowid FROM session_messages WHERE session_id = ? AND id = ?) ORDER BY rowid`)
    .all(sessionId, sessionId, messageId);
  return throughReply(store.listSessionMessages(sessionId), rows.map(row => String(row.id)));
}

function installHistory(store: FlowSqliteStore, cmd: Fork, sessionId: string, history: HistoryRow[]) {
  const ids = new Map(history.map(m => [m.id, randomUUID()]));
  const copyImages = store.db.prepare(`INSERT INTO session_images (message_id, position, name, mime, data)
    SELECT ?, position, name, mime, data FROM session_images WHERE message_id = ?`);
  for (const m of history) {
    const copy: HistoryRow = {
      id: ids.get(m.id)!, sessionId, role: m.role, source: m.source, externalId: m.externalId,
      content: m.content, thinking: m.thinking, replyParts: m.replyParts, toolEvents: m.toolEvents, status: m.status, createdAt: m.createdAt,
      steeredTo: m.steeredTo && ids.get(m.steeredTo),
    };
    store.insertSessionMessage(copy);
    if (m.imageCount && copyImages.run(copy.id, m.id).changes !== m.imageCount) {
      throw new Error("无法复制原消息中的图片。");
    }
  }
  store.db.prepare(`INSERT INTO session_forks
    (session_id, request_id, source_session_id, source_message_id, inherited_message_id, history_only)
    VALUES (?, ?, ?, ?, ?, ?)`).run(sessionId, cmd.requestId, cmd.sessionId, cmd.messageId, ids.get(cmd.messageId)!, Number(!!cmd.historyOnly));
}

export class SessionForks {
  private readonly lifetime = new AbortController();
  private readonly pending = new Map<string, {
    cmd: Fork; worktreeId: string; result: Promise<AgentSessionRecord>;
  }>();

  constructor(private readonly store: FlowSqliteStore, private readonly adapters: AgentAdapterRegistry) {}

  inProgress(worktreeId: string) {
    return [...this.pending.values()].some(p => p.worktreeId === worktreeId);
  }

  async create(cmd: Fork) {
    if (this.lifetime.signal.aborted || typeof cmd.sessionId !== "string" || typeof cmd.messageId !== "string" ||
        typeof cmd.requestId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(cmd.requestId) ||
        cmd.historyOnly !== undefined && (cmd.historyOnly !== true || cmd.retryToken !== undefined)) {
      throw new Error("无效的分叉请求。");
    }
    const { sessionId, requestId, messageId } = cmd;
    const receipt = this.store.db.prepare("SELECT * FROM session_forks WHERE request_id = ?").get(requestId);
    if (receipt) {
      if (receipt.source_session_id !== sessionId || receipt.source_message_id !== messageId ||
          !!receipt.history_only !== !!cmd.historyOnly)
        throw new Error("分叉请求与原回答不匹配。");
      return this.store.getAgentSession(String(receipt.session_id))!;
    }
    const active = this.pending.get(sessionId);
    if (active) {
      if (active.cmd.requestId === requestId && active.cmd.messageId === messageId &&
          active.cmd.historyOnly === cmd.historyOnly) return active.result;
      throw new Error("正在分叉此聊天，请稍后重试。");
    }
    const source = this.store.getAgentSession(sessionId);
    if (!source || !supportsSessionFork(source)) throw new Error("此会话或当前权限不支持分叉。");
    const result = this.prepare(cmd, source);
    this.pending.set(sessionId, { cmd, worktreeId: source.worktreeId, result });
    try { return await result; } finally { this.pending.delete(sessionId); }
  }

  private async prepare(cmd: Fork, source: AgentSessionRecord) {
    const { store, adapters } = this;
    const wt = store.getWorktree(source.worktreeId);
    if (!wt || wt.projectId !== source.projectId) throw new Error("原工作区已不可用。");
    const adapter = adapters.get(source.providerId);
    const history = readHistory(store, cmd);
    if (!cmd.historyOnly && (!nativeForkAvailable(source) || !adapter.forkSession)) throw new HistoryForkRequired();
    if (!cmd.historyOnly && source.providerId === "codex" &&
        (source.forkedFrom?.historyOnly || history.some(m => m.source !== "chat" || m.status !== "completed")))
      throw new HistoryForkRequired("Codex 无法按原生回合复制这段历史。");
    // ACP forks the entire session. An earlier answer must never inherit the suffix.
    const atTip = () => store.listSessionMessages(source.id).length === history.length;
    const wholeSession = !cmd.historyOnly && source.providerId === "antigravity";
    if (wholeSession && (!atTip() || source.status !== "idle"))
      throw new HistoryForkRequired("Antigravity 只能从最近一次已结束的会话末尾原生分叉。");
    const settings = adapters.settings.settings;
    const agent = adapters.settings.assertAvailable(source.providerId, "chat", source.policy);
    const attempt = !cmd.historyOnly && source.providerId === "codex" ? new CodexForkAttempt(store.db, cmd, [
      source.projectId, wt.id, wt.path, source.providerSessionId, source.policy, source.model, source.effort, source.botId,
      settings.revision, agent.binaryPath, agent.chatBinaryPath, history,
    ]) : undefined;
    // Recheck before dispatch as well as before attaching the result, since
    // either preflight or the provider can race changes in another window.
    const currentSource = () => {
      const current = store.getAgentSession(source.id);
      const currentAgent = adapters.settings.getAgent(source.providerId);
      if (this.lifetime.signal.aborted || !current || !supportsSessionFork(current) ||
          current.providerId !== source.providerId || current.providerSessionId !== source.providerSessionId ||
          current.worktreeId !== wt.id || store.getWorktree(wt.id)?.path !== wt.path ||
          current.policy !== source.policy || current.model !== source.model || current.effort !== source.effort ||
          current.fast !== source.fast || (wholeSession && (!atTip() || current.status !== "idle")) ||
          current.botId !== source.botId || (current.botId && !store.getRoleBot(current.botId)) ||
          adapters.settings.settings !== settings || currentAgent.binaryPath !== agent.binaryPath ||
          currentAgent.chatBinaryPath !== agent.chatBinaryPath ||
          !isDeepStrictEqual(readHistory(store, cmd), history)) {
        throw new Error("原回答、工作区或智能体设置已变更，请重新分叉。");
      }
      return current;
    };
    const id = randomUUID();
    let onFailure: "retry" | "changed" | "recover" | undefined = attempt?.verifiedId ? "retry" : undefined;
    let discard: (() => void) | undefined;
    try {
      const native = cmd.historyOnly ? undefined : await adapter.forkSession!({
        source, cwd: wt.path, history, signal: this.lifetime.signal, verifiedId: attempt?.verifiedId,
        beforeCreate: () => {
          currentSource();
          attempt?.begin();
          onFailure = "retry";
        },
      });
      discard = native?.discard;
      if (native) attempt?.verify(native.providerSessionId);
      onFailure = "recover";
      return store.runInTx(() => {
        onFailure = "changed";
        const current = currentSource();
        onFailure = "recover";
        if (!cmd.historyOnly && (!native?.providerSessionId || store.db.prepare(`SELECT 1 FROM agent_sessions
          WHERE provider_id = ? AND provider_session_id = ? COLLATE NOCASE`).get(source.providerId, native.providerSessionId))) {
          onFailure = "retry";
          throw new Error("智能体未创建独立的会话。");
        }
        const now = new Date().toISOString();
        store.insertAgentSession({
          id, projectId: wt.projectId, worktreeId: wt.id, title: "分叉 · " + current.title,
          providerId: source.providerId, policy: source.policy, model: source.model, effort: source.effort, botId: source.botId,
          fast: source.fast, providerSessionId: native?.providerSessionId, transcriptPath: native?.transcriptPath,
          surface: "chat", status: "idle", createdAt: now, updatedAt: now,
        });
        installHistory(store, cmd, id, history);
        attempt?.finish();
        return store.getAgentSession(id)!;
      });
    } catch (error) {
      if (attempt && onFailure) throw attempt.review(onFailure);
      if (discard && !store.getAgentSession(id)) discard();
      throw error;
    }
  }

  async close() {
    this.lifetime.abort();
    await Promise.allSettled([...this.pending.values()].map(p => p.result));
  }
}
