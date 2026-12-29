import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type {
  FlowCommand,
  ProjectRecord,
  TeamTicketRecord,
  TicketVerificationRecord,
  TicketVerificationSource,
  TicketVerificationStatus,
  WorktreeRecord,
} from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { runCommand, type CommandResult } from "../workflow/runCommand.js";

type VerifyRunCommand = Extract<FlowCommand, { type: "ticket.verify.run" }>;

const ANSI_PATTERN = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g;
const CONTROL_PATTERN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const DIVIDER_LINE_PATTERN = /^[\u23af\u2500\u2501\-=_*\s[\]0-9/]+$/;
const FAILURE_LINE_PATTERN = /(?:^FAIL\b|AssertionError|TypeError|ReferenceError|SyntaxError|\berror TS\d+|\bError:|\bERR_)/;
const SUCCESS_SUMMARY_PATTERN = /(?:^Test Files\b|^Tests\b|^PASS\b|\bpassed\b|\btest result:\s*ok\b|\bran \d+ test|^[✓✔]\s)/i;
const TRUNCATED_PREFIX = "…[输出过长，前文已截断]\n";

export const TICKET_VERIFY_DEFAULT_TIMEOUT_MS = 180_000;
export const TICKET_VERIFY_MIN_TIMEOUT_MS = 200;
export const TICKET_VERIFY_MAX_TIMEOUT_MS = 600_000;
export const TICKET_VERIFY_MAX_LOG_CHARS = 12_000;
export const TICKET_VERIFY_STREAM_CAPTURE_CHARS = 16_000;

function ticketKey(projectId: string, ticketId: string): string {
  return `${projectId}:${ticketId}`;
}

export function cleanVerifyOutput(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_PATTERN, "")
    .replace(CONTROL_PATTERN, "");
}

export function formatVerifyFailureLog(stderr: string, stdout: string, maxChars = 3000): string {
  const errText = cleanVerifyOutput(stderr).trim();
  const outText = cleanVerifyOutput(stdout).trim();
  const sections: string[] = [];
  if (errText) sections.push(`[stderr]\n${errText}`);
  if (outText) sections.push(`[stdout]\n${outText}`);
  const combined = sections.join("\n\n").trim();
  if (!combined) return "(命令未输出详细错误日志)";
  if (combined.length <= maxChars) return combined;
  return `…[前文已截断]\n${combined.slice(-maxChars)}`;
}

export function formatVerifyOutputLog(
  stdout: string,
  stderr: string,
  options?: { maxChars?: number; alreadyTruncated?: boolean },
): { outputLog: string; truncated: boolean } {
  const maxChars = Math.max(256, Math.floor(options?.maxChars ?? TICKET_VERIFY_MAX_LOG_CHARS));
  const outText = cleanVerifyOutput(stdout).trim();
  const errText = cleanVerifyOutput(stderr).trim();
  let combined = "";
  if (outText && errText) {
    // Keep stderr at the tail so front-truncation preserves failure stack traces.
    combined = `[stdout]\n${outText}\n\n[stderr]\n${errText}`;
  } else {
    combined = outText || errText;
  }
  if (!combined) {
    return { outputLog: "", truncated: false };
  }
  const truncated = Boolean(options?.alreadyTruncated) || combined.length > maxChars;
  if (!truncated) {
    return { outputLog: combined, truncated: false };
  }
  const budget = Math.max(1, maxChars - TRUNCATED_PREFIX.length);
  const tail = combined.length > budget ? combined.slice(-budget) : combined;
  return {
    outputLog: `${TRUNCATED_PREFIX}${tail}`,
    truncated: true,
  };
}

export function summarizeVerifyFailure(stderr: string, stdout: string, maxChars = 240): string {
  const raw = cleanVerifyOutput(stderr).trim() || cleanVerifyOutput(stdout).trim();
  if (!raw) return "";
  const lines = raw
    .split("\n")
    .map(line => line.replace(/\s+/g, " ").trim())
    .filter(line => line.length > 0 && !DIVIDER_LINE_PATTERN.test(line));
  if (!lines.length) return "";
  const hitIndex = lines.findIndex(line => FAILURE_LINE_PATTERN.test(line));
  const picked = hitIndex >= 0 ? lines.slice(hitIndex, hitIndex + 3) : lines.slice(-3);
  const joined = picked.join(" | ");
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined;
}

