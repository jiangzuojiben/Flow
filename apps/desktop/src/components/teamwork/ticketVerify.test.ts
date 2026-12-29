import { describe, expect, it } from "vitest";
import type { AppStateSnapshot, ProjectRecord, TeamTicketRecord, WorktreeRecord } from "@flow/shared";
import { findTicketVerification, resolveTicketVerifyReadiness } from "./ticketVerify";

const project: ProjectRecord = {
  id: "proj-1",
  name: "Demo",
  repoPath: "/repo",
  defaultBranch: "main",
  isGitRepo: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const wt: WorktreeRecord = {
  id: "wt-1",
  projectId: "proj-1",
  name: "epic-e-15",
  branch: "flow/epic-e-15",
  path: "/repo/.worktrees/epic-e-15",
  baseRef: "main",
  baseCommit: "abc123",
  isMainCheckout: false,
  status: "ready",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const baseTicket: TeamTicketRecord = {
  id: "E-15-T3",
  epicId: "E-15",
  projectId: "proj-1",
  title: "实现单子验收运行器",
  priority: "P1",
  status: "in_review",
  useCase: "一键执行 verifyCommand",
  dependsOn: [],
  acceptance: [{ id: "c1", text: "验证通过", checked: false }],
  verifyCommand: "npm run test:unit",
  worktreeId: "wt-1",
  branch: "flow/epic-e-15",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("ticketVerify frontend helpers", () => {
  it("finds the latest persisted verification record from snapshot", () => {
    const snap = {
      ticketVerifications: [
        {
          projectId: "proj-1",
          ticketId: "E-15-T3",
          worktreeId: "wt-1",
          branch: "flow/epic-e-15",
          command: "npm run test:unit",
          status: "passed",
          source: "autorun",
          exitCode: 0,
          durationMs: 1200,
          startedAt: "2026-01-01T00:00:00.000Z",
          finishedAt: "2026-01-01T00:00:01.200Z",
          summary: "Tests 5 passed (5)",
          outputLog: "Tests 5 passed (5)",
        },
      ],
    } satisfies Pick<AppStateSnapshot, "ticketVerifications">;

    expect(findTicketVerification(snap, "proj-1", "E-15-T3")?.status).toBe("passed");
    expect(findTicketVerification(snap, "proj-1", "E-15-T9")).toBeUndefined();
  });

  it("reports clear readiness hints when verifyCommand is empty or worktree is missing/mismatched", () => {
    const snap = { projects: [project], worktrees: [wt] };

    expect(resolveTicketVerifyReadiness(baseTicket, snap)).toEqual({
      ready: true,
      command: "npm run test:unit",
      worktree: wt,
    });

    const emptyCmd = resolveTicketVerifyReadiness({ ...baseTicket, verifyCommand: "   " }, snap);
    expect(emptyCmd.ready).toBe(false);
    expect(emptyCmd.reason).toContain("未配置验收命令");

    const unbound = resolveTicketVerifyReadiness({ ...baseTicket, worktreeId: undefined }, snap);
    expect(unbound.ready).toBe(false);
    expect(unbound.reason).toContain("尚未绑定工作树");

    const missingWt = resolveTicketVerifyReadiness(baseTicket, { projects: [project], worktrees: [] });
    expect(missingWt.ready).toBe(false);
    expect(missingWt.reason).toContain("绑定的工作树已不存在");

    const missingDir = resolveTicketVerifyReadiness(baseTicket, snap, { missingWorktree: true });
    expect(missingDir.ready).toBe(false);
    expect(missingDir.reason).toContain("目录不存在");

    const wrongBranch = resolveTicketVerifyReadiness(
      { ...baseTicket, branch: "flow/other-branch" },
      snap,
    );
    expect(wrongBranch.ready).toBe(false);
    expect(wrongBranch.reason).toContain("不一致");
  });
});
