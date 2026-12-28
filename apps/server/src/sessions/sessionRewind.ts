import { createHash } from "node:crypto";
import {
  isForkReply, isRewindPoint, supportsSessionFork, type AgentSessionRecord, type FlowCommand, type FlowCommandResultMap,
} from "@flow/shared";
import type { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import type { ForkResult } from "../adapters/types.js";
import { changeQueue } from "../db/promptQueue.js";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { throughReply } from "./sessionFork.js";
import { planRestore } from "./workspaceCheckpoint.js";

type Rewind = Extract<FlowCommand, { type: "session.rewind" }>;
type Target = Pick<Rewind, "sessionId" | "messageId">;
type Preview = FlowCommandResultMap["session.rewind.preview"];
type Result = FlowCommandResultMap["session.rewind"];
const stale = "对话或工作区已变化，请重新选择回退位置。";
const busy = "请先停止正在运行的任务并切回聊天，再回退。";

export class SessionRewinds {
  private readonly lifetime = new AbortController();
  private readonly pending = new Map<string, { cmd: Rewind; worktreeId: string; result: Promise<Result> }>();

  constructor(private store: FlowSqliteStore, private adapters: AgentAdapterRegistry,
    private ensureIdle: (worktreeId: string, restoreFiles: boolean) => void,
    private notify: (session: AgentSessionRecord, restored: boolean) => void) {}

  get busy() { return this.pending.size > 0; }

  inProgress(worktreeId: string) {
    return [...this.pending.values()].some(p => p.worktreeId === worktreeId);
  }

  private boundary({ sessionId, messageId }: Target) {
    if (typeof sessionId !== "string" || typeof messageId !== "string") throw new Error(stale);
    const source = this.store.getAgentSession(sessionId);
    if (!source || source.surface !== "chat" || source.activeTerminalId || !["idle", "error"].includes(source.status))
      throw new Error(busy);
    const wt = this.store.getWorktree(source.worktreeId);
    if (!wt || wt.projectId !== source.projectId) throw new Error(stale);
    const messages = this.store.listSessionMessages(sessionId);
    const byId = new Map(messages.map(m => [m.id, m]));
    const ordered = this.store.db.prepare("SELECT id FROM session_messages WHERE session_id = ? ORDER BY rowid")
      .all(sessionId).map(row => byId.get(String(row.id))!);
    const at = ordered.findIndex(m => m.id === messageId);
    if (at < 0 || !isRewindPoint(ordered[at])) throw new Error("请选择当前聊天中一轮的原始问题。");
    if (ordered.some(m => m.status === "streaming" || m.toolEvents.some(t => t.status === "running"))) throw new Error(busy);
    const removed = ordered.slice(at);
    const retained = ordered.slice(0, at);
    const lastReply = retained.findLast(m => !m.steeredTo);
    const history = lastReply && isForkReply(lastReply)
      ? throughReply(retained, retained.slice(0, retained.indexOf(lastReply) + 1).map(m => m.id)) : retained;
    const context: Preview["context"] = !history.length ? "fresh" :
      source.providerSessionId && supportsSessionFork(source) && !source.forkedFrom?.historyOnly &&
      (source.providerId === "mock" || (["codex", "claude"].includes(source.providerId) &&
        history.every(m => m.status === "completed" && m.source === "chat") && lastReply && isForkReply(lastReply)))
        ? "native" : "history";
    const revision = createHash("sha256").update(JSON.stringify([
      source, wt.path, wt.branch, messageId, ordered, this.adapters.settings.settings.revision,
    ])).digest("hex");
    return { source, wt, history, context, revision, removed };
  }

  private async files({ wt, removed }: ReturnType<SessionRewinds["boundary"]>) {
    if (wt.baseCommit === "NONE") throw new Error("此工作区未使用 Git，无法还原文件。");
    if (removed.some(m => m.source !== "chat")) throw new Error("回退范围内有 CLI 记录，无法核验文件变化。");
    const read = this.store.db.prepare("SELECT * FROM session_checkpoints WHERE message_id = ?");
    const rounds = removed.filter(isRewindPoint).map(m => {
      const row = read.get(m.id);
      if (!row?.after_json || row.before_json === "null") throw new Error("部分回合缺少独立的文件快照，无法安全还原。");
      return { before: JSON.parse(String(row.before_json)), after: JSON.parse(String(row.after_json)) };
    });
    return planRestore(wt, rounds);
  }

  async preview(cmd: Target): Promise<Preview> {
    const boundary = this.boundary(cmd);
    const { revision, context } = boundary;
    try {
      this.ensureIdle(boundary.wt.id, true);
      const { files } = await this.files(boundary);
      return { revision, context, files };
    } catch (error) {
      return { revision, context, files: [], conflict: error instanceof Error ? error.message : "无法读取文件快照。" };
    }
  }

  async rewind(cmd: Rewind): Promise<Result> {
    const { requestId, sessionId, messageId, restoreFiles, revision } = cmd;
    if (this.lifetime.signal.aborted || typeof requestId !== "string" || !/^[\w-]{1,128}$/.test(requestId) ||
        typeof restoreFiles !== "boolean" || typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))
      throw new Error("无效的回退请求。");
    const receipt = this.store.db.prepare("SELECT * FROM session_rewinds WHERE request_id = ?").get(requestId);
    if (receipt) {
      if (receipt.session_id !== sessionId || receipt.message_id !== messageId ||
          receipt.revision !== revision || !!receipt.restore_files !== restoreFiles) throw new Error("回退请求与原记录不匹配。");
      if (receipt.state === "completed")
        return { session: this.store.getAgentSession(sessionId)!, restoredFiles: Number(receipt.restored_count) };
    }
    const active = this.pending.get(sessionId);
    if (active) {
      if (active.cmd.requestId === requestId && active.cmd.messageId === messageId &&
          active.cmd.revision === revision && active.cmd.restoreFiles === restoreFiles) return active.result;
      throw new Error("正在回退这段对话，请稍后重试。");
    }
    const boundary = this.boundary(cmd);
    if (boundary.revision !== revision) throw new Error(stale);
    const worktreeId = boundary.wt.id;
    this.ensureIdle(worktreeId, restoreFiles);
    if (receipt?.state === "dispatched") throw new Error("无法确认上次创建的原生副本，请先检查本地会话历史。");
    if (!receipt) this.store.db.prepare(`INSERT INTO session_rewinds
      (request_id, session_id, message_id, revision, restore_files, state) VALUES (?, ?, ?, ?, ?, 'prepared')`)
      .run(requestId, sessionId, messageId, revision, +restoreFiles);
    const result = Promise.resolve().then(() => this.apply(cmd, boundary, receipt?.native_id as string | undefined));
    this.pending.set(sessionId, { cmd, worktreeId, result });
    try { return await result; } finally { this.pending.delete(sessionId); }
  }

  private async apply(cmd: Rewind, boundary: ReturnType<SessionRewinds["boundary"]>, verifiedId?: string) {
    const { source, wt, history, context } = boundary;
    const { sessionId, messageId, requestId, restoreFiles } = cmd;
    const { store } = this;
    const current = () => {
      if (this.lifetime.signal.aborted || this.boundary(cmd).revision !== cmd.revision ||
          restoreFiles && store.hasRunningTasks(wt.id)) throw new Error(stale);
    };
    let native: ForkResult | undefined;
    let plan: Awaited<ReturnType<typeof planRestore>> | undefined;
    try {
      if (restoreFiles) plan = await this.files(boundary);
      // Never truncate a shared provider log in place. Rebind this Flow session
      // to an independent prefix, or detach and seed a fresh chat on next send.
      if (context === "native") {
        const adapter = this.adapters.get(source.providerId);
        if (!adapter.forkSession) throw new Error(stale);
        const codex = source.providerId === "codex";
        native = await adapter.forkSession({
          source, cwd: wt.path, history, signal: this.lifetime.signal, verifiedId: verifiedId || undefined,
          beforeCreate: () => {
            current();
            if (codex && !store.db.prepare(`UPDATE session_rewinds SET state = 'dispatched'
              WHERE request_id = ? AND state = 'prepared'`).run(requestId).changes) throw new Error(stale);
          },
        });
        if (codex) store.db.prepare("UPDATE session_rewinds SET state = 'verified', native_id = ? WHERE request_id = ?")
          .run(native.providerSessionId, requestId);
      }
      // A native RPC can take seconds. Recheck HEAD, the index and file
      // versions before consuming a previously approved disk plan.
      if (plan && native && source.providerId === "codex") plan = await this.files(boundary);
      const restoredFiles = plan?.files.length ?? 0;
      const session = store.runInTx(() => {
        current();
        if (native && (!native.providerSessionId || store.db.prepare(`SELECT 1 FROM agent_sessions
          WHERE provider_id = ? AND provider_session_id = ? COLLATE NOCASE`).get(source.providerId, native.providerSessionId)))
          throw new Error("智能体未返回独立的回退上下文。");
        changeQueue(store, sessionId, { action: "pause" }, false);
        const removed = store.db.prepare(`DELETE FROM session_messages WHERE session_id = ?
          AND rowid >= (SELECT rowid FROM session_messages WHERE session_id = ? AND id = ?)`).run(sessionId, sessionId, messageId);
        if (removed.changes !== boundary.removed.length) throw new Error(stale);
        const updated = store.updateAgentSession(sessionId, {
          status: "idle", lastError: undefined, contextUsage: undefined, lastTurnCompletedAt: undefined,
          cliStartedAt: undefined, providerSessionId: native?.providerSessionId, transcriptPath: native?.transcriptPath,
        }, "session.rewound");
        store.db.prepare("UPDATE session_rewinds SET state = 'completed', restored_count = ? WHERE request_id = ?")
          .run(restoredFiles, requestId);
        plan?.apply();
        return updated;
      });
      this.notify(session, restoredFiles > 0);
      return { session, restoredFiles };
    } catch (error) {
      const receipt = store.db.prepare("SELECT state FROM session_rewinds WHERE request_id = ?").get(requestId);
      if (receipt?.state !== "completed") {
        try { plan?.rollback(); } finally { native?.discard?.(); }
      }
      throw error;
    }
  }

  async close() {
    this.lifetime.abort();
    await Promise.allSettled([...this.pending.values()].map(p => p.result));
  }
}
