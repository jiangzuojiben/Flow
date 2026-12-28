import { dispatchAttempt, type DispatchSummary, type TaskDispatch } from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";

function summary(run: TaskDispatch): DispatchSummary {
  const { id, projectId, worktreeId, title, state, updatedAt, revision } = run;
  return { id, projectId, worktreeId, title, state, updatedAt, revision,
    tasks: run.tasks.map(task => ({ state: task.state, sessionId: dispatchAttempt(task)?.sessionId })) };
}

// A dispatch outlives any of its individual branches or chats. Only deleting
// its project should remove its run history. Domain events carry ids only.
export class DispatchRepository {
  constructor(private store: FlowSqliteStore) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS task_dispatches (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL UNIQUE,
        fingerprint TEXT NOT NULL,
        revision INTEGER NOT NULL,
        state TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        run_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS dispatch_project ON task_dispatches(project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS dispatch_updated ON task_dispatches(updated_at DESC);
      CREATE INDEX IF NOT EXISTS dispatch_state ON task_dispatches(state);
    `);
  }

  request(requestId: string) {
    const row = this.store.db.prepare("SELECT fingerprint, run_json FROM task_dispatches WHERE request_id = ?").get(requestId);
    if (row) return { fingerprint: String(row.fingerprint), run: JSON.parse(String(row.run_json)) as TaskDispatch };
  }

  get(id: string): TaskDispatch {
    const row = this.store.db.prepare("SELECT run_json FROM task_dispatches WHERE id = ?").get(id);
    if (!row) throw new Error("找不到这次任务分派，项目可能已被移除");
    return JSON.parse(String(row.run_json));
  }

  summaries(projectId?: string): DispatchSummary[] {
    const rows = projectId !== undefined
      ? this.store.db.prepare("SELECT summary_json FROM task_dispatches WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC").all(projectId)
      : this.store.db.prepare(`SELECT summary_json FROM task_dispatches
          WHERE state IN ('paused', 'running', 'stopping') OR id IN (
            SELECT id FROM task_dispatches ORDER BY updated_at DESC, rowid DESC LIMIT 32
          ) ORDER BY updated_at DESC, rowid DESC`).all();
    return rows.map(row => JSON.parse(String(row.summary_json)));
  }

  interrupted(): TaskDispatch[] {
    return this.store.db.prepare("SELECT run_json FROM task_dispatches WHERE state IN ('paused', 'running', 'stopping')")
      .all().map(row => JSON.parse(String(row.run_json)));
  }

  save(run: TaskDispatch, event: string, fingerprint?: string) {
    const previous = run.revision;
    run.revision++;
    run.updatedAt = new Date().toISOString();
    this.store.appendEvent("dispatch." + event, run.id, { projectId: run.projectId, state: run.state, revision: run.revision }, () => {
      const columns = [run.revision, run.state, run.updatedAt, JSON.stringify(summary(run)), JSON.stringify(run)];
      if (fingerprint) {
        this.store.db.prepare(`INSERT INTO task_dispatches (id, project_id, request_id, fingerprint, revision,
          state, updated_at, summary_json, run_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(run.id, run.projectId, run.requestId, fingerprint, ...columns);
      } else {
        const result = this.store.db.prepare(`UPDATE task_dispatches SET revision = ?, state = ?, updated_at = ?,
          summary_json = ?, run_json = ? WHERE id = ? AND revision = ?`).run(...columns, run.id, previous);
        if (!result.changes) throw new Error("分派状态已变更，请刷新后重试");
      }
    });
  }
}
