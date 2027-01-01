import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { WorkflowArtifactRef, WorkflowAttempt, WorkflowBranch, WorkflowProposal, WorkflowTypeRef } from "@flow/shared";

export function graphDigest(data: string | Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}

function parse<T>(row: Record<string, unknown> | undefined): T | undefined {
  return row ? JSON.parse(String(row.detail)) as T : undefined;
}

/** Immutable payloads stay outside state snapshots. All mutations share FlowSqliteStore's transaction. */
export class WorkflowGraphStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workflow_attempts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        workflow_id TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
        node_id TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workflow_node_history ON workflow_attempts(workflow_id, node_id, seq DESC);
      CREATE INDEX IF NOT EXISTS workflow_attempt_runs ON workflow_attempts(run_id);
      CREATE TABLE IF NOT EXISTS workflow_artifacts (
        id TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL REFERENCES workflow_attempts(id) ON DELETE CASCADE,
        port TEXT NOT NULL,
        detail TEXT NOT NULL,
        payload TEXT NOT NULL,
        UNIQUE(attempt_id, port)
      );
      CREATE TABLE IF NOT EXISTS workflow_blobs (
        digest TEXT PRIMARY KEY,
        bytes BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workflow_blob_refs (
        artifact_id TEXT PRIMARY KEY REFERENCES workflow_artifacts(id) ON DELETE CASCADE,
        digest TEXT NOT NULL REFERENCES workflow_blobs(digest)
      );
      CREATE INDEX IF NOT EXISTS workflow_blob_uses ON workflow_blob_refs(digest);
      CREATE TRIGGER IF NOT EXISTS workflow_blob_cleanup AFTER DELETE ON workflow_blob_refs
      BEGIN
        DELETE FROM workflow_blobs WHERE digest = OLD.digest
          AND NOT EXISTS (SELECT 1 FROM workflow_blob_refs WHERE digest = OLD.digest);
      END;
      CREATE TABLE IF NOT EXISTS workflow_branches (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL REFERENCES workflow_definitions(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
        detail TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workflow_branch_history ON workflow_branches(workflow_id);
      CREATE TABLE IF NOT EXISTS workflow_proposals (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL REFERENCES workflow_definitions(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        detail TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workflow_pending_proposals ON workflow_proposals(workflow_id, version, status);
    `);
  }

  begin(attempt: WorkflowAttempt) {
    this.db.prepare(`INSERT INTO workflow_attempts (id, workflow_id, run_id, node_id, status, detail)
      VALUES (?,?,?,?,?,?)`).run(attempt.id, attempt.workflowId, attempt.runId, attempt.nodeId, "running", JSON.stringify(attempt));
  }

  update(attempt: WorkflowAttempt) {
    const result = this.db.prepare(`UPDATE workflow_attempts SET status = ?, detail = ?
      WHERE id = ? AND status IN ('running','waiting_gate')`)
      .run(attempt.status, JSON.stringify(attempt), attempt.id);
    if (!result.changes) throw new Error("这次节点执行已经结束。");
  }

  interrupt(runId: string, status: "interrupted" | "canceled", error: string, nodeId?: string) {
    for (const row of this.db.prepare(`SELECT detail FROM workflow_attempts WHERE run_id = ?
      AND status IN ('running','waiting_gate')`).all(runId)) {
      const attempt = parse<WorkflowAttempt>(row)!;
      if (!nodeId || nodeId === attempt.nodeId) this.update({ ...attempt, status, error, completedAt: new Date().toISOString() });
    }
  }

  attempt(workflowId: string, id: string) {
    return parse<WorkflowAttempt>(this.db.prepare(
      "SELECT detail FROM workflow_attempts WHERE workflow_id = ? AND id = ?").get(workflowId, id));
  }

  history(workflowId: string, nodeId: string, beforeId?: string, limit = 25) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("每页可读取 1 至 50 条记录。");
    const before = beforeId ? this.db.prepare(`SELECT seq FROM workflow_attempts
      WHERE workflow_id = ? AND node_id = ? AND id = ?`).get(workflowId, nodeId, beforeId)?.seq : Number.MAX_SAFE_INTEGER;
    if (typeof before !== "number") throw new Error("找不到历史记录游标。");
    const rows = this.db.prepare(`SELECT detail FROM workflow_attempts
      WHERE workflow_id = ? AND node_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`).all(workflowId, nodeId, before, limit + 1);
    const attempts = rows.slice(0, limit).map(row => parse<WorkflowAttempt>(row)!);
    return { attempts, next: rows.length > limit ? attempts.at(-1)!.id : undefined };
  }

  emit(attempt: WorkflowAttempt, port: string, type: WorkflowTypeRef, value: unknown, summary: string, binary = false) {
    let body: Buffer | undefined;
    let envelope = value;
    if (binary) {
      const { base64, ...metadata } = value as { base64: string };
      if (typeof base64 !== "string" || base64.length > 8 * 1024 * 1024) throw new Error("二进制产物超过 6 MiB 限制。");
      body = Buffer.from(base64, "base64");
      if (!body.length || body.toString("base64") !== base64) throw new Error("二进制产物无效。");
      envelope = metadata;
    }
    const payload = JSON.stringify(envelope);
    if (typeof payload !== "string" || Buffer.byteLength(payload) > 256 * 1024) throw new Error("节点单项输出超过 256 KiB 限制。");
    const ref: WorkflowArtifactRef = {
      id: randomUUID(), attemptId: attempt.id, nodeId: attempt.nodeId, port, type,
      bytes: body?.length ?? Buffer.byteLength(payload), digest: graphDigest(body ?? payload),
      binary: binary || undefined, summary: summary.slice(0, 240),
    };
    this.db.prepare("INSERT INTO workflow_artifacts(id, attempt_id, port, detail, payload) VALUES (?,?,?,?,?)")
      .run(ref.id, attempt.id, port, JSON.stringify(ref), payload);
    if (body) {
      this.db.prepare("INSERT OR IGNORE INTO workflow_blobs(digest, bytes) VALUES (?,?)").run(ref.digest, body);
      this.db.prepare("INSERT INTO workflow_blob_refs(artifact_id, digest) VALUES (?,?)").run(ref.id, ref.digest);
    }
    return ref;
  }

  read(workflowId: string, id: string) {
    const row = this.db.prepare(`SELECT a.detail, a.payload FROM workflow_artifacts a
      JOIN workflow_attempts t ON t.id = a.attempt_id WHERE a.id = ? AND t.workflow_id = ?`).get(id, workflowId);
    const ref = parse<WorkflowArtifactRef>(row);
    if (!row || !ref || ref.id !== id) throw new Error("找不到对应的节点产物。");
    const raw = String(row.payload);
    if (ref.binary) {
      const body = this.db.prepare(`SELECT bytes FROM workflow_blobs b JOIN workflow_blob_refs r ON b.digest = r.digest
        WHERE r.artifact_id = ? AND r.digest = ?`).get(id, ref.digest)?.bytes;
      if (!(body instanceof Uint8Array) || body.byteLength !== ref.bytes || graphDigest(body) !== ref.digest)
        throw new Error("二进制产物缺失或校验失败，请重新执行。");
      return { ref, value: { ...JSON.parse(raw), base64: Buffer.from(body).toString("base64") } as unknown };
    }
    if (ref.digest !== graphDigest(raw)) throw new Error("产物完整性检查失败，请重新执行。");
    return { ref, value: JSON.parse(raw) as unknown };
  }

  addBranch(branch: WorkflowBranch) {
    this.db.prepare("INSERT INTO workflow_branches(id, workflow_id, run_id, detail) VALUES (?,?,?,?)")
      .run(branch.id, branch.workflowId, branch.sourceRunId, JSON.stringify(branch));
  }

  branch(workflowId: string, id: string) {
    return parse<WorkflowBranch>(this.db.prepare("SELECT detail FROM workflow_branches WHERE workflow_id = ? AND id = ?").get(workflowId, id));
  }

  branches(workflowId: string) {
    return this.db.prepare("SELECT detail FROM workflow_branches WHERE workflow_id = ? ORDER BY rowid DESC LIMIT 50")
      .all(workflowId).map(row => parse<WorkflowBranch>(row)!);
  }

  proposals(workflowId: string, version: number) {
    return this.db.prepare(`SELECT detail FROM workflow_proposals WHERE workflow_id = ? AND version = ? AND status = 'pending'
      ORDER BY rowid DESC LIMIT 16`).all(workflowId, version).map(row => parse<WorkflowProposal>(row)!);
  }

  propose(proposal: WorkflowProposal) {
    if (this.proposals(proposal.workflowId, proposal.expectedVersion).length >= 16) throw new Error("请先处理待审阅提案。");
    this.db.prepare("INSERT INTO workflow_proposals(id, workflow_id, version, detail) VALUES (?,?,?,?)")
      .run(proposal.id, proposal.workflowId, proposal.expectedVersion, JSON.stringify(proposal));
  }

  decide(id: string, outcome: "applied" | "rejected") {
    const result = this.db.prepare("UPDATE workflow_proposals SET status = ? WHERE id = ? AND status = 'pending'").run(outcome, id);
    if (!result.changes) throw new Error("这份提案已被处理。");
  }
}
