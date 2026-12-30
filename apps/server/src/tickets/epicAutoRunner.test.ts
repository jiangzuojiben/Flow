import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  BRANCH_SLUG_MAX_LENGTH,
  BRANCH_STEM_MAX_LENGTH,
  buildEpicWorkspaceNaming,
  buildTicketWorkspaceNaming,
  DEFAULT_AGENTS,
  formatTicketBranchName,
  isValidBranchSlug,
  sanitizeBranchSlug,
  validateBranchSlug,
  WORKSPACE_TITLE_MAX_LENGTH,
  type ProjectRecord,
  type WorktreeRecord,
} from "@flow/shared";
import type { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import { FlowSqliteStore } from "../db/sqliteStore.js";
import { GitWorktreeManager } from "../git/worktreeManager.js";
import { createFlowServer } from "../server.js";
import { resolveIsolatedAutoPolicy, type AgentSessionService } from "../sessions/agentSessionService.js";
import {
  EpicAutoRunner,
  formatVerifyFailureLog,
  isWindowsCodexSandboxed,
  summarizeVerifyFailure,
} from "./epicAutoRunner.js";
import { parseProposal } from "./ticketData.js";
import type { TicketData, TicketRepository } from "./ticketRepository.js";
import { TicketService } from "./ticketService.js";

describe("summarizeVerifyFailure", () => {
  it("strips ANSI color codes and extracts failing Vitest details", () => {
    const stderr = [
      "\x1b[31m⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯\x1b[39m",
      "",
      "\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m apps/server/src/sessions/catalogTranscripts.test.ts > DSH log",
      "\x1b[31mAssertionError\x1b[39m: expected undefined to deeply equal [ '你好', '已检查' ]",
      " ❯ apps/server/src/sessions/catalogTranscripts.test.ts:110:73",
      "\x1b[31m⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯\x1b[39m",
    ].join("\n");

    const summary = summarizeVerifyFailure(stderr, "");
    expect(summary).not.toContain("\x1b");
    expect(summary).toContain("FAIL apps/server/src/sessions/catalogTranscripts.test.ts");
    expect(summary).toContain("AssertionError: expected undefined");
  });

  it("falls back to stdout tail when stderr is empty", () => {
    const stdout = [
      "building packages...",
      "\x1b[31merror TS2307\x1b[39m: Cannot find module '@flow/shared'",
    ].join("\n");

    expect(summarizeVerifyFailure("", stdout)).toBe(
      "error TS2307: Cannot find module '@flow/shared'"
    );
  });
});

describe("epic auto-run restart recovery & session status projection", () => {
  it("marks interrupted epic auto-runs as paused and exposes aborted lastMessageStatus across restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-epic-recover-"));
    const dataDir = join(root, "data");
    const repoDir = mkdtempSync(join(root, "repo-"));
    try {
      const now = new Date().toISOString();
      const first = await createFlowServer({ dataDir, port: 0 });
      let projectId = "";
      try {
        const imported = await first.executeCommand({
          type: "project.import",
          repoPath: repoDir,
          name: "Demo",
        });
        projectId = imported.project.id;
        const worktreeId = imported.mainWorktree.id;

        first.store.insertAgentSession({
          id: "sess-1",
          projectId,
          worktreeId,
          title: "[E-01-T1] 测试中断恢复",
          providerId: "codex",
          surface: "chat",
          policy: "worktree_write",
          status: "running",
          createdAt: now,
          updatedAt: now,
        });
        first.store.insertSessionMessage({
          id: "msg-1",
          sessionId: "sess-1",
          role: "assistant",
          source: "chat",
          content: "正在执行检查…",
          toolEvents: [],
          status: "streaming",
          createdAt: now,
        });
        first.store.upsertEpicAutoRun({
          epicId: "E-01",
          projectId,
          worktreeId,
          branch: "flow/epic-e-01-abc123",
          status: "running",
          activeTicketId: "E-01-T1",
          activeSessionId: "sess-1",
          completedTicketIds: [],
          updatedAt: now,
        });
      } finally {
        await first.close();
      }

      const restarted = await createFlowServer({ dataDir, port: 0 });
      try {
        const snap = restarted.store.getSnapshot();
        const session = snap.agentSessions.find(s => s.id === "sess-1");
        expect(session?.status).toBe("idle");
        expect(session?.lastMessageStatus).toBe("aborted");

        const run = snap.epicAutoRuns?.find(r => r.projectId === projectId && r.epicId === "E-01");
        expect(run).toMatchObject({
          status: "paused",
          activeTicketId: "E-01-T1",
          activeSessionId: "sess-1",
        });
        expect(run?.lastError).toContain("服务重启");
      } finally {
        await restarted.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });
});

