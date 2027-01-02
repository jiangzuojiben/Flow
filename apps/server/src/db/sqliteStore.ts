import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ProjectComposition } from "./projectComposition.js";
import { WorkflowGraphStore } from "./workflowGraphStore.js";
import {
  botsForProject,
  contextUsage,
  defaultWorkspaceStage,
  isBotVisibleInProject,
  isWorkspaceStage,
  UI_REVIEW_DECISIONS,
  UI_REVIEW_KINDS,
} from "@flow/shared";
import type {
  AgentSessionRecord,
  AppStateSnapshot,
  ChatImage,
  DecisionGateRecord,
  DomainEventRecord,
  EpicAutoRunRecord,
  FlowCommand,
  FlowCommandResultMap,
  FlowConfigFile,
  FlowConfigFileRecord,
  MainPreviewRecord,
  MergeTrainEntry,
  NetworkProxySummary,
  PlanRecord,
  ProjectConfigPatch,
  ProjectGitDeliveryPolicy,
  ProjectRecord,
  RoleBotRecord,
  TeamReviewPipelineRecord,
  TeamRoomMessageRecord,
  TeamRoomRecord,
  TeamTicketRecord,
  TeamHubStatus,
  TeamMemberRecord,
  LocalTempTicketRecord,
  TicketAgentSpec,
  TicketAttachmentPayload,
  TicketEpicRecord,
  TicketVerificationRecord,
  TerminalSessionRecord,
  UiReviewDecision,
  UiReviewFrameImage,
  UiReviewFrameInput,
  UiReviewFrameMeta,
  UiReviewItemRecord,
  UiReviewKind,
  WorkflowDefinitionRecord,
  WorkflowRunRecord,
  WorktreeRecord,
} from "@flow/shared";
import { validateImages } from "../sessions/chatImages.js";
import { queuePreviews } from "./promptQueue.js";
import { initReviewNotes } from "./reviewNotes.js";

export type StoreListener = (event: DomainEventRecord, snapshot: AppStateSnapshot) => void;

function storedContextUsage(value: unknown) {
  if (typeof value !== "string") return;
  try {
    const data = JSON.parse(value);
    return contextUsage(data.usedTokens, data.windowTokens, data.estimated);
  } catch { return undefined; }
}

export function nativeClaimHash(providerId: string, nativeId: string): string {
  return createHash("sha256").update(`${providerId}\0${nativeId.toLowerCase()}`).digest("hex");
}

type Command<T extends FlowCommand["type"]> = Extract<FlowCommand, { type: T }>;

export const UI_REVIEW_MAX_GALLERY_FRAMES = 24;
export const UI_REVIEW_MAX_IMAGE_BYTES = 6 * 1024 * 1024;
export const UI_REVIEW_MAX_GALLERY_BYTES = 24 * 1024 * 1024;

// Keep image BLOBs out of metadata/snapshot queries.
const uiReviewImageMetaColumns = `id, item_id, side, position, label, source_path, name, mime, length(data) AS size_bytes`;

const reviewDemos = [
  ["search", "220px 搜索高亮换行", "在 220px 宽的搜索结果中，高亮词保持完整，长标题自然换行。"],
  ["focus", "键盘焦点可见性", "用 Tab 键聚焦保存按钮时，检查焦点环与按钮边缘的间距和对比度。"],
  ["status", "任务状态辨识", "用图标和文字区分任务状态，避免只靠颜色判断进度。"],
] as const;

function demoImage(key: (typeof reviewDemos)[number][0], side: "before" | "after"): ChatImage {
  const name = `${key}-${side}.png`;
  const bytes = readFileSync(new URL(`../../assets/ui-review/${name}`, import.meta.url));
  return { name, mime: "image/png", base64: bytes.toString("base64") };
}

function reviewText(value: string, limit: number): string {
  if (typeof value !== "string" || value.length > limit) throw new Error(`请填写不超过 ${limit} 字的评审文本`);
  return value.trim();
}

function reviewTitle(value: string): string {
  const title = reviewText(value, 200);
  if (!title) throw new Error("请填写评审标题");
  return title;
}

function defaultFrameLabel(name: string): string {
  const trimmed = name.trim();
  const base = trimmed.replace(/\.(?:png|jpe?g|webp)$/i, "").trim();
  return (base || trimmed || "帧").slice(0, 120);
}

function reviewFrameLabel(label: string | undefined, fallbackName: string): string {
  if (label === undefined) return defaultFrameLabel(fallbackName);
  if (typeof label !== "string" || label.length > 120) throw new Error("帧标签不能超过 120 字");
  return label.trim() || defaultFrameLabel(fallbackName);
}

function reviewSourcePath(sourcePath: string | null | undefined): string | null {
  if (sourcePath == null) return null;
  if (typeof sourcePath !== "string" || sourcePath.includes("\0") || sourcePath.length > 500) {
    throw new Error("帧来源路径无效");
  }
  const normalized = sourcePath.replaceAll("\\", "/").trim();
  return normalized || null;
}

// Keep the executable definition private. Only its version belongs in live snapshots.
const runColumns = `id, workflow_id, workflow_name, workflow_kind, project_id, worktree_id,
  title, status, input_json, nodes_json, result_json, stop_reason, error, created_at, updated_at,
  json_extract(definition_json, '$.version') AS workflow_version`;

export interface HubConfig {
  serverUrl: string;
  token: string;
  hubName: string;
  self: TeamMemberRecord;
}

