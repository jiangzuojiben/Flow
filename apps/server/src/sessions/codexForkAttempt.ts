import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ForkReviewRequired, type FlowCommand } from "@flow/shared";

type Fork = Extract<FlowCommand, { type: "session.fork" }>;
type Attempt = {
  request_id: string; token: string; started_at: number; binding: string; verified_id: string | null;
};

// There is no atomic commit across Codex and SQLite. Persist the intent before
// sending, then a verified candidate outside the transaction installing Flow's
// copy. Only that transaction can consume the attempt and publish a receipt.
export class CodexForkAttempt {
  private readonly binding: string;
  private row?: Attempt;
  readonly verifiedId?: string;

  constructor(private readonly db: DatabaseSync, private readonly cmd: Fork, launchAndHistory: unknown[]) {
    this.binding = createHash("sha256").update(JSON.stringify(launchAndHistory)).digest("hex");
    const { sessionId, messageId, requestId, retryToken } = cmd;
    this.row = db.prepare(`SELECT * FROM codex_fork_attempts
      WHERE source_session_id = ? AND source_message_id = ?`).get(sessionId, messageId) as Attempt | undefined;
    const row = this.row;
    if (row?.request_id !== requestId && db.prepare("SELECT 1 FROM codex_fork_attempts WHERE request_id = ?").get(requestId))
      throw new Error("分叉请求与原回答不匹配。");
    if (retryToken !== undefined) {
      if (!row || row.request_id !== requestId || row.token !== retryToken)
        throw new Error("分叉确认已失效，请重新核对。");
      return;
    }
    if (!row) return;
    if (row.binding !== this.binding) throw this.review("changed");
    if (!row.verified_id) throw this.review("retry");
    // A new window must recover with the original idempotency key. This keeps
    // both a lost response and a retry after restart bound to the same receipt.
    if (row.request_id !== requestId) throw this.review("recover");
    this.verifiedId = row.verified_id;
  }

  begin() {
    const { requestId, sessionId, messageId, retryToken } = this.cmd;
    const token = randomUUID(), startedAt = Date.now();
    if (this.row) {
      // Consume exactly the warning the user acknowledged, once. Never replace
      // the previous attempt until preflight succeeded for the new request.
      const result = this.db.prepare(`UPDATE codex_fork_attempts SET
        token = ?, started_at = ?, binding = ?, verified_id = NULL WHERE request_id = ? AND token = ?`)
        .run(token, startedAt, this.binding, requestId, retryToken!);
      if (result.changes !== 1) throw new Error("分叉确认已失效。");
    } else {
      const result = this.db.prepare(`INSERT INTO codex_fork_attempts
        (request_id, source_session_id, source_message_id, token, started_at, binding)
        SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM session_forks WHERE request_id = ?)`)
        .run(requestId, sessionId, messageId, token, startedAt, this.binding, requestId);
      if (result.changes !== 1) throw new Error("无法记录新的分叉请求。");
    }
    this.row = { request_id: requestId, token, started_at: startedAt, binding: this.binding, verified_id: null };
  }

  verify(id: string) {
    const result = this.db.prepare(`UPDATE codex_fork_attempts SET verified_id = ?
      WHERE request_id = ? AND token = ? AND (verified_id IS NULL OR verified_id = ?)
        AND NOT EXISTS (SELECT 1 FROM agent_sessions WHERE provider_id = 'codex' AND provider_session_id = ? COLLATE NOCASE)`)
      .run(id, this.cmd.requestId, this.row!.token, id, id);
    if (result.changes !== 1) throw new Error("分叉记录已变更。");
  }

  finish() {
    const result = this.db.prepare("DELETE FROM codex_fork_attempts WHERE request_id = ? AND token = ?")
      .run(this.cmd.requestId, this.row!.token);
    if (result.changes !== 1) throw new Error("分叉记录已变更。");
  }

  review(action: "recover" | "changed" | "retry") {
    const row = this.row!;
    return new ForkReviewRequired({
      requestId: row.request_id, startedAt: row.started_at, changed: action === "changed",
      retryToken: action === "recover" ? undefined : row.token,
    });
  }
}