export function summarizeVerifySuccess(stdout: string, stderr: string, maxChars = 240): string {
  const raw = cleanVerifyOutput(stdout).trim() || cleanVerifyOutput(stderr).trim();
  if (!raw) return "验收命令执行通过";
  const lines = raw
    .split("\n")
    .map(line => line.replace(/\s+/g, " ").trim())
    .filter(line => line.length > 0 && !DIVIDER_LINE_PATTERN.test(line));
  if (!lines.length) return "验收命令执行通过";
  const matched = lines.filter(line => SUCCESS_SUMMARY_PATTERN.test(line));
  const picked = matched.length ? matched.slice(-3) : lines.slice(-2);
  const joined = picked.join(" | ");
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined;
}

function formatTimeoutLabel(timeoutMs: number): string {
  return timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
}

function summarizeVerifyResult(
  status: Exclude<TicketVerificationStatus, "running">,
  stdout: string,
  stderr: string,
  exitCode: number | undefined,
  timeoutMs: number,
): string {
  if (status === "passed") {
    return summarizeVerifySuccess(stdout, stderr);
  }
  if (status === "cancelled") {
    return "验收命令已取消";
  }
  if (status === "timeout") {
    const detail = summarizeVerifyFailure(stderr, stdout);
    const label = formatTimeoutLabel(timeoutMs);
    return detail && !detail.includes("超时")
      ? `验收命令执行超时（${label}）：${detail}`
      : `验收命令执行超时（${label}）`;
  }
  const detail = summarizeVerifyFailure(stderr, stdout);
  return detail || `验收命令执行失败（退出码 ${exitCode ?? 1}）`;
}

export interface TicketVerifyServiceOptions {
  runCommand?: typeof runCommand;
  maxLogChars?: number;
  defaultTimeoutMs?: number;
  onWorktreeChanged?: (worktreeId: string) => void;
}

export interface AutoRunVerifyParams {
  project: ProjectRecord;
  ticket: TeamTicketRecord;
  worktree: WorktreeRecord;
  command: string;
  signal: AbortSignal;
  timeoutMs?: number;
  runner?: typeof runCommand;
}

export interface AutoRunVerifyOutcome {
  commandResult?: CommandResult;
  verification: TicketVerificationRecord;
  cancelled: boolean;
}

interface ActiveVerifyTask {
  worktreeId: string;
  controller: AbortController;
  promise: Promise<TicketVerificationRecord>;
}

export class TicketVerifyService {
  private readonly active = new Map<string, ActiveVerifyTask>();
  private readonly runCommandFn: typeof runCommand;
  private readonly maxLogChars: number;
  private readonly defaultTimeoutMs: number;
  private readonly onWorktreeChanged?: (worktreeId: string) => void;
  private closing = false;

  constructor(
    private readonly store: FlowSqliteStore,
    options?: TicketVerifyServiceOptions,
  ) {
    this.runCommandFn = options?.runCommand ?? runCommand;
    this.maxLogChars = Math.max(256, Math.floor(options?.maxLogChars ?? TICKET_VERIFY_MAX_LOG_CHARS));
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? TICKET_VERIFY_DEFAULT_TIMEOUT_MS;
    this.onWorktreeChanged = options?.onWorktreeChanged;
  }

  isWorktreeBusy(worktreeId: string): boolean {
    for (const item of this.active.values()) {
      if (item.worktreeId === worktreeId) return true;
    }
    return false;
  }

  isTicketBusy(projectId: string, ticketId: string): boolean {
    return this.active.has(ticketKey(projectId, ticketId));
  }

