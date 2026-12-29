import type {
  AppStateSnapshot,
  TeamTicketRecord,
  TicketVerificationRecord,
  TicketVerificationStatus,
  WorktreeRecord,
} from "@flow/shared";
import { flow } from "../../workbench/actions";

export interface TicketVerifyReadiness {
  ready: boolean;
  command: string;
  worktree?: WorktreeRecord;
  reason?: string;
}

export const TICKET_VERIFY_STATUS_LABELS: Record<TicketVerificationStatus, string> = {
  running: "运行中",
  passed: "已通过",
  failed: "未通过",
  timeout: "执行超时",
  cancelled: "已取消",
};

export function findTicketVerification(
  snapshot: Pick<AppStateSnapshot, "ticketVerifications">,
  projectId: string,
  ticketId: string,
): TicketVerificationRecord | undefined {
  return snapshot.ticketVerifications?.find(
    item => item.projectId === projectId && item.ticketId === ticketId,
  );
}

export function resolveTicketVerifyReadiness(
  ticket: TeamTicketRecord,
  snapshot: Pick<AppStateSnapshot, "projects" | "worktrees">,
  options?: {
    worktree?: WorktreeRecord;
    missingWorktree?: boolean;
    commandOverride?: string;
  },
): TicketVerifyReadiness {
  const command = (options?.commandOverride ?? ticket.verifyCommand ?? "").trim();
  if (!command) {
    return {
      ready: false,
      command: "",
      reason: "当前单子未配置验收命令（verifyCommand），请先补充验收命令后再运行。",
    };
  }

  const project = snapshot.projects.find(p => p.id === ticket.projectId);
  const worktree = ticket.worktreeId
    ? snapshot.worktrees.find(w => w.id === ticket.worktreeId && w.projectId === ticket.projectId)
    : options?.worktree && options.worktree.projectId === ticket.projectId
      ? options.worktree
      : undefined;

  if (!ticket.worktreeId && !worktree) {
    return {
      ready: false,
      command,
      reason: "当前单子尚未绑定工作树，请先认领单子或启动自动连跑后再执行验收命令。",
    };
  }
  if (!worktree) {
    return {
      ready: false,
      command,
      reason: "当前单子绑定的工作树已不存在，请重新认领或检查工作树后再执行。",
    };
  }
  if (worktree.status === "archived") {
    return {
      ready: false,
      command,
      worktree,
      reason: "目标工作树已归档，无法执行验收命令。",
    };
  }
  if (options?.missingWorktree) {
    return {
      ready: false,
      command,
      worktree,
      reason: "单子工作树目录不存在，无法执行验收命令。",
    };
  }
  if (project?.isGitRepo && ticket.branch && worktree.branch !== ticket.branch) {
    return {
      ready: false,
      command,
      worktree,
      reason: `目标工作树分支（${worktree.branch}）与单子分支（${ticket.branch}）不一致，无法执行验收命令。`,
    };
  }
  return { ready: true, command, worktree };
}

export function runTicketVerify(params: {
  projectId: string;
  ticketId: string;
  worktreeId?: string;
  command?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}) {
  const { signal, ...rest } = params;
  return flow().dispatchCommand(
    {
      type: "ticket.verify.run",
      ...rest,
      action: "run",
    },
    signal,
  );
}

export function cancelTicketVerify(projectId: string, ticketId: string) {
  return flow().dispatchCommand({
    type: "ticket.verify.run",
    projectId,
    ticketId,
    action: "cancel",
  });
}
