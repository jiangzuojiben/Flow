import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AgentSessionRecord,
  AppStateSnapshot,
  ChatImage,
  DecisionGateRecord,
  DomainEventRecord,
  PlanRecord,
  ProjectRecord,
  RoleBotRecord,
  TeamReviewPipelineRecord,
  TeamRoomMessageRecord,
  TeamRoomRecord,
  TerminalSessionRecord,
  WorkflowDefinitionRecord,
  WorkflowRunRecord,
  WorktreeRecord,
} from "@flow/shared";
import { queuePreviews } from "./promptQueue.js";

export type StoreListener = (event: DomainEventRecord, snapshot: AppStateSnapshot) => void;

export class FlowSqliteStore {
  readonly db: DatabaseSync;
  private listeners = new Set<StoreListener>();
  private agentState: () => Pick<AppStateSnapshot, "installedAgents" | "agentSettings" | "agentApprovals"> =
    () => ({ installedAgents: [] });
  private liveTerminalsProvider: () => TerminalSessionRecord[] = () => [];

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS agent_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL,
        prefs TEXT NOT NULL,
        environment TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS domain_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repo_path TEXT NOT NULL UNIQUE,
        default_branch TEXT NOT NULL,
        is_git_repo INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS worktrees (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        branch TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        base_ref TEXT NOT NULL,
        base_commit TEXT NOT NULL,
        is_main_checkout INTEGER NOT NULL DEFAULT 0,
        parent_worktree_id TEXT,
        status TEXT NOT NULL DEFAULT 'ready',
        comment TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        worktree_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model TEXT,
        effort TEXT,
        bot_id TEXT,
        surface TEXT NOT NULL DEFAULT 'chat',
        policy TEXT NOT NULL DEFAULT 'worktree_write',
        provider_session_id TEXT,
        transcript_path TEXT,
        active_terminal_id TEXT,
        cli_started_at TEXT,
        last_turn_completed_at TEXT,
        status TEXT NOT NULL DEFAULT 'idle',
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'chat',
        external_id TEXT,
        content TEXT NOT NULL,
        thinking TEXT,
        tool_events_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'completed',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_session_messages_session_created
        ON session_messages (session_id, created_at);

      CREATE TABLE IF NOT EXISTS session_images (
        message_id TEXT NOT NULL REFERENCES session_messages(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (message_id, position)
      );

      CREATE TABLE IF NOT EXISTS queued_prompts (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        paused INTEGER NOT NULL,
        image_count INTEGER NOT NULL,
        content TEXT NOT NULL,
        images_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_queued_prompts ON queued_prompts (session_id, position);

      CREATE TABLE IF NOT EXISTS plans (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        worktree_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
        arena_group_id TEXT,
        parent_plan_id TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        strategy_label TEXT,
        base_commit TEXT NOT NULL,
        summary TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        risks_json TEXT NOT NULL,
        status TEXT NOT NULL,
        race_worktree_id TEXT,
        race_status TEXT,
        race_verify_command TEXT,
        race_verify_output TEXT,
        race_diff_summary TEXT,
        compiled_dag_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS decision_gates (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        title TEXT NOT NULL,
        question TEXT NOT NULL,
        options_json TEXT NOT NULL,
        evidence_summary TEXT,
        status TEXT NOT NULL DEFAULT 'needs_you',
        resolution_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workflow_definitions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        file_path TEXT,
        nodes_json TEXT NOT NULL DEFAULT '[]',
        ts_source TEXT,
        source_plan_id TEXT,
        validation_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workflow_runs (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        workflow_name TEXT NOT NULL,
        workflow_kind TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        worktree_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        input_json TEXT NOT NULL DEFAULT '{}',
        nodes_json TEXT NOT NULL DEFAULT '[]',
        result_json TEXT,
        stop_reason TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workflow_step_journal (
        run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
        step_key TEXT NOT NULL,
        status TEXT NOT NULL,
        output_json TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, step_key)
      );

      CREATE TABLE IF NOT EXISTS role_bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model TEXT,
        policy TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        memory_rules_json TEXT NOT NULL DEFAULT '[]',
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS team_pipelines (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        worktree_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        objective TEXT NOT NULL,
        allowed_scope TEXT,
        verify_command TEXT NOT NULL,
        coordinator_bot_id TEXT NOT NULL,
        writer_bot_id TEXT NOT NULL,
        reviewer_bot_id TEXT NOT NULL,
        max_rework_rounds INTEGER NOT NULL DEFAULT 2,
        current_round INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        gate_id TEXT,
        rounds_json TEXT NOT NULL DEFAULT '[]',
        final_report TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS team_rooms (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        worktree_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        topic TEXT NOT NULL,
        moderator_bot_id TEXT NOT NULL,
        member_bot_ids_json TEXT NOT NULL,
        max_rounds INTEGER NOT NULL DEFAULT 3,
        current_round INTEGER NOT NULL DEFAULT 0,
        deliverable_kind TEXT NOT NULL,
        status TEXT NOT NULL,
        deliverable_plan_id TEXT,
        deliverable_gate_id TEXT,
        deliverable_summary TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS team_room_messages (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL REFERENCES team_rooms(id) ON DELETE CASCADE,
        round INTEGER NOT NULL,
        sender_type TEXT NOT NULL,
        sender_bot_id TEXT,
        sender_name TEXT NOT NULL,
        sender_role TEXT,
        mentioned_bot_ids_json TEXT NOT NULL DEFAULT '[]',
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_team_room_messages_room
        ON team_room_messages (room_id, created_at);
    `);

    // Safe additive migrations for existing Step 1/2 SQLite databases
    for (const alterSql of [
      "ALTER TABLE agent_sessions ADD COLUMN cli_started_at TEXT",
      "ALTER TABLE agent_sessions ADD COLUMN last_turn_completed_at TEXT",
      "ALTER TABLE agent_sessions ADD COLUMN last_error TEXT",
      "ALTER TABLE agent_sessions ADD COLUMN effort TEXT",
      "ALTER TABLE agent_sessions ADD COLUMN bot_id TEXT",
      "ALTER TABLE plans ADD COLUMN strategy_label TEXT",
      "ALTER TABLE plans ADD COLUMN race_worktree_id TEXT",
      "ALTER TABLE plans ADD COLUMN race_status TEXT",
      "ALTER TABLE plans ADD COLUMN race_verify_command TEXT",
      "ALTER TABLE plans ADD COLUMN race_verify_output TEXT",
      "ALTER TABLE plans ADD COLUMN race_diff_summary TEXT",
      "ALTER TABLE plans ADD COLUMN compiled_dag_json TEXT",
    ]) {
      try {
        this.db.exec(alterSql);
      } catch {
        // Column already exists
      }
    }
  }

  setAgentStateProvider(provider: FlowSqliteStore["agentState"]): void {
    this.agentState = provider;
  }

  setLiveTerminalsProvider(provider: () => TerminalSessionRecord[]): void {
    this.liveTerminalsProvider = provider;
  }

  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private runInTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const res = fn();
      this.db.exec("COMMIT");
      return res;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  appendEvent(
    type: string,
    entityId: string,
    payload: Record<string, unknown>,
    mutateProjection?: () => void
  ): DomainEventRecord {
    const now = new Date().toISOString();
    const id = randomUUID();

    const event = this.runInTx(() => {
      if (mutateProjection) {
        mutateProjection();
      }
      const stmt = this.db.prepare(`
        INSERT INTO domain_events (id, type, entity_id, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?)
      `);
      const info = stmt.run(id, type, entityId, JSON.stringify(payload), now);
      return {
        seq: Number(info.lastInsertRowid),
        id,
        type,
        entityId,
        payload,
        createdAt: now,
      } satisfies DomainEventRecord;
    });

    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(event, snapshot);
    }
    return event;
  }

  upsertProjectWithMainWorktree(project: ProjectRecord, mainWorktree: WorktreeRecord): void {
    this.appendEvent(
      "project.imported",
      project.id,
      { name: project.name, repoPath: project.repoPath },
      () => {
        this.db
          .prepare(
            `INSERT INTO projects (id, name, repo_path, default_branch, is_git_repo, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(repo_path) DO UPDATE SET
               name = excluded.name,
               default_branch = excluded.default_branch,
               updated_at = excluded.updated_at`
          )
          .run(
            project.id,
            project.name,
            project.repoPath,
            project.defaultBranch,
            project.isGitRepo ? 1 : 0,
            project.createdAt,
            project.updatedAt
          );

        this.db
          .prepare(
            `INSERT INTO worktrees (
               id, project_id, name, branch, path, base_ref, base_commit,
               is_main_checkout, parent_worktree_id, status, comment, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(path) DO UPDATE SET
               branch = excluded.branch,
               base_commit = excluded.base_commit,
               updated_at = excluded.updated_at`
          )
          .run(
            mainWorktree.id,
            mainWorktree.projectId,
            mainWorktree.name,
            mainWorktree.branch,
            mainWorktree.path,
            mainWorktree.baseRef,
            mainWorktree.baseCommit,
            1,
            null,
            mainWorktree.status,
            mainWorktree.comment ?? null,
            mainWorktree.createdAt,
            mainWorktree.updatedAt
          );
      }
    );
  }

  removeProject(projectId: string): void {
    this.appendEvent("project.removed", projectId, { projectId }, () => {
      this.db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    });
  }

  insertWorktree(worktree: WorktreeRecord): void {
    this.appendEvent(
      "worktree.created",
      worktree.id,
      {
        projectId: worktree.projectId,
        name: worktree.name,
        branch: worktree.branch,
        path: worktree.path,
      },
      () => {
        this.db
          .prepare(
            `INSERT INTO worktrees (
               id, project_id, name, branch, path, base_ref, base_commit,
               is_main_checkout, parent_worktree_id, status, comment, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            worktree.id,
            worktree.projectId,
            worktree.name,
            worktree.branch,
            worktree.path,
            worktree.baseRef,
            worktree.baseCommit,
            worktree.isMainCheckout ? 1 : 0,
            worktree.parentWorktreeId ?? null,
            worktree.status,
            worktree.comment ?? null,
            worktree.createdAt,
            worktree.updatedAt
          );
      }
    );
  }

  updateWorktree(worktreeId: string, name?: string, comment?: string): WorktreeRecord {
    const current = this.getWorktree(worktreeId);
    if (!current) throw new Error("找不到这个工作区");
    const next = {
      name: name?.trim() || current.name,
      comment: comment === undefined ? current.comment : comment.trim(),
    };
    this.appendEvent("worktree.updated", worktreeId, next, () => {
      this.db.prepare("UPDATE worktrees SET name = ?, comment = ?, updated_at = ? WHERE id = ?")
        .run(next.name, next.comment || null, new Date().toISOString(), worktreeId);
    });
    return this.getWorktree(worktreeId)!;
  }

  setCheckoutBranch(worktreeId: string, branch: string, commit: string): WorktreeRecord {
    this.appendEvent("worktree.branch.changed", worktreeId, { branch, commit }, () => {
      this.db.prepare("UPDATE worktrees SET branch = ?, base_ref = ?, base_commit = ?, updated_at = ? WHERE id = ?")
        .run(branch, branch, commit, new Date().toISOString(), worktreeId);
    });
    return this.getWorktree(worktreeId)!;
  }

  deleteWorktree(worktreeId: string): void {
    this.appendEvent("worktree.removed", worktreeId, { worktreeId }, () => {
      this.db.prepare("DELETE FROM worktrees WHERE id = ?").run(worktreeId);
    });
  }

  insertAgentSession(session: AgentSessionRecord): void {
    this.appendEvent(
      "session.created",
      session.id,
      {
        worktreeId: session.worktreeId,
        providerId: session.providerId,
        surface: session.surface,
        policy: session.policy,
      },
      () => {
        this.db
          .prepare(
            `INSERT INTO agent_sessions (
               id, project_id, worktree_id, title, provider_id, model, effort, bot_id, surface, policy,
               provider_session_id, transcript_path, active_terminal_id, cli_started_at,
               status, last_error, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            session.id,
            session.projectId,
            session.worktreeId,
            session.title,
            session.providerId,
            session.model ?? null,
            session.effort ?? null,
            session.botId ?? null,
            session.surface,
            session.policy,
            session.providerSessionId ?? null,
            session.transcriptPath ?? null,
            session.activeTerminalId ?? null,
            session.cliStartedAt ?? null,
            session.status,
            session.lastError ?? null,
            session.createdAt,
            session.updatedAt
          );
      }
    );
  }

  updateAgentSession(
    sessionId: string,
    patch: Partial<Omit<AgentSessionRecord, "id" | "projectId" | "worktreeId" | "createdAt">>,
    eventType?: string
  ): AgentSessionRecord {
    const existing = this.getAgentSession(sessionId);
    if (!existing) {
      throw new Error(`Agent session not found: ${sessionId}`);
    }
    const next: AgentSessionRecord = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    const mutate = () => {
      this.db
        .prepare(
          `UPDATE agent_sessions SET
             title = ?, provider_id = ?, model = ?, effort = ?, surface = ?, policy = ?,
             provider_session_id = ?, transcript_path = ?, active_terminal_id = ?,
             cli_started_at = ?, last_turn_completed_at = ?, status = ?, last_error = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          next.title,
          next.providerId,
          next.model ?? null,
          next.effort ?? null,
          next.surface,
          next.policy,
          next.providerSessionId ?? null,
          next.transcriptPath ?? null,
          next.activeTerminalId ?? null,
          next.cliStartedAt ?? null,
          next.lastTurnCompletedAt ?? null,
          next.status,
          next.lastError ?? null,
          next.updatedAt,
          sessionId
        );
    };

    if (eventType) {
      this.appendEvent(eventType, sessionId, { ...patch }, mutate);
    } else {
      this.runInTx(mutate);
      const snapshot = this.getSnapshot();
      const syntheticEvent: DomainEventRecord = {
        seq: 0,
        id: randomUUID(),
        type: "session.updated",
        entityId: sessionId,
        payload: { ...patch },
        createdAt: next.updatedAt,
      };
      for (const listener of this.listeners) {
        listener(syntheticEvent, snapshot);
      }
    }
    return next;
  }

  getAgentSession(sessionId: string): AgentSessionRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM agent_sessions WHERE id = ?")
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : undefined;
  }

  deleteAgentSession(sessionId: string): void {
    this.appendEvent("session.deleted", sessionId, { sessionId }, () => {
      this.db.prepare("DELETE FROM agent_sessions WHERE id = ?").run(sessionId);
    });
  }

  insertSessionMessage(message: import("@flow/shared").SessionMessageRecord, images?: ChatImage[], queuedId?: string): void {
    this.runInTx(() => {
      if (queuedId) {
        const removed = this.db.prepare("DELETE FROM queued_prompts WHERE session_id = ? AND id = ? AND paused = 0")
          .run(message.sessionId, queuedId);
        if (removed.changes !== 1) throw new Error("待发消息已变更，请重新确认。");
      }
      this.db
        .prepare(
          `INSERT INTO session_messages (
             id, session_id, role, source, external_id, content, thinking,
             tool_events_json, status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          message.id,
          message.sessionId,
          message.role,
          message.source,
          message.externalId ?? null,
          message.content,
          message.thinking ?? null,
          JSON.stringify(message.toolEvents),
          message.status,
          message.createdAt
        );
      if (images?.length) {
        const insert = this.db.prepare("INSERT INTO session_images (message_id, position, name, mime, data) VALUES (?, ?, ?, ?, ?)");
        images.forEach((image, position) => insert.run(message.id, position, image.name, image.mime, Buffer.from(image.base64, "base64")));
      }
    });
  }

  getMessageImages(messageId: string): ChatImage[] {
    const rows = this.db.prepare("SELECT name, mime, data FROM session_images WHERE message_id = ? ORDER BY position").all(messageId);
    return rows.map(row => ({
      name: String(row.name), mime: String(row.mime) as ChatImage["mime"],
      base64: Buffer.from(row.data as Uint8Array).toString("base64"),
    }));
  }

  updateSessionMessage(
    messageId: string,
    patch: Partial<
      Pick<
        import("@flow/shared").SessionMessageRecord,
        "content" | "thinking" | "toolEvents" | "status" | "externalId"
      >
    >
  ): void {
    const row = this.db
      .prepare("SELECT * FROM session_messages WHERE id = ?")
      .get(messageId) as Record<string, unknown> | undefined;
    if (!row) return;
    const current = this.mapSessionMessage(row);
    const next = { ...current, ...patch };
    this.runInTx(() => {
      this.db
        .prepare(
          `UPDATE session_messages
           SET content = ?, thinking = ?, tool_events_json = ?, status = ?, external_id = ?
           WHERE id = ?`
        )
        .run(
          next.content,
          next.thinking ?? null,
          JSON.stringify(next.toolEvents),
          next.status,
          next.externalId ?? null,
          messageId
        );
    });
  }

  searchMessages(query: string): import("@flow/shared").MessageMatch[] {
    const needle = query.trim();
    if (!needle || needle.length > 256) return [];
    // Literal substring search works with Chinese and treats '%' / '_' as ordinary text.
    // Return only the area around the match, never whole transcripts or image blobs.
    const rows = this.db.prepare(`
      WITH messages(kind, conversation_id, id, content, created_at) AS (
        SELECT 'session', session_id, id, content, created_at FROM session_messages
        UNION ALL
        SELECT 'room', room_id, id, content, created_at FROM team_room_messages
      ), hits AS (
        SELECT *, instr(lower(content), lower(?)) AS pos FROM messages
      )
      SELECT kind, conversation_id, id, substr(content, max(pos - 24, 1), 120) AS preview
        FROM hits WHERE pos > 0 ORDER BY created_at DESC, id LIMIT 40
    `).all(needle);
    return rows.map(row => ({
      kind: row.kind === "room" ? "room" : "session",
      conversationId: String(row.conversation_id), messageId: String(row.id),
      preview: String(row.preview).replace(/\s+/g, " ").trim(),
    }));
  }

  listSessionMessages(sessionId: string): import("@flow/shared").SessionMessageRecord[] {
    const rows = this.db
      .prepare(`SELECT m.*, (SELECT count(*) FROM session_images i WHERE i.message_id = m.id) AS image_count
        FROM session_messages m WHERE session_id = ? ORDER BY created_at ASC, m.rowid ASC`)
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSessionMessage(r));
  }

  hasMessageExternalId(sessionId: string, externalId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM session_messages WHERE session_id = ? AND external_id = ? LIMIT 1")
      .get(sessionId, externalId);
    return Boolean(row);
  }

  insertPlan(plan: PlanRecord): void {
    this.appendEvent(
      "plan.created",
      plan.id,
      {
        title: plan.title,
        providerId: plan.providerId,
        version: plan.version,
        arenaGroupId: plan.arenaGroupId,
      },
      () => {
        this.db
          .prepare(
            `INSERT INTO plans (
               id, project_id, worktree_id, arena_group_id, parent_plan_id, version,
               title, prompt, provider_id, strategy_label, base_commit, summary,
               steps_json, risks_json, status, race_worktree_id, race_status,
               race_verify_command, race_verify_output, race_diff_summary,
               compiled_dag_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            plan.id,
            plan.projectId,
            plan.worktreeId,
            plan.arenaGroupId ?? null,
            plan.parentPlanId ?? null,
            plan.version,
            plan.title,
            plan.prompt,
            plan.providerId,
            plan.strategyLabel ?? null,
            plan.baseCommit,
            plan.summary,
            JSON.stringify(plan.steps),
            JSON.stringify(plan.risks),
            plan.status,
            plan.raceWorktreeId ?? null,
            plan.raceStatus ?? null,
            plan.raceVerifyCommand ?? null,
            plan.raceVerifyOutput ?? null,
            plan.raceDiffSummary ?? null,
            plan.compiledDagJson ?? null,
            plan.createdAt,
            plan.updatedAt
          );
      }
    );
  }

  updatePlan(
    planId: string,
    patch: Partial<Omit<PlanRecord, "id" | "projectId" | "worktreeId" | "createdAt">>,
    eventType = "plan.updated"
  ): PlanRecord {
    const existing = this.getPlan(planId);
    if (!existing) {
      throw new Error(`Plan not found: ${planId}`);
    }
    const next: PlanRecord = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.appendEvent(eventType, planId, { status: next.status, raceStatus: next.raceStatus }, () => {
      this.db
        .prepare(
          `UPDATE plans SET
             arena_group_id = ?, parent_plan_id = ?, version = ?, title = ?, prompt = ?,
             provider_id = ?, strategy_label = ?, base_commit = ?, summary = ?,
             steps_json = ?, risks_json = ?, status = ?, race_worktree_id = ?,
             race_status = ?, race_verify_command = ?, race_verify_output = ?,
             race_diff_summary = ?, compiled_dag_json = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          next.arenaGroupId ?? null,
          next.parentPlanId ?? null,
          next.version,
          next.title,
          next.prompt,
          next.providerId,
          next.strategyLabel ?? null,
          next.baseCommit,
          next.summary,
          JSON.stringify(next.steps),
          JSON.stringify(next.risks),
          next.status,
          next.raceWorktreeId ?? null,
          next.raceStatus ?? null,
          next.raceVerifyCommand ?? null,
          next.raceVerifyOutput ?? null,
          next.raceDiffSummary ?? null,
          next.compiledDagJson ?? null,
          next.updatedAt,
          planId
        );
    });
    return next;
  }

  getPlan(planId: string): PlanRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM plans WHERE id = ?")
      .get(planId) as Record<string, unknown> | undefined;
    return row ? this.mapPlan(row) : undefined;
  }

  deletePlan(planId: string): void {
    this.appendEvent("plan.deleted", planId, { planId }, () => {
      this.db.prepare("DELETE FROM plans WHERE id = ?").run(planId);
    });
  }

  insertDecisionGate(gate: DecisionGateRecord): void {
    this.appendEvent(
      "gate.created",
      gate.id,
      { title: gate.title, sourceType: gate.sourceType, sourceId: gate.sourceId },
      () => {
        this.db
          .prepare(
            `INSERT INTO decision_gates (
               id, project_id, source_type, source_id, title, question,
               options_json, evidence_summary, status, resolution_json, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            gate.id,
            gate.projectId,
            gate.sourceType,
            gate.sourceId,
            gate.title,
            gate.question,
            JSON.stringify(gate.options),
            gate.evidenceSummary ?? null,
            gate.status,
            gate.resolution ? JSON.stringify(gate.resolution) : null,
            gate.createdAt
          );
      }
    );
  }

  upsertWorkflowDef(def: WorkflowDefinitionRecord): void {
    this.appendEvent(
      "workflow.saved",
      def.id,
      { name: def.name, kind: def.kind, version: def.version },
      () => {
        this.db
          .prepare(
            `INSERT INTO workflow_definitions (
               id, project_id, name, description, kind, version, file_path,
               nodes_json, ts_source, source_plan_id, validation_error, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               description = excluded.description,
               kind = excluded.kind,
               version = excluded.version,
               file_path = excluded.file_path,
               nodes_json = excluded.nodes_json,
               ts_source = excluded.ts_source,
               source_plan_id = excluded.source_plan_id,
               validation_error = excluded.validation_error,
               updated_at = excluded.updated_at`
          )
          .run(
            def.id,
            def.projectId,
            def.name,
            def.description,
            def.kind,
            def.version,
            def.filePath ?? null,
            JSON.stringify(def.nodes),
            def.tsSource ?? null,
            def.sourcePlanId ?? null,
            def.validationError ?? null,
            def.createdAt,
            def.updatedAt
          );
      }
    );
  }

  getWorkflowDef(workflowId: string): WorkflowDefinitionRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM workflow_definitions WHERE id = ?")
      .get(workflowId) as Record<string, unknown> | undefined;
    return row ? this.mapWorkflowDef(row) : undefined;
  }

  listWorkflowDefsForProject(projectId: string): WorkflowDefinitionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM workflow_definitions WHERE project_id = ? ORDER BY updated_at DESC")
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorkflowDef(r));
  }

  deleteWorkflowDef(workflowId: string): void {
    this.appendEvent("workflow.deleted", workflowId, { workflowId }, () => {
      this.db.prepare("DELETE FROM workflow_definitions WHERE id = ?").run(workflowId);
    });
  }

  insertWorkflowRun(run: WorkflowRunRecord): void {
    this.appendEvent(
      "workflow.run.started",
      run.id,
      { workflowId: run.workflowId, workflowName: run.workflowName, kind: run.workflowKind },
      () => {
        this.db
          .prepare(
            `INSERT INTO workflow_runs (
               id, workflow_id, workflow_name, workflow_kind, project_id, worktree_id,
               title, status, input_json, nodes_json, result_json, stop_reason, error,
               created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            run.id,
            run.workflowId,
            run.workflowName,
            run.workflowKind,
            run.projectId,
            run.worktreeId,
            run.title,
            run.status,
            JSON.stringify(run.input),
            JSON.stringify(run.nodes),
            run.result !== undefined ? JSON.stringify(run.result) : null,
            run.stopReason ?? null,
            run.error ?? null,
            run.createdAt,
            run.updatedAt
          );
      }
    );
  }

  updateWorkflowRun(
    runId: string,
    patch: Partial<
      Omit<WorkflowRunRecord, "id" | "workflowId" | "workflowName" | "workflowKind" | "projectId" | "worktreeId" | "createdAt">
    >,
    eventType?: string
  ): WorkflowRunRecord {
    const existing = this.getWorkflowRun(runId);
    if (!existing) {
      throw new Error(`Workflow run not found: ${runId}`);
    }
    const next: WorkflowRunRecord = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    const mutate = () => {
      this.db
        .prepare(
          `UPDATE workflow_runs SET
             title = ?, status = ?, input_json = ?, nodes_json = ?,
             result_json = ?, stop_reason = ?, error = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          next.title,
          next.status,
          JSON.stringify(next.input),
          JSON.stringify(next.nodes),
          next.result !== undefined ? JSON.stringify(next.result) : null,
          next.stopReason ?? null,
          next.error ?? null,
          next.updatedAt,
          runId
        );
    };

    if (eventType) {
      this.appendEvent(eventType, runId, { status: next.status, title: next.title }, mutate);
    } else {
      this.runInTx(mutate);
      const snapshot = this.getSnapshot();
      const synthetic: DomainEventRecord = {
        seq: 0,
        id: randomUUID(),
        type: "workflow.run.progress",
        entityId: runId,
        payload: { status: next.status },
        createdAt: next.updatedAt,
      };
      for (const listener of this.listeners) {
        listener(synthetic, snapshot);
      }
    }
    return next;
  }

  getWorkflowRun(runId: string): WorkflowRunRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM workflow_runs WHERE id = ?")
      .get(runId) as Record<string, unknown> | undefined;
    return row ? this.mapWorkflowRun(row) : undefined;
  }

  upsertJournalEntry(runId: string, stepKey: string, status: string, output?: unknown): void {
    const now = new Date().toISOString();
    this.runInTx(() => {
      this.db
        .prepare(
          `INSERT INTO workflow_step_journal (run_id, step_key, status, output_json, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(run_id, step_key) DO UPDATE SET
             status = excluded.status,
             output_json = excluded.output_json,
             updated_at = excluded.updated_at`
        )
        .run(
          runId,
          stepKey,
          status,
          output !== undefined ? JSON.stringify(output) : null,
          now
        );
    });
  }

  getJournalEntry(
    runId: string,
    stepKey: string
  ): { status: string; output: unknown; updatedAt: string } | undefined {
    const row = this.db
      .prepare("SELECT * FROM workflow_step_journal WHERE run_id = ? AND step_key = ?")
      .get(runId, stepKey) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      status: String(row.status),
      output: row.output_json ? JSON.parse(String(row.output_json)) : undefined,
      updatedAt: String(row.updated_at),
    };
  }

  listJournalEntries(runId: string): Record<string, { status: string; output: unknown }> {
    const rows = this.db
      .prepare("SELECT * FROM workflow_step_journal WHERE run_id = ?")
      .all(runId) as Array<Record<string, unknown>>;
    const out: Record<string, { status: string; output: unknown }> = {};
    for (const r of rows) {
      out[String(r.step_key)] = {
        status: String(r.status),
        output: r.output_json ? JSON.parse(String(r.output_json)) : undefined,
      };
    }
    return out;
  }

  upsertRoleBot(bot: RoleBotRecord, emitEvent = true): void {
    const mutate = () => {
      this.db
        .prepare(
          `INSERT INTO role_bots (
             id, name, role, provider_id, model, policy, system_prompt,
             memory_rules_json, is_builtin, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             role = excluded.role,
             provider_id = excluded.provider_id,
             model = excluded.model,
             policy = excluded.policy,
             system_prompt = excluded.system_prompt,
             memory_rules_json = excluded.memory_rules_json,
             updated_at = excluded.updated_at`
        )
        .run(
          bot.id,
          bot.name,
          bot.role,
          bot.providerId,
          bot.model ?? null,
          bot.policy,
          bot.systemPrompt,
          JSON.stringify(bot.memoryRules),
          bot.isBuiltin ? 1 : 0,
          bot.createdAt,
          bot.updatedAt
        );
    };
    if (emitEvent) {
      this.appendEvent("bot.saved", bot.id, { name: bot.name, role: bot.role }, mutate);
    } else {
      this.runInTx(mutate);
    }
  }

  getRoleBot(botId: string): RoleBotRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM role_bots WHERE id = ?")
      .get(botId) as Record<string, unknown> | undefined;
    return row ? this.mapRoleBot(row) : undefined;
  }

  listRoleBots(): RoleBotRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM role_bots ORDER BY is_builtin DESC, created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRoleBot(r));
  }

  // No process owns a streamed reply after the runtime has restarted. Keep
  // partial content, but let users send again instead of showing an endless spinner.
  recoverInterruptedChats(): void {
    this.runInTx(() => this.db.exec(`
      UPDATE session_messages SET status = 'aborted' WHERE status = 'streaming';
      UPDATE queued_prompts SET paused = 1;
      UPDATE agent_sessions SET status = 'idle' WHERE status = 'running';
      UPDATE team_rooms SET status = 'idle', current_round = max(0, current_round - 1) WHERE status = 'running';
    `));
  }

  hasBotConversations(botId: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM agent_sessions WHERE bot_id = ?
      UNION ALL
      SELECT 1 FROM team_rooms, json_each(team_rooms.member_bot_ids_json) WHERE json_each.value = ? LIMIT 1
    `).get(botId, botId));
  }

  deleteRoleBot(botId: string): void {
    this.appendEvent("bot.deleted", botId, { botId }, () => {
      this.db.prepare("DELETE FROM role_bots WHERE id = ?").run(botId);
    });
  }

  insertTeamPipeline(pipeline: TeamReviewPipelineRecord): void {
    this.appendEvent(
      "team.pipeline.started",
      pipeline.id,
      { title: pipeline.title, worktreeId: pipeline.worktreeId },
      () => {
        this.db
          .prepare(
            `INSERT INTO team_pipelines (
               id, project_id, worktree_id, title, objective, allowed_scope, verify_command,
               coordinator_bot_id, writer_bot_id, reviewer_bot_id, max_rework_rounds,
               current_round, status, gate_id, rounds_json, final_report, error, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            pipeline.id,
            pipeline.projectId,
            pipeline.worktreeId,
            pipeline.title,
            pipeline.objective,
            pipeline.allowedScope ?? null,
            pipeline.verifyCommand,
            pipeline.coordinatorBotId,
            pipeline.writerBotId,
            pipeline.reviewerBotId,
            pipeline.maxReworkRounds,
            pipeline.currentRound,
            pipeline.status,
            pipeline.gateId ?? null,
            JSON.stringify(pipeline.rounds),
            pipeline.finalReport ?? null,
            pipeline.error ?? null,
            pipeline.createdAt,
            pipeline.updatedAt
          );
      }
    );
  }