  resolveTimeoutMs(raw?: number): number {
    if (raw === undefined) return this.defaultTimeoutMs;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
      throw new Error("验收命令超时时间必须为正数（毫秒）");
    }
    return Math.min(
      TICKET_VERIFY_MAX_TIMEOUT_MS,
      Math.max(TICKET_VERIFY_MIN_TIMEOUT_MS, Math.round(raw)),
    );
  }

  resolveTargetWorktree(
    project: ProjectRecord,
    ticket: TeamTicketRecord,
    requestedWorktreeId?: string,
  ): WorktreeRecord {
    let wt: WorktreeRecord | undefined;
    if (requestedWorktreeId !== undefined) {
      const wtId = typeof requestedWorktreeId === "string" ? requestedWorktreeId.trim() : "";
      if (!wtId) {
        throw new Error("请指定有效的工作树");
      }
      wt = this.store.getWorktree(wtId);
      if (!wt) {
        throw new Error("找不到指定的工作树，请先确认工作树是否存在");
      }
      if (wt.projectId !== project.id) {
        throw new Error("指定的工作树不属于当前项目，无法执行验收命令");
      }
      if (ticket.worktreeId && ticket.worktreeId !== wt.id) {
        throw new Error("指定的工作树与当前单子绑定的工作树不一致，无法执行验收命令");
      }
    } else {
      if (!ticket.worktreeId) {
        throw new Error("当前单子尚未绑定工作树，请先认领单子或启动自动连跑后再执行验收命令");
      }
      wt = this.store.getWorktree(ticket.worktreeId);
      if (!wt || wt.projectId !== project.id) {
        throw new Error("当前单子绑定的工作树已不存在，请重新认领或检查工作树后再执行验收命令");
      }
    }

    if (wt.status === "archived") {
      throw new Error("目标工作树已归档，无法执行验收命令");
    }
    let stat;
    try {
      stat = statSync(wt.path);
    } catch {
      throw new Error("单子工作树目录不存在，无法执行验收命令");
    }
    if (!stat.isDirectory()) {
      throw new Error("单子工作树路径不是有效目录，无法执行验收命令");
    }
    if (project.isGitRepo && !wt.isMainCheckout && !existsSync(join(wt.path, ".git"))) {
      throw new Error("单子工作树 Git 元数据缺失，无法执行验收命令");
    }
    if (project.isGitRepo && ticket.branch && wt.branch !== ticket.branch) {
      throw new Error(`目标工作树分支（${wt.branch}）与单子分支（${ticket.branch}）不一致，无法执行验收命令`);
    }
    return wt;
  }

  private persistSafe(record: TicketVerificationRecord, eventType: string): TicketVerificationRecord {
    try {
      return this.store.upsertTicketVerification(record, eventType);
    } catch {
      // Ignore if parent project was concurrently removed
      return record;
    }
  }

  async cancel(projectId: string, ticketId: string): Promise<{
    verification?: TicketVerificationRecord;
    cancelled: boolean;
  }> {
    const key = ticketKey(projectId, ticketId);
    const active = this.active.get(key);
    if (!active) {
      return {
        verification: this.store.getTicketVerification(projectId, ticketId),
        cancelled: false,
      };
    }
    if (!active.controller.signal.aborted) {
      active.controller.abort(new Error("验收命令已取消"));
    }
    const verification = await active.promise;
    return { verification, cancelled: true };
  }

  async run(
    cmd: VerifyRunCommand,
    externalSignal?: AbortSignal,
  ): Promise<{ verification?: TicketVerificationRecord; cancelled?: boolean }> {
    if (cmd.action === "cancel") {
      return this.cancel(cmd.projectId, cmd.ticketId);
    }
    if (cmd.action !== undefined && cmd.action !== "run") {
      throw new Error("无效的验证操作类型");
    }
    if (this.closing) {
      throw new Error("服务正在关闭，无法执行验收命令");
    }
    const project = this.store.getProject(cmd.projectId);
    if (!project) {
      throw new Error("找不到项目");
    }
    const ticket = this.store.getTeamTicket(cmd.projectId, cmd.ticketId);
    if (!ticket) {
      throw new Error(`找不到单子 ${cmd.ticketId}`);
    }
    if (cmd.command !== undefined && typeof cmd.command !== "string") {
      throw new Error("验收命令必须为文本");
    }
    const command = (cmd.command ?? ticket.verifyCommand ?? "").trim();
    if (!command) {
      throw new Error("当前单子未配置验收命令（verifyCommand），请先填写验收命令后再运行");
    }
    const timeoutMs = this.resolveTimeoutMs(cmd.timeoutMs);
    const worktree = this.resolveTargetWorktree(project, ticket, cmd.worktreeId);
    const key = ticketKey(project.id, ticket.id);
    if (this.active.has(key)) {
      throw new Error("该单子正在执行验收命令，请等待完成或先取消当前验证");
    }

    const { verification } = await this.executeTracked({
      project,
      ticket,
      worktree,
      command,
      source: "manual",
      timeoutMs,
      externalSignal,
      runner: this.runCommandFn,
    });
    return {
      verification,
      ...(verification.status === "cancelled" ? { cancelled: true } : {}),
    };
  }

  async runForAutoRun(params: AutoRunVerifyParams): Promise<AutoRunVerifyOutcome> {
    const command = params.command.trim();
    const timeoutMs = this.resolveTimeoutMs(params.timeoutMs);
    const key = ticketKey(params.project.id, params.ticket.id);
    const existing = this.active.get(key);
    if (existing) {
      existing.controller.abort(new Error("自动连跑已接管验收命令执行"));
      await existing.promise.catch(() => {});
    }
    const result = await this.executeTracked({
      project: params.project,
      ticket: params.ticket,
      worktree: params.worktree,
      command,
      source: "autorun",
      timeoutMs,
      externalSignal: params.signal,
      runner: params.runner ?? this.runCommandFn,
    });
    return {
      commandResult: result.commandResult,
      verification: result.verification,
      cancelled: result.verification.status === "cancelled",
    };
  }

  private async executeTracked(params: {
    project: ProjectRecord;
    ticket: TeamTicketRecord;
    worktree: WorktreeRecord;
    command: string;
    source: TicketVerificationSource;
    timeoutMs: number;
    externalSignal?: AbortSignal;
    runner: typeof runCommand;
  }): Promise<{ commandResult?: CommandResult; verification: TicketVerificationRecord }> {
    const { project, ticket, worktree, command, source, timeoutMs, externalSignal, runner } = params;
    const key = ticketKey(project.id, ticket.id);
    const controller = new AbortController();
    const onExternalAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(externalSignal?.reason ?? new Error("验收命令已取消"));
      }
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const baseRecord: Omit<TicketVerificationRecord, "status" | "outputLog"> = {
      projectId: project.id,
      ticketId: ticket.id,
      worktreeId: worktree.id,
      ...(project.isGitRepo ? { branch: worktree.branch } : {}),
      command,
      source,
      startedAt,
    };

    this.persistSafe(
      {
        ...baseRecord,
        status: "running",
        outputLog: "",
      },
      "ticket.verify.started",
    );

    let commandResult: CommandResult | undefined;
    let settled = false;
    const promise = (async (): Promise<TicketVerificationRecord> => {
      try {
        const res = await runner(
          worktree.path,
          command,
          controller.signal,
          timeoutMs,
          { maxOutputChars: TICKET_VERIFY_STREAM_CAPTURE_CHARS },
        );
        commandResult = res;
        this.onWorktreeChanged?.(worktree.id);
        const finishedMs = Date.now();
        const finishedAt = new Date(finishedMs).toISOString();
        const durationMs = Math.max(0, finishedMs - startedMs);

        if (controller.signal.aborted || this.closing) {
          const { outputLog, truncated } = formatVerifyOutputLog(res.stdout, res.stderr, {
            maxChars: this.maxLogChars,
            alreadyTruncated: res.truncated,
          });
          return this.persistSafe(
            {
              ...baseRecord,
              status: "cancelled",
              durationMs,
              finishedAt,
              summary: this.closing ? "服务正在关闭，验收命令已中断" : "验收命令已取消",
              outputLog,
              ...(truncated ? { truncated: true } : {}),
            },
            "ticket.verify.finished",
          );
        }

        const isTimedOut = Boolean(res.timedOut) || (!res.ok && res.stderr.includes("命令执行超时"));
        const status: Exclude<TicketVerificationStatus, "running"> = res.ok
          ? "passed"
          : isTimedOut
            ? "timeout"
            : "failed";
        const { outputLog, truncated } = formatVerifyOutputLog(res.stdout, res.stderr, {
          maxChars: this.maxLogChars,
          alreadyTruncated: res.truncated,
        });
        const summary = summarizeVerifyResult(status, res.stdout, res.stderr, res.exitCode, timeoutMs);
        return this.persistSafe(
          {
            ...baseRecord,
            status,
            exitCode: res.exitCode,
            durationMs,
            finishedAt,
            summary,
            outputLog,
            ...(truncated ? { truncated: true } : {}),
          },
          "ticket.verify.finished",
        );
      } catch (err) {
        this.onWorktreeChanged?.(worktree.id);
        const finishedMs = Date.now();
        const finishedAt = new Date(finishedMs).toISOString();
        const durationMs = Math.max(0, finishedMs - startedMs);

        if (controller.signal.aborted || this.closing) {
          return this.persistSafe(
            {
              ...baseRecord,
              status: "cancelled",
              durationMs,
              finishedAt,
              summary: this.closing ? "服务正在关闭，验收命令已中断" : "验收命令已取消",
              outputLog: "",
            },
            "ticket.verify.finished",
          );
        }

        const message = err instanceof Error ? err.message : String(err);
        const { outputLog, truncated } = formatVerifyOutputLog("", message, {
          maxChars: this.maxLogChars,
        });
        return this.persistSafe(
          {
            ...baseRecord,
            status: "failed",
            exitCode: 1,
            durationMs,
            finishedAt,
            summary: summarizeVerifyFailure(message, "") || "验收命令执行失败",
            outputLog,
            ...(truncated ? { truncated: true } : {}),
          },
          "ticket.verify.finished",
        );
      } finally {
        settled = true;
        externalSignal?.removeEventListener("abort", onExternalAbort);
        if (this.active.get(key)?.controller === controller) {
          this.active.delete(key);
        }
      }
    })();

    if (!settled) {
      this.active.set(key, { worktreeId: worktree.id, controller, promise });
    }
    const verification = await promise;
    return { commandResult, verification };
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const item of this.active.values()) {
      if (!item.controller.signal.aborted) {
        item.controller.abort(new Error("服务正在关闭"));
      }
    }
    await Promise.allSettled(Array.from(this.active.values(), item => item.promise));
    this.active.clear();
  }
}