describe("isolated worktree permissions & verify self-healing", () => {
  it("resolves isolated full-access only when explicitly enabled and requires confirmation in settings", async () => {
    expect(resolveIsolatedAutoPolicy(DEFAULT_AGENTS, "codex")).toBe("worktree_write");
    expect(resolveIsolatedAutoPolicy({ ...DEFAULT_AGENTS, isolatedAutoFullAccess: true }, "codex")).toBe("full-access");
    expect(resolveIsolatedAutoPolicy({ ...DEFAULT_AGENTS, isolatedAutoFullAccess: true }, "mock")).toBe("worktree_write");

    expect(isWindowsCodexSandboxed("codex", "worktree_write", "win32")).toBe(true);
    expect(isWindowsCodexSandboxed("codex", "auto", "win32")).toBe(true);
    expect(isWindowsCodexSandboxed("codex", "full-access", "win32")).toBe(false);
    expect(isWindowsCodexSandboxed("codex", "worktree_write", "linux")).toBe(false);
    expect(isWindowsCodexSandboxed("antigravity", "auto", "win32")).toBe(false);

    const log = formatVerifyFailureLog("\x1b[31mFAIL foo.test.ts\x1b[39m", "out line");
    expect(log).toContain("[stderr]\nFAIL foo.test.ts");
    expect(log).toContain("[stdout]\nout line");

    const root = mkdtempSync(join(tmpdir(), "flow-isolated-perm-"));
    try {
      const server = await createFlowServer({ dataDir: join(root, "data"), port: 0 });
      try {
        await expect(
          server.executeCommand({
            type: "agents.update",
            change: { kind: "defaults", patch: { isolatedAutoFullAccess: true } },
            confirmFullAccess: false,
          })
        ).rejects.toThrow("完全访问需要单独确认");

        const enabled = await server.executeCommand({
          type: "agents.update",
          change: { kind: "defaults", patch: { isolatedAutoFullAccess: true } },
          confirmFullAccess: true,
        });
        expect(enabled.settings.isolatedAutoFullAccess).toBe(true);

        const disabled = await server.executeCommand({
          type: "agents.update",
          change: { kind: "defaults", patch: { isolatedAutoFullAccess: false } },
        });
        expect(disabled.settings.isolatedAutoFullAccess).toBe(false);
      } finally {
        await server.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });

  it("feeds failed verifyCommand logs back to the session for automatic self-healing before completing", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-verify-heal-"));
    const repoDir = mkdtempSync(join(root, "repo-"));
    try {
      const server = await createFlowServer({ dataDir: join(root, "data"), port: 0 });
      try {
        const imported = await server.executeCommand({
          type: "project.import",
          repoPath: repoDir,
          name: "HealDemo",
        });
        const projectId = imported.project.id;
        const published = await server.executeCommand({
          type: "ticket.split.publish",
          projectId,
          epicTitle: "自愈测试",
          epicSummary: "验收失败自动回传日志修复",
          tickets: [
            {
              tempKey: "T1",
              title: "自动修复验证失败",
              priority: "P1",
              useCase: "第一次验证失败后自动反馈给会话修复，第二次通过",
              dependsOn: [],
              acceptance: ["验收通过"],
              verifyCommand: "npm run test:unit",
              agentSpec: { providerId: "mock" },
            },
          ],
        });

        let calls = 0;
        const runVerifyCommand = vi.fn(async () => {
          calls += 1;
          if (calls === 1) {
            return {
              ok: false,
              exitCode: 1,
              stdout: "",
              stderr: "FAIL demo.test.ts\nAssertionError: expected 1 to be 2",
            };
          }
          return { ok: true, exitCode: 0, stdout: "ok", stderr: "" };
        });

        const runner = new EpicAutoRunner(
          server.store,
          server.tickets,
          server.worktrees,
          server.sessions,
          // @ts-expect-error internal registry is read from sessions' adapter registry
          server.sessions.adapters,
          { onStateChanged: () => {} },
          { maxVerifyRetries: 2, runVerifyCommand },
        );
        try {
          runner.start({ projectId, epicId: published.epic.id });
          const deadline = Date.now() + 15_000;
          while (Date.now() < deadline) {
            const current = runner.list().find(r => r.epicId === published.epic.id);
            if (current && current.status !== "running") break;
            await new Promise(r => setTimeout(r, 60));
          }
          const finalRun = runner.list().find(r => r.epicId === published.epic.id);
          expect(finalRun?.status).toBe("completed");
          expect(runVerifyCommand).toHaveBeenCalledTimes(2);

          const ticket = server.store.getSnapshot().teamTickets.find(t => t.id === published.tickets[0].id);
          expect(ticket?.status).toBe("in_review");
          const verification = server.store.getSnapshot().ticketVerifications?.find(
            v => v.projectId === projectId && v.ticketId === published.tickets[0].id,
          );
          expect(verification).toMatchObject({
            projectId,
            ticketId: published.tickets[0].id,
            command: "npm run test:unit",
            status: "passed",
            source: "autorun",
            exitCode: 0,
          });
          expect(verification?.durationMs).toBeGreaterThanOrEqual(0);
          const msgs = ticket?.sessionId ? server.sessions.listMessages(ticket.sessionId) : [];
          const retryUserMsg = msgs.find(m => m.role === "user" && m.content.includes("第 1/2 次自动修复"));
          expect(retryUserMsg?.content).toContain("AssertionError: expected 1 to be 2");
        } finally {
          await runner.close();
        }
      } finally {
        await server.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });

  it("marks epic auto-run as failed after exhausting verifyCommand self-healing retries", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-verify-exhaust-"));
    const repoDir = mkdtempSync(join(root, "repo-"));
    try {
      const server = await createFlowServer({ dataDir: join(root, "data"), port: 0 });
      try {
        const imported = await server.executeCommand({
          type: "project.import",
          repoPath: repoDir,
          name: "ExhaustDemo",
        });
        const projectId = imported.project.id;
        const published = await server.executeCommand({
          type: "ticket.split.publish",
          projectId,
          epicTitle: "重试耗尽测试",
          epicSummary: "验收持续失败时最终标记失败",
          tickets: [
            {
              tempKey: "T1",
              title: "持续失败验收",
              priority: "P1",
              useCase: "多次自修仍失败则中止连跑并展示摘要",
              dependsOn: [],
              acceptance: ["验收通过"],
              verifyCommand: "npm run test:unit",
              agentSpec: { providerId: "mock" },
            },
          ],
        });

        const runVerifyCommand = vi.fn(async () => ({
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: "FAIL persistent.test.ts\nAssertionError: still broken",
        }));

        const runner = new EpicAutoRunner(
          server.store,
          server.tickets,
          server.worktrees,
          server.sessions,
          // @ts-expect-error internal registry is read from sessions' adapter registry
          server.sessions.adapters,
          { onStateChanged: () => {} },
          { maxVerifyRetries: 1, runVerifyCommand },
        );
        try {
          runner.start({ projectId, epicId: published.epic.id });
          const deadline = Date.now() + 15_000;
          while (Date.now() < deadline) {
            const current = runner.list().find(r => r.epicId === published.epic.id);
            if (current && current.status !== "running") break;
            await new Promise(r => setTimeout(r, 60));
          }
          const finalRun = runner.list().find(r => r.epicId === published.epic.id);
          expect(finalRun?.status).toBe("failed");
          expect(finalRun?.lastError).toContain("still broken");
          expect(runVerifyCommand).toHaveBeenCalledTimes(2);
          const verification = server.store.getSnapshot().ticketVerifications?.find(
            v => v.projectId === projectId && v.ticketId === published.tickets[0].id,
          );
          expect(verification).toMatchObject({
            projectId,
            ticketId: published.tickets[0].id,
            command: "npm run test:unit",
            status: "failed",
            source: "autorun",
            exitCode: 1,
          });
          expect(verification?.summary).toContain("still broken");
          expect(verification?.outputLog).toContain("FAIL persistent.test.ts");
        } finally {
          await runner.close();
        }
      } finally {
        await server.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });
});

function gitExec(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8", stdio: "pipe" }).trim();
}

describe("semantic branch and workspace naming", () => {
  it("validates and truncates branchSlug safely to protect Windows paths", () => {
    expect(isValidBranchSlug("login-auth")).toBe(true);
    expect(isValidBranchSlug("oauth2-v2")).toBe(true);
    expect(isValidBranchSlug("Login-Auth")).toBe(false);
    expect(isValidBranchSlug("bad_slug")).toBe(false);
    expect(isValidBranchSlug("中文")).toBe(false);
    expect(isValidBranchSlug("-leading")).toBe(false);
    expect(isValidBranchSlug("trailing-")).toBe(false);
    expect(isValidBranchSlug("double--dash")).toBe(false);
    expect(isValidBranchSlug("a".repeat(BRANCH_SLUG_MAX_LENGTH + 1))).toBe(false);

    expect(validateBranchSlug("  login-auth  ")).toBe("login-auth");
    expect(validateBranchSlug("")).toBeUndefined();
    expect(validateBranchSlug(undefined)).toBeUndefined();
    expect(() => validateBranchSlug("Invalid_Slug!")).toThrow(/仅允许小写字母、数字和连字符/);
    expect(() => validateBranchSlug("a".repeat(BRANCH_SLUG_MAX_LENGTH + 1))).toThrow(/不能超过/);

    const sanitized = sanitizeBranchSlug("Semantic_Branch_Naming_For_Very_Long_Windows_Path_Protection");
    expect(sanitized).toBeDefined();
    expect(sanitized!.length).toBeLessThanOrEqual(BRANCH_SLUG_MAX_LENGTH);
    expect(isValidBranchSlug(sanitized)).toBe(true);

    const parsed = parseProposal(JSON.stringify({
      epicTitle: "超长分支名规范",
      epicSummary: "校验自动清洗与截断",
      branchSlug: "Semantic_Branch_And_Worktree_Naming_Convention_Overflow_Test",
      tickets: [
        {
          tempKey: "T1",
          title: "子单",
          kind: "bug",
          branchSlug: "Fix_Auth_Token_Refresh_Timeout_Error_On_Windows_Platform",
          priority: "P1",
          useCase: "测试",
          dependsOn: [],
          acceptance: ["A", "B"],
        },
        {
          tempKey: "T2",
          title: "纯中文子单",
          branchSlug: "纯中文无英文",
          priority: "P2",
          useCase: "测试",
          dependsOn: [],
          acceptance: ["A", "B"],
        },
      ],
    }));
    expect(isValidBranchSlug(parsed.branchSlug)).toBe(true);
    expect(parsed.branchSlug!.length).toBeLessThanOrEqual(BRANCH_SLUG_MAX_LENGTH);
    expect(isValidBranchSlug(parsed.tickets[0].branchSlug)).toBe(true);
    expect(parsed.tickets[0].branchSlug!.length).toBeLessThanOrEqual(BRANCH_SLUG_MAX_LENGTH);
    expect(parsed.tickets[1].branchSlug).toBeUndefined();
  });

  it("infers epic category for all-bug vs mixed epics, handles Chinese fallback and truncates long titles", () => {
    const allBugChinese = buildEpicWorkspaceNaming(
      { id: "E-05", title: "修复登录白屏问题" },
      [{ kind: "bug" }, { kind: "bug" }],
    );
    expect(allBugChinese).toEqual({
      category: "bug",
      workspaceName: "bug/E-05 · 修复登录白屏问题",
      branchStem: "bug-e-05",
    });
    expect(formatTicketBranchName(allBugChinese.branchStem, "a1b2c3")).toBe("flow/bug-e-05-a1b2c3");

    const mixedEpic = buildEpicWorkspaceNaming(
      { id: "E-03", title: "支持 OAuth2 登录与 SSO 退出" },
      [{ kind: "bug" }, { kind: "feature" }],
    );
    expect(mixedEpic).toEqual({
      category: "feature",
      workspaceName: "feature/E-03 · 支持 OAuth2 登录与 SSO 退出",
      branchStem: "feature-e-03-oauth2-sso",
      slug: "oauth2-sso",
    });
    expect(formatTicketBranchName(mixedEpic.branchStem, "f9e8d7")).toBe(
      "flow/feature-e-03-oauth2-sso-f9e8d7",
    );

    const bugAndPolishEpic = buildEpicWorkspaceNaming(
      { id: "E-04", title: "修复 3 个样式问题" },
      [{ kind: "bug" }, { kind: "polish" }],
    );
    expect(bugAndPolishEpic).toEqual({
      category: "feature",
      workspaceName: "feature/E-04 · 修复 3 个样式问题",
      branchStem: "feature-e-04",
    });

    const emptyEpic = buildEpicWorkspaceNaming({ id: "E-06", title: "空母单" }, []);
    expect(emptyEpic.category).toBe("feature");

    const explicitSlugEpic = buildEpicWorkspaceNaming(
      { id: "E-07", title: "登录鉴权重构", branchSlug: "auth-refactor" },
      [{ kind: "feature" }],
    );
    expect(explicitSlugEpic).toEqual({
      category: "feature",
      workspaceName: "feature/E-07 · 登录鉴权重构",
      branchStem: "feature-e-07-auth-refactor",
      slug: "auth-refactor",
    });

    const longChineseTitle = "超长中文母单标题测试".repeat(8);
    const longChineseNaming = buildEpicWorkspaceNaming(
      { id: "E-08", title: longChineseTitle },
      [{ kind: "bug" }],
    );
    expect(longChineseNaming.branchStem).toBe("bug-e-08");
    const displayedChinese = longChineseNaming.workspaceName.split(" · ")[1];
    expect(Array.from(displayedChinese).length).toBeLessThanOrEqual(WORKSPACE_TITLE_MAX_LENGTH);
    expect(displayedChinese.endsWith("…")).toBe(true);

    const longEnglishTitle =
      "Implement semantic branch and worktree naming normalization with Windows path overflow protection";
    const longEnglishNaming = buildTicketWorkspaceNaming({
      id: "E-09-T12",
      title: longEnglishTitle,
      kind: "bug",
    });
    expect(longEnglishNaming.category).toBe("bug");
    expect(longEnglishNaming.slug).toBeDefined();
    expect(longEnglishNaming.slug!.length).toBeLessThanOrEqual(BRANCH_SLUG_MAX_LENGTH);
    expect(longEnglishNaming.branchStem.length).toBeLessThanOrEqual(BRANCH_STEM_MAX_LENGTH);
    expect(longEnglishNaming.branchStem).toMatch(/^bug-e-09-t12-[a-z0-9-]+$/);
    const displayedEnglish = longEnglishNaming.workspaceName.split(" · ")[1];
    expect(Array.from(displayedEnglish).length).toBeLessThanOrEqual(WORKSPACE_TITLE_MAX_LENGTH);
    expect(displayedEnglish.endsWith("…")).toBe(true);

    const polishTicket = buildTicketWorkspaceNaming({
      id: "E-05-T2",
      title: "E-05-T2 优化列表动画",
      kind: "polish",
    });
    expect(polishTicket).toEqual({
      category: "feature",
      workspaceName: "feature/E-05-T2 · E-05-T2 优化列表动画",
      branchStem: "feature-e-05-t2",
    });
  });

  it("creates semantically named worktrees and branches in epic auto-run and ticket claim, and validates RPC branchSlug", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-semantic-naming-"));
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    gitExec(repoDir, "init", "-b", "main");
    writeFileSync(join(repoDir, "README.md"), "# demo\n");
    gitExec(repoDir, "add", "-A");
    gitExec(
      repoDir,
      "-c", "user.name=Flow Test",
      "-c", "user.email=test@flow.local",
      "-c", "commit.gpgSign=false",
      "-c", "core.hooksPath=" + join(root, "no-hooks"),
      "commit", "-m", "initial",
    );
    const head = gitExec(repoDir, "rev-parse", "HEAD");

    const store = new FlowSqliteStore(":memory:");
    const worktrees = new GitWorktreeManager(join(root, "trees"));
    const now = new Date().toISOString();
    const projectId = "proj-naming";
    const project: ProjectRecord = {
      id: projectId,
      name: "NamingDemo",
      repoPath: repoDir,
      defaultBranch: "main",
      isGitRepo: true,
      createdAt: now,
      updatedAt: now,
    };
    const mainWt: WorktreeRecord = {
      id: "wt-main",
      projectId,
      name: "main",
      branch: "main",
      path: repoDir,
      baseRef: "main",
      baseCommit: head,
      isMainCheckout: true,
      status: "ready",
      createdAt: now,
      updatedAt: now,
    };
    store.upsertProjectWithMainWorktree(project, mainWt);
    store.teamHub = {
      paired: false,
      connected: false,
      self: { id: "local", name: "local", handle: "local", online: true, lastSeenAt: now },
      members: [],
    };

    let memData: TicketData = { epics: [], tickets: [] };
    const memRepo: TicketRepository = {
      load: async () => structuredClone(memData),
      save: async (_project, _before, after) => {
        memData = structuredClone(after);
      },
      sync: async () => ({ data: structuredClone(memData), remoteSynced: false, note: "mem" }),
    };

    let sessionSeq = 0;
    const sessions = {
      createSession: async () => ({ session: { id: `sess-${++sessionSeq}` } }),
      sendMessage: async () => {},
      waitForTurnIdle: async () => ({ status: "idle" }),
      listMessages: () => [{ role: "assistant", status: "completed" }],
      abortTurn: () => false,
      isTurnRunning: () => false,
    } as unknown as AgentSessionService;
    const adapters = {
      settings: { settings: DEFAULT_AGENTS, agents: [] },
    } as unknown as AgentAdapterRegistry;
    const tickets = new TicketService(store, memRepo, worktrees, sessions, adapters);
    const runner = new EpicAutoRunner(
      store,
      tickets,
      worktrees,
      sessions,
      adapters,
      { onStateChanged: () => {} },
      {
        maxVerifyRetries: 0,
        delivery: {
          getPolicy: () => ({ autoLand: false, mode: "squash", cleanupWorktree: false }),
          finishAutoRun: async ({ run, policy }) => ({
            projectId: run.projectId,
            epicId: run.epicId,
            policy,
            status: "no_changes",
            conflictFiles: [],
          }),
        },
      },
    );

    try {
      // RPC branchSlug validation
      await expect(
        tickets.createTicket({
          type: "ticket.create",
          projectId,
          title: "非法别名",
          branchSlug: "Invalid_Slug",
          priority: "P1",
          useCase: "应被校验拦截",
          acceptance: ["拦截"],
        }),
      ).rejects.toThrow(/仅允许小写字母、数字和连字符/);

      await expect(
        tickets.publishSplit({
          type: "ticket.split.publish",
          projectId,
          epicTitle: "超长别名",
          epicSummary: "校验长度拦截",
          branchSlug: "a".repeat(BRANCH_SLUG_MAX_LENGTH + 1),
          tickets: [
            {
              tempKey: "T1",
              title: "子单",
              priority: "P1",
              useCase: "测试",
              dependsOn: [],
              acceptance: ["通过"],
            },
          ],
        }),
      ).rejects.toThrow(/不能超过/);

      // 1. All-bug epic with pure Chinese title -> bug/E-01 · ... & flow/bug-e-01-<6hex>
      const bugEpic = await tickets.publishSplit({
        type: "ticket.split.publish",
        projectId,
        epicTitle: "修复登录白屏",
        epicSummary: "全缺陷母单",
        tickets: [
          {
            tempKey: "T1",
            title: "修复空指针",
            kind: "bug",
            priority: "P0",
            useCase: "修复登录空指针",
            dependsOn: [],
            acceptance: ["修复完成"],
          },
        ],
      });

      // 2. Mixed epic with explicit branchSlug -> feature/E-02 · ... & flow/feature-e-02-auth-refactor-<6hex>
      const mixedEpic = await tickets.publishSplit({
        type: "ticket.split.publish",
        projectId,
        epicTitle: "登录鉴权重构",
        epicSummary: "混合类别母单",
        branchSlug: "auth-refactor",
        tickets: [
          {
            tempKey: "T1",
            title: "重构鉴权中间件",
            kind: "feature",
            priority: "P0",
            useCase: "重构鉴权",
            dependsOn: [],
            acceptance: ["完成"],
          },
          {
            tempKey: "T2",
            title: "修复退出缓存残留",
            kind: "bug",
            assignee: "teammate",
            priority: "P1",
            useCase: "清理缓存",
            dependsOn: ["T1"],
            acceptance: ["完成"],
          },
        ],
      });
      expect(mixedEpic.epic.branchSlug).toBe("auth-refactor");

      for (const epicId of [bugEpic.epic.id, mixedEpic.epic.id]) {
        runner.start({ projectId, epicId });
        await vi.waitFor(
          () => {
            const current = runner.list().find(r => r.epicId === epicId);
            expect(current?.status).not.toBe("running");
          },
          { timeout: 30_000, interval: 20 },
        );
      }
      const bugRun = runner.list().find(r => r.epicId === bugEpic.epic.id);
      const bugWt = bugRun?.worktreeId ? store.getWorktree(bugRun.worktreeId) : undefined;
      expect(bugRun?.status).toBe("completed");
      expect(bugWt?.name).toBe("bug/E-01 · 修复登录白屏");
      expect(bugWt?.branch).toMatch(/^flow\/bug-e-01-[a-f0-9]{6}$/);

      const mixedRun = runner.list().find(r => r.epicId === mixedEpic.epic.id);
      const mixedWt = mixedRun?.worktreeId ? store.getWorktree(mixedRun.worktreeId) : undefined;
      expect(mixedRun?.status).toBe("completed");
      expect(mixedWt?.name).toBe("feature/E-02 · 登录鉴权重构");
      expect(mixedWt?.branch).toMatch(/^flow\/feature-e-02-auth-refactor-[a-f0-9]{6}$/);

      // 3. Single ticket claim naming (bug with English title word & feature with explicit branchSlug)
      const createdBug = await tickets.createTicket({
        type: "ticket.create",
        projectId,
        epicTitle: "单子认领测试",
        title: "修复 OAuth 回调超时",
        kind: "bug",
        priority: "P0",
        useCase: "测试 bug 子单认领命名",
        acceptance: ["通过"],
      });
      const claimedBug = await tickets.claimTicket({
        type: "ticket.claim",
        projectId,
        ticketId: createdBug.ticket.id,
        startChat: false,
      });
      expect(claimedBug.worktree?.name).toBe(`bug/${createdBug.ticket.id} · 修复 OAuth 回调超时`);
      expect(claimedBug.worktree?.branch).toMatch(
        new RegExp(`^flow/bug-${createdBug.ticket.id.toLowerCase()}-oauth-[a-f0-9]{6}$`),
      );

      const createdFeature = await tickets.createTicket({
        type: "ticket.create",
        projectId,
        epicId: createdBug.epic.id,
        title: "新增语义化分支命名",
        kind: "feature",
        branchSlug: "semantic-naming",
        priority: "P1",
        useCase: "测试 feature 子单显式 slug 认领命名",
        acceptance: ["通过"],
      });
      expect(createdFeature.ticket.branchSlug).toBe("semantic-naming");
      const claimedFeature = await tickets.claimTicket({
        type: "ticket.claim",
        projectId,
        ticketId: createdFeature.ticket.id,
        startChat: false,
      });
      expect(claimedFeature.worktree?.name).toBe(`feature/${createdFeature.ticket.id} · 新增语义化分支命名`);
      expect(claimedFeature.worktree?.branch).toMatch(
        new RegExp(`^flow/feature-${createdFeature.ticket.id.toLowerCase()}-semantic-naming-[a-f0-9]{6}$`),
      );
    } finally {
      await runner.close();
      store.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  }, 45_000);
});
