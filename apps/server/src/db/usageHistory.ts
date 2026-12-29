import type { DatabaseSync } from "node:sqlite";
import type { FlowCommand, FlowCommandResultMap } from "@flow/shared";

function midnight(day: string) {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day)
    throw new Error("日期无效。");
  return new Date(day + "T00:00:00");
}

export function usageHistory(db: DatabaseSync, { from, to, projectId }: Extract<FlowCommand, { type: "usage.history" }>):
  FlowCommandResultMap["usage.history"] {
  const start = midnight(from), end = midnight(to);
  if (from > to || Date.parse(to) - Date.parse(from) >= 31 * 86400000 ||
      projectId !== undefined && (typeof projectId !== "string" || !projectId))
    throw new Error("请选择有效项目与最多 31 天的日期范围。");
  end.setDate(end.getDate() + 1);
  // Flow creates one assistant placeholder per turn (also for steered prompts).
  // Exclude inherited history up to the fork boundary, even after source deletion.
  // Dates are local calendar days, indexed bounds are UTC as stored by Flow.
  const rows = db.prepare(`
    SELECT date(m.created_at, 'localtime') AS date, s.project_id AS projectId,
      s.worktree_id AS worktreeId, s.id AS sessionId, count(*) AS turns,
      sum(length(m.content)) AS characters, sum(m.duration_ms) AS durationMs,
      count(m.duration_ms) AS timedTurns
    FROM agent_sessions s JOIN session_messages m ON m.session_id = s.id
    LEFT JOIN session_forks f ON f.session_id = s.id
    LEFT JOIN session_messages boundary ON boundary.id = f.inherited_message_id AND boundary.session_id = s.id
    WHERE (? IS NULL OR s.project_id = ?) AND s.provider_id <> 'mock'
      AND m.created_at >= ? AND m.created_at < ?
      AND m.role = 'assistant' AND m.status = 'completed' AND m.source = 'chat'
      AND (f.session_id IS NULL OR m.rowid > boundary.rowid)
    GROUP BY date(m.created_at, 'localtime'), s.id
    ORDER BY date DESC, durationMs DESC, turns DESC, s.id`)
    .all(projectId ?? null, projectId ?? null, start.toISOString(), end.toISOString());
  return { rows: rows as FlowCommandResultMap["usage.history"]["rows"] };
}
