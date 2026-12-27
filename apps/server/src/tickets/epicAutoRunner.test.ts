import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFlowServer } from "../server.js";
import { summarizeVerifyFailure } from "./epicAutoRunner.js";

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
