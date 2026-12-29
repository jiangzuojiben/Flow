import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createFlowServer } from "../server.js";
import {
  formatVerifyOutputLog,
  TICKET_VERIFY_MAX_LOG_CHARS,
} from "./ticketVerifyService.js";

function createGitRepo(dir: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Flow Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "flow@test.local"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# test\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

function nodeScriptCommand(code: string): string {
  return `"${process.execPath}" -e ${JSON.stringify(code)}`;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error("Timed out waiting for condition");
}

describe("formatVerifyOutputLog", () => {
  it("strips ANSI codes, keeps stderr at the tail, and truncates oversized logs cleanly", () => {
    const bigStdout = "stdout-noise-line\n".repeat(1200);
    const ansiStderr = "\x1b[31mFAIL demo.test.ts\x1b[39m\nAssertionError: expected 1 to be 2";
    const { outputLog, truncated } = formatVerifyOutputLog(bigStdout, ansiStderr, { maxChars: 1000 });

    expect(truncated).toBe(true);
    expect(outputLog.length).toBeLessThanOrEqual(1000);
    expect(outputLog.startsWith("…[输出过长，前文已截断]\n")).toBe(true);
    expect(outputLog).not.toContain("\x1b");
    expect(outputLog).toContain("[stderr]\nFAIL demo.test.ts\nAssertionError: expected 1 to be 2");
  });
});

describe("ticket.verify.run RPC & verification persistence", () => {
  it("runs a passing verifyCommand in the ticket worktree, projects it into snapshot, and persists across restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-verify-pass-"));
    const dataDir = join(root, "data");
    const repoDir = mkdtempSync(join(root, "repo-"));
    createGitRepo(repoDir);

    try {
      const verifyCmd = nodeScriptCommand(
        "console.log('Test Files  1 passed (1)'); console.log('Tests  3 passed (3)');",
      );
      let projectId = "";
      let ticketId = "";
      let worktreeId = "";
      let branch = "";

      const first = await createFlowServer({ dataDir, port: 0 });
      try {
        const imported = await first.executeCommand({
          type: "project.import",
          repoPath: repoDir,
          name: "VerifyPassRepo",
        });
        projectId = imported.project.id;
        const created = await first.executeCommand({
          type: "ticket.create",
          projectId,
          title: "通过验收命令测试",
          priority: "P1",
          useCase: "执行单子验收命令并持久化通过结果",
          acceptance: ["测试通过"],
          verifyCommand: verifyCmd,
        });
        ticketId = created.ticket.id;

        const claimed = await first.executeCommand({
          type: "ticket.claim",
          projectId,
          ticketId,
          startChat: false,
        });
        worktreeId = claimed.worktree!.id;
        branch = claimed.worktree!.branch;

        const result = await first.executeCommand({
          type: "ticket.verify.run",
          projectId,
          ticketId,
        });

        expect(result.verification).toMatchObject({
          projectId,
          ticketId,
          worktreeId,
          branch,
          command: verifyCmd,
          status: "passed",
          source: "manual",
          exitCode: 0,
        });
        expect(result.verification?.durationMs).toBeGreaterThanOrEqual(0);
        expect(Date.parse(result.verification!.startedAt)).not.toBeNaN();
        expect(Date.parse(result.verification!.finishedAt!)).not.toBeNaN();
        expect(result.verification?.summary).toContain("Test Files 1 passed (1)");
        expect(result.verification?.summary).toContain("Tests 3 passed (3)");
        expect(result.verification?.outputLog).toContain("Tests  3 passed (3)");
        expect(result.verification?.truncated).toBeUndefined();

        const snapRecord = first.store.getSnapshot().ticketVerifications?.find(
          v => v.projectId === projectId && v.ticketId === ticketId,
        );
        expect(snapRecord).toEqual(result.verification);
      } finally {
        await first.close();
      }

      const restarted = await createFlowServer({ dataDir, port: 0 });
      try {
        const persisted = restarted.store.getSnapshot().ticketVerifications?.find(
          v => v.projectId === projectId && v.ticketId === ticketId,
        );
        expect(persisted).toMatchObject({
          projectId,
          ticketId,
          worktreeId,
          branch,
          command: verifyCmd,
          status: "passed",
          source: "manual",
          exitCode: 0,
        });
      } finally {
        await restarted.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });

  it("captures failing output, truncates oversized logs, and extracts concise failure summary", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-verify-fail-"));
    const dataDir = join(root, "data");
    const repoDir = mkdtempSync(join(root, "repo-"));
    createGitRepo(repoDir);

    try {
      const server = await createFlowServer({ dataDir, port: 0 });
      try {
        const imported = await server.executeCommand({
          type: "project.import",
          repoPath: repoDir,
          name: "VerifyFailRepo",
        });
        const projectId = imported.project.id;
        const hugeFailCmd = nodeScriptCommand(
          "process.stdout.write('noise-line-'.repeat(2500) + '\\n'); " +
          "process.stderr.write('\\x1b[31mFAIL unit.test.ts\\x1b[39m\\nAssertionError: expected 42 to equal 99\\n'); " +
          "process.exit(2);",
        );

        const created = await server.executeCommand({
          type: "ticket.create",
          projectId,
          title: "失败输出截断测试",
          priority: "P1",
          useCase: "失败时保留关键尾部报错并标记截断",
          acceptance: ["输出日志被截断保护"],
          verifyCommand: hugeFailCmd,
        });
        await server.executeCommand({
          type: "ticket.claim",
          projectId,
          ticketId: created.ticket.id,
          startChat: false,
        });

        const res = await server.executeCommand({
          type: "ticket.verify.run",
          projectId,
          ticketId: created.ticket.id,
        });

        expect(res.verification).toMatchObject({
          projectId,
          ticketId: created.ticket.id,
          status: "failed",
          source: "manual",
          exitCode: 2,
          truncated: true,
        });
        expect(res.verification!.outputLog.length).toBeLessThanOrEqual(TICKET_VERIFY_MAX_LOG_CHARS);
        expect(res.verification!.outputLog.startsWith("…[输出过长，前文已截断]\n")).toBe(true);
        expect(res.verification!.outputLog).toContain("AssertionError: expected 42 to equal 99");
        expect(res.verification!.outputLog).not.toContain("\x1b");
        expect(res.verification!.summary).toContain("FAIL unit.test.ts");
        expect(res.verification!.summary).toContain("AssertionError: expected 42 to equal 99");
        expect(res.verification!.summary).not.toContain("\x1b");
      } finally {
        await server.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });

  it("supports timeout control and explicit cancellation as well as AbortSignal cancellation", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-verify-ctrl-"));
    const dataDir = join(root, "data");
    const repoDir = mkdtempSync(join(root, "repo-"));
    createGitRepo(repoDir);

    try {
      const server = await createFlowServer({ dataDir, port: 0 });
      try {
        const imported = await server.executeCommand({
          type: "project.import",
          repoPath: repoDir,
          name: "VerifyCtrlRepo",
        });
        const projectId = imported.project.id;
        const slowCmd = nodeScriptCommand("setTimeout(() => {}, 20000);");

        const created = await server.executeCommand({
          type: "ticket.create",
          projectId,
          title: "超时与取消测试",
          priority: "P1",
          useCase: "验证超时控制与取消后状态落库",
          acceptance: ["可超时中止", "可手动取消"],
          verifyCommand: slowCmd,
        });
        const ticketId = created.ticket.id;
        await server.executeCommand({
          type: "ticket.claim",
          projectId,
          ticketId,
          startChat: false,
        });

        // 1. Timeout control
        const timedOut = await server.executeCommand({
          type: "ticket.verify.run",
          projectId,
          ticketId,
          timeoutMs: 350,
        });
        expect(timedOut.verification?.status).toBe("timeout");
        expect(timedOut.verification?.summary).toContain("超时");
        expect(timedOut.verification?.durationMs).toBeLessThan(10_000);

        // 2. Explicit action: "cancel"
        const runPromise = server.executeCommand({
          type: "ticket.verify.run",
          projectId,
          ticketId,
          timeoutMs: 20_000,
        });
        await waitForCondition(() =>
          server.store.getTicketVerification(projectId, ticketId)?.status === "running",
        );
        const cancelResult = await server.executeCommand({
          type: "ticket.verify.run",
          projectId,
          ticketId,
          action: "cancel",
        });
        const runResult = await runPromise;

        expect(cancelResult.cancelled).toBe(true);
        expect(cancelResult.verification?.status).toBe("cancelled");
        expect(runResult.cancelled).toBe(true);
        expect(runResult.verification?.status).toBe("cancelled");
        expect(server.store.getTicketVerification(projectId, ticketId)?.status).toBe("cancelled");

        // 3. AbortSignal cancellation
        const ac = new AbortController();
        const signalRunPromise = server.executeCommand(
          {
            type: "ticket.verify.run",
            projectId,
            ticketId,
            timeoutMs: 20_000,
          },
          ac.signal,
        );
        await waitForCondition(() =>
          server.store.getTicketVerification(projectId, ticketId)?.status === "running",
        );
        ac.abort(new Error("client aborted"));
        const signalResult = await signalRunPromise;
        expect(signalResult.cancelled).toBe(true);
        expect(signalResult.verification?.status).toBe("cancelled");
        expect(server.store.getTicketVerification(projectId, ticketId)?.status).toBe("cancelled");
      } finally {
        await server.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });

  it("blocks empty verifyCommand and illegal or missing worktrees without clobbering prior verification", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-verify-guard-"));
    const dataDir = join(root, "data");
    const repoA = mkdtempSync(join(root, "repo-a-"));
    const repoB = mkdtempSync(join(root, "repo-b-"));
    createGitRepo(repoA);
    createGitRepo(repoB);

    try {
      const server = await createFlowServer({ dataDir, port: 0 });
      try {
        const importedA = await server.executeCommand({
          type: "project.import",
          repoPath: repoA,
          name: "RepoA",
        });
        const importedB = await server.executeCommand({
          type: "project.import",
          repoPath: repoB,
          name: "RepoB",
        });
        const projectId = importedA.project.id;

        // 1. Empty verifyCommand
        const noCmdTicket = await server.executeCommand({
          type: "ticket.create",
          projectId,
          title: "空命令单子",
          priority: "P1",
          useCase: "未配置验收命令时给出明确提示",
          acceptance: ["拦截空命令"],
        });
        await expect(
          server.executeCommand({
            type: "ticket.verify.run",
            projectId,
            ticketId: noCmdTicket.ticket.id,
          }),
        ).rejects.toThrow("未配置验收命令");

        // 2. Unbound ticket (missing worktree)
        const okCmd = nodeScriptCommand("console.log('ok');");
        const boundCreated = await server.executeCommand({
          type: "ticket.create",
          projectId,
          epicId: noCmdTicket.epic.id,
          title: "工作树校验单子",
          priority: "P1",
          useCase: "非法工作树必须被拦截",
          acceptance: ["拦截非法工作树"],
          verifyCommand: okCmd,
        });
        const ticketId = boundCreated.ticket.id;
        await expect(
          server.executeCommand({
            type: "ticket.verify.run",
            projectId,
            ticketId,
          }),
        ).rejects.toThrow("尚未绑定工作树");

        // Claim to bind a valid isolated worktree and record a passing run first
        const claimed = await server.executeCommand({
          type: "ticket.claim",
          projectId,
          ticketId,
          startChat: false,
        });
        const ticketWt = claimed.worktree!;
        const initialRun = await server.executeCommand({
          type: "ticket.verify.run",
          projectId,
          ticketId,
        });
        expect(initialRun.verification?.status).toBe("passed");

        // 3. Non-existent worktreeId
        await expect(
          server.executeCommand({
            type: "ticket.verify.run",
            projectId,
            ticketId,
            worktreeId: "wt-does-not-exist",
          }),
        ).rejects.toThrow("找不到指定的工作树");

        // 4. Cross-project worktreeId
        await expect(
          server.executeCommand({
            type: "ticket.verify.run",
            projectId,
            ticketId,
            worktreeId: importedB.mainWorktree.id,
          }),
        ).rejects.toThrow("不属于当前项目");

        // 5. Mismatched worktreeId within same project (main worktree instead of ticket worktree)
        await expect(
          server.executeCommand({
            type: "ticket.verify.run",
            projectId,
            ticketId,
            worktreeId: importedA.mainWorktree.id,
          }),
        ).rejects.toThrow("与当前单子绑定的工作树不一致");

        // 6. Branch mismatch on bound worktree
        server.store.setCheckoutBranch(ticketWt.id, "other-branch", ticketWt.baseCommit);
        await expect(
          server.executeCommand({
            type: "ticket.verify.run",
            projectId,
            ticketId,
          }),
        ).rejects.toThrow("与单子分支");
        server.store.setCheckoutBranch(ticketWt.id, ticketWt.branch, ticketWt.baseCommit);

        // 7. Archived worktree
        server.store.db.prepare("UPDATE worktrees SET status = 'archived' WHERE id = ?").run(ticketWt.id);
        await expect(
          server.executeCommand({
            type: "ticket.verify.run",
            projectId,
            ticketId,
          }),
        ).rejects.toThrow("已归档");
        server.store.db.prepare("UPDATE worktrees SET status = 'ready' WHERE id = ?").run(ticketWt.id);

        // 8. Missing .git file in isolated worktree
        rmSync(join(ticketWt.path, ".git"), { recursive: true, force: true });
        await expect(
          server.executeCommand({
            type: "ticket.verify.run",
            projectId,
            ticketId,
          }),
        ).rejects.toThrow("Git 元数据缺失");

        // 9. Missing worktree directory on disk
        rmSync(ticketWt.path, { recursive: true, force: true });
        await expect(
          server.executeCommand({
            type: "ticket.verify.run",
            projectId,
            ticketId,
          }),
        ).rejects.toThrow("目录不存在");

        // Prior passing verification record must remain intact after rejected calls
        expect(server.store.getTicketVerification(projectId, ticketId)).toEqual(initialRun.verification);

        // Deleting ticket cleans up its verification record
        await server.executeCommand({
          type: "ticket.delete",
          projectId,
          ticketId,
        });
        expect(server.store.getTicketVerification(projectId, ticketId)).toBeUndefined();
      } finally {
        await server.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });

  it("recovers interrupted running verifications on server restart and shares one record between autorun and manual verify", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-verify-recover-"));
    const dataDir = join(root, "data");
    const repoDir = mkdtempSync(join(root, "repo-"));
    createGitRepo(repoDir);

    try {
      let projectId = "";
      let ticketId = "";
      const first = await createFlowServer({ dataDir, port: 0 });
      try {
        const imported = await first.executeCommand({
          type: "project.import",
          repoPath: repoDir,
          name: "VerifyRecoverRepo",
        });
        projectId = imported.project.id;
        const created = await first.executeCommand({
          type: "ticket.create",
          projectId,
          title: "重启恢复与连跑同步",
          priority: "P1",
          useCase: "服务重启时恢复中断验证，并与手动验证共用同一条记录",
          acceptance: ["中断恢复为取消状态"],
          verifyCommand: nodeScriptCommand("console.log('manual pass');"),
        });
        ticketId = created.ticket.id;
        const claimed = await first.executeCommand({
          type: "ticket.claim",
          projectId,
          ticketId,
          startChat: false,
        });

        // Simulate a running verification interrupted by server crash/restart
        first.store.upsertTicketVerification({
          projectId,
          ticketId,
          worktreeId: claimed.worktree!.id,
          branch: claimed.worktree!.branch,
          command: "npm test",
          status: "running",
          source: "autorun",
          startedAt: new Date(Date.now() - 2000).toISOString(),
          outputLog: "",
        });
      } finally {
        await first.close();
      }

      const restarted = await createFlowServer({ dataDir, port: 0 });
      try {
        const recovered = restarted.store.getSnapshot().ticketVerifications?.find(
          v => v.projectId === projectId && v.ticketId === ticketId,
        );
        expect(recovered).toMatchObject({
          projectId,
          ticketId,
          status: "cancelled",
          source: "autorun",
          summary: "服务重启，验收命令已中断",
        });
        expect(recovered?.finishedAt).toBeTruthy();

        // Manual run overwrites the exact same single verification record for this ticket
        const manual = await restarted.executeCommand({
          type: "ticket.verify.run",
          projectId,
          ticketId,
        });
        expect(manual.verification?.status).toBe("passed");
        expect(manual.verification?.source).toBe("manual");
        const allForTicket = restarted.store.getSnapshot().ticketVerifications?.filter(
          v => v.projectId === projectId && v.ticketId === ticketId,
        );
        expect(allForTicket).toHaveLength(1);
        expect(allForTicket?.[0]).toEqual(manual.verification);
      } finally {
        await restarted.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });

  it("syncs EpicAutoRunner verifyCommand execution into the same ticket verification record", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-verify-autorun-sync-"));
    const dataDir = join(root, "data");
    const repoDir = mkdtempSync(join(root, "repo-"));

    try {
      const server = await createFlowServer({ dataDir, port: 0 });
      try {
        const imported = await server.executeCommand({
          type: "project.import",
          repoPath: repoDir,
          name: "AutoRunSyncRepo",
        });
        const projectId = imported.project.id;
        const created = await server.executeCommand({
          type: "ticket.create",
          projectId,
          title: "自动连跑同步验证结果",
          priority: "P1",
          useCase: "连跑执行的验收命令写入同一验证记录",
          acceptance: ["快照中有最新自动连跑验证记录"],
          verifyCommand: "npm run test:unit",
          agentSpec: { providerId: "mock" },
        });
        const ticket = created.ticket;
        const runnerSpy = vi.fn(async () => ({
          ok: true,
          exitCode: 0,
          stdout: "Test Files  2 passed (2)\nTests  8 passed (8)",
          stderr: "",
        }));

        const outcome = await server.ticketVerify.runForAutoRun({
          project: imported.project,
          ticket,
          worktree: imported.mainWorktree,
          command: ticket.verifyCommand!,
          signal: new AbortController().signal,
          runner: runnerSpy,
        });
        expect(outcome.cancelled).toBe(false);
        expect(outcome.verification).toMatchObject({
          projectId,
          ticketId: ticket.id,
          worktreeId: imported.mainWorktree.id,
          command: "npm run test:unit",
          status: "passed",
          source: "autorun",
          exitCode: 0,
        });
        expect(outcome.verification.summary).toContain("Tests 8 passed (8)");
        const persisted = server.store.getSnapshot().ticketVerifications?.find(
          v => v.projectId === projectId && v.ticketId === ticket.id,
        );
        expect(persisted).toEqual(outcome.verification);
      } finally {
        await server.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });
});
