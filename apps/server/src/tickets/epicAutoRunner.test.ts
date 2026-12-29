import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_AGENTS } from "@flow/shared";
import { createFlowServer } from "../server.js";
import { resolveIsolatedAutoPolicy } from "../sessions/agentSessionService.js";
import {
  EpicAutoRunner,
  formatVerifyFailureLog,
  isWindowsCodexSandboxed,
  summarizeVerifyFailure,
} from "./epicAutoRunner.js";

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
