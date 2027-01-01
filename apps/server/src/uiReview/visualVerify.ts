import { lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  FlowCommand,
  FlowCommandResultMap,
  ProjectRecord,
  TeamTicketRecord,
  WorktreeRecord,
} from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { ensureVisualReviewGitExclude } from "../tickets/ticketService.js";
import { cleanVerifyOutput } from "../tickets/ticketVerifyService.js";
import { runCommand, type CommandResult } from "../workflow/runCommand.js";
import {
  autoCaptureTicketVisualReview,
  visualReviewDirForTicket,
  type AutoCaptureTicketVisualReviewResult,
} from "./artifacts.js";

export const VISUAL_VERIFY_DEFAULT_TIMEOUT_MS = 180_000;
export const VISUAL_VERIFY_MIN_TIMEOUT_MS = 200;
export const VISUAL_VERIFY_MAX_TIMEOUT_MS = 600_000;
export const VISUAL_VERIFY_MAX_OUTPUT_CHARS = 16_000;

type VisualVerifyCommand = Extract<FlowCommand, { type: "uiReview.visualVerify.run" }>;

export type VisualVerifyPhase = "before" | "after";

const BEFORE_VISUAL_FILE_RE = /^(?:.+-)?before\.(?:png|jpe?g|webp)$/i;

export function hasTicketBeforeVisualSnapshot(worktreePath: string, ticketId: string): boolean {
  let visualDirRel: string;
  try {
    visualDirRel = visualReviewDirForTicket(ticketId);
  } catch {
    return false;
  }
  const rootDir = join(worktreePath, visualDirRel);
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  let visited = 0;
  while (stack.length > 0 && visited < 2_000) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > 2_000) return false;
      if (entry.isSymbolicLink() || /^\.git$/i.test(entry.name)) continue;
      const fullPath = join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < 8) {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (!BEFORE_VISUAL_FILE_RE.test(entry.name)) continue;
      try {
        const stat = lstatSync(fullPath);
        if (stat.isFile() && stat.size > 0) return true;
      } catch {
        // Ignore transient or unreadable files
      }
    }
  }
  return false;
}

export interface BuildVisualVerifyEnvParams {
  project: Pick<ProjectRecord, "id" | "name" | "repoPath">;
  ticket: Pick<TeamTicketRecord, "id" | "title" | "epicId">;
  worktree: Pick<WorktreeRecord, "id" | "path" | "branch">;
  visualDirRel: string;
  visualDirAbs: string;
  routes?: string[];
  phase?: VisualVerifyPhase;
  baseEnv?: NodeJS.ProcessEnv;
}

export function buildVisualVerifyEnv(params: BuildVisualVerifyEnvParams): NodeJS.ProcessEnv {
  const routes = (params.routes ?? []).map(r => r.trim()).filter(Boolean);
  const phase = params.phase === "before" || params.phase === "after" ? params.phase : undefined;
  const env: NodeJS.ProcessEnv = {
    ...(params.baseEnv ?? process.env),
    FLOW_PROJECT_ID: params.project.id,
    FLOW_PROJECT_NAME: params.project.name,
    FLOW_TICKET_ID: params.ticket.id,
    FLOW_TICKET_TITLE: params.ticket.title,
    FLOW_EPIC_ID: params.ticket.epicId,
    FLOW_WORKTREE_ID: params.worktree.id,
    FLOW_WORKTREE_PATH: params.worktree.path,
    FLOW_BRANCH: params.worktree.branch,
    FLOW_VISUAL_DIR: params.visualDirAbs,
    FLOW_VISUAL_REL_DIR: params.visualDirRel,
    ...(routes.length ? { FLOW_VISUAL_ROUTES: routes.join(",") } : {}),
  };
  if (phase) {
    env.FLOW_VISUAL_PHASE = phase;
  } else if (params.baseEnv === undefined) {
    delete env.FLOW_VISUAL_PHASE;
  }
  return env;
}