  updateTeamPipeline(
    pipelineId: string,
    patch: Partial<
      Omit<
        TeamReviewPipelineRecord,
        "id" | "projectId" | "worktreeId" | "createdAt"
      >
    >,
    eventType?: string
  ): TeamReviewPipelineRecord {
    const existing = this.getTeamPipeline(pipelineId);
    if (!existing) throw new Error(`Team pipeline not found: ${pipelineId}`);
    const next: TeamReviewPipelineRecord = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    const mutate = () => {
      this.db
        .prepare(
          `UPDATE team_pipelines SET
             current_round = ?, status = ?, gate_id = ?, rounds_json = ?,
             final_report = ?, error = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          next.currentRound,
          next.status,
          next.gateId ?? null,
          JSON.stringify(next.rounds),
          next.finalReport ?? null,
          next.error ?? null,
          next.updatedAt,
          pipelineId
        );
    };
    if (eventType) {
      this.appendEvent(eventType, pipelineId, { status: next.status, round: next.currentRound }, mutate);
    } else {
      this.runInTx(mutate);
      const snapshot = this.getSnapshot();
      const synthetic: DomainEventRecord = {
        seq: 0,
        id: randomUUID(),
        type: "team.pipeline.progress",
        entityId: pipelineId,
        payload: { status: next.status, round: next.currentRound },
        createdAt: next.updatedAt,
      };
      for (const listener of this.listeners) {
        listener(synthetic, snapshot);
      }
    }
    return next;
  }

  getTeamPipeline(pipelineId: string): TeamReviewPipelineRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM team_pipelines WHERE id = ?")
      .get(pipelineId) as Record<string, unknown> | undefined;
    return row ? this.mapTeamPipeline(row) : undefined;
  }

  insertTeamRoom(room: TeamRoomRecord): void {
    this.appendEvent(
      "team.room.created",
      room.id,
      { name: room.name, deliverableKind: room.deliverableKind },
      () => {
        this.db
          .prepare(
            `INSERT INTO team_rooms (
               id, project_id, worktree_id, name, topic, moderator_bot_id, member_bot_ids_json,
               max_rounds, current_round, deliverable_kind, status, deliverable_plan_id,
               deliverable_gate_id, deliverable_summary, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            room.id,
            room.projectId,
            room.worktreeId,
            room.name,
            room.topic,
            room.moderatorBotId,
            JSON.stringify(room.memberBotIds),
            room.maxRounds,
            room.currentRound,
            room.deliverableKind,
            room.status,
            room.deliverablePlanId ?? null,
            room.deliverableGateId ?? null,
            room.deliverableSummary ?? null,
            room.createdAt,
            room.updatedAt
          );
      }
    );
  }