export class FlowSqliteStore {
  readonly db: DatabaseSync;
  readonly composition: ProjectComposition;
  readonly graphs: WorkflowGraphStore;
  private listeners = new Set<StoreListener>();
  private pendingEvents?: DomainEventRecord[];
  private agentState: () => Pick<AppStateSnapshot, "installedAgents" | "agentSettings" | "agentApprovals" | "agentQuotas"> =
    () => ({ installedAgents: [] });
  teamHub: TeamHubStatus = { paired: false, connected: false, members: [] };
  private liveTerminalsProvider: () => TerminalSessionRecord[] = () => [];
  private epicAutoRunsProvider: () => EpicAutoRunRecord[] = () => [];
  private mergeTrainsProvider: () => MergeTrainEntry[] = () => [];
  private dispatchesProvider: () => NonNullable<AppStateSnapshot["dispatches"]> = () => [];
  private networkProxyProvider: () => NetworkProxySummary | undefined = () => undefined;
  private liveTurn: (sessionId: string) => AgentSessionRecord["turn"] = () => undefined;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
    this.composition = new ProjectComposition(this);
    this.graphs = new WorkflowGraphStore(this.db);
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

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_catalog (
        provider TEXT NOT NULL,
        scope TEXT NOT NULL,
        executable TEXT NOT NULL,
        metadata TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(provider, scope)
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
        memory_rules_json TEXT NOT NULL DEFAULT '[]',
        git_delivery_policy_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS flow_config_files (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        relative_path TEXT NOT NULL,
        kind TEXT NOT NULL,
        entity_id TEXT,
        source TEXT NOT NULL,
        content_hash TEXT NOT NULL CHECK (length(content_hash) > 0),
        trusted_hash TEXT CHECK (trusted_hash = content_hash),
        write_back_allowed INTEGER NOT NULL DEFAULT 0 CHECK (write_back_allowed IN (0, 1)),
        PRIMARY KEY (project_id, relative_path)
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

      CREATE TABLE IF NOT EXISTS main_previews (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        main_worktree_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
        source_worktree_id TEXT NOT NULL,
        source_branch TEXT NOT NULL,
        original_branch TEXT,
        original_head TEXT NOT NULL,
        snapshot_commit TEXT NOT NULL,
        started_at TEXT NOT NULL,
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
        fast INTEGER,
        bot_id TEXT,
        surface TEXT NOT NULL DEFAULT 'chat',
        policy TEXT NOT NULL DEFAULT 'worktree_write',
        provider_session_id TEXT,
        transcript_path TEXT,
        active_terminal_id TEXT,
        cli_started_at TEXT,
        last_turn_completed_at TEXT,
        context_usage_json TEXT,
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

      -- Only the child owns this link. Deleting the source must leave the copy usable.
      CREATE TABLE IF NOT EXISTS session_forks (
        session_id TEXT PRIMARY KEY REFERENCES agent_sessions(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL UNIQUE,
        source_session_id TEXT NOT NULL,
        source_message_id TEXT NOT NULL,
        inherited_message_id TEXT NOT NULL,
        history_only INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS session_checkpoints (
        message_id TEXT PRIMARY KEY REFERENCES session_messages(id) ON DELETE CASCADE,
        before_json TEXT NOT NULL,
        after_json TEXT
      );

      CREATE TABLE IF NOT EXISTS session_rewinds (
        request_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL,
        revision TEXT NOT NULL,
        restore_files INTEGER NOT NULL,
        state TEXT NOT NULL,
        native_id TEXT,
        restored_count INTEGER
      );

      -- A missing verified ID means that the request may have reached Codex.
      -- Also guard by boundary when the renderer loses its request ID on restart.
      CREATE TABLE IF NOT EXISTS codex_fork_attempts (
        request_id TEXT PRIMARY KEY,
        source_session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        source_message_id TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE,
        started_at INTEGER NOT NULL,
        binding TEXT NOT NULL,
        verified_id TEXT COLLATE NOCASE UNIQUE,
        UNIQUE (source_session_id, source_message_id)
      );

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

      CREATE TABLE IF NOT EXISTS queue_receipts (
        session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        PRIMARY KEY (session_id, request_id)
      );

      CREATE TABLE IF NOT EXISTS transcript_claims (
        id TEXT PRIMARY KEY,
        session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
        worktree_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
        provider_id TEXT NOT NULL,
        native_hash TEXT,
        started_at INTEGER NOT NULL,
        bound_at INTEGER,
        ended_at INTEGER,
        owner_pid INTEGER,
        owner_started TEXT
      );
      CREATE INDEX IF NOT EXISTS transcript_claims_scope
        ON transcript_claims (worktree_id, provider_id, started_at);
      CREATE INDEX IF NOT EXISTS transcript_claims_native
        ON transcript_claims (provider_id, native_hash);
      CREATE INDEX IF NOT EXISTS transcript_claims_open
        ON transcript_claims (ended_at) WHERE ended_at IS NULL;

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
        definition_json TEXT,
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

      CREATE TABLE IF NOT EXISTS hub_config (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        server_url TEXT NOT NULL, token TEXT NOT NULL, hub_name TEXT NOT NULL, self_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hub_member_keys (
        server_url TEXT NOT NULL, member_name TEXT NOT NULL, member_key TEXT NOT NULL,
        PRIMARY KEY(server_url, member_name)
      );
      CREATE TABLE IF NOT EXISTS local_temp_counters (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        last_number INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_temp_tickets (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        id TEXT NOT NULL, record_json TEXT NOT NULL,
        PRIMARY KEY (project_id, id)
      );
      CREATE TABLE IF NOT EXISTS local_ticket_attachments (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        ticket_id TEXT NOT NULL, id TEXT NOT NULL, payload_json TEXT NOT NULL,
        PRIMARY KEY (project_id, ticket_id, id)
      );
      CREATE TABLE IF NOT EXISTS local_ticket_agents (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        ticket_id TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        PRIMARY KEY (project_id, ticket_id)
      );
      CREATE TABLE IF NOT EXISTS ticket_epics (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        record_json TEXT NOT NULL,
        PRIMARY KEY (project_id, id)
      );

      CREATE TABLE IF NOT EXISTS team_tickets (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        record_json TEXT NOT NULL,
        PRIMARY KEY (project_id, id)
      );

      CREATE TABLE IF NOT EXISTS ui_review_items (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        ticket_id TEXT,
        kind TEXT NOT NULL DEFAULT 'compare' CHECK (kind IN ('compare', 'gallery')),
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        decision TEXT NOT NULL DEFAULT 'pending',
        decision_note TEXT,
        decided_at TEXT,
        is_demo INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ui_review_ticket ON ui_review_items (project_id, ticket_id);
      CREATE TABLE IF NOT EXISTS ui_review_images (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES ui_review_items(id) ON DELETE CASCADE,
        side TEXT NOT NULL CHECK (side IN ('before', 'after', 'frame')),
        position INTEGER NOT NULL DEFAULT 0,
        label TEXT NOT NULL DEFAULT '',
        source_path TEXT,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        data BLOB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS epic_auto_runs (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        epic_id TEXT NOT NULL,
        record_json TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, epic_id)
      );
      CREATE TABLE IF NOT EXISTS ticket_verifications (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        ticket_id TEXT NOT NULL,
        record_json TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, ticket_id)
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

    initReviewNotes(this.db);
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('worktrees') WHERE name = 'stage'").get()) {
      this.db.exec("ALTER TABLE worktrees ADD COLUMN stage TEXT NOT NULL DEFAULT 'in-progress'");
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('workflow_runs') WHERE name = 'definition_json'").get()) {
      this.db.exec("ALTER TABLE workflow_runs ADD COLUMN definition_json TEXT");
    }
    // Apply the same defaults to new databases and to each missing column in older ones.
    const hasColumn = this.db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?");
    for (const [table, column, definition] of [
      ["workflow_definitions", "graph_json", "TEXT"],
      ["projects", "memory_rules_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["projects", "default_verify_command", "TEXT"],
      ["projects", "visual_verify_command", "TEXT"],
      ["projects", "worktree_setup_json", "TEXT"],
      ["projects", "config_sync", "TEXT NOT NULL DEFAULT 'private'"],
      ["projects", "git_delivery_policy_json", "TEXT"],
      ["role_bots", "project_ids_json", "TEXT NOT NULL DEFAULT '[]' CHECK (json_type(project_ids_json) = 'array')"],
      ["role_bots", "effort", "TEXT"],
      ["role_bots", "share_state", "TEXT NOT NULL DEFAULT 'private' CHECK (share_state IN ('private', 'shared'))"],
    ]) {
      if (!hasColumn.get(table, column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('session_forks') WHERE name = 'history_only'").get()) {
      this.db.exec("ALTER TABLE session_forks ADD COLUMN history_only INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('agent_sessions') WHERE name = 'fast'").get()) {
      this.db.exec("ALTER TABLE agent_sessions ADD COLUMN fast INTEGER");
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('queued_prompts') WHERE name = 'revision'").get()) {
      this.db.exec("ALTER TABLE queued_prompts ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('queued_prompts') WHERE name = 'unconfirmed'").get()) {
      this.db.exec("ALTER TABLE queued_prompts ADD COLUMN unconfirmed INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('queued_prompts') WHERE name = 'pause_reason'").get()) {
      this.db.exec("ALTER TABLE queued_prompts ADD COLUMN pause_reason TEXT");
    }
    for (const name of ["queued_id", "reply_id", "user_id", "input_hash"]) {
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('queue_receipts') WHERE name = ?").get(name))
        this.db.exec("ALTER TABLE queue_receipts ADD COLUMN " + name + " TEXT");
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_queue_receipt_prompt ON queue_receipts(queued_id);
      CREATE INDEX IF NOT EXISTS idx_queue_receipt_reply ON queue_receipts(reply_id);
      CREATE INDEX IF NOT EXISTS idx_queue_receipt_token ON queue_receipts(request_id);
    `);
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('session_messages') WHERE name = 'steered_to'").get()) {
      this.db.exec("ALTER TABLE session_messages ADD COLUMN steered_to TEXT");
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('session_messages') WHERE name = 'reply_parts_json'").get()) {
      this.db.exec("ALTER TABLE session_messages ADD COLUMN reply_parts_json TEXT");
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('session_messages') WHERE name = 'duration_ms'").get()) {
      this.db.exec("ALTER TABLE session_messages ADD COLUMN duration_ms INTEGER");
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('ui_review_items') WHERE name = 'kind'").get()) {
      this.db.exec("ALTER TABLE ui_review_items ADD COLUMN kind TEXT NOT NULL DEFAULT 'compare'");
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('ui_review_images') WHERE name = 'position'").get()) {
      this.runInTx(() => {
        this.db.exec(`
          CREATE TABLE ui_review_images_v2 (
            id TEXT PRIMARY KEY,
            item_id TEXT NOT NULL REFERENCES ui_review_items(id) ON DELETE CASCADE,
            side TEXT NOT NULL CHECK (side IN ('before', 'after', 'frame')),
            position INTEGER NOT NULL DEFAULT 0,
            label TEXT NOT NULL DEFAULT '',
            source_path TEXT,
            name TEXT NOT NULL,
            mime TEXT NOT NULL,
            data BLOB NOT NULL
          );
          INSERT INTO ui_review_images_v2 (id, item_id, side, position, label, source_path, name, mime, data)
          SELECT id, item_id, side,
            CASE WHEN side = 'after' THEN 1 ELSE 0 END,
            CASE WHEN side = 'before' THEN 'Before' WHEN side = 'after' THEN 'After' ELSE '' END,
            NULL, name, mime, data
          FROM ui_review_images;
          DROP TABLE ui_review_images;
          ALTER TABLE ui_review_images_v2 RENAME TO ui_review_images;
        `);
      });
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_ui_review_images_item ON ui_review_images (item_id, position)");

    // Safe additive migrations for existing Step 1/2 SQLite databases
    for (const alterSql of [
      "ALTER TABLE agent_sessions ADD COLUMN cli_started_at TEXT",
      "ALTER TABLE agent_sessions ADD COLUMN last_turn_completed_at TEXT",
      "ALTER TABLE agent_sessions ADD COLUMN context_usage_json TEXT",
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

    this.backfillTranscriptClaims();
  }

  private backfillTranscriptClaims(): void {
    const bound = this.db.prepare(`SELECT id, worktree_id, provider_id, provider_session_id
      FROM agent_sessions WHERE provider_session_id IS NOT NULL`).all() as Array<Record<string, unknown>>;
    for (const row of bound) {
      this.recordNativeClaim(
        String(row.id),
        String(row.worktree_id),
        String(row.provider_id),
        String(row.provider_session_id)
      );
    }
    const legacyChats = this.db.prepare(`SELECT s.id, s.worktree_id, s.provider_id, s.status, s.created_at, s.updated_at
      FROM agent_sessions s
      WHERE s.surface = 'chat' AND s.provider_session_id IS NULL
        AND (s.status = 'running' OR s.last_error IS NOT NULL
          OR EXISTS (SELECT 1 FROM session_messages m WHERE m.session_id = s.id))
        AND NOT EXISTS (SELECT 1 FROM transcript_claims c WHERE c.session_id = s.id)`).all() as Array<Record<string, unknown>>;
    if (!legacyChats.length) return;
    const insert = this.db.prepare(`INSERT OR IGNORE INTO transcript_claims
      (id, session_id, worktree_id, provider_id, native_hash, started_at, bound_at, ended_at)
      VALUES (?, ?, ?, ?, NULL, ?, NULL, ?)`);
    const now = Date.now();
    for (const row of legacyChats) {
      const started = Date.parse(String(row.created_at));
      if (!Number.isFinite(started) || started <= 0) continue;
      const updated = Date.parse(String(row.updated_at));
      const ended = row.status === "running"
        ? Math.max(started, now)
        : Math.max(started, Number.isFinite(updated) ? updated : started);
      insert.run(`legacy-chat/${String(row.id)}`, String(row.id), String(row.worktree_id),
        String(row.provider_id), started, ended);
    }
  }

  // Retain only a hash of a native conversation ID so deleting a Flow session
  // never lets an unrelated unbound CLI claim it, without keeping paths or text.
  recordNativeClaim(sessionId: string | null, worktreeId: string, providerId: string, nativeId: string): void {
    if (!nativeId) return;
    const hash = nativeClaimHash(providerId, nativeId);
    if (sessionId && this.db.prepare(
      "SELECT 1 FROM transcript_claims WHERE session_id = ? AND provider_id = ? AND native_hash = ? LIMIT 1"
    ).get(sessionId, providerId, hash)) {
      return;
    }
    if (!sessionId && !this.getWorktree(worktreeId)) return;
    const id = sessionId ? `native/${sessionId}/${hash.slice(0, 24)}` : `native/detached/${randomUUID()}`;
    this.db.prepare(`INSERT OR IGNORE INTO transcript_claims
      (id, session_id, worktree_id, provider_id, native_hash, started_at, bound_at, ended_at)
      VALUES (?, ?, ?, ?, ?, 0, 0, 0)`)
      .run(id, sessionId, worktreeId, providerId, hash);
  }

  setAgentStateProvider(provider: FlowSqliteStore["agentState"]): void {
    this.agentState = provider;
  }

  setLiveTerminalsProvider(provider: () => TerminalSessionRecord[]): void {
    this.liveTerminalsProvider = provider;
  }

  setEpicAutoRunsProvider(provider: () => EpicAutoRunRecord[]): void {
    this.epicAutoRunsProvider = provider;
  }

  setMergeTrainsProvider(provider: () => MergeTrainEntry[]): void {
    this.mergeTrainsProvider = provider;
  }

  setDispatchesProvider(provider: FlowSqliteStore["dispatchesProvider"]): void {
    this.dispatchesProvider = provider;
  }

  setNetworkProxyProvider(provider: FlowSqliteStore["networkProxyProvider"]): void {
    this.networkProxyProvider = provider;
  }

  getAppSetting<T>(key: string): T | undefined {
    const row = this.db
      .prepare("SELECT value FROM app_settings WHERE key = ?")
      .get(key) as { value?: unknown } | undefined;
    if (typeof row?.value !== "string") return undefined;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return undefined;
    }
  }

  getAppSettingRecord<T>(key: string): { value: T; updatedAt: string } | undefined {
    const row = this.db
      .prepare("SELECT value, updated_at FROM app_settings WHERE key = ?")
      .get(key) as { value?: unknown; updated_at?: unknown } | undefined;
    if (typeof row?.value !== "string") return undefined;
    try {
      return { value: JSON.parse(row.value) as T, updatedAt: String(row.updated_at ?? "") };
    } catch {
      return undefined;
    }
  }

  setAppSetting(key: string, value: unknown): string {
    const updatedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(value), updatedAt);
    return updatedAt;
  }

  deleteAppSetting(key: string): void {
    this.db.prepare("DELETE FROM app_settings WHERE key = ?").run(key);
  }

  setLiveTurnProvider(provider: FlowSqliteStore["liveTurn"]): void {
    this.liveTurn = provider;
  }

  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Synchronous projection updates may compose. Publish only the committed state,
  // never a resolved decision paired with a still-waiting run (or vice versa).
  runInTx<T>(fn: () => T): T {
    if (this.pendingEvents) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    const events: DomainEventRecord[] = [];
    this.pendingEvents = events;
    let result: T;
    try {
      result = fn();
      if (result instanceof Promise) throw new Error("SQLite transactions must be synchronous");
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    } finally {
      this.pendingEvents = undefined;
    }
    if (events.length) this.publish(...events);
    return result;
  }

  private publish(...events: DomainEventRecord[]): void {
    if (this.pendingEvents) {
      this.pendingEvents.push(...events);
      return;
    }
    if (!this.listeners.size) return;
    const snapshot = this.getSnapshot();
    for (const event of events) {
      for (const listener of this.listeners) listener(event, snapshot);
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

    this.publish(event);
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
            `INSERT INTO projects (
               id, name, repo_path, default_branch, is_git_repo, memory_rules_json,
               default_verify_command, visual_verify_command, worktree_setup_json, config_sync, git_delivery_policy_json,
               created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, COALESCE($rules, '[]'), ?, ?, ?, COALESCE($sync, 'private'), $policy, ?, ?)
             ON CONFLICT(repo_path) DO UPDATE SET
               name = excluded.name,
               is_git_repo = excluded.is_git_repo,
               default_branch = excluded.default_branch,
               memory_rules_json = COALESCE($rules, projects.memory_rules_json),
               default_verify_command = COALESCE(excluded.default_verify_command, projects.default_verify_command),
               visual_verify_command = COALESCE(excluded.visual_verify_command, projects.visual_verify_command),
               worktree_setup_json = COALESCE(excluded.worktree_setup_json, projects.worktree_setup_json),
               config_sync = COALESCE($sync, projects.config_sync),
               git_delivery_policy_json = CASE WHEN $hasPolicy = 1 THEN excluded.git_delivery_policy_json ELSE projects.git_delivery_policy_json END,
               updated_at = excluded.updated_at`
          )
          .run(
            {
              $rules: project.memoryRules === undefined ? null : JSON.stringify(project.memoryRules),
              $sync: project.configSync ?? null,
              $policy: project.gitDeliveryPolicy ? JSON.stringify(project.gitDeliveryPolicy) : null,
              $hasPolicy: project.gitDeliveryPolicy !== undefined ? 1 : 0,
            },
            project.id,
            project.name,
            project.repoPath,
            project.defaultBranch,
            project.isGitRepo ? 1 : 0,
            project.defaultVerifyCommand?.trim() ?? null,
            project.visualVerifyCommand?.trim() ?? null,
            project.worktreeSetup ? JSON.stringify(project.worktreeSetup) : null,
            project.createdAt,
            project.updatedAt
          );

        this.db
          .prepare(
            `INSERT INTO worktrees (
               id, project_id, name, branch, path, base_ref, base_commit,
               is_main_checkout, parent_worktree_id, status, comment, stage, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
            mainWorktree.stage ?? defaultWorkspaceStage,
            mainWorktree.createdAt,
            mainWorktree.updatedAt
          );
      }
    );
  }

  updateProject(projectId: string, patch: ProjectConfigPatch & { name?: string }): ProjectRecord {
    const current = this.getProject(projectId);
    if (!current) throw new Error("找不到该项目");
    const nextName = patch.name !== undefined ? (patch.name.trim() || current.name) : current.name;
    const nextRules = patch.memoryRules !== undefined
      ? [...new Set(patch.memoryRules.map(r => (typeof r === "string" ? r.trim() : "")).filter(Boolean))]
      : (current.memoryRules ?? []);
    const verify = patch.defaultVerifyCommand === undefined ? current.defaultVerifyCommand : patch.defaultVerifyCommand;
    const visualVerify = patch.visualVerifyCommand === undefined ? current.visualVerifyCommand : patch.visualVerifyCommand;
    const setup = patch.worktreeSetup === undefined ? current.worktreeSetup : patch.worktreeSetup;
    const nextPolicy = patch.gitDeliveryPolicy === undefined
      ? current.gitDeliveryPolicy
      : (patch.gitDeliveryPolicy ?? undefined);
    const now = new Date().toISOString();
    this.appendEvent(
      "project.updated",
      projectId,
      {
        name: nextName,
        memoryRuleCount: nextRules.length,
        ...(nextPolicy ? { gitUploadMode: nextPolicy.uploadMode } : {}),
      },
      () => {
        this.db
          .prepare(
            `UPDATE projects SET name = ?, memory_rules_json = ?, default_verify_command = ?,
             visual_verify_command = ?, worktree_setup_json = ?, config_sync = ?, git_delivery_policy_json = ?, updated_at = ? WHERE id = ?`
          )
          .run(
            nextName,
            JSON.stringify(nextRules),
            verify?.trim() || null,
            visualVerify?.trim() || null,
            setup ? JSON.stringify(setup) : null,
            patch.configSync ?? current.configSync ?? "private",
            nextPolicy ? JSON.stringify(nextPolicy) : null,
            now,
            projectId
          );
      }
    );
    return this.getProject(projectId)!;
  }

  removeProject(projectId: string): void {
    this.composition.assertRootFree(projectId);
    // After the cascade a reconnecting client cannot otherwise distinguish
    // these worktrees from ones temporarily absent from its snapshot.
    const worktreeIds = this.listWorktreesForProject(projectId).map(w => w.id);
    this.appendEvent("project.removed", projectId, { projectId, worktreeIds }, () => {
      // Keep bot bindings even when the last project is gone. An empty list means global.
      this.db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    });
  }

  // A rescan cannot grant permissions. Only an unchanged file keeps its local decisions.
  upsertFlowConfigFile(file: FlowConfigFile): void {
    this.db.prepare(`
      INSERT INTO flow_config_files (project_id, relative_path, kind, entity_id, source, content_hash)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id, relative_path) DO UPDATE SET
        kind = excluded.kind, entity_id = excluded.entity_id, source = excluded.source,
        content_hash = excluded.content_hash, trusted_hash = NULL, write_back_allowed = 0
      WHERE kind != excluded.kind OR entity_id IS NOT excluded.entity_id
         OR source != excluded.source OR content_hash != excluded.content_hash
    `).run(file.projectId, file.relativePath, file.kind, file.entityId ?? null, file.source, file.contentHash);
  }

  setFlowConfigFilePermissions(file: FlowConfigFile, patch: { trusted?: boolean; writeBackAllowed?: boolean }): void {
    const result = this.db.prepare(`
      UPDATE flow_config_files SET
        trusted_hash = CASE ? WHEN 1 THEN content_hash WHEN 0 THEN NULL ELSE trusted_hash END,
        write_back_allowed = COALESCE(?, write_back_allowed)
      WHERE project_id = ? AND relative_path = ? AND kind = ? AND entity_id IS ? AND source = ? AND content_hash = ?
    `).run(
      patch.trusted === undefined ? null : Number(patch.trusted === true),
      patch.writeBackAllowed === undefined ? null : Number(patch.writeBackAllowed === true),
      file.projectId, file.relativePath, file.kind, file.entityId ?? null, file.source, file.contentHash
    );
    if (!result.changes) throw new Error("项目配置文件已变更或不存在，请重新确认");
  }

  getFlowConfigFile(projectId: string, relativePath: string): FlowConfigFileRecord | undefined {
    const row = this.db.prepare("SELECT * FROM flow_config_files WHERE project_id = ? AND relative_path = ?")
      .get(projectId, relativePath) as Record<string, unknown> | undefined;
    return row ? this.mapFlowConfigFile(row) : undefined;
  }

  listFlowConfigFiles(projectId: string): FlowConfigFileRecord[] {
    return (this.db.prepare("SELECT * FROM flow_config_files WHERE project_id = ? ORDER BY relative_path")
      .all(projectId) as Array<Record<string, unknown>>).map(row => this.mapFlowConfigFile(row));
  }

  deleteFlowConfigFile(projectId: string, relativePath: string): void {
    this.db.prepare("DELETE FROM flow_config_files WHERE project_id = ? AND relative_path = ?")
      .run(projectId, relativePath);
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
        stage: worktree.stage ?? defaultWorkspaceStage,
      },
      () => {
        this.db
          .prepare(
            `INSERT INTO worktrees (
               id, project_id, name, branch, path, base_ref, base_commit,
               is_main_checkout, parent_worktree_id, status, comment, stage, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
            worktree.stage ?? defaultWorkspaceStage,
            worktree.createdAt,
            worktree.updatedAt
          );
      }
    );
  }

  updateWorktree({ worktreeId, name, comment, stage, expectedStage }: Command<"worktree.update">): WorktreeRecord {
    const current = this.getWorktree(worktreeId);
    if (!current) throw new Error("找不到这个工作区");
    if (stage !== undefined && !isWorkspaceStage(stage)) throw new Error("无效的工作区进度");
    if (expectedStage !== undefined && expectedStage !== current.stage) {
      throw new Error("工作区进度已变化，请核对最新进度后再操作。");
    }
    const next = {
      name: name?.trim() || current.name,
      comment: comment === undefined ? current.comment : comment.trim() || undefined,
      stage: stage ?? current.stage ?? defaultWorkspaceStage,
    };
    if (next.name === current.name && next.comment === current.comment && next.stage === current.stage) return current;
    this.appendEvent("worktree.updated", worktreeId, next, () => {
      this.db.prepare("UPDATE worktrees SET name = ?, comment = ?, stage = ?, updated_at = ? WHERE id = ?")
        .run(next.name, next.comment ?? null, next.stage, new Date().toISOString(), worktreeId);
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
    this.composition.assertTreeFree(worktreeId);
    this.appendEvent("worktree.removed", worktreeId, { worktreeId }, () => {
      this.db.prepare("DELETE FROM worktrees WHERE id = ?").run(worktreeId);
      this.cancelOrphanedGates();
    });
  }

  getMainPreview(projectId: string): MainPreviewRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM main_previews WHERE project_id = ?")
      .get(projectId) as Record<string, unknown> | undefined;
    return row ? this.mapMainPreview(row) : undefined;
  }

  listMainPreviews(): MainPreviewRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM main_previews ORDER BY started_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMainPreview(r));
  }

  upsertMainPreview(
    record: MainPreviewRecord,
    eventType: "worktree.preview.started" | "worktree.preview.refreshed"
  ): MainPreviewRecord {
    this.appendEvent(
      eventType,
      record.projectId,
      {
        projectId: record.projectId,
        mainWorktreeId: record.mainWorktreeId,
        sourceWorktreeId: record.sourceWorktreeId,
        sourceBranch: record.sourceBranch,
        originalBranch: record.originalBranch ?? null,
        originalHead: record.originalHead,
        snapshotCommit: record.snapshotCommit,
      },
      () => {
        this.db
          .prepare(
            `INSERT INTO main_previews (
               project_id, main_worktree_id, source_worktree_id, source_branch,
               original_branch, original_head, snapshot_commit, started_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(project_id) DO UPDATE SET
               main_worktree_id = excluded.main_worktree_id,
               source_worktree_id = excluded.source_worktree_id,
               source_branch = excluded.source_branch,
               original_branch = excluded.original_branch,
               original_head = excluded.original_head,
               snapshot_commit = excluded.snapshot_commit,
               started_at = excluded.started_at,
               updated_at = excluded.updated_at`
          )
          .run(
            record.projectId,
            record.mainWorktreeId,
            record.sourceWorktreeId,
            record.sourceBranch,
            record.originalBranch ?? null,
            record.originalHead,
            record.snapshotCommit,
            record.startedAt,
            record.updatedAt
          );
      }
    );
    return this.getMainPreview(record.projectId)!;
  }

  deleteMainPreview(projectId: string, payload: Record<string, unknown> = {}): void {
    this.appendEvent("worktree.preview.stopped", projectId, { projectId, ...payload }, () => {
      this.db.prepare("DELETE FROM main_previews WHERE project_id = ?").run(projectId);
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
               id, project_id, worktree_id, title, provider_id, model, effort, fast, bot_id, surface, policy,
               provider_session_id, transcript_path, active_terminal_id, cli_started_at,
               status, last_error, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            session.id,
            session.projectId,
            session.worktreeId,
            session.title,
            session.providerId,
            session.model ?? null,
            session.effort ?? null,
            session.fast === true ? 1 : session.fast === false ? 0 : null,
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
        if (session.providerSessionId) {
          this.recordNativeClaim(session.id, session.worktreeId, session.providerId, session.providerSessionId);
        }
      }
    );
  }

  updateAgentSession(
    sessionId: string,
    patch: Partial<Omit<AgentSessionRecord, "id" | "projectId" | "worktreeId" | "createdAt">>,
    eventType?: string,
    dispatchId?: string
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
    if ("fast" in patch && patch.fast === undefined) {
      delete next.fast;
    }
    if (next.surface !== "chat" || next.model !== existing.model || next.providerId !== existing.providerId ||
        next.providerSessionId !== existing.providerSessionId) next.contextUsage = undefined;
    if ("contextUsage" in patch) {
      // Persist and publish only the three fields needed by the composer.
      const usage = next.contextUsage;
      next.contextUsage = contextUsage(usage?.usedTokens, usage?.windowTokens, usage?.estimated);
      patch = { ...patch, contextUsage: next.contextUsage };
    }
    const mutate = () => {
      this.db
        .prepare(
          `UPDATE agent_sessions SET
             title = ?, provider_id = ?, model = ?, effort = ?, fast = ?, surface = ?, policy = ?,
             provider_session_id = ?, transcript_path = ?, active_terminal_id = ?,
             cli_started_at = ?, last_turn_completed_at = ?, context_usage_json = ?, status = ?, last_error = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          next.title,
          next.providerId,
          next.model ?? null,
          next.effort ?? null,
          next.fast === true ? 1 : next.fast === false ? 0 : null,
          next.surface,
          next.policy,
          next.providerSessionId ?? null,
          next.transcriptPath ?? null,
          next.activeTerminalId ?? null,
          next.cliStartedAt ?? null,
          next.lastTurnCompletedAt ?? null,
          next.contextUsage ? JSON.stringify(next.contextUsage) : null,
          next.status,
          next.lastError ?? null,
          next.updatedAt,
          sessionId
        );
      if (next.providerSessionId) {
        this.recordNativeClaim(sessionId, next.worktreeId, next.providerId, next.providerSessionId);
      }
    };

    if (eventType) {
      // Link the assigned turn only. Later manual follow-ups are ordinary chat events.
      this.appendEvent(eventType, sessionId, dispatchId ? { ...patch, dispatchId } : { ...patch }, mutate);
    } else {
      this.runInTx(mutate);
      const syntheticEvent: DomainEventRecord = {
        seq: 0,
        id: randomUUID(),
        type: "session.updated",
        entityId: sessionId,
        payload: { ...patch },
        createdAt: next.updatedAt,
      };
      this.publish(syntheticEvent);
    }
    return next;
  }

  getAgentSession(sessionId: string): AgentSessionRecord | undefined {
    const row = this.db
      .prepare(`SELECT s.*, f.source_session_id, f.source_message_id, f.inherited_message_id, f.history_only
        FROM agent_sessions s LEFT JOIN session_forks f ON f.session_id = s.id WHERE s.id = ?`)
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : undefined;
  }

  listAgentSessionsForWorktree(worktreeId: string): AgentSessionRecord[] {
    const rows = this.db
      .prepare(`SELECT s.*, f.source_session_id, f.source_message_id, f.inherited_message_id, f.history_only
        FROM agent_sessions s LEFT JOIN session_forks f ON f.session_id = s.id
        WHERE s.worktree_id = ? ORDER BY s.updated_at DESC`)
      .all(worktreeId) as Array<Record<string, unknown>>;
    return rows.map(row => this.mapSession(row));
  }

  deleteAgentSession(sessionId: string): void {
    this.appendEvent("session.deleted", sessionId, { sessionId }, () => {
      const row = this.db.prepare(`SELECT worktree_id, provider_id, provider_session_id, surface, status, created_at, updated_at, last_error,
        EXISTS (SELECT 1 FROM session_messages m WHERE m.session_id = agent_sessions.id) AS has_messages,
        EXISTS (SELECT 1 FROM transcript_claims c WHERE c.session_id = agent_sessions.id) AS has_claim
        FROM agent_sessions WHERE id = ?`).get(sessionId) as Record<string, unknown> | undefined;
      if (row) {
        const worktreeId = String(row.worktree_id);
        const providerId = String(row.provider_id);
        if (row.provider_session_id) {
          this.recordNativeClaim(sessionId, worktreeId, providerId, String(row.provider_session_id));
        } else if (!row.has_claim && row.surface === "chat" &&
          (row.status === "running" || row.last_error || row.has_messages)) {
          const started = Date.parse(String(row.created_at));
          const updated = Date.parse(String(row.updated_at));
          if (Number.isFinite(started) && started > 0) {
            const ended = row.status === "running"
              ? Math.max(started, Date.now())
              : Math.max(started, Number.isFinite(updated) ? updated : started);
            this.db.prepare(`INSERT OR IGNORE INTO transcript_claims
              (id, session_id, worktree_id, provider_id, native_hash, started_at, bound_at, ended_at)
              VALUES (?, ?, ?, ?, NULL, ?, NULL, ?)`)
              .run(`deleted-chat/${sessionId}`, sessionId, worktreeId, providerId, started, ended);
          }
        }
      }
      this.db.prepare("DELETE FROM agent_sessions WHERE id = ?").run(sessionId);
    });
  }

  insertSessionMessage(message: import("@flow/shared").SessionMessageRecord, images?: ChatImage[], queuedId?: string, replyId?: string): void {
    this.runInTx(() => {
      if (queuedId) {
        const removed = this.db.prepare("DELETE FROM queued_prompts WHERE session_id = ? AND id = ? AND paused = 0 AND unconfirmed = 0")
          .run(message.sessionId, queuedId);
        if (removed.changes !== 1) throw new Error("待发消息已变更，请重新确认。");
        this.db.prepare("UPDATE queue_receipts SET user_id = ?, reply_id = ? WHERE session_id = ? AND queued_id = ?")
          .run(message.id, replyId ?? message.steeredTo ?? null, message.sessionId, queuedId);
      }
      this.db
        .prepare(
          `INSERT INTO session_messages (
             id, session_id, role, source, external_id, content, thinking,
             tool_events_json, status, created_at, steered_to, duration_ms, reply_parts_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
          message.createdAt,
          message.steeredTo ?? null,
          message.durationMs ?? null,
          JSON.stringify(message.replyParts) ?? null
        );
      if (images?.length) this.insertMessageImages(message.id, images);
    });
  }

  insertMessageImages(messageId: string, images: ChatImage[]) {
    const insert = this.db.prepare("INSERT INTO session_images (message_id, position, name, mime, data) VALUES (?, ?, ?, ?, ?)");
    images.forEach((image, position) => insert.run(messageId, position, image.name, image.mime, Buffer.from(image.base64, "base64")));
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
        "content" | "thinking" | "toolEvents" | "replyParts" | "status" | "externalId" | "durationMs"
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
           SET content = ?, thinking = ?, tool_events_json = ?, status = ?, external_id = ?, duration_ms = ?, reply_parts_json = ?
           WHERE id = ?`
        )
        .run(
          next.content,
          next.thinking ?? null,
          JSON.stringify(next.toolEvents),
          next.status,
          next.externalId ?? null,
          next.durationMs ?? null,
          JSON.stringify(next.replyParts) ?? null,
          messageId
        );
    });
  }

  searchMessages(query: string) {
    return this.searchMessagePage({ type: "messages.search", query }).matches;
  }

  searchMessagePage({ query, projectId, worktreeId, cursor }:
    Extract<import("@flow/shared").FlowCommand, { type: "messages.search" }>
  ): import("@flow/shared").FlowCommandResultMap["messages.search"] {
    const needle = typeof query === "string" && query.trim();
    if (!needle || needle.length > 256) return { matches: [] };
    for (const id of [projectId, worktreeId]) {
      if (id !== undefined && (typeof id !== "string" || !id)) throw new Error("无效的历史消息范围");
    }
    if (cursor !== undefined && (!cursor || typeof cursor.createdAt !== "string" ||
      typeof cursor.messageId !== "string" || !["session", "room"].includes(cursor.kind))) {
      throw new Error("无效的历史消息游标");
    }
    // IDs are unique within each source. Include kind to resolve cross-table ties.
    const rows = this.db.prepare(`
      WITH messages(kind, conversation_id, id, content, created_at) AS (
        SELECT 'session', s.id, m.id, m.content, m.created_at
          FROM session_messages m JOIN agent_sessions s ON s.id = m.session_id
          WHERE ($project IS NULL OR s.project_id = $project) AND ($tree IS NULL OR s.worktree_id = $tree)
        UNION ALL
        SELECT 'room', r.id, m.id, m.content, m.created_at
          FROM team_room_messages m JOIN team_rooms r ON r.id = m.room_id
          WHERE ($project IS NULL OR r.project_id = $project) AND ($tree IS NULL OR r.worktree_id = $tree)
      ), hits AS (
        SELECT *, instr(lower(content), lower($needle)) AS pos FROM messages
          WHERE $time IS NULL OR created_at < $time OR (created_at = $time AND (id, kind) > ($id, $kind))
      )
      SELECT kind, conversation_id, id, created_at, substr(content, max(pos - 24, 1), 120) AS preview
        FROM hits WHERE pos > 0 ORDER BY created_at DESC, id, kind LIMIT 41
    `).all({ $needle: needle, $project: projectId ?? null, $tree: worktreeId ?? null,
      $time: cursor?.createdAt ?? null, $id: cursor?.messageId ?? null, $kind: cursor?.kind ?? null });
    const matches = rows.slice(0, 40).map((row): import("@flow/shared").MessageMatch => ({
      kind: row.kind === "room" ? "room" : "session",
      conversationId: String(row.conversation_id), messageId: String(row.id),
      preview: String(row.preview).replace(/\s+/g, " ").trim(),
    }));
    const last = matches[39];
    return { matches, nextCursor: rows.length > 40 ? {
      createdAt: String(rows[39].created_at), messageId: last.messageId, kind: last.kind,
    } : undefined };
  }

  listSessionMessages(sessionId: string): import("@flow/shared").SessionMessageRecord[] {
    const rows = this.db
      .prepare(`SELECT m.*, (SELECT count(*) FROM session_images i WHERE i.message_id = m.id) AS image_count
        FROM session_messages m LEFT JOIN session_messages reply ON reply.id = m.steered_to AND reply.session_id = m.session_id
        WHERE m.session_id = ? ORDER BY coalesce(reply.created_at, m.created_at), coalesce(reply.rowid, m.rowid),
          m.steered_to IS NULL, m.rowid`)
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSessionMessage(r));
  }

  getMessageText(sessionId: string, messageId: string) {
    return this.db.prepare(`SELECT role, status, content, created_at AS createdAt FROM session_messages
      WHERE session_id = ? AND id = ?`).get(sessionId, messageId) as
      Pick<import("@flow/shared").SessionMessageRecord, "role" | "status" | "content" | "createdAt"> | undefined;
  }

  getReply(messageId: string) {
    const row = this.db.prepare(`SELECT m.*, (SELECT count(*) FROM session_images i WHERE i.message_id = m.id) AS image_count
      FROM session_messages m WHERE id = ? AND role = 'assistant'`).get(messageId);
    if (!row) throw new Error("找不到对应的回复，请核对请求 ID。");
    return this.mapSessionMessage(row);
  }

  isLatestReply(sessionId: string, messageId: string): boolean {
    // Steered inputs are displayed before their reply, even if inserted later.
    const row = this.db.prepare(`SELECT id, role, status FROM session_messages
      WHERE session_id = ? AND steered_to IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(sessionId);
    return row?.id === messageId && row.role === "assistant" && row.status === "completed";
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
               nodes_json, ts_source, source_plan_id, validation_error, created_at, updated_at, graph_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               description = excluded.description,
               kind = excluded.kind,
               version = excluded.version,
               file_path = excluded.file_path,
               nodes_json = excluded.nodes_json,
               graph_json = excluded.graph_json,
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
            def.updatedAt,
            def.graph ? JSON.stringify(def.graph) : null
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
      if (this.db.prepare(`SELECT 1 FROM workflow_runs WHERE workflow_id = ?
        AND status IN ('running', 'waiting_gate', 'paused') LIMIT 1`).get(workflowId)) {
        throw new Error("工作流仍有未结束的运行，请先完成或取消后再删除。");
      }
      this.db.prepare("DELETE FROM workflow_definitions WHERE id = ?").run(workflowId);
    });
  }

  insertWorkflowRun(run: WorkflowRunRecord, definition: WorkflowDefinitionRecord): void {
    this.appendEvent(
      "workflow.run.started",
      run.id,
      { workflowId: run.workflowId, workflowName: run.workflowName, kind: run.workflowKind, version: definition.version },
      () => {
        this.db
          .prepare(
            `INSERT INTO workflow_runs (
               id, workflow_id, definition_json, workflow_name, workflow_kind, project_id, worktree_id,
               title, status, input_json, nodes_json, result_json, stop_reason, error,
               created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            run.id,
            run.workflowId,
            JSON.stringify(definition),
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
      Omit<WorkflowRunRecord, "id" | "workflowId" | "workflowVersion" | "workflowName" | "workflowKind" | "projectId" | "worktreeId" | "createdAt">
    >,
    eventType?: string
  ): WorkflowRunRecord {
    const existing = this.getWorkflowRun(runId);
    if (!existing) {
      throw new Error(`Workflow run not found: ${runId}`);
    }
    if (existing.status === "canceled") return existing;
    const next: WorkflowRunRecord = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    const mutate = () => {
      if (patch.status && ["canceled", "completed", "stopped", "failed"].includes(patch.status)) {
        this.cancelPendingGates("workflow", runId);
        if (existing.workflowKind === "graph_v2") {
          this.graphs.interrupt(runId, patch.status === "canceled" ? "canceled" : "interrupted", next.error || "运行已结束");
        }
      }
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
      const synthetic: DomainEventRecord = {
        seq: 0,
        id: randomUUID(),
        type: "workflow.run.progress",
        entityId: runId,
        payload: { status: next.status },
        createdAt: next.updatedAt,
      };
      this.publish(synthetic);
    }
    return next;
  }

  getWorkflowRun(runId: string): WorkflowRunRecord | undefined {
    const row = this.db
      .prepare(`SELECT ${runColumns} FROM workflow_runs WHERE id = ?`)
      .get(runId) as Record<string, unknown> | undefined;
    return row ? this.mapWorkflowRun(row) : undefined;
  }

  getRunDefinition(runId: string): WorkflowDefinitionRecord | undefined {
    const row = this.db.prepare("SELECT definition_json FROM workflow_runs WHERE id = ?").get(runId);
    return row?.definition_json ? JSON.parse(String(row.definition_json)) : undefined;
  }

  cancelWorkflowRun(run: WorkflowRunRecord, event = "workflow.run.canceled"): WorkflowRunRecord {
    const nodes = run.nodes.map(node =>
      ["running", "waiting_gate", "ready", "pending"].includes(node.status)
        ? { ...node, status: "skipped" as const, outputPreview: "已取消" }
        : node
    );
    return this.updateWorkflowRun(
      run.id,
      { status: "canceled", stopReason: "Canceled by user", nodes, error: undefined, result: undefined },
      event
    );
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
    const out: Record<string, { status: string; output: unknown }> = Object.create(null);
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
      if (bot.projectIds !== undefined && (!Array.isArray(bot.projectIds) ||
          bot.projectIds.some(id => typeof id !== "string" || !id.trim()))) {
        throw new Error("Bot 项目范围无效");
      }
      const ids = bot.projectIds?.map(id => id.trim());
      const previous = ids === undefined || bot.shareState === undefined ? this.getRoleBot(bot.id) : undefined;
      if ((bot.shareState ?? previous?.shareState) === "shared" && !(ids ?? previous?.projectIds)?.length)
        throw new Error("全局 Bot 不能开启项目共享，请先选择项目");
      this.db
        .prepare(
          `INSERT INTO role_bots (
             id, name, role, provider_id, model, effort, policy, system_prompt,
             memory_rules_json, project_ids_json, share_state, is_builtin, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE($ids, '[]'), COALESCE($share, 'private'), ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             role = excluded.role,
             provider_id = excluded.provider_id,
             model = excluded.model,
             effort = excluded.effort,
             policy = excluded.policy,
             system_prompt = excluded.system_prompt,
             memory_rules_json = excluded.memory_rules_json,
             project_ids_json = COALESCE($ids, role_bots.project_ids_json),
             share_state = COALESCE($share, role_bots.share_state),
             updated_at = excluded.updated_at`
        )
        .run(
          { $ids: ids ? JSON.stringify([...new Set(ids)]) : null, $share: bot.shareState ?? null },
          bot.id,
          bot.name,
          bot.role,
          bot.providerId,
          bot.model ?? null,
          bot.effort ?? null,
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

  // Unscoped reads serve bot management and snapshots, including orphaned bindings.
  getRoleBot(botId: string, projectId?: string): RoleBotRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM role_bots WHERE id = ?")
      .get(botId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const bot = this.mapRoleBot(row);
    return projectId === undefined || isBotVisibleInProject(bot, projectId) ? bot : undefined;
  }

  listRoleBots(projectId?: string): RoleBotRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM role_bots ORDER BY is_builtin DESC, created_at ASC")
      .all() as Array<Record<string, unknown>>;
    const bots = rows.map((r) => this.mapRoleBot(r));
    return projectId === undefined ? bots : botsForProject(bots, projectId);
  }

  // A workspace can still be busy after its run has fallen out of the UI history.
  hasRunningTasks(worktreeId: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM agent_sessions WHERE worktree_id = ? AND status = 'running'
      UNION ALL SELECT 1 FROM team_rooms WHERE worktree_id = ? AND status = 'running'
      UNION ALL SELECT 1 FROM team_pipelines WHERE worktree_id = ? AND status = 'running'
      UNION ALL SELECT 1 FROM workflow_runs r WHERE r.status = 'running' AND (
        r.worktree_id = ? OR EXISTS (SELECT 1 FROM json_each(r.nodes_json)
          WHERE json_extract(value, '$.worktreeId') = ? AND json_extract(value, '$.status') = 'running')
      ) LIMIT 1
    `).get(worktreeId, worktreeId, worktreeId, worktreeId, worktreeId));
  }

  // Interrupted work must never auto-replay a write. A valid pending decision
  // can still be answered, and a paused run requires an explicit resume.
  recoverInterruptedWork(applyTeamDecision: (gate: DecisionGateRecord) => void): void {
    this.runInTx(() => {
      this.db.exec(`
        UPDATE session_messages SET status = 'aborted' WHERE status = 'streaming';
        -- A durable pause belongs to the user or a previous failure. Only a
        -- running queue or a temporary edit loses its owner on restart.
        UPDATE queued_prompts SET paused = 1, pause_reason = 'restart'
          WHERE paused = 0 OR pause_reason = 'edit';
        UPDATE agent_sessions SET status = 'idle', context_usage_json = NULL WHERE status = 'running';
        UPDATE team_rooms SET status = 'idle', current_round = max(0, current_round - 1) WHERE status = 'running';
      `);
      const interruptedRuns = this.db
        .prepare("SELECT project_id, epic_id, record_json FROM epic_auto_runs WHERE status = 'running'")
        .all() as Array<{ project_id: string; epic_id: string; record_json: string }>;
      const interruptedAt = new Date().toISOString();
      for (const row of interruptedRuns) {
        try {
          const parsed = JSON.parse(row.record_json) as EpicAutoRunRecord;
          const next: EpicAutoRunRecord = {
            ...parsed,
            status: "paused",
            lastError: "服务重启，连跑已中断，请点击继续连跑",
            updatedAt: interruptedAt,
          };
          this.db
            .prepare(
              `UPDATE epic_auto_runs SET record_json = ?, status = ?, updated_at = ?
               WHERE project_id = ? AND epic_id = ?`
            )
            .run(JSON.stringify(next), next.status, next.updatedAt, row.project_id, row.epic_id);
        } catch {
          this.db
            .prepare("DELETE FROM epic_auto_runs WHERE project_id = ? AND epic_id = ?")
            .run(row.project_id, row.epic_id);
        }
      }
      const interruptedVerifications = this.db
        .prepare("SELECT project_id, ticket_id, record_json FROM ticket_verifications WHERE status = 'running'")
        .all() as Array<{ project_id: string; ticket_id: string; record_json: string }>;
      for (const row of interruptedVerifications) {
        try {
          const parsed = JSON.parse(row.record_json) as TicketVerificationRecord;
          const startMs = Date.parse(parsed.startedAt);
          const endMs = Date.parse(interruptedAt);
          const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs)
            ? Math.max(0, endMs - startMs)
            : parsed.durationMs ?? 0;
          const next: TicketVerificationRecord = {
            ...parsed,
            status: "cancelled",
            durationMs,
            finishedAt: interruptedAt,
            summary: "服务重启，验收命令已中断",
          };
          this.db
            .prepare(
              `UPDATE ticket_verifications SET record_json = ?, status = ?, updated_at = ?
               WHERE project_id = ? AND ticket_id = ?`
            )
            .run(JSON.stringify(next), next.status, interruptedAt, row.project_id, row.ticket_id);
        } catch {
          this.db
            .prepare("DELETE FROM ticket_verifications WHERE project_id = ? AND ticket_id = ?")
            .run(row.project_id, row.ticket_id);
        }
      }
      for (const row of this.db.prepare("SELECT id FROM team_pipelines WHERE status = 'running'").all()) {
        this.updateTeamPipeline(String(row.id), {
          status: "failed", error: "服务中断，评审已停止。请检查工作树中的改动后重新发起评审。",
        }, "team.pipeline.interrupted");
      }
      // Older versions recorded the decision but did not advance the pipeline.
      const unapplied = this.db.prepare(`
        SELECT g.*, (SELECT count(DISTINCT json_extract(e.payload_json, '$.optionId'))
          FROM domain_events e WHERE e.entity_id = g.id AND e.type = 'gate.resolved') AS choices
        FROM decision_gates g
        JOIN team_pipelines p ON p.id = g.source_id AND p.gate_id = g.id AND p.project_id = g.project_id
        WHERE g.source_type = 'teamwork' AND g.status = 'resolved' AND p.status = 'escalated_gate'
      `).all();
      for (const row of unapplied) {
        const gate = this.mapGate(row);
        if (Number(row.choices) <= 1 && gate.resolution && gate.options.some(o => o.id === gate.resolution?.optionId)) {
          applyTeamDecision(gate);
        } else {
          this.updateTeamPipeline(gate.sourceId, {
            status: "failed", error: "旧版评审决定无效或有冲突，请检查工作树后重新评审。",
          }, "team.pipeline.interrupted");
        }
      }
      // Old TypeScript callbacks could overwrite a cancellation with "paused"
      // or "completed". The cancellation event, unlike a free-form stop
      // reason, is conclusive and must prevent a later resume.
      const overwritten = this.db.prepare(`SELECT ${runColumns} FROM workflow_runs
        WHERE status <> 'canceled' AND workflow_kind = 'ts_code'
          AND (definition_json IS NULL OR stop_reason = 'Canceled by user')
          AND id IN (SELECT entity_id FROM domain_events WHERE type = 'workflow.run.canceled')`).all();
      for (const row of overwritten) {
        this.cancelWorkflowRun(this.mapWorkflowRun(row), "workflow.run.cancellation_restored");
      }
      this.reconcileLegacyApprovals();
      const runs = this.db.prepare(`SELECT ${runColumns} FROM workflow_runs
        WHERE status IN ('running', 'waiting_gate', 'paused')`).all();
      for (const row of runs) this.recoverWorkflowRun(this.mapWorkflowRun(row));
      this.cancelOrphanedGates();
    });
  }

  // Older clients could submit a second decision after completion. Repair
  // the projection only when the original event agrees with what executed.
  // Preserve both submissions in the event log.
  private reconcileLegacyApprovals(): void {
    const duplicates = this.db.prepare(`
      SELECT g.*, first.payload_json AS first_choice FROM decision_gates g
      JOIN workflow_runs r ON r.id = g.source_id AND r.project_id = g.project_id
      JOIN (
        SELECT entity_id, min(seq) AS first_seq FROM domain_events
        WHERE type = 'gate.resolved' GROUP BY entity_id HAVING count(*) > 1
      ) d ON d.entity_id = g.id
      JOIN domain_events first ON first.seq = d.first_seq
      WHERE g.status = 'resolved' AND g.source_type = 'workflow' AND r.definition_json IS NULL
    `).all();
    for (const row of duplicates) {
      const gate = this.mapGate(row);
      const node = this.getWorkflowRun(gate.sourceId)?.nodes.find(n => n.gateId === gate.id);
      if (node?.status !== "completed") continue;
      const entry = this.getJournalEntry(gate.sourceId, node.nodeId);
      const executed = entry?.output as DecisionGateRecord["resolution"];
      const first = JSON.parse(String(row.first_choice)) as DecisionGateRecord["resolution"];
      if (entry?.status !== "completed" || !executed?.resolvedAt || !first ||
          executed.optionId !== first.optionId || executed.note !== first.note ||
          !gate.options.some(o => o.id === executed.optionId) ||
          JSON.stringify(executed) === row.resolution_json) continue;
      this.appendEvent("gate.resolution_restored", gate.id, { optionId: executed.optionId }, () => {
        this.db.prepare("UPDATE decision_gates SET resolution_json = ? WHERE id = ?")
          .run(JSON.stringify(executed), gate.id);
      });
    }
  }

  private recoverWorkflowRun(run: WorkflowRunRecord): void {
    if (run.workflowVersion == null) {
      // Old databases have no per-run snapshot. Only backfill a definition that
      // can be established to predate this run, never a newer edited definition.
      const def = this.getWorkflowDef(run.workflowId);
      if (!def || def.projectId !== run.projectId || def.kind !== run.workflowKind ||
          def.updatedAt > run.createdAt || (def.version !== 1 && def.updatedAt === run.createdAt)) {
        this.updateWorkflowRun(run.id, {
          status: "failed", error: "无法确认旧版运行使用的工作流版本。请核对定义并重新运行。",
        }, "workflow.run.unverified");
        return;
      }
      // Older servers accepted arbitrary option IDs. Never resume past such
      // an approval, even if the workflow definition itself is unchanged.
      for (const node of run.nodes) {
        if (node.kind !== "decision_gate" || node.status !== "completed") continue;
        const row = node.gateId && this.db.prepare(`SELECT * FROM decision_gates
          WHERE id = ? AND source_type = 'workflow' AND source_id = ? AND status = 'resolved'`)
          .get(node.gateId, run.id);
        const gate = row ? this.mapGate(row) : undefined;
        const answer = this.getJournalEntry(run.id, node.nodeId)?.output as DecisionGateRecord["resolution"];
        if (!gate || !answer || answer.optionId !== gate.resolution?.optionId ||
            !gate.options.some(option => option.id === answer.optionId)) {
          this.updateWorkflowRun(run.id, {
            status: "failed", error: "旧版审批记录无效或有冲突。请核对改动后重新运行。",
          }, "workflow.run.unverified");
          return;
        }
      }
      this.db.prepare("UPDATE workflow_runs SET definition_json = ? WHERE id = ?")
        .run(JSON.stringify(def), run.id);
    }
    const interrupted = "上次执行中断。请先检查工作区，继续后将重试未完成的步骤。";
    let pause = run.status === "running";
    const nodes = run.nodes.map(node => {
      if (node.status !== "running" && node.status !== "waiting_gate") return node;
      if (node.status === "waiting_gate" && node.gateId && this.db.prepare(`
        SELECT 1 FROM decision_gates WHERE id = ? AND source_id = ? AND source_type = 'workflow'
          AND project_id = ? AND status = 'needs_you'
      `).get(node.gateId, run.id, run.projectId)) return node;
      pause = true;
      const entry = this.getJournalEntry(run.id, node.nodeId);
      if (entry?.status === "completed") {
        return { ...node, status: "completed" as const, output: entry.output, completedAt: entry.updatedAt };
      }
      if (run.workflowKind === "graph_v2") this.graphs.interrupt(run.id, "interrupted", interrupted, node.nodeId);
      return { ...node, status: "failed" as const, error: interrupted, gateId: undefined };
    });
    if (pause) this.updateWorkflowRun(run.id, { status: "paused", error: interrupted, nodes }, "workflow.run.interrupted");
  }

  private cancelOrphanedGates(): void {
    this.db.exec(`
      UPDATE decision_gates AS g SET status = 'canceled'
      WHERE status = 'needs_you' AND (
        (g.source_type = 'workflow' AND NOT EXISTS (
          SELECT 1 FROM workflow_runs r, json_each(r.nodes_json) n
          WHERE r.id = g.source_id AND r.project_id = g.project_id
            AND r.status IN ('running', 'waiting_gate', 'paused')
            AND json_extract(n.value, '$.gateId') = g.id AND json_extract(n.value, '$.status') = 'waiting_gate'
        )) OR (g.source_type = 'teamwork' AND NOT EXISTS (
          SELECT 1 FROM team_rooms t WHERE t.id = g.source_id AND t.project_id = g.project_id
            AND t.status = 'escalated_gate' AND t.deliverable_gate_id = g.id
          UNION ALL SELECT 1 FROM team_pipelines p WHERE p.id = g.source_id AND p.project_id = g.project_id
            AND p.status = 'escalated_gate' AND p.gate_id = g.id
        ))
      )
    `);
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
      const synthetic: DomainEventRecord = {
        seq: 0,
        id: randomUUID(),
        type: "team.pipeline.progress",
        entityId: pipelineId,
        payload: { status: next.status, round: next.currentRound },
        createdAt: next.updatedAt,
      };
      this.publish(synthetic);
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
      const synthetic: DomainEventRecord = {
        seq: 0,
        id: randomUUID(),
        type: "team.room.progress",
        entityId: roomId,
        payload: { status: next.status, round: next.currentRound },
        createdAt: next.updatedAt,
      };
      this.publish(synthetic);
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
      this.cancelPendingGates("teamwork", roomId);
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

  private cancelPendingGates(sourceType: DecisionGateRecord["sourceType"], sourceId: string): void {
    this.db.prepare(`UPDATE decision_gates SET status = 'canceled'
      WHERE source_type = ? AND source_id = ? AND status = 'needs_you'`).run(sourceType, sourceId);
  }

  resolveDecisionGate(gateId: string, optionId: string, note?: string): DecisionGateRecord {
    return this.runInTx(() => {
      const row = this.db.prepare("SELECT * FROM decision_gates WHERE id = ?").get(gateId);
      if (!row) throw new Error("找不到这条待决事项。");
      const gate = this.mapGate(row);
      if (gate.status !== "needs_you") throw new Error("该事项已处理或已撤回，请刷新后查看。");
      if (typeof optionId !== "string" || !gate.options.some(option => option.id === optionId))
        throw new Error("无效的决定选项，请从当前列表中选择。");
      if (note !== undefined && typeof note !== "string") throw new Error("决定说明必须是文本。");
      const resolution = { optionId, note, resolvedAt: new Date().toISOString() };
      this.appendEvent("gate.resolved", gateId, { optionId, note }, () => {
        const { changes } = this.db.prepare(`UPDATE decision_gates SET status = 'resolved', resolution_json = ?
          WHERE id = ? AND status = 'needs_you'`).run(JSON.stringify(resolution), gateId);
        if (changes !== 1) throw new Error("该事项已处理或已撤回。");
      });
      return { ...gate, status: "resolved", resolution };
    });
  }

  getHubConfig(): HubConfig | undefined {
    const row = this.db.prepare("SELECT * FROM hub_config WHERE id=1").get();
    if (row) return {
      serverUrl: String(row.server_url), token: String(row.token), hubName: String(row.hub_name),
      self: JSON.parse(String(row.self_json)),
    };
  }

  // Re-pairing still requires a valid code. This key never grants API access.
  hubMemberKey(serverUrl: string, name: string) {
    const row = this.db.prepare("SELECT member_key FROM hub_member_keys WHERE server_url=? AND member_name=?")
      .get(serverUrl, name);
    if (row) return String(row.member_key);
    const key = randomUUID();
    this.db.prepare("INSERT INTO hub_member_keys VALUES (?,?,?)").run(serverUrl, name, key);
    return key;
  }

  setHubConfig(config?: HubConfig) {
    this.runInTx(() => {
      // Short ticket IDs can be reused in another pool. Keep the local reviews.
      if (this.getHubConfig()?.serverUrl !== config?.serverUrl) {
        this.db.prepare(`UPDATE ui_review_items SET ticket_id = NULL, updated_at = ?
          WHERE (project_id, ticket_id) IN (SELECT project_id, id FROM team_tickets)`).run(new Date().toISOString());
        this.db.exec("DELETE FROM ticket_verifications");
      }
      this.db.exec("DELETE FROM hub_config; DELETE FROM ticket_epics; DELETE FROM team_tickets");
      if (config) this.db.prepare("INSERT INTO hub_config VALUES (1,?,?,?,?)")
        .run(config.serverUrl, config.token, config.hubName, JSON.stringify(config.self));
    });
  }

  nextTempId(projectId: string) {
    const row = this.db.prepare("SELECT last_number FROM local_temp_counters WHERE project_id=?").get(projectId);
    let maxNumber = Number(row?.last_number ?? 0);
    for (const existing of this.db.prepare("SELECT id FROM local_temp_tickets WHERE project_id=?")
      .all(projectId) as Array<{ id: string }>) {
      const match = /^(?:DEMO|TMP)-(\d+)$/.exec(String(existing.id));
      if (match) maxNumber = Math.max(maxNumber, Number(match[1]));
    }
    return "DEMO-" + String(maxNumber + 1).padStart(2, "0");
  }

  hasTempTicket(projectId: string, id: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM local_temp_tickets WHERE project_id=? AND id=?").get(projectId, id)
    );
  }

  getTempTicket(projectId: string, id: string): LocalTempTicketRecord {
    const row = this.db.prepare("SELECT record_json FROM local_temp_tickets WHERE project_id=? AND id=?").get(projectId, id);
    if (!row) throw new Error("找不到本地 Demo 单");
    const temp = JSON.parse(String(row.record_json)) as LocalTempTicketRecord;
    return temp.kind === undefined ? { ...temp, kind: "bug" } : temp;
  }

  private writeTemp(ticket: LocalTempTicketRecord) {
    this.db.prepare("INSERT OR REPLACE INTO local_temp_tickets VALUES (?,?,?)")
      .run(ticket.projectId, ticket.id, JSON.stringify(ticket));
  }

  saveTemp(ticket: LocalTempTicketRecord, create = false, addedFiles: TicketAttachmentPayload[] = []) {
    this.appendEvent(create ? "ticket.temp.created" : "ticket.temp.updated", ticket.id, { projectId: ticket.projectId }, () => {
      if (create) {
        const match = /^(?:DEMO|TMP)-(\d+)$/.exec(ticket.id);
        if (!match) throw new Error(`无效的 Demo 单编号：${ticket.id}`);
        this.db.prepare(
          `INSERT INTO local_temp_counters VALUES (?,?)
           ON CONFLICT(project_id) DO UPDATE SET last_number = MAX(last_number, excluded.last_number)`
        ).run(ticket.projectId, Number(match[1]));
      }
      this.writeTemp(ticket);
      if (addedFiles.length) {
        const insertAttachment = this.db.prepare(
          "INSERT OR REPLACE INTO local_ticket_attachments VALUES (?,?,?,?)"
        );
        for (const file of addedFiles) {
          insertAttachment.run(ticket.projectId, ticket.id, file.id, JSON.stringify(file));
        }
      }
      const validIds = new Set((ticket.attachments ?? []).map(a => a.id));
      const removeAttachment = this.db.prepare(
        "DELETE FROM local_ticket_attachments WHERE project_id=? AND ticket_id=? AND id=?"
      );
      for (const row of this.db.prepare(
        "SELECT id FROM local_ticket_attachments WHERE project_id=? AND ticket_id=?"
      ).all(ticket.projectId, ticket.id) as Array<{ id: string }>) {
        const aid = String(row.id);
        if (!validIds.has(aid)) removeAttachment.run(ticket.projectId, ticket.id, aid);
      }
    });
  }

  recordTempBranchPush(ticket: LocalTempTicketRecord) {
    this.appendEvent(
      "ticket.temp.branch_pushed",
      ticket.id,
      {
        projectId: ticket.projectId,
        pushedRemote: ticket.pushedRemote,
        pushedBranch: ticket.pushedBranch,
        pushedCommit: ticket.pushedCommit,
        pushedAt: ticket.pushedAt,
      },
      () => {
        this.writeTemp(ticket);
      }
    );
  }

  recordTempCleanup(
    ticket: LocalTempTicketRecord,
    details: { closedSessionIds: string[]; removedWorktreeId?: string; force: boolean }
  ) {
    this.appendEvent(
      "ticket.temp.cleaned_up",
      ticket.id,
      {
        projectId: ticket.projectId,
        closedSessionIds: details.closedSessionIds,
        removedWorktreeId: details.removedWorktreeId,
        branch: ticket.branch,
        pushedRemote: ticket.pushedRemote,
        pushedBranch: ticket.pushedBranch,
        pushedCommit: ticket.pushedCommit,
        force: details.force,
      },
      () => {
        this.writeTemp(ticket);
      }
    );
  }

  deleteTemp(projectId: string, id: string) {
    this.appendEvent("ticket.temp.deleted", id, { projectId }, () => {
      if (!this.db.prepare("DELETE FROM local_temp_tickets WHERE project_id=? AND id=?").run(projectId, id).changes) {
        throw new Error("找不到本地 Demo 单");
      }
      this.db.prepare("DELETE FROM local_ticket_attachments WHERE project_id=? AND ticket_id=?").run(projectId, id);
      this.unlinkUiReviews(projectId, id);
    });
  }

  readLocalAttachment(projectId: string, ticketId: string, attachmentId: string): TicketAttachmentPayload {
    const row = this.db.prepare(`SELECT payload_json FROM local_ticket_attachments
      WHERE project_id=? AND ticket_id=? AND id=?`).get(projectId, ticketId, attachmentId);
    if (!row) throw new Error("本机没有此附件，Git 模式仅在创建端保存附件内容");
    return JSON.parse(String(row.payload_json));
  }

  saveLocalTicketAgent(projectId: string, ticketId: string, spec: TicketAgentSpec): void {
    this.db.prepare("INSERT OR REPLACE INTO local_ticket_agents (project_id, ticket_id, spec_json) VALUES (?, ?, ?)")
      .run(projectId, ticketId, JSON.stringify(spec));
  }

  deleteLocalTicketAgent(projectId: string, ticketId: string): void {
    this.db.prepare("DELETE FROM local_ticket_agents WHERE project_id = ? AND ticket_id = ?")
      .run(projectId, ticketId);
  }

  hydrateTicketAgents(projectId: string, tickets: TeamTicketRecord[]): TeamTicketRecord[] {
    const rows = this.db.prepare("SELECT ticket_id, spec_json FROM local_ticket_agents WHERE project_id = ?")
      .all(projectId) as Array<Record<string, unknown>>;
    if (!rows.length) return tickets;
    const byId = new Map<string, TicketAgentSpec>();
    for (const row of rows) {
      try {
        byId.set(String(row.ticket_id), JSON.parse(String(row.spec_json)) as TicketAgentSpec);
      } catch { /* ignore malformed row */ }
    }
    return tickets.map(t => {
      if (t.agentSpec) return t;
      const cached = byId.get(t.id);
      return cached ? { ...t, agentSpec: cached } : t;
    });
  }

  replaceTickets(projectId: string, epics: TicketEpicRecord[], tickets: TeamTicketRecord[],
    event: string, entityId = projectId, linked?: LocalTempTicketRecord, files: TicketAttachmentPayload[] = []): void {
    this.appendEvent(event, entityId, { projectId, epics: epics.length, tickets: tickets.length }, () => {
      // Include deletions received by sync or WebSocket, without unlinking tickets in another pool.
      const removed = new Set(this.db.prepare("SELECT id FROM team_tickets WHERE project_id=?")
        .all(projectId).map(row => String(row.id)));
      if (event === "ticket.deleted") removed.add(entityId);
      for (const ticket of tickets) removed.delete(ticket.id);
      if (removed.size) {
        const unlink = this.db.prepare(`UPDATE local_temp_tickets
          SET record_json = json_set(json_remove(record_json, '$.linkedFormalTicketId', '$.linkedFormalCreatedAt'), '$.updatedAt', ?)
          WHERE project_id=? AND json_extract(record_json, '$.linkedFormalTicketId')=?`);
        const deleteAgent = this.db.prepare("DELETE FROM local_ticket_agents WHERE project_id=? AND ticket_id=?");
        const deleteVerify = this.db.prepare("DELETE FROM ticket_verifications WHERE project_id=? AND ticket_id=?");
        const now = new Date().toISOString();
        for (const id of removed) {
          unlink.run(now, projectId, id);
          deleteAgent.run(projectId, id);
          deleteVerify.run(projectId, id);
          this.unlinkUiReviews(projectId, id);
        }
      }
      const existingSpecs = new Map<string, TicketAgentSpec>();
      for (const row of this.db.prepare("SELECT ticket_id, spec_json FROM local_ticket_agents WHERE project_id=?")
        .all(projectId) as Array<Record<string, unknown>>) {
        try {
          existingSpecs.set(String(row.ticket_id), JSON.parse(String(row.spec_json)) as TicketAgentSpec);
        } catch { /* ignore */ }
      }
      const upsertAgent = this.db.prepare(
        "INSERT OR REPLACE INTO local_ticket_agents (project_id, ticket_id, spec_json) VALUES (?, ?, ?)"
      );
      const mergedTickets = tickets.map(ticket => {
        if (ticket.agentSpec) {
          upsertAgent.run(projectId, ticket.id, JSON.stringify(ticket.agentSpec));
          return ticket;
        }
        const localSpec = existingSpecs.get(ticket.id);
        return localSpec ? { ...ticket, agentSpec: localSpec } : ticket;
      });
      for (const [table, records] of [["ticket_epics", epics], ["team_tickets", mergedTickets]] as const) {
        this.db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
        const insert = this.db.prepare(`INSERT INTO ${table} (project_id, id, record_json) VALUES (?, ?, ?)`);
        for (const record of records) insert.run(projectId, record.id, JSON.stringify(record));
      }
      this.db.prepare(`DELETE FROM local_ticket_agents WHERE project_id=?
        AND ticket_id NOT IN (SELECT id FROM team_tickets WHERE project_id=?)`).run(projectId, projectId);
      this.db.prepare(`DELETE FROM ticket_verifications WHERE project_id=?
        AND ticket_id NOT IN (SELECT id FROM team_tickets WHERE project_id=?)`).run(projectId, projectId);
      if (linked) this.writeTemp(linked);
      if (!this.teamHub.paired) {
        for (const file of files) {
          this.db.prepare("INSERT INTO local_ticket_attachments VALUES (?,?,?,?)")
            .run(projectId, entityId, file.id, JSON.stringify(file));
        }
        const validByTicket = new Map<string, Set<string>>();
        for (const ticket of mergedTickets) {
          validByTicket.set(ticket.id, new Set((ticket.attachments ?? []).map(a => a.id)));
        }
        // Preserve attachments belonging to local Demo tickets (DEMO-N / legacy TMP-N).
        for (const row of this.db.prepare(
          "SELECT id, record_json FROM local_temp_tickets WHERE project_id=?"
        ).all(projectId) as Array<{ id: string; record_json: string }>) {
          try {
            const temp = JSON.parse(String(row.record_json)) as LocalTempTicketRecord;
            validByTicket.set(String(row.id), new Set((temp.attachments ?? []).map(a => a.id)));
          } catch { /* ignore malformed row */ }
        }
        const removeAttachment = this.db.prepare(
          "DELETE FROM local_ticket_attachments WHERE project_id=? AND ticket_id=? AND id=?"
        );
        for (const row of this.db.prepare(
          "SELECT ticket_id, id FROM local_ticket_attachments WHERE project_id=?"
        ).all(projectId) as Array<Record<string, unknown>>) {
          const tid = String(row.ticket_id);
          const aid = String(row.id);
          if (!validByTicket.get(tid)?.has(aid)) {
            removeAttachment.run(projectId, tid, aid);
          }
        }
      }
    });
  }

  private unlinkUiReviews(projectId: string, ticketId: string): void {
    this.db.prepare("UPDATE ui_review_items SET ticket_id = NULL, updated_at = ? WHERE project_id = ? AND ticket_id = ?")
      .run(new Date().toISOString(), projectId, ticketId);
  }

  private checkReviewTicket(projectId: string, ticketId?: string | null): void {
    if (ticketId == null) return;
    if (typeof ticketId !== "string" || !this.db.prepare(`
      SELECT 1 FROM team_tickets WHERE project_id = ? AND id = ?
      UNION ALL SELECT 1 FROM local_temp_tickets WHERE project_id = ? AND id = ?
    `).get(projectId, ticketId, projectId, ticketId)) throw new Error("当前项目中找不到该单子");
  }

  getUiReview(projectId: string, itemId: string): UiReviewItemRecord {
    const row = this.db.prepare("SELECT * FROM ui_review_items WHERE project_id = ? AND id = ?").get(projectId, itemId) as Record<string, unknown> | undefined;
    if (!row) throw new Error("当前项目中找不到该评审项");
    const images = this.db.prepare(`SELECT ${uiReviewImageMetaColumns} FROM ui_review_images
      WHERE item_id = ? ORDER BY position ASC, rowid ASC`).all(itemId) as Array<Record<string, unknown>>;
    const mapped = this.mapUiReview(row, images);
    if (!mapped) throw new Error("当前项目中找不到该评审项");
    return mapped;
  }

  private listAllUiReviews(): UiReviewItemRecord[] {
    const itemRows = this.db.prepare("SELECT * FROM ui_review_items ORDER BY created_at DESC, rowid DESC")
      .all() as Array<Record<string, unknown>>;
    if (!itemRows.length) return [];
    const imageRows = this.db.prepare(`SELECT ${uiReviewImageMetaColumns} FROM ui_review_images
      ORDER BY item_id, position ASC, rowid ASC`).all() as Array<Record<string, unknown>>;
    const byItem = new Map<string, Array<Record<string, unknown>>>();
    for (const img of imageRows) {
      const key = String(img.item_id);
      let list = byItem.get(key);
      if (!list) {
        list = [];
        byItem.set(key, list);
      }
      list.push(img);
    }
    const result: UiReviewItemRecord[] = [];
    for (const row of itemRows) {
      const mapped = this.mapUiReview(row, byItem.get(String(row.id)) ?? []);
      if (mapped) result.push(mapped);
    }
    return result;
  }

  private writeReviewImage(
    itemId: string,
    side: "before" | "after" | "frame",
    image: ChatImage,
    position: number,
    label: string,
    sourcePath: string | null = null
  ): string {
    if (!image.name.trim() || typeof image.mime !== "string") throw new Error("评审图片无效");
    const id = randomUUID();
    if (side === "before" || side === "after") {
      this.db.prepare("DELETE FROM ui_review_images WHERE item_id = ? AND side = ?").run(itemId, side);
    }
    this.db.prepare(`INSERT INTO ui_review_images (id, item_id, side, position, label, source_path, name, mime, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, itemId, side, position, label, sourcePath, image.name, image.mime, Buffer.from(image.base64, "base64"));
    return id;
  }

  private normalizeFramePositions(itemId: string): void {
    const rows = this.db.prepare("SELECT id FROM ui_review_images WHERE item_id = ? AND side = 'frame' ORDER BY position ASC, rowid ASC")
      .all(itemId) as Array<{ id: string }>;
    const stmt = this.db.prepare("UPDATE ui_review_images SET position = ? WHERE id = ?");
    rows.forEach((row, index) => stmt.run(index, row.id));
  }

  private validateGalleryFrames(frames: UiReviewFrameInput[], retainedBytes = 0, existingCount = 0): void {
    if (!Array.isArray(frames)) throw new Error("画廊帧列表无效");
    const totalCount = existingCount + frames.length;
    if (totalCount < 1) throw new Error("画廊至少需要 1 张图片");
    if (totalCount > UI_REVIEW_MAX_GALLERY_FRAMES) {
      throw new Error(`画廊最多支持 ${UI_REVIEW_MAX_GALLERY_FRAMES} 张图片`);
    }
    const images: ChatImage[] = [];
    for (const frame of frames) {
      if (!frame || !frame.image) throw new Error("评审图片无效");
      reviewFrameLabel(frame.label, frame.image.name ?? "");
      reviewSourcePath(frame.sourcePath);
      images.push(frame.image);
    }
    validateImages(images, retainedBytes, {
      maxCount: UI_REVIEW_MAX_GALLERY_FRAMES,
      maxSingleBytes: UI_REVIEW_MAX_IMAGE_BYTES,
      maxTotalBytes: UI_REVIEW_MAX_GALLERY_BYTES,
    });
  }

  private insertUiReview(id: string, cmd: Omit<Command<"uiReview.create">, "type">, isDemo: boolean): void {
    this.checkReviewTicket(cmd.projectId, cmd.ticketId);
    const kind: UiReviewKind = cmd.kind ?? (cmd.frames !== undefined && !cmd.before && !cmd.after ? "gallery" : "compare");
    if (!UI_REVIEW_KINDS.includes(kind)) throw new Error("无效的评审类型");
    const title = reviewTitle(cmd.title);
    const description = reviewText(cmd.description ?? "", 8000);
    const now = new Date().toISOString();

    if (kind === "compare") {
      if (!cmd.before || !cmd.after) throw new Error("对比模式需要提供 Before 与 After 两张图片");
      const beforeLabel = reviewFrameLabel(cmd.beforeLabel ?? "Before", cmd.before.name ?? "Before");
      const afterLabel = reviewFrameLabel(cmd.afterLabel ?? "After", cmd.after.name ?? "After");
      const beforeSource = reviewSourcePath(cmd.beforeSourcePath);
      const afterSource = reviewSourcePath(cmd.afterSourcePath);
      validateImages([cmd.before, cmd.after]);
      this.db.prepare(`INSERT INTO ui_review_items
        (id, project_id, ticket_id, kind, title, description, is_demo, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, cmd.projectId, cmd.ticketId ?? null, kind, title, description, Number(isDemo), now, now
      );
      this.writeReviewImage(id, "before", cmd.before, 0, beforeLabel, beforeSource);
      this.writeReviewImage(id, "after", cmd.after, 1, afterLabel, afterSource);
      return;
    }

    const frames = cmd.frames;
    if (!Array.isArray(frames) || frames.length === 0) throw new Error("画廊模式至少需要 1 张图片");
    this.validateGalleryFrames(frames);
    this.db.prepare(`INSERT INTO ui_review_items
      (id, project_id, ticket_id, kind, title, description, is_demo, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, cmd.projectId, cmd.ticketId ?? null, kind, title, description, Number(isDemo), now, now
    );
    frames.forEach((frame, index) => {
      this.writeReviewImage(
        id,
        "frame",
        frame.image,
        index,
        reviewFrameLabel(frame.label, frame.image.name),
        reviewSourcePath(frame.sourcePath)
      );
    });
  }

  createUiReview(cmd: Command<"uiReview.create">): UiReviewItemRecord {
    const { projectId } = cmd;
    if (!this.getProject(projectId)) throw new Error("找不到该项目");
    const id = randomUUID();
    this.appendEvent("uiReview.created", id, { projectId }, () => this.insertUiReview(id, cmd, false));
    return this.getUiReview(projectId, id);
  }

  updateUiReview(cmd: Command<"uiReview.update">): UiReviewItemRecord {
    const { projectId, itemId, before, after, frames, addFrames, updateFrames, removeFrameIds, frameOrder } = cmd;
    this.appendEvent("uiReview.updated", itemId, { projectId }, () => {
      const item = this.getUiReview(projectId, itemId);
      this.checkReviewTicket(projectId, cmd.ticketId);
      const ticketId = cmd.ticketId === undefined ? item.ticketId : cmd.ticketId;
      const title = cmd.title === undefined ? item.title : reviewTitle(cmd.title);
      const description = cmd.description === undefined ? item.description : reviewText(cmd.description, 8000);
      let visualChanged = false;

      if (item.kind === "compare") {
        if (frames !== undefined || addFrames !== undefined || removeFrameIds !== undefined || frameOrder !== undefined) {
          throw new Error("对比模式评审项不支持增删画廊帧，请修改 Before/After 图片");
        }
        const beforeFrame = item.frames[0];
        const afterFrame = item.frames[1];
        let nextBefore = before;
        let nextAfter = after;
        let nextBeforeLabel = beforeFrame?.label ?? "Before";
        let nextAfterLabel = afterFrame?.label ?? "After";
        let nextBeforeSource = beforeFrame?.sourcePath ?? null;
        let nextAfterSource = afterFrame?.sourcePath ?? null;
        let metaPatchedBefore = false;
        let metaPatchedAfter = false;

        if (updateFrames?.length) {
          const seen = new Set<string>();
          for (const patch of updateFrames) {
            if (!patch || typeof patch.frameId !== "string" || seen.has(patch.frameId)) {
              throw new Error("无效的帧更新请求");
            }
            seen.add(patch.frameId);
            if (item.before && patch.frameId === item.before.id) {
              if (patch.label !== undefined) {
                nextBeforeLabel = reviewFrameLabel(patch.label, patch.image?.name ?? item.before.name);
                metaPatchedBefore = true;
              }
              if (patch.sourcePath !== undefined) {
                nextBeforeSource = reviewSourcePath(patch.sourcePath);
                metaPatchedBefore = true;
              }
              if (patch.image !== undefined) nextBefore = patch.image;
            } else if (item.after && patch.frameId === item.after.id) {
              if (patch.label !== undefined) {
                nextAfterLabel = reviewFrameLabel(patch.label, patch.image?.name ?? item.after.name);
                metaPatchedAfter = true;
              }
              if (patch.sourcePath !== undefined) {
                nextAfterSource = reviewSourcePath(patch.sourcePath);
                metaPatchedAfter = true;
              }
              if (patch.image !== undefined) nextAfter = patch.image;
            } else {
              throw new Error("找不到要更新的评审帧");
            }
          }
        }

        const replaced = nextBefore !== undefined || nextAfter !== undefined;
        if (replaced) {
          const retained = (nextBefore === undefined ? (item.before?.sizeBytes ?? 0) : 0)
            + (nextAfter === undefined ? (item.after?.sizeBytes ?? 0) : 0);
          validateImages([nextBefore, nextAfter].filter((img): img is ChatImage => img !== undefined), retained);
          if (nextBefore) this.writeReviewImage(itemId, "before", nextBefore, 0, nextBeforeLabel, nextBeforeSource);
          if (nextAfter) this.writeReviewImage(itemId, "after", nextAfter, 1, nextAfterLabel, nextAfterSource);
          visualChanged = true;
        }
        if (!nextBefore && metaPatchedBefore && item.before) {
          this.db.prepare("UPDATE ui_review_images SET label = ?, source_path = ? WHERE id = ?")
            .run(nextBeforeLabel, nextBeforeSource, item.before.id);
        }
        if (!nextAfter && metaPatchedAfter && item.after) {
          this.db.prepare("UPDATE ui_review_images SET label = ?, source_path = ? WHERE id = ?")
            .run(nextAfterLabel, nextAfterSource, item.after.id);
        }
      } else {
        // Gallery mode
        if (before !== undefined || after !== undefined) {
          throw new Error("画廊模式评审项请使用帧操作更新图片");
        }
        const hasGranular = addFrames !== undefined || updateFrames !== undefined
          || removeFrameIds !== undefined || frameOrder !== undefined;
        if (frames !== undefined && hasGranular) {
          throw new Error("不能同时整体替换帧列表并执行单帧增删改");
        }

        if (frames !== undefined) {
          this.validateGalleryFrames(frames);
          this.db.prepare("DELETE FROM ui_review_images WHERE item_id = ?").run(itemId);
          frames.forEach((frame, index) => {
            this.writeReviewImage(
              itemId,
              "frame",
              frame.image,
              index,
              reviewFrameLabel(frame.label, frame.image.name),
              reviewSourcePath(frame.sourcePath)
            );
          });
          visualChanged = true;
        } else if (hasGranular) {
          const currentById = new Map(item.frames.map(f => [f.id, f]));
          const removeSet = new Set<string>();
          if (removeFrameIds !== undefined) {
            if (!Array.isArray(removeFrameIds)) throw new Error("无效的删除帧列表");
            for (const fid of removeFrameIds) {
              if (typeof fid !== "string" || !currentById.has(fid)) throw new Error("找不到要删除的评审帧");
              removeSet.add(fid);
            }
          }

          const patchMap = new Map<string, NonNullable<typeof updateFrames>[number]>();
          if (updateFrames !== undefined) {
            if (!Array.isArray(updateFrames)) throw new Error("无效的帧更新列表");
            for (const patch of updateFrames) {
              if (!patch || typeof patch.frameId !== "string" || !currentById.has(patch.frameId) ||
                  removeSet.has(patch.frameId) || patchMap.has(patch.frameId)) {
                throw new Error("找不到要更新的评审帧");
              }
              const existing = currentById.get(patch.frameId)!;
              if (patch.label !== undefined) reviewFrameLabel(patch.label, patch.image?.name ?? existing.name);
              if (patch.sourcePath !== undefined) reviewSourcePath(patch.sourcePath);
              patchMap.set(patch.frameId, patch);
            }
          }

          const additions = addFrames ?? [];
          if (addFrames !== undefined && !Array.isArray(addFrames)) throw new Error("无效的新增帧列表");
          const survivingCount = item.frames.length - removeSet.size;
          const finalCount = survivingCount + additions.length;
          if (finalCount < 1) throw new Error("画廊至少需要保留 1 张图片");
          if (finalCount > UI_REVIEW_MAX_GALLERY_FRAMES) {
            throw new Error(`画廊最多支持 ${UI_REVIEW_MAX_GALLERY_FRAMES} 张图片`);
          }

          let retainedBytes = 0;
          const newImages: ChatImage[] = [];
          for (const frame of item.frames) {
            if (removeSet.has(frame.id)) continue;
            const patch = patchMap.get(frame.id);
            if (patch?.image) {
              if (!patch.image.name.trim() || typeof patch.image.mime !== "string") throw new Error("评审图片无效");
              newImages.push(patch.image);
            } else {
              retainedBytes += frame.sizeBytes;
            }
          }
          for (const added of additions) {
            if (!added || !added.image || !added.image.name.trim()) throw new Error("评审图片无效");
            reviewFrameLabel(added.label, added.image.name);
            reviewSourcePath(added.sourcePath);
            newImages.push(added.image);
          }
          if (newImages.length) {
            validateImages(newImages, retainedBytes, {
              maxCount: UI_REVIEW_MAX_GALLERY_FRAMES,
              maxSingleBytes: UI_REVIEW_MAX_IMAGE_BYTES,
              maxTotalBytes: UI_REVIEW_MAX_GALLERY_BYTES,
            });
          }

          // Validate frameOrder BEFORE mutating if provided
          const expectedIdsBeforeAdd = item.frames.filter(f => !removeSet.has(f.id)).map(f => f.id);
          if (frameOrder !== undefined) {
            if (additions.length > 0) {
              throw new Error("调整帧顺序不能与新增帧同时执行");
            }
            if (!Array.isArray(frameOrder) || frameOrder.length !== expectedIdsBeforeAdd.length) {
              throw new Error("帧顺序列表必须包含全部保留帧");
            }
            const orderSet = new Set(frameOrder);
            if (orderSet.size !== expectedIdsBeforeAdd.length ||
                expectedIdsBeforeAdd.some(fid => !orderSet.has(fid))) {
              throw new Error("帧顺序列表包含无效或缺失的帧 ID");
            }
          }

          // Apply removals
          if (removeSet.size > 0) {
            const delStmt = this.db.prepare("DELETE FROM ui_review_images WHERE item_id = ? AND id = ?");
            for (const fid of removeSet) delStmt.run(itemId, fid);
            visualChanged = true;
          }

          // Apply patches (replacing an image generates a new ID so stale reads fail)
          const idRemap = new Map<string, string>();
          for (const [fid, patch] of patchMap) {
            const existing = currentById.get(fid)!;
            const nextLabel = patch.label !== undefined
              ? reviewFrameLabel(patch.label, patch.image?.name ?? existing.name)
              : existing.label;
            const nextSource = patch.sourcePath !== undefined
              ? reviewSourcePath(patch.sourcePath)
              : (existing.sourcePath ?? null);
            if (patch.image) {
              const posRow = this.db.prepare("SELECT position FROM ui_review_images WHERE item_id = ? AND id = ?")
                .get(itemId, fid) as { position: number };
              this.db.prepare("DELETE FROM ui_review_images WHERE item_id = ? AND id = ?").run(itemId, fid);
              const newId = this.writeReviewImage(itemId, "frame", patch.image, posRow.position, nextLabel, nextSource);
              idRemap.set(fid, newId);
              visualChanged = true;
            } else {
              this.db.prepare("UPDATE ui_review_images SET label = ?, source_path = ? WHERE item_id = ? AND id = ?")
                .run(nextLabel, nextSource, itemId, fid);
            }
          }

          // Apply additions
          if (additions.length > 0) {
            const maxPosRow = this.db.prepare("SELECT COALESCE(MAX(position), -1) AS max_pos FROM ui_review_images WHERE item_id = ? AND side = 'frame'")
              .get(itemId) as { max_pos: number };
            let nextPos = Number(maxPosRow.max_pos) + 1;
            for (const added of additions) {
              this.writeReviewImage(
                itemId,
                "frame",
                added.image,
                nextPos++,
                reviewFrameLabel(added.label, added.image.name),
                reviewSourcePath(added.sourcePath)
              );
            }
            visualChanged = true;
          }

          // Apply explicit reorder or compact positions
          if (frameOrder !== undefined) {
            const posStmt = this.db.prepare("UPDATE ui_review_images SET position = ? WHERE item_id = ? AND id = ?");
            frameOrder.forEach((fid, index) => {
              posStmt.run(index, itemId, idRemap.get(fid) ?? fid);
            });
          } else {
            this.normalizeFramePositions(itemId);
          }
        }
      }

      // A prior decision only applies to the exact visual evidence reviewed.
      this.db.prepare(`UPDATE ui_review_items SET ticket_id = ?, title = ?, description = ?,
        decision = ?, decision_note = ?, decided_at = ?, updated_at = ? WHERE project_id = ? AND id = ?`)
        .run(ticketId ?? null, title, description, visualChanged ? "pending" : item.decision,
          visualChanged ? null : item.decisionNote ?? null, visualChanged ? null : item.decidedAt ?? null,
          new Date().toISOString(), projectId, itemId);
    });
    return this.getUiReview(projectId, itemId);
  }

  deleteUiReview(projectId: string, itemId: string): void {
    this.appendEvent("uiReview.deleted", itemId, { projectId }, () => {
      if (!this.db.prepare("DELETE FROM ui_review_items WHERE project_id = ? AND id = ?").run(projectId, itemId).changes) {
        throw new Error("当前项目中找不到该评审项");
      }
    });
  }

  decideUiReview({ projectId, itemId, decision, note }: Command<"uiReview.decide">): UiReviewItemRecord {
    if (!UI_REVIEW_DECISIONS.includes(decision)) throw new Error("无效的评审决定");
    const decisionNote = decision === "pending" ? null : reviewText(note ?? "", 8000) || null;
    const now = new Date().toISOString();
    this.appendEvent("uiReview.decided", itemId, { projectId, decision, decisionNote }, () => {
      const result = this.db.prepare(`UPDATE ui_review_items SET decision = ?, decision_note = ?, decided_at = ?,
        updated_at = ? WHERE project_id = ? AND id = ?`)
        .run(decision, decisionNote, decision === "pending" ? null : now, now, projectId, itemId);
      if (!result.changes) throw new Error("当前项目中找不到该评审项");
    });
    return this.getUiReview(projectId, itemId);
  }

  readUiReviewImage({ projectId, itemId, ticketId, imageId, imageIds }: Command<"uiReview.image.read">): FlowCommandResultMap["uiReview.image.read"] {
    if (imageId !== undefined && imageIds !== undefined) {
      throw new Error("不能同时指定 imageId 和 imageIds");
    }
    if (imageId !== undefined) {
      const row = this.db.prepare(`SELECT i.name, i.mime, i.data FROM ui_review_images i
        JOIN ui_review_items r ON r.id = i.item_id
        WHERE r.project_id = ? AND r.id = ? AND r.ticket_id IS ? AND i.id = ?`)
        .get(projectId, itemId, ticketId ?? null, imageId);
      if (!row) throw new Error("找不到该评审图片");
      return {
        image: {
          name: String(row.name),
          mime: String(row.mime) as ChatImage["mime"],
          base64: Buffer.from(row.data as Uint8Array).toString("base64"),
        },
      };
    }

    const itemRow = this.db.prepare(`SELECT id FROM ui_review_items
      WHERE project_id = ? AND id = ? AND ticket_id IS ?`)
      .get(projectId, itemId, ticketId ?? null);
    if (!itemRow) throw new Error("找不到该评审图片");
    const rows = this.db.prepare(`SELECT id, side, label, source_path, name, mime, data
      FROM ui_review_images WHERE item_id = ? ORDER BY position ASC, rowid ASC`)
      .all(itemId) as Array<Record<string, unknown>>;
    const toFrameImage = (row: Record<string, unknown>): UiReviewFrameImage => ({
      id: String(row.id),
      label: String(row.label || (row.side === "before" ? "Before" : row.side === "after" ? "After" : row.name)),
      ...(row.source_path ? { sourcePath: String(row.source_path) } : {}),
      image: {
        name: String(row.name),
        mime: String(row.mime) as ChatImage["mime"],
        base64: Buffer.from(row.data as Uint8Array).toString("base64"),
      },
    });
    let selected: UiReviewFrameImage[];
    if (imageIds !== undefined) {
      if (!Array.isArray(imageIds) || imageIds.length === 0) throw new Error("找不到该评审图片");
      const byId = new Map(rows.map(r => [String(r.id), r]));
      selected = imageIds.map(id => {
        const row = byId.get(id);
        if (!row) throw new Error("找不到该评审图片");
        return toFrameImage(row);
      });
    } else {
      selected = rows.map(toFrameImage);
    }
    if (!selected.length) throw new Error("找不到该评审图片");
    return { image: selected[0].image, images: selected };
  }

  getTicketSummary(projectId: string, ticketId: string): { id: string; title: string; worktreeId?: string; sessionId?: string } | undefined {
    const teamRow = this.db.prepare("SELECT record_json FROM team_tickets WHERE project_id = ? AND id = ?")
      .get(projectId, ticketId) as { record_json: string } | undefined;
    if (teamRow) {
      const ticket = JSON.parse(teamRow.record_json) as TeamTicketRecord;
      return { id: ticket.id, title: ticket.title, worktreeId: ticket.worktreeId, sessionId: ticket.sessionId };
    }
    const tempRow = this.db.prepare("SELECT record_json FROM local_temp_tickets WHERE project_id = ? AND id = ?")
      .get(projectId, ticketId) as { record_json: string } | undefined;
    if (tempRow) {
      const ticket = JSON.parse(tempRow.record_json) as LocalTempTicketRecord;
      return { id: ticket.id, title: ticket.title, worktreeId: ticket.worktreeId, sessionId: ticket.sessionId };
    }
    return undefined;
  }

  listSessionImageMeta(sessionId: string): Array<{
    sessionId: string;
    messageId: string;
    imageIndex: number;
    name: string;
    mime: ChatImage["mime"];
    sizeBytes: number;
    createdAt: string;
  }> {
    const rows = this.db.prepare(`SELECT m.session_id, i.message_id, i.position, i.name, i.mime,
      length(i.data) AS size_bytes, m.created_at
      FROM session_images i
      JOIN session_messages m ON m.id = i.message_id
      WHERE m.session_id = ?
      ORDER BY m.created_at DESC, i.position ASC`)
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      sessionId: String(r.session_id),
      messageId: String(r.message_id),
      imageIndex: Number(r.position),
      name: String(r.name),
      mime: String(r.mime) as ChatImage["mime"],
      sizeBytes: Number(r.size_bytes),
      createdAt: String(r.created_at),
    }));
  }

  readSessionImage(projectId: string, sessionId: string, messageId: string, imageIndex: number): ChatImage {
    const row = this.db.prepare(`SELECT i.name, i.mime, i.data
      FROM session_images i
      JOIN session_messages m ON m.id = i.message_id
      JOIN agent_sessions s ON s.id = m.session_id
      WHERE s.project_id = ? AND s.id = ? AND m.id = ? AND i.position = ?`)
      .get(projectId, sessionId, messageId, imageIndex);
    if (!row) throw new Error("找不到该会话图片");
    return {
      name: String(row.name),
      mime: String(row.mime) as ChatImage["mime"],
      base64: Buffer.from(row.data as Uint8Array).toString("base64"),
    };
  }

  seedUiReviewDemo(projectId: string): UiReviewItemRecord[] {
    if (!this.getProject(projectId)) throw new Error("找不到该项目");
    const items: UiReviewItemRecord[] = [];
    this.appendEvent("uiReview.demoSeeded", projectId, { projectId }, () => {
      this.db.prepare("DELETE FROM ui_review_items WHERE project_id = ? AND is_demo = 1").run(projectId);
      // Insert in reverse so the newest-first snapshot starts with the search example.
      for (const [key, title, description] of reviewDemos.toReversed()) {
        const id = randomUUID();
        this.insertUiReview(id, { projectId, kind: "compare", title, description,
          before: demoImage(key, "before"), after: demoImage(key, "after") }, true);
        items.unshift(this.getUiReview(projectId, id));
      }
    });
    return items;
  }

  private mapUiReview(row: Record<string, unknown>, imageRows: Array<Record<string, unknown>>): UiReviewItemRecord | undefined {
    const kind: UiReviewKind = row.kind === "gallery" ? "gallery" : "compare";
    const toFrame = (img: Record<string, unknown>): UiReviewFrameMeta => ({
      id: String(img.id),
      name: String(img.name),
      mime: String(img.mime) as ChatImage["mime"],
      sizeBytes: Number(img.size_bytes),
      label: String(img.label || (img.side === "before" ? "Before" : img.side === "after" ? "After" : img.name)),
      ...(img.source_path ? { sourcePath: String(img.source_path) } : {}),
    });

    const base = {
      id: String(row.id),
      projectId: String(row.project_id),
      ticketId: row.ticket_id ? String(row.ticket_id) : undefined,
      kind,
      title: String(row.title),
      description: String(row.description),
      decision: String(row.decision) as UiReviewDecision,
      decisionNote: row.decision_note ? String(row.decision_note) : undefined,
      decidedAt: row.decided_at ? String(row.decided_at) : undefined,
      isDemo: Boolean(row.is_demo),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };

    if (kind === "compare") {
      const beforeRow = imageRows.find(img => img.side === "before");
      const afterRow = imageRows.find(img => img.side === "after");
      if (!beforeRow || !afterRow) return undefined;
      const beforeFrame = toFrame(beforeRow);
      const afterFrame = toFrame(afterRow);
      return {
        ...base,
        before: { id: beforeFrame.id, name: beforeFrame.name, mime: beforeFrame.mime, sizeBytes: beforeFrame.sizeBytes },
        after: { id: afterFrame.id, name: afterFrame.name, mime: afterFrame.mime, sizeBytes: afterFrame.sizeBytes },
        frames: [beforeFrame, afterFrame],
      };
    }

    const frames = imageRows.filter(img => img.side === "frame").map(toFrame);
    if (!frames.length) return undefined;
    return {
      ...base,
      frames,
    };
  }

  listEpicAutoRuns(): EpicAutoRunRecord[] {
    const rows = this.db
      .prepare("SELECT record_json FROM epic_auto_runs ORDER BY updated_at DESC")
      .all() as Array<{ record_json: string }>;
    const items: EpicAutoRunRecord[] = [];
    for (const row of rows) {
      try {
        items.push(JSON.parse(row.record_json) as EpicAutoRunRecord);
      } catch {
        // Ignore corrupted records
      }
    }
    return items;
  }

  upsertEpicAutoRun(record: EpicAutoRunRecord): void {
    this.db
      .prepare(
        `INSERT INTO epic_auto_runs (project_id, epic_id, record_json, status, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, epic_id) DO UPDATE SET
           record_json = excluded.record_json,
           status = excluded.status,
           updated_at = excluded.updated_at`
      )
      .run(record.projectId, record.epicId, JSON.stringify(record), record.status, record.updatedAt);
  }
  /** The desktop shows a short newest-first tail. CLI cursors page forward
   * across the journal, including after a long disconnect. */
  listEvents(since?: number, limit = 50) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000 ||
        since !== undefined && (!Number.isSafeInteger(since) || since < 0)) throw new Error("无效的事件游标或数量。");
    const rows = since === undefined ?
      this.db.prepare("SELECT * FROM domain_events ORDER BY seq DESC LIMIT ?").all(limit).reverse() :
      this.db.prepare("SELECT * FROM domain_events WHERE seq > ? ORDER BY seq LIMIT ?").all(since, limit + 1);
    const events = rows.slice(0, limit).map((r): DomainEventRecord => ({
      seq: Number(r.seq), id: String(r.id), type: String(r.type), entityId: String(r.entity_id),
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>, createdAt: String(r.created_at),
    }));
    return { events, more: rows.length > limit, nextSince: events.at(-1)?.seq ?? since ?? 0 };
  }

  getTeamTicket(projectId: string, ticketId: string): TeamTicketRecord | undefined {
    const row = this.db
      .prepare("SELECT record_json FROM team_tickets WHERE project_id = ? AND id = ?")
      .get(projectId, ticketId) as { record_json?: unknown } | undefined;
    if (!row?.record_json) return undefined;
    try {
      const ticket = JSON.parse(String(row.record_json)) as TeamTicketRecord;
      return ticket.kind === undefined ? { ...ticket, kind: "feature" as const } : ticket;
    } catch {
      return undefined;
    }
  }

  getTicketVerification(projectId: string, ticketId: string): TicketVerificationRecord | undefined {
    const row = this.db
      .prepare("SELECT record_json FROM ticket_verifications WHERE project_id = ? AND ticket_id = ?")
      .get(projectId, ticketId) as { record_json?: unknown } | undefined;
    if (!row?.record_json) return undefined;
    try {
      return JSON.parse(String(row.record_json)) as TicketVerificationRecord;
    } catch {
      return undefined;
    }
  }

  listTicketVerifications(projectId?: string): TicketVerificationRecord[] {
    const rows = (projectId
      ? this.db
          .prepare("SELECT record_json FROM ticket_verifications WHERE project_id = ? ORDER BY updated_at DESC")
          .all(projectId)
      : this.db
          .prepare("SELECT record_json FROM ticket_verifications ORDER BY updated_at DESC")
          .all()) as Array<{ record_json: string }>;
    const items: TicketVerificationRecord[] = [];
    for (const row of rows) {
      try {
        items.push(JSON.parse(row.record_json) as TicketVerificationRecord);
      } catch {
        // Ignore corrupted rows
      }
    }
    return items;
  }

  upsertTicketVerification(record: TicketVerificationRecord, eventType?: string): TicketVerificationRecord {
    const updatedAt = record.finishedAt ?? record.startedAt;
    const write = () => {
      this.db
        .prepare(
          `INSERT INTO ticket_verifications (project_id, ticket_id, record_json, status, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(project_id, ticket_id) DO UPDATE SET
             record_json = excluded.record_json,
             status = excluded.status,
             updated_at = excluded.updated_at`
        )
        .run(record.projectId, record.ticketId, JSON.stringify(record), record.status, updatedAt);
    };
    if (eventType) {
      this.appendEvent(
        eventType,
        record.ticketId,
        {
          projectId: record.projectId,
          ticketId: record.ticketId,
          worktreeId: record.worktreeId,
          status: record.status,
          source: record.source,
          exitCode: record.exitCode,
          durationMs: record.durationMs,
        },
        write
      );
    } else {
      write();
    }
    return record;
  }

  deleteTicketVerification(projectId: string, ticketId: string): void {
    this.db
      .prepare("DELETE FROM ticket_verifications WHERE project_id = ? AND ticket_id = ?")
      .run(projectId, ticketId);
  }

  getSnapshot(): AppStateSnapshot {
    const projectRows = this.db
      .prepare("SELECT * FROM projects ORDER BY created_at ASC")
      .all() as Array<Record<string, unknown>>;
    const worktreeRows = this.db
      .prepare("SELECT * FROM worktrees ORDER BY is_main_checkout DESC, created_at ASC")
      .all() as Array<Record<string, unknown>>;
    const sessionRows = this.db
      .prepare(`SELECT s.*, (SELECT substr(coalesce(nullif(reply.content, ''), m.content), 1, 140)
        FROM session_messages m LEFT JOIN session_messages reply ON reply.id = m.steered_to AND reply.session_id = m.session_id
        WHERE m.session_id = s.id AND m.content <> '' ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1)
        AS last_message,
        (SELECT m.status FROM session_messages m
          WHERE m.session_id = s.id AND m.role = 'assistant' ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1)
        AS last_message_status, f.source_session_id, f.source_message_id, f.inherited_message_id, f.history_only
        FROM agent_sessions s LEFT JOIN session_forks f ON f.session_id = s.id ORDER BY s.updated_at DESC`)
      .all() as Array<Record<string, unknown>>;
    const planRows = this.db
      .prepare("SELECT * FROM plans ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    const workflowRows = this.db
      .prepare("SELECT * FROM workflow_definitions ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    // Limit history only. Unfinished runs and pending decisions must remain
    // reachable even when newer tasks have filled the recent list.
    const workflowRunRows = this.db
      .prepare(`SELECT ${runColumns} FROM workflow_runs
        WHERE status IN ('running', 'waiting_gate', 'paused')
          OR id IN (SELECT id FROM workflow_runs ORDER BY created_at DESC LIMIT 50)
        ORDER BY created_at DESC`)
      .all() as Array<Record<string, unknown>>;
    const pipelineRows = this.db
      .prepare(`SELECT * FROM team_pipelines
        WHERE status IN ('running', 'escalated_gate')
          OR id IN (SELECT id FROM team_pipelines ORDER BY created_at DESC LIMIT 30)
        ORDER BY created_at DESC`)
      .all() as Array<Record<string, unknown>>;
    const roomRows = this.db
      .prepare("SELECT * FROM team_rooms ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    const gateRows = this.db
      .prepare("SELECT * FROM decision_gates ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;

    const queues = queuePreviews(this.db);
    const epicAutoRuns = this.epicAutoRunsProvider();
    const mergeTrains = this.mergeTrainsProvider();
    const dispatches = this.dispatchesProvider();
    const networkProxy = this.networkProxyProvider();
    const projects = projectRows.map((r) => this.mapProject(r));
    const worktrees = worktreeRows.map((r) => this.mapWorktree(r));
    return {
      projects, worktrees,
      flowProjects: this.composition.list(projects, worktrees),
      mainPreviews: this.listMainPreviews(),
      terminals: this.liveTerminalsProvider(),
      agentSessions: sessionRows.map((r) => ({
        ...this.mapSession(r), queue: queues.get(String(r.id)), turn: r.status === "running" ? this.liveTurn(String(r.id)) : undefined,
      })),
      plans: planRows.map((r) => this.mapPlan(r)),
      workflows: workflowRows.map((r) => this.mapWorkflowDef(r)),
      workflowRuns: workflowRunRows.map((r) => this.mapWorkflowRun(r)),
      roleBots: this.listRoleBots(),
      teamPipelines: pipelineRows.map((r) => this.mapTeamPipeline(r)),
      teamRooms: roomRows.map((r) => this.mapTeamRoom(r)),
      ticketEpics: this.db.prepare("SELECT record_json FROM ticket_epics").all()
        .map(r => JSON.parse(String(r.record_json)) as TicketEpicRecord),
      teamTickets: this.db.prepare("SELECT record_json FROM team_tickets").all()
        .map(r => {
          const ticket = JSON.parse(String(r.record_json)) as TeamTicketRecord;
          return ticket.kind === undefined ? { ...ticket, kind: "feature" as const } : ticket;
        }),
      ticketVerifications: this.listTicketVerifications(),
      uiReviewItems: this.listAllUiReviews(),
      ...(epicAutoRuns.length ? { epicAutoRuns } : {}),
      ...(mergeTrains.length ? { mergeTrains } : {}),
      ...(dispatches.length ? { dispatches } : {}),
      teamHub: this.teamHub,
      localTempTickets: this.db.prepare("SELECT record_json FROM local_temp_tickets ORDER BY rowid DESC").all()
        .map(r => {
          const temp = JSON.parse(String(r.record_json)) as LocalTempTicketRecord;
          return temp.kind === undefined ? { ...temp, kind: "bug" as const } : temp;
        }),
      decisionGates: gateRows.map((r) => this.mapGate(r)),
      ...this.agentState(),
      ...(networkProxy ? { networkProxy } : {}),
      recentEvents: this.listEvents(undefined, 40).events.reverse(),
    };
  }

  close(): void {
    this.db.close();
  }

  private mapFlowConfigFile(r: Record<string, unknown>): FlowConfigFileRecord {
    return {
      projectId: String(r.project_id),
      relativePath: String(r.relative_path),
      kind: r.kind as FlowConfigFileRecord["kind"],
      entityId: r.entity_id == null ? undefined : String(r.entity_id),
      source: r.source as FlowConfigFileRecord["source"],
      contentHash: String(r.content_hash),
      trustedHash: r.trusted_hash == null ? undefined : String(r.trusted_hash),
      writeBackAllowed: r.write_back_allowed === 1,
    };
  }

  private mapProject(r: Record<string, unknown>): ProjectRecord {
    let rules: string[] = [];
    if (typeof r.memory_rules_json === "string" && r.memory_rules_json) {
      try {
        const parsed = JSON.parse(r.memory_rules_json);
        if (Array.isArray(parsed)) {
          rules = parsed
            .filter((item): item is string => typeof item === "string")
            .map(item => item.trim())
            .filter(Boolean);
        }
      } catch {
        // Ignore invalid legacy JSON
      }
    }
    let gitDeliveryPolicy: ProjectGitDeliveryPolicy | undefined;
    if (typeof r.git_delivery_policy_json === "string" && r.git_delivery_policy_json) {
      try {
        const parsed = JSON.parse(r.git_delivery_policy_json) as Record<string, unknown>;
        if (parsed && (parsed.uploadMode === "direct_main" || parsed.uploadMode === "branch_pr")) {
          const remoteName = typeof parsed.remoteName === "string" && parsed.remoteName.trim()
            ? parsed.remoteName.trim()
            : undefined;
          const branchPrefix = typeof parsed.branchPrefix === "string" && parsed.branchPrefix.trim()
            ? parsed.branchPrefix.trim()
            : undefined;
          gitDeliveryPolicy = {
            uploadMode: parsed.uploadMode,
            ...(remoteName ? { remoteName } : {}),
            ...(branchPrefix ? { branchPrefix } : {}),
          };
        }
      } catch {
        // Ignore invalid legacy JSON
      }
    }
    return {
      id: String(r.id),
      name: String(r.name),
      repoPath: String(r.repo_path),
      defaultBranch: String(r.default_branch),
      isGitRepo: Boolean(r.is_git_repo),
      ...(rules.length ? { memoryRules: rules } : {}),
      defaultVerifyCommand: r.default_verify_command ? String(r.default_verify_command) : undefined,
      visualVerifyCommand: r.visual_verify_command ? String(r.visual_verify_command) : undefined,
      worktreeSetup: r.worktree_setup_json ? JSON.parse(String(r.worktree_setup_json)) : undefined,
      configSync: r.config_sync as ProjectRecord["configSync"],
      ...(gitDeliveryPolicy ? { gitDeliveryPolicy } : {}),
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
      stage: isWorkspaceStage(r.stage) ? r.stage : defaultWorkspaceStage,
      comment: r.comment ? String(r.comment) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapMainPreview(r: Record<string, unknown>): MainPreviewRecord {
    return {
      projectId: String(r.project_id),
      mainWorktreeId: String(r.main_worktree_id),
      sourceWorktreeId: String(r.source_worktree_id),
      sourceBranch: String(r.source_branch),
      originalBranch: r.original_branch ? String(r.original_branch) : undefined,
      originalHead: String(r.original_head),
      snapshotCommit: String(r.snapshot_commit),
      startedAt: String(r.started_at),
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
      ...(r.fast === 1 ? { fast: true } : r.fast === 0 ? { fast: false } : {}),
      botId: r.bot_id ? String(r.bot_id) : undefined,
      lastMessage: r.last_message ? String(r.last_message) : undefined,
      forkedFrom: r.source_session_id ? {
        sessionId: String(r.source_session_id), messageId: String(r.source_message_id),
        inheritedMessageId: String(r.inherited_message_id),
        ...(r.history_only ? { historyOnly: true } : {}),
      } : undefined,
      lastMessageStatus: r.last_message_status
        ? (String(r.last_message_status) as import("@flow/shared").SessionMessageRecord["status"])
        : undefined,
      surface: String(r.surface) as AgentSessionRecord["surface"],
      policy: String(r.policy) as AgentSessionRecord["policy"],
      providerSessionId: r.provider_session_id ? String(r.provider_session_id) : undefined,
      transcriptPath: r.transcript_path ? String(r.transcript_path) : undefined,
      activeTerminalId: r.active_terminal_id ? String(r.active_terminal_id) : undefined,
      cliStartedAt: r.cli_started_at ? String(r.cli_started_at) : undefined,
      lastTurnCompletedAt: r.last_turn_completed_at ? String(r.last_turn_completed_at) : undefined,
      contextUsage: storedContextUsage(r.context_usage_json),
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
      steeredTo: r.steered_to ? String(r.steered_to) : undefined,
      externalId: r.external_id ? String(r.external_id) : undefined,
      imageCount: Number(r.image_count) || undefined,
      content: String(r.content),
      thinking: r.thinking ? String(r.thinking) : undefined,
      replyParts: r.reply_parts_json ? JSON.parse(String(r.reply_parts_json)) : undefined,
      toolEvents: JSON.parse(String(r.tool_events_json || "[]")),
      durationMs: r.duration_ms == null ? undefined : Number(r.duration_ms),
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
      graph: r.graph_json ? JSON.parse(String(r.graph_json)) : undefined,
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
      workflowVersion: r.workflow_version != null ? Number(r.workflow_version) : undefined,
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
      effort: r.effort ? String(r.effort) : undefined,
      model: r.model ? String(r.model) : undefined,
      policy: String(r.policy) as RoleBotRecord["policy"],
      systemPrompt: String(r.system_prompt),
      memoryRules: JSON.parse(String(r.memory_rules_json || "[]")),
      projectIds: JSON.parse(String(r.project_ids_json || "[]")),
      shareState: r.share_state as RoleBotRecord["shareState"],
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