function resolveVisualVerifyTimeoutMs(raw?: number): number {
  if (raw === undefined) return VISUAL_VERIFY_DEFAULT_TIMEOUT_MS;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    throw new Error("视觉采集命令超时时间必须为正数（毫秒）");
  }
  return Math.min(
    VISUAL_VERIFY_MAX_TIMEOUT_MS,
    Math.max(VISUAL_VERIFY_MIN_TIMEOUT_MS, Math.round(raw)),
  );
}

function resolveTargetWorktree(
  store: FlowSqliteStore,
  projectId: string,
  requestedWorktreeId?: string,
  ticketWorktreeId?: string,
  sessionWorktreeId?: string,
): WorktreeRecord {
  let wt: WorktreeRecord | undefined;
  if (requestedWorktreeId !== undefined) {
    const wtId = typeof requestedWorktreeId === "string" ? requestedWorktreeId.trim() : "";
    if (!wtId) throw new Error("请指定有效的工作区");
    wt = store.getWorktree(wtId);
    if (!wt || wt.projectId !== projectId) {
      throw new Error("当前项目中找不到该工作区");
    }
  } else {
    const preferredId = ticketWorktreeId ?? sessionWorktreeId;
    if (preferredId) {
      const candidate = store.getWorktree(preferredId);
      if (candidate && candidate.projectId === projectId) {
        wt = candidate;
      }
    }
    if (!wt) {
      const worktrees = store.listWorktreesForProject(projectId);
      wt = worktrees.find(w => w.isMainCheckout) ?? worktrees[0];
    }
  }
  if (!wt) throw new Error("当前项目没有可用的工作区");
  if (wt.status === "archived") {
    throw new Error("目标工作区已归档，无法执行视觉采集命令");
  }
  let info;
  try {
    info = lstatSync(wt.path);
  } catch {
    throw new Error("目标工作区目录不存在，无法执行视觉采集命令");
  }
  if (!info.isDirectory()) {
    throw new Error("目标工作区路径不是有效目录，无法执行视觉采集命令");
  }
  return wt;
}

function ensureSafeVisualReviewDir(worktreePath: string, visualDirRel: string): string {
  const base = realpathSync.native(resolve(worktreePath));
  let current = base;
  for (const segment of visualDirRel.split("/")) {
    current = join(current, segment);
    let info = lstatSync(current, { throwIfNoEntry: false });
    if (!info) {
      mkdirSync(current);
      info = lstatSync(current);
    }
    if (!info.isDirectory() || info.isSymbolicLink() || realpathSync.native(current) !== current) {
      throw new Error("视觉采集输出目录不安全，已拒绝写入");
    }
  }
  return current;
}

export interface RunProjectVisualVerifyOptions {
  signal?: AbortSignal;
  sessionId?: string;
  priorMessageIds?: ReadonlySet<string>;
  runner?: typeof runCommand;
  onWorktreeChanged?: (worktreeId: string) => void;
  phase?: VisualVerifyPhase;
  skipMount?: boolean;
}

/**
 * Executes the trusted project-level `visualVerifyCommand` (or an explicit RPC override)
 * with FLOW_TICKET_ID / FLOW_VISUAL_DIR injected, then auto-captures generated screenshots
 * into the ticket's UI Review items.
 *
 * Trust boundary: never reads `.flow/project.json` directly from disk; only runs the command
 * persisted in SQLite via explicit local `project.update` or confirmed `project.flow.apply`.
 */