  updateTeamRoom(
    roomId: string,
    patch: Partial<Omit<TeamRoomRecord, "id" | "projectId" | "worktreeId" | "createdAt">>,
    eventType?: string
  ): TeamRoomRecord {
    const existing = this.getTeamRoom(roomId);
    if (!existing) throw new Error(`Team room not found: ${roomId}`);
    const next: TeamRoomRecord = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    const mutate = () => {
      this.db
        .prepare(
          `UPDATE team_rooms SET
             name = ?, topic = ?, current_round = ?, status = ?, deliverable_plan_id = ?,
             deliverable_gate_id = ?, deliverable_summary = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          next.name,
          next.topic,
          next.currentRound,
          next.status,
          next.deliverablePlanId ?? null,
          next.deliverableGateId ?? null,
          next.deliverableSummary ?? null,
          next.updatedAt,
          roomId
        );
    };
    if (eventType) {
      this.appendEvent(eventType, roomId, { status: next.status, round: next.currentRound }, mutate);
    } else {
      this.runInTx(mutate);
      const snapshot = this.getSnapshot();
      const synthetic: DomainEventRecord = {
        seq: 0,
        id: randomUUID(),
        type: "team.room.progress",
        entityId: roomId,
        payload: { status: next.status, round: next.currentRound },
        createdAt: next.updatedAt,
      };
      for (const listener of this.listeners) {
        listener(synthetic, snapshot);
      }
    }
    return next;
  }

  getTeamRoom(roomId: string): TeamRoomRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM team_rooms WHERE id = ?")
      .get(roomId) as Record<string, unknown> | undefined;
    return row ? this.mapTeamRoom(row) : undefined;
  }

  deleteTeamRoom(roomId: string): void {
    this.appendEvent("team.room.deleted", roomId, { roomId }, () => {
      this.db.prepare("DELETE FROM team_rooms WHERE id = ?").run(roomId);
    });
  }

  insertTeamRoomMessage(msg: TeamRoomMessageRecord): void {
    this.runInTx(() => {
      this.db
        .prepare(
          `INSERT INTO team_room_messages (
             id, room_id, round, sender_type, sender_bot_id, sender_name,
             sender_role, mentioned_bot_ids_json, content, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          msg.id,
          msg.roomId,
          msg.round,
          msg.senderType,
          msg.senderBotId ?? null,
          msg.senderName,
          msg.senderRole ?? null,
          JSON.stringify(msg.mentionedBotIds),
          msg.content,
          msg.createdAt
        );
    });
  }

