import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { WsServerMessage } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "./server.js";
import { ClaudeCliAdapter, CodexCliAdapter, GeminiCliAdapter } from "./adapters/cliAdapters.js";
import { encodeClaudeCwd } from "./sessions/transcriptResolver.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

describe("Flow Step 2 Seamless Chat <-> CLI Multi-Agent Engine", () => {
  const tempDirs: string[] = [];
  let server: FlowServerHandle | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    for (const dir of tempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore Windows transient lock
      }
    }
  });

  it("generates accurate resume/readonly CLI commands and Claude cwd encoding", () => {
    const claude = new ClaudeCliAdapter();
    expect(
      claude.buildInteractiveCliCommand({
        providerSessionId: "abc-123",
        policy: "plan_readonly",
      }).command
    ).toBe("claude --resume abc-123 --permission-mode plan");

    const codex = new CodexCliAdapter();
    expect(
      codex.buildInteractiveCliCommand({
        providerSessionId: "thread-999",
        policy: "worktree_write",
      }).command
    ).toBe("codex -s workspace-write resume thread-999");

    const gemini = new GeminiCliAdapter();
    expect(
      gemini.buildInteractiveCliCommand({
        providerSessionId: "gem-42",
        policy: "plan_readonly",
      }).command
    ).toBe("gemini --resume gem-42 --approval-mode plan");

    expect(encodeClaudeCwd("D:\\Dev\\FlowSandbox")).toBe("D--Dev-FlowSandbox");
  });

  it("runs structured Chat, switches seamlessly Chat -> CLI PTY -> Chat with JSONL transcript adoption", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "flow-step2-repo-"));
    const dataDir = mkdtempSync(join(tmpdir(), "flow-step2-data-"));
    tempDirs.push(repoDir, dataDir);

    git(repoDir, ["init"]);
    git(repoDir, ["config", "user.email", "flow@test.local"]);
    git(repoDir, ["config", "user.name", "Flow Test"]);
    writeFileSync(join(repoDir, "index.ts"), "export const ready = true;\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);

    server = await createFlowServer({ dataDir, port: 0 });
    const { project } = await server.executeCommand({
      type: "project.import",
      repoPath: repoDir,
      name: "Step2Repo",
    });
    const { worktree } = await server.executeCommand({
      type: "worktree.create",
      projectId: project.id,
      name: "seamless-chat-cli",
    });

    // 1. Verify read-only policy blocks write trigger
    const { session: roSession } = await server.executeCommand({
      type: "session.create",
      worktreeId: worktree.id,
      providerId: "mock",
      policy: "plan_readonly",
      surface: "chat",
    });

    await server.executeCommand({
      type: "session.send",
      sessionId: roSession.id,
      prompt: "Check policy [MOCK_EDIT:should-not-exist.ts]",
    });

    // Wait for mock turn completion
    await new Promise((r) => setTimeout(r, 450));
    expect(existsSync(join(worktree.path, "should-not-exist.ts"))).toBe(false);

    // 2. Create writable session and run Turn 1 in structured Chat mode
    const { session } = await server.executeCommand({
      type: "session.create",
      worktreeId: worktree.id,
      providerId: "mock",
      policy: "worktree_write",
      surface: "chat",
      title: "Dual-Mode Session",
    });

    const streamEvents: string[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    await new Promise<void>((res) => ws.once("open", () => res()));

    const turn1Done = new Promise<void>((resolveDone, rejectDone) => {
      const timer = setTimeout(() => rejectDone(new Error("Turn 1 timed out")), 8_000);
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as WsServerMessage;
        if (msg.kind === "session.stream" && msg.sessionId === session.id) {
          streamEvents.push(msg.event.type);
          if (msg.event.type === "turn_done") {
            clearTimeout(timer);
            resolveDone();
          }
        }
      });
    });

    await server.executeCommand({
      type: "session.send",
      sessionId: session.id,
      prompt: "Implement feature [MOCK_EDIT:feature.ts]",
    });
    await turn1Done;

    expect(streamEvents).toContain("session_init");
    expect(streamEvents).toContain("thinking_delta");
    expect(streamEvents).toContain("tool_activity");
    expect(streamEvents).toContain("text_delta");
    expect(existsSync(join(worktree.path, "feature.ts"))).toBe(true);

    // 3. Switch Chat -> CLI seamlessly (launches interactive mock CLI PTY on exact same JSONL transcript)
    const toCli = await server.executeCommand({
      type: "session.switchSurface",
      sessionId: session.id,
      targetSurface: "cli",
    });
    expect(toCli.session.surface).toBe("cli");
    expect(toCli.terminal).toBeDefined();
    expect(toCli.resumeCommand).toContain(toCli.session.providerSessionId!);

    const terminalId = toCli.terminal!.id;
    const cliReplied = new Promise<string>((resolveCli, rejectCli) => {
      let acc = "";
      let sent = false;
      const timer = setTimeout(
        () => rejectCli(new Error(`Timed out waiting for interactive CLI reply. Got: ${acc}`)),
        12_000
      );
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as WsServerMessage;
        if (
          (msg.kind === "pty.output" || msg.kind === "pty.scrollback") &&
          msg.terminalId === terminalId
        ) {
          acc += msg.data;
          // ConPTY may send cursor updates before echoing the input. Request exactly one turn.
          if (!sent && acc.includes("mock-cli>")) {
            sent = true;
            const eol = process.platform === "win32" ? "\r" : "\n";
            ws.send(
              JSON.stringify({
                kind: "pty.input",
                terminalId,
                data: `FROM_CLI_SEAMLESS${eol}`,
              })
            );
          }
          if (acc.includes("Handled in interactive PTY: FROM_CLI_SEAMLESS")) {
            clearTimeout(timer);
            resolveCli(acc);
          }
        }
      });
      ws.send(JSON.stringify({ kind: "pty.attach", terminalId }));
    });

    const cliOut = await cliReplied;
    expect(cliOut).toContain("Loaded 2 prior transcript entries from JSONL");
    expect(cliOut).toContain("Handled in interactive PTY: FROM_CLI_SEAMLESS");

    // 4. Switch CLI -> Chat seamlessly: automatically adopts the CLI turns into SQLite session_messages!
    const backToChat = await server.executeCommand({
      type: "session.switchSurface",
      sessionId: session.id,
      targetSurface: "chat",
    });
    expect(backToChat.session.surface).toBe("chat");
    expect(backToChat.importedCount).toBe(2);

    const messages = server.sessions.listMessages(session.id);
    const cliImported = messages.filter((m) => m.source === "cli_imported");
    expect(cliImported).toHaveLength(2);
    expect(cliImported[0].content).toBe("FROM_CLI_SEAMLESS");
    expect(cliImported[1].content).toContain("Handled in interactive PTY: FROM_CLI_SEAMLESS");

    ws.close();
  });
});
