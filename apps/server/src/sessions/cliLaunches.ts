import { fork } from "node:child_process";
import type { AgentSessionRecord } from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { observeCmdJob } from "../pty/cmdJob.js";
import { terminalStart } from "../pty/terminalProcesses.js";

// A launch can outlive its tab. Keep its attribution interval even after all
// writers exit: a file born during two unbound launches stays ambiguous.
export class CliLaunches {
  constructor(private readonly store: FlowSqliteStore) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS cli_launches (
      terminal_id TEXT PRIMARY KEY,
      session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
      worktree_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
      provider_id TEXT NOT NULL,
      native_id TEXT COLLATE NOCASE,
      started_at INTEGER NOT NULL,
      bound_at INTEGER,
      ended_at INTEGER,
      tracked INTEGER NOT NULL,
      observer_pid INTEGER,
      observer_started TEXT
    );
    CREATE INDEX IF NOT EXISTS cli_launch_scope ON cli_launches(worktree_id, provider_id, started_at);
    CREATE INDEX IF NOT EXISTS cli_launch_native ON cli_launches(provider_id, native_id);
    CREATE INDEX IF NOT EXISTS cli_launch_pending ON cli_launches(session_id) WHERE tracked = 1 AND ended_at IS NULL;
    -- Older versions used only PID witnesses. Do not derive a launch time
    -- or group exit from those witnesses after losing the original handle.
    INSERT OR IGNORE INTO cli_launches
      (terminal_id, session_id, worktree_id, provider_id, native_id, started_at, bound_at, tracked)
      SELECT s.active_terminal_id, s.id, s.worktree_id, s.provider_id, s.provider_session_id,
        0, CASE WHEN s.provider_session_id IS NOT NULL THEN 0 END, 1
      FROM agent_sessions s WHERE s.surface = 'cli' AND s.provider_id <> 'mock' AND EXISTS
        (SELECT 1 FROM cli_writers w WHERE w.terminal_id = s.active_terminal_id AND w.session_id = s.id)`);
  }

  begin(session: AgentSessionRecord, tracked: boolean) {
    if (!session.activeTerminalId || !session.cliStartedAt) return;
    const start = Date.parse(session.cliStartedAt);
    this.store.db.prepare(`INSERT INTO cli_launches
      (terminal_id, session_id, worktree_id, provider_id, native_id, started_at, bound_at, tracked)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(session.activeTerminalId, session.id, session.worktreeId,
        session.providerId, session.providerSessionId ?? null, start, session.providerSessionId ? start : null, Number(tracked));
  }

  // Creation time is only evidence inside this launch's own interval. Do
  // not use "the last process left" or "the only file left" as ownership.
  owns(session: AgentSessionRecord, nativeId: string, birth: number) {
    if (!session.activeTerminalId || !nativeId || !Number.isFinite(birth) || birth <= 0) return false;
    const time = Math.floor(birth);
    if (time > Date.now()) return false;
    const db = this.store.db;
    const launch = db.prepare(`SELECT 1 FROM cli_launches
      WHERE terminal_id = ? AND session_id = ? AND provider_id = ? AND worktree_id = ?
        AND started_at > 0 AND started_at < ? AND (ended_at IS NULL OR ended_at > ?) AND (native_id IS NULL OR native_id = ?)`)
      .get(session.activeTerminalId, session.id, session.providerId, session.worktreeId, time, time, nativeId);
    if (!launch) return false;
    // Other launches' boundary milliseconds are ambiguous, including a
    // competing launcher that has already gone away or since learned an ID.
    const other = db.prepare(`SELECT 1 FROM cli_launches
      WHERE terminal_id <> ? AND provider_id = ? AND
        (native_id = ? OR (worktree_id = ? AND started_at <= ? AND
          (bound_at IS NULL OR bound_at >= ?) AND (ended_at IS NULL OR ended_at >= ?))) LIMIT 1`)
      .get(session.activeTerminalId, session.providerId, nativeId, session.worktreeId, time, time, time);
    if (other) return false;
    // Include chat-originated and legacy sessions, even with no live PTY.
    return !db.prepare(`SELECT 1 FROM agent_sessions s WHERE id <> ? AND provider_id = ?
      AND (provider_session_id = ? COLLATE NOCASE OR (worktree_id = ? AND provider_session_id IS NULL AND
        (status = 'running' OR (surface = 'cli' AND NOT EXISTS
          (SELECT 1 FROM cli_launches WHERE terminal_id = s.active_terminal_id))))) LIMIT 1`)
      .get(session.id, session.providerId, nativeId, session.worktreeId);
  }

  bind(session: AgentSessionRecord) {
    if (!session.activeTerminalId || !session.providerSessionId) return;
    this.store.db.prepare(`UPDATE cli_launches SET native_id = ?, bound_at = ?
      WHERE session_id = ? AND terminal_id = ? AND native_id IS NULL`)
      .run(session.providerSessionId, Date.now(), session.id, session.activeTerminalId);
  }

  end(terminalId: string) {
    this.store.db.prepare("UPDATE cli_launches SET ended_at = ? WHERE terminal_id = ? AND ended_at IS NULL")
      .run(Date.now(), terminalId);
  }

  // Only needed when the runtime itself is going away with live, detached
  // descendants. Keep the original handles until a query-only observer has
  // opened the same jobs. A failed handoff leaves the durable fence in place.
  async handoff(ids: string[]) {
    const database = this.store.db.location();
    if (!database || !ids.length) return;
    const file = new URL(import.meta.url.endsWith(".ts") ? "../pty/watchJobs.ts" : "../pty/watchJobs.js", import.meta.url);
    await new Promise<void>(resolve => {
      const child = fork(file, [], {
        detached: true, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [],
        env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ELECTRON_RUN_AS_NODE: "1" },
      });
      let waiting = true;
      const timer = setTimeout(finish, 2500);
      function finish() {
        if (!waiting) return;
        waiting = false;
        clearTimeout(timer);
        if (child.connected) child.disconnect();
        child.unref();
        resolve();
      }
      child.once("error", finish);
      child.once("exit", finish);
      child.once("message", result => {
        if (!waiting) return;
        try {
          const { opened, drained } = result as { opened: unknown; drained: unknown };
          if (!Array.isArray(opened) || !Array.isArray(drained)) return;
          for (const id of ids) {
            if (drained.includes(id) && !opened.includes(id)) this.end(id);
          }
          if (!opened.length) return;
          const started = child.pid && terminalStart(child.pid);
          if (!started || !child.pid) return;
          const save = this.store.db.prepare(`UPDATE cli_launches SET observer_pid = ?, observer_started = ?
            WHERE terminal_id = ? AND ended_at IS NULL`);
          for (const id of ids) {
            if (opened.includes(id)) save.run(child.pid, started, id);
          }
          child.send("observe");
        } catch { /* Without a witnessed handoff, leave the fence in place. */ }
        finally { finish(); }
      });
      child.send({ database, ids }, err => { if (err) finish(); });
    }).catch(() => { /* No exit evidence. Do not permit another writer. */ });
  }

  // An unobserved successor can still write after every remembered PID is
  // gone. Only the original job can establish the end of a tracked launch.
  pending(session: AgentSessionRecord, verifiedTerminal?: string) {
    const db = this.store.db;
    const groups = db.prepare(`SELECT terminal_id, observer_pid, observer_started FROM cli_launches
      WHERE tracked = 1 AND ended_at IS NULL AND terminal_id <> ?
        AND (session_id = ? OR (provider_id = ? AND native_id = ?))`)
      .all(verifiedTerminal ?? "", session.id, session.providerId, session.providerSessionId ?? null);
    for (const row of groups) {
      if (!row.observer_pid || !row.observer_started) return true;
      // The last writer may have just exited, before the observer published
      // the end. Trust a named job only while the original observer lives.
      const id = String(row.terminal_id);
      const job = observeCmdJob(id);
      try {
        if (job?.empty() && terminalStart(Number(row.observer_pid)) === row.observer_started) this.end(id);
      } finally { job?.release(); }
      if (db.prepare("SELECT 1 FROM cli_launches WHERE terminal_id = ? AND ended_at IS NULL").get(id)) return true;
    }
    return false;
  }
}
