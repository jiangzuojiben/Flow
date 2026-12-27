import type { AgentSessionRecord } from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { CliLaunches } from "../sessions/cliLaunches.js";
import { hasExited, terminalStart, type ProcessIdentity } from "./terminalProcesses.js";

// A failed job query must survive losing the terminal or restarting Flow.
// This reserved key never denotes a process and is never sent to the OS.
const UNREADABLE_JOB = -1;

// Losing a console is not proof that its writers stopped. Keep read-only
// observations outside snapshots and the event journal.
export class CliWriters {
  readonly launches: CliLaunches;
  private readonly localTurns = new Set<string>();
  private readonly settled = new Set<string>();

  constructor(private readonly store: FlowSqliteStore) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS cli_writers (
      terminal_id TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
      provider_id TEXT NOT NULL,
      native_id TEXT COLLATE NOCASE,
      pid INTEGER NOT NULL,
      started TEXT NOT NULL,
      PRIMARY KEY (terminal_id, pid)
    )`);
    this.launches = new CliLaunches(store);
  }

  remember(session: AgentSessionRecord, processes: readonly ProcessIdentity[]) {
    if (process.platform !== "win32" || !session.activeTerminalId || !processes.length) return;
    // A job may reuse a PID. Even an unreadable new start must replace the
    // old one, or proving the previous process exited could clear a live writer.
    const save = this.store.db.prepare(`INSERT INTO cli_writers
      (terminal_id, session_id, provider_id, native_id, pid, started) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (terminal_id, pid) DO UPDATE SET
        native_id = coalesce(excluded.native_id, native_id),
        started = excluded.started`);
    for (const p of processes) {
      save.run(session.activeTerminalId, session.id, session.providerId, session.providerSessionId ?? null, p.pid, p.started);
    }
  }

  rememberJob(sessionId: string, terminalId: string, processes: ProcessIdentity[] | undefined) {
    const session = this.store.getAgentSession(sessionId);
    if (session?.activeTerminalId !== terminalId) return;
    if (!processes) {
      this.remember(session, [{ pid: UNREADABLE_JOB, started: "" }]);
      return;
    }
    // Only this terminal's still-open job can replace an unknown membership
    // with evidence. Save the witnesses before lifting the restriction.
    this.remember(session, processes);
    this.store.db.prepare("DELETE FROM cli_writers WHERE terminal_id = ? AND pid = ?")
      .run(terminalId, UNREADABLE_JOB);
  }

  // A late ID may first arrive during a sync after a full restart. Binding
  // existing observations must not depend on an in-memory terminal.
  bind(session: AgentSessionRecord) {
    if (!session.activeTerminalId || !session.providerSessionId) return;
    this.launches.bind(session);
    this.store.db.prepare(`UPDATE cli_writers SET native_id = ?
      WHERE session_id = ? AND terminal_id = ? AND native_id IS NULL`)
      .run(session.providerSessionId, session.id, session.activeTerminalId);
  }

  // A second runtime's interrupted-work recovery can reset a live turn's
  // status to idle. For resumed CLI conversations keep a separate witness
  // for the runtime executing that turn, in the same transaction as send.
  protectTurn(session: AgentSessionRecord, messageId: string) {
    if (process.platform !== "win32" || !session.providerSessionId || !this.store.db.prepare(
      "SELECT 1 FROM cli_launches WHERE provider_id = ? AND native_id = ? LIMIT 1"
    ).get(session.providerId, session.providerSessionId)) return;
    const key = "turn/" + messageId; // Outside the UUID namespace of terminals.
    this.remember({ ...session, activeTerminalId: key }, [{ pid: process.pid, started: terminalStart(process.pid) ?? "" }]);
    this.localTurns.add(key);
    return () => {
      this.localTurns.delete(key);
      this.settled.add(key);
      try { this.retireSettled(); } catch { /* A busy peer can only delay re-entry. Retry on the next check. */ }
    };
  }

  private retireSettled() {
    for (const key of this.settled) {
      this.retire(key);
      this.settled.delete(key);
    }
  }

  // A live terminal may only relinquish identities in its current verified
  // tree. Detached children, other terminals and other Flow sessions using
  // this same native conversation must separately prove their exit.
  blocked(session: AgentSessionRecord, current: readonly ProcessIdentity[] = []) {
    this.bind(session);
    if (process.platform !== "win32") return false;
    this.retireSettled();
    if (this.launches.pending(session, current.length ? session.activeTerminalId : undefined)) return true;
    const rows = this.store.db.prepare(`SELECT terminal_id, session_id, pid, started FROM cli_writers
      WHERE session_id = ? OR (provider_id = ? AND native_id = ?)`)
      .all(session.id, session.providerId, session.providerSessionId ?? null);
    for (const row of rows) {
      // This runtime can still queue follow-ups for its own running turn.
      // A peer, including one in the same process, never owns this ticket.
      if (row.session_id === session.id && this.localTurns.has(String(row.terminal_id))) continue;
      const pid = Number(row.pid);
      if (pid === UNREADABLE_JOB) return true;
      const started = String(row.started);
      if (row.session_id === session.id && row.terminal_id === session.activeTerminalId &&
          current.some(p => p.pid === pid && p.started === started)) continue;
      if (!hasExited({ pid, started })) return true;
      this.store.db.prepare("DELETE FROM cli_writers WHERE terminal_id = ? AND pid = ? AND started = ?")
        .run(row.terminal_id, pid, started);
    }
    return false;
  }

  retire(terminalId: string) {
    this.store.db.prepare("DELETE FROM cli_writers WHERE terminal_id = ?").run(terminalId);
  }
}
