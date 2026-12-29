import { expect, it } from "vitest";
import { FlowSqliteStore } from "./sqliteStore.js";
import { usageHistory } from "./usageHistory.js";

it("groups Flow replies by local start day and session, excluding inherited and imported history", () => {
  const { db } = new FlowSqliteStore(":memory:");
  try {
    for (const id of ["a", "b"]) {
      db.prepare("INSERT INTO projects (id,name,repo_path,default_branch,created_at,updated_at) VALUES (?, '同名', ?, 'main', '', '')").run(id, id);
      db.prepare(`INSERT INTO worktrees (id,project_id,name,branch,path,base_ref,base_commit,created_at,updated_at)
        VALUES (?, ?, 'main', 'main', ?, '', '', '', '')`).run(id, id, id);
    }
    for (const id of ["s", "fork", "b", "mock"]) {
      const project = id === "b" ? "b" : "a";
      db.prepare(`INSERT INTO agent_sessions (id,project_id,worktree_id,title,provider_id,created_at,updated_at)
        VALUES (?, ?, ?, '同名任务', ?, '', '')`).run(id, project, project, id === "mock" ? "mock" : "codex");
    }
    const reply = (id: string, session: string, hour: number, ms: number | null, source = "chat", status = "completed") =>
      db.prepare(`INSERT INTO session_messages (id,session_id,role,source,status,created_at,content,duration_ms)
        VALUES (?, ?, 'assistant', ?, ?, ?, '你好!', ?)`).run(id, session, source, status, new Date(2026, 0, 1, hour).toISOString(), ms);
    reply("1", "s", 0, 4000);
    reply("2", "s", 23, 5000);
    reply("3", "s", 24, null);
    reply("4", "s", 48, 20);
    reply("5", "b", 1, 40);
    reply("6", "mock", 2, 20);
    reply("7", "s", 4, 20, "cli_imported");
    reply("8", "s", 3, 20, "chat", "error");
    reply("9", "fork", 0, 4000);
    db.exec("INSERT INTO session_forks VALUES ('fork', 'req', 's', '1', '9', 1)");
    reply("10", "fork", 1, 200);
    const query = { type: "usage.history" as const, from: "2026-01-01", to: "2026-01-02" };
    const { rows } = usageHistory(db, { ...query, projectId: "a" });
    expect(rows).toEqual([
      { date: query.to, projectId: "a", worktreeId: "a", sessionId: "s", turns: 1, characters: 3, durationMs: null, timedTurns: 0 },
      { date: query.from, projectId: "a", worktreeId: "a", sessionId: "s", turns: 2, characters: 6, durationMs: 9000, timedTurns: 2 },
      { date: query.from, projectId: "a", worktreeId: "a", sessionId: "fork", turns: 1, characters: 3, durationMs: 200, timedTurns: 1 },
    ]);
    expect(usageHistory(db, { ...query, to: query.from }).rows).toHaveLength(3);
    expect(usageHistory(db, { ...query, projectId: "b" }).rows.map(r => r.sessionId)).toEqual(["b"]);
    expect(() => usageHistory(db, { ...query, to: "2026-02-01" })).toThrow();
    expect(() => usageHistory(db, { ...query, to: "2026-02-31" })).toThrow();
  } finally { db.close(); }
});