  listTeamRoomMessages(roomId: string): TeamRoomMessageRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM team_room_messages WHERE room_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(roomId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      roomId: String(r.room_id),
      round: Number(r.round),
      senderType: String(r.sender_type) as TeamRoomMessageRecord["senderType"],
      senderBotId: r.sender_bot_id ? String(r.sender_bot_id) : undefined,
      senderName: String(r.sender_name),
      senderRole: r.sender_role ? (String(r.sender_role) as TeamRoomMessageRecord["senderRole"]) : undefined,
      mentionedBotIds: JSON.parse(String(r.mentioned_bot_ids_json || "[]")),
      content: String(r.content),
      createdAt: String(r.created_at),
    }));
  }

  getProject(projectId: string): ProjectRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM projects WHERE id = ?")
      .get(projectId) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : undefined;
  }

  getProjectByPath(repoPath: string): ProjectRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM projects WHERE repo_path = ?")
      .get(repoPath) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : undefined;
  }

  getWorktree(worktreeId: string): WorktreeRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM worktrees WHERE id = ?")
      .get(worktreeId) as Record<string, unknown> | undefined;
    return row ? this.mapWorktree(row) : undefined;
  }

  listWorktreesForProject(projectId: string): WorktreeRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM worktrees WHERE project_id = ? ORDER BY is_main_checkout DESC, created_at ASC")
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorktree(r));
  }

  resolveDecisionGate(gateId: string, optionId: string, note?: string): DecisionGateRecord {
    const existing = this.db
      .prepare("SELECT * FROM decision_gates WHERE id = ?")
      .get(gateId) as Record<string, unknown> | undefined;
    if (!existing) {
      throw new Error(`Decision gate not found: ${gateId}`);
    }
    const resolution = {
      optionId,
      note,
      resolvedAt: new Date().toISOString(),
    };
    this.appendEvent("gate.resolved", gateId, { optionId, note }, () => {
      this.db
        .prepare("UPDATE decision_gates SET status = 'resolved', resolution_json = ? WHERE id = ?")
        .run(JSON.stringify(resolution), gateId);
    });
    const updated = this.db
      .prepare("SELECT * FROM decision_gates WHERE id = ?")
      .get(gateId) as Record<string, unknown>;
    return this.mapGate(updated);
  }

  getSnapshot(): AppStateSnapshot {
    const projectRows = this.db
      .prepare("SELECT * FROM projects ORDER BY created_at ASC")
      .all() as Array<Record<string, unknown>>;
    const worktreeRows = this.db
      .prepare("SELECT * FROM worktrees ORDER BY is_main_checkout DESC, created_at ASC")
      .all() as Array<Record<string, unknown>>;
    const sessionRows = this.db
      .prepare(`SELECT s.*, (SELECT substr(m.content, 1, 140) FROM session_messages m
        WHERE m.session_id = s.id AND m.content <> '' ORDER BY m.created_at DESC LIMIT 1)
        AS last_message FROM agent_sessions s ORDER BY s.updated_at DESC`)
      .all() as Array<Record<string, unknown>>;
    const planRows = this.db
      .prepare("SELECT * FROM plans ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    const workflowRows = this.db
      .prepare("SELECT * FROM workflow_definitions ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    const workflowRunRows = this.db
      .prepare("SELECT * FROM workflow_runs ORDER BY created_at DESC LIMIT 50")
      .all() as Array<Record<string, unknown>>;
    const botRows = this.db
      .prepare("SELECT * FROM role_bots ORDER BY is_builtin DESC, created_at ASC")
      .all() as Array<Record<string, unknown>>;
    const pipelineRows = this.db
      .prepare("SELECT * FROM team_pipelines ORDER BY created_at DESC LIMIT 30")
      .all() as Array<Record<string, unknown>>;
    const roomRows = this.db
      .prepare("SELECT * FROM team_rooms ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    const gateRows = this.db
      .prepare("SELECT * FROM decision_gates ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    const eventRows = this.db
      .prepare("SELECT * FROM domain_events ORDER BY seq DESC LIMIT 40")
      .all() as Array<Record<string, unknown>>;

    const queues = queuePreviews(this.db);
    return {
      projects: projectRows.map((r) => this.mapProject(r)),
      worktrees: worktreeRows.map((r) => this.mapWorktree(r)),
      terminals: this.liveTerminalsProvider(),
      agentSessions: sessionRows.map((r) => ({ ...this.mapSession(r), queue: queues.get(String(r.id)) })),
      plans: planRows.map((r) => this.mapPlan(r)),
      workflows: workflowRows.map((r) => this.mapWorkflowDef(r)),
      workflowRuns: workflowRunRows.map((r) => this.mapWorkflowRun(r)),
      roleBots: botRows.map((r) => this.mapRoleBot(r)),
      teamPipelines: pipelineRows.map((r) => this.mapTeamPipeline(r)),
      teamRooms: roomRows.map((r) => this.mapTeamRoom(r)),
      decisionGates: gateRows.map((r) => this.mapGate(r)),
      ...this.agentState(),
      recentEvents: eventRows.map((r) => ({
        seq: Number(r.seq),
        id: String(r.id),
        type: String(r.type),
        entityId: String(r.entity_id),
        payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
        createdAt: String(r.created_at),
      })),
    };
  }

  close(): void {
    this.db.close();
  }

  private mapProject(r: Record<string, unknown>): ProjectRecord {
    return {
      id: String(r.id),
      name: String(r.name),
      repoPath: String(r.repo_path),
      defaultBranch: String(r.default_branch),
      isGitRepo: Boolean(r.is_git_repo),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapWorktree(r: Record<string, unknown>): WorktreeRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      name: String(r.name),
      branch: String(r.branch),
      path: String(r.path),
      baseRef: String(r.base_ref),
      baseCommit: String(r.base_commit),
      isMainCheckout: Boolean(r.is_main_checkout),
      parentWorktreeId: r.parent_worktree_id ? String(r.parent_worktree_id) : undefined,
      status: String(r.status) as WorktreeRecord["status"],
      comment: r.comment ? String(r.comment) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapSession(r: Record<string, unknown>): AgentSessionRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      worktreeId: String(r.worktree_id),
      title: String(r.title),
      providerId: String(r.provider_id) as AgentSessionRecord["providerId"],
      model: r.model ? String(r.model) : undefined,
      effort: r.effort ? String(r.effort) : undefined,
      botId: r.bot_id ? String(r.bot_id) : undefined,
      lastMessage: r.last_message ? String(r.last_message) : undefined,
      surface: String(r.surface) as AgentSessionRecord["surface"],
      policy: String(r.policy) as AgentSessionRecord["policy"],
      providerSessionId: r.provider_session_id ? String(r.provider_session_id) : undefined,
      transcriptPath: r.transcript_path ? String(r.transcript_path) : undefined,
      activeTerminalId: r.active_terminal_id ? String(r.active_terminal_id) : undefined,
      cliStartedAt: r.cli_started_at ? String(r.cli_started_at) : undefined,
      lastTurnCompletedAt: r.last_turn_completed_at ? String(r.last_turn_completed_at) : undefined,
      status: String(r.status) as AgentSessionRecord["status"],
      lastError: r.last_error ? String(r.last_error) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapSessionMessage(
    r: Record<string, unknown>
  ): import("@flow/shared").SessionMessageRecord {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      role: String(r.role) as import("@flow/shared").SessionMessageRecord["role"],
      source: String(r.source) as import("@flow/shared").SessionMessageRecord["source"],
      externalId: r.external_id ? String(r.external_id) : undefined,
      imageCount: Number(r.image_count) || undefined,
      content: String(r.content),
      thinking: r.thinking ? String(r.thinking) : undefined,
      toolEvents: JSON.parse(String(r.tool_events_json || "[]")),
      status: String(r.status) as import("@flow/shared").SessionMessageRecord["status"],
      createdAt: String(r.created_at),
    };
  }

  private mapPlan(r: Record<string, unknown>): PlanRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      worktreeId: String(r.worktree_id),
      arenaGroupId: r.arena_group_id ? String(r.arena_group_id) : undefined,
      parentPlanId: r.parent_plan_id ? String(r.parent_plan_id) : undefined,
      version: Number(r.version),
      title: String(r.title),
      prompt: String(r.prompt),
      providerId: String(r.provider_id) as PlanRecord["providerId"],
      strategyLabel: r.strategy_label ? String(r.strategy_label) : undefined,
      baseCommit: String(r.base_commit),
      summary: String(r.summary),
      steps: JSON.parse(String(r.steps_json)),
      risks: JSON.parse(String(r.risks_json)),
      status: String(r.status) as PlanRecord["status"],
      raceWorktreeId: r.race_worktree_id ? String(r.race_worktree_id) : undefined,
      raceStatus: r.race_status ? (String(r.race_status) as PlanRecord["raceStatus"]) : undefined,
      raceVerifyCommand: r.race_verify_command ? String(r.race_verify_command) : undefined,
      raceVerifyOutput: r.race_verify_output ? String(r.race_verify_output) : undefined,
      raceDiffSummary: r.race_diff_summary ? String(r.race_diff_summary) : undefined,
      compiledDagJson: r.compiled_dag_json ? String(r.compiled_dag_json) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapGate(r: Record<string, unknown>): DecisionGateRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      sourceType: String(r.source_type) as DecisionGateRecord["sourceType"],
      sourceId: String(r.source_id),
      title: String(r.title),
      question: String(r.question),
      options: JSON.parse(String(r.options_json)),
      evidenceSummary: r.evidence_summary ? String(r.evidence_summary) : undefined,
      status: String(r.status) as DecisionGateRecord["status"],
      resolution: r.resolution_json ? JSON.parse(String(r.resolution_json)) : undefined,
      createdAt: String(r.created_at),
    };
  }

  private mapWorkflowDef(r: Record<string, unknown>): WorkflowDefinitionRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      name: String(r.name),
      description: String(r.description || ""),
      kind: String(r.kind) as WorkflowDefinitionRecord["kind"],
      version: Number(r.version),
      filePath: r.file_path ? String(r.file_path) : undefined,
      nodes: JSON.parse(String(r.nodes_json || "[]")),
      tsSource: r.ts_source ? String(r.ts_source) : undefined,
      sourcePlanId: r.source_plan_id ? String(r.source_plan_id) : undefined,
      validationError: r.validation_error ? String(r.validation_error) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapWorkflowRun(r: Record<string, unknown>): WorkflowRunRecord {
    return {
      id: String(r.id),
      workflowId: String(r.workflow_id),
      workflowName: String(r.workflow_name),
      workflowKind: String(r.workflow_kind) as WorkflowRunRecord["workflowKind"],
      projectId: String(r.project_id),
      worktreeId: String(r.worktree_id),
      title: String(r.title),
      status: String(r.status) as WorkflowRunRecord["status"],
      input: JSON.parse(String(r.input_json || "{}")),
      nodes: JSON.parse(String(r.nodes_json || "[]")),
      result: r.result_json ? JSON.parse(String(r.result_json)) : undefined,
      stopReason: r.stop_reason ? String(r.stop_reason) : undefined,
      error: r.error ? String(r.error) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapRoleBot(r: Record<string, unknown>): RoleBotRecord {
    return {
      id: String(r.id),
      name: String(r.name),
      role: String(r.role) as RoleBotRecord["role"],
      providerId: String(r.provider_id) as RoleBotRecord["providerId"],
      model: r.model ? String(r.model) : undefined,
      policy: String(r.policy) as RoleBotRecord["policy"],
      systemPrompt: String(r.system_prompt),
      memoryRules: JSON.parse(String(r.memory_rules_json || "[]")),
      isBuiltin: Boolean(r.is_builtin),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapTeamPipeline(r: Record<string, unknown>): TeamReviewPipelineRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      worktreeId: String(r.worktree_id),
      title: String(r.title),
      objective: String(r.objective),
      allowedScope: r.allowed_scope ? String(r.allowed_scope) : undefined,
      verifyCommand: String(r.verify_command),
      coordinatorBotId: String(r.coordinator_bot_id),
      writerBotId: String(r.writer_bot_id),
      reviewerBotId: String(r.reviewer_bot_id),
      maxReworkRounds: Number(r.max_rework_rounds),
      currentRound: Number(r.current_round),
      status: String(r.status) as TeamReviewPipelineRecord["status"],
      gateId: r.gate_id ? String(r.gate_id) : undefined,
      rounds: JSON.parse(String(r.rounds_json || "[]")),
      finalReport: r.final_report ? String(r.final_report) : undefined,
      error: r.error ? String(r.error) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapTeamRoom(r: Record<string, unknown>): TeamRoomRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      worktreeId: String(r.worktree_id),
      name: String(r.name),
      topic: String(r.topic),
      moderatorBotId: String(r.moderator_bot_id),
      memberBotIds: JSON.parse(String(r.member_bot_ids_json || "[]")),
      maxRounds: Number(r.max_rounds),
      currentRound: Number(r.current_round),
      deliverableKind: String(r.deliverable_kind) as TeamRoomRecord["deliverableKind"],
      status: String(r.status) as TeamRoomRecord["status"],
      deliverablePlanId: r.deliverable_plan_id ? String(r.deliverable_plan_id) : undefined,
      deliverableGateId: r.deliverable_gate_id ? String(r.deliverable_gate_id) : undefined,
      deliverableSummary: r.deliverable_summary ? String(r.deliverable_summary) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }
}