export async function runProjectVisualVerify(
  store: FlowSqliteStore,
  cmd: VisualVerifyCommand,
  options?: RunProjectVisualVerifyOptions,
): Promise<FlowCommandResultMap["uiReview.visualVerify.run"]> {
  const project = store.getProject(cmd.projectId);
  if (!project) throw new Error("找不到该项目");
  const ticket = store.getTeamTicket(cmd.projectId, cmd.ticketId);
  if (!ticket) throw new Error(`当前项目中找不到单子 ${cmd.ticketId}`);

  if (cmd.command !== undefined && typeof cmd.command !== "string") {
    throw new Error("视觉采集命令必须是文本");
  }
  if (cmd.routes !== undefined && (!Array.isArray(cmd.routes) || cmd.routes.some(r => typeof r !== "string"))) {
    throw new Error("视觉采集页面路径必须是文本数组");
  }

  const command = (cmd.command ?? project.visualVerifyCommand ?? "").trim();
  if (!command) {
    throw new Error(
      "当前项目未配置视觉采集命令（visualVerifyCommand）；若已在 .flow/project.json 中声明，请先扫描并授权导入项目配置。",
    );
  }

  const timeoutMs = resolveVisualVerifyTimeoutMs(cmd.timeoutMs);
  const resolvedSessionId = options?.sessionId ?? ticket.sessionId;
  const session = resolvedSessionId ? store.getAgentSession(resolvedSessionId) : undefined;
  const activeSession = session && session.projectId === project.id ? session : undefined;
  const worktree = resolveTargetWorktree(
    store,
    project.id,
    cmd.worktreeId,
    ticket.worktreeId,
    activeSession?.worktreeId,
  );

  const visualDirRel = visualReviewDirForTicket(ticket.id);
  const visualDirAbs = ensureSafeVisualReviewDir(worktree.path, visualDirRel);
  if (project.isGitRepo) {
    ensureVisualReviewGitExclude(worktree.path);
  }

  const env = buildVisualVerifyEnv({
    project,
    ticket,
    worktree,
    visualDirRel,
    visualDirAbs,
    routes: cmd.routes,
    phase: options?.phase,
  });

  const controller = new AbortController();
  const externalSignal = options?.signal;
  const onExternalAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(externalSignal?.reason ?? new Error("视觉采集命令已取消"));
    }
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const runner = options?.runner ?? runCommand;
  const startedMs = Date.now();
  let cmdResult: CommandResult;
  try {
    cmdResult = await runner(worktree.path, command, controller.signal, timeoutMs, {
      maxOutputChars: VISUAL_VERIFY_MAX_OUTPUT_CHARS,
      env,
    });
  } finally {
    externalSignal?.removeEventListener("abort", onExternalAbort);
    options?.onWorktreeChanged?.(worktree.id);
  }

  const durationMs = Math.max(0, Date.now() - startedMs);
  externalSignal?.throwIfAborted();

  const skipMount = options?.skipMount ?? options?.phase === "before";
  let capture: AutoCaptureTicketVisualReviewResult = {
    worktreeId: worktree.id,
    createdItems: [],
    updatedItems: [],
    capturedCount: 0,
    skippedCount: 0,
  };
  if (!skipMount) {
    try {
      capture = await autoCaptureTicketVisualReview(store, {
        projectId: project.id,
        ticketId: ticket.id,
        worktreeId: worktree.id,
        sessionId: activeSession?.id,
        priorMessageIds: options?.priorMessageIds,
      });
    } catch (err) {
      if (cmdResult.ok) throw err;
    }
  }

  return {
    projectId: project.id,
    ticketId: ticket.id,
    worktreeId: worktree.id,
    command,
    visualDir: visualDirRel,
    ok: cmdResult.ok,
    exitCode: cmdResult.exitCode,
    durationMs,
    stdout: cleanVerifyOutput(cmdResult.stdout).trim(),
    stderr: cleanVerifyOutput(cmdResult.stderr).trim(),
    ...(cmdResult.timedOut ? { timedOut: true } : {}),
    ...(cmdResult.truncated ? { truncated: true } : {}),
    createdItems: capture.createdItems,
    updatedItems: capture.updatedItems,
    capturedCount: capture.capturedCount,
    skippedCount: capture.skippedCount,
  };
}
