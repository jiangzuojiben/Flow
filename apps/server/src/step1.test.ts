import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { WsServerMessage } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "./server.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

describe("Flow Step 1 Core Runtime (SQLite + Git Worktree Isolation + Checkpoints + PTY)", () => {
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
        // Ignore Windows transient file lock on cleanup
      }
    }
  });

  it("isolates parallel Git worktrees, creates hidden checkpoints, and streams live PTY output", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "flow-repo-"));
    const dataDir = mkdtempSync(join(tmpdir(), "flow-data-"));
    tempDirs.push(repoDir, dataDir);

    // 1. Seed a real Git repository
    git(repoDir, ["init"]);
    git(repoDir, ["config", "user.email", "flow@test.local"]);
    git(repoDir, ["config", "user.name", "Flow Test"]);
    writeFileSync(join(repoDir, "app.ts"), 'export const version = "1.0.0";\n', "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "Initial commit"]);

    // 2. Start Flow Core Runtime Server on ephemeral port
    server = await createFlowServer({ dataDir, port: 0 });
    expect(server.port).toBeGreaterThan(0);

    // 3. Import repository
    const imported = await server.executeCommand({
      type: "project.import",
      repoPath: repoDir,
      name: "DemoApp",
    });
    expect(imported.project.isGitRepo).toBe(true);
    expect(imported.mainWorktree.isMainCheckout).toBe(true);

    // 4. Provision two parallel isolated child worktrees
    const { worktree: wtA } = await server.executeCommand({
      type: "worktree.create",
      projectId: imported.project.id,
      name: "agent-alpha",
    });
    const { worktree: wtB } = await server.executeCommand({
      type: "worktree.create",
      projectId: imported.project.id,
      name: "agent-beta",
    });

    expect(wtA.path).not.toBe(wtB.path);
    expect(wtA.branch).toMatch(/^flow\/agent-alpha-/);
    expect(wtB.branch).toMatch(/^flow\/agent-beta-/);

    // 5. Modify files independently in wtA and wtB; verify main checkout stays untouched
    writeFileSync(join(wtA.path, "app.ts"), 'export const version = "2.0.0-alpha";\n', "utf8");
    writeFileSync(join(wtA.path, "alpha-only.ts"), "export const alpha = true;\n", "utf8");
    writeFileSync(join(wtB.path, "app.ts"), 'export const version = "2.0.0-beta";\n', "utf8");

    const mainDiff = await server.worktrees.getDiffSnapshot(imported.mainWorktree);
    expect(mainDiff.isClean).toBe(true);
    expect(mainDiff.changedFiles).toHaveLength(0);

    const diffA = await server.worktrees.getDiffSnapshot(wtA);
    expect(diffA.isClean).toBe(false);
    expect(diffA.changedFiles.map((f) => f.path).sort()).toEqual(["alpha-only.ts", "app.ts"]);
    expect(diffA.unifiedDiff).toContain("2.0.0-alpha");
    expect(diffA.unifiedDiff).toContain("alpha-only.ts");

    // 6. Create T3 Code style hidden-ref Git checkpoint without polluting branch HEAD
    const headBefore = git(wtA.path, ["rev-parse", "HEAD"]);
    const cp = await server.executeCommand({
      type: "worktree.checkpoint",
      worktreeId: wtA.id,
      label: "turn-1",
    });
    const headAfter = git(wtA.path, ["rev-parse", "HEAD"]);
    expect(headAfter).toBe(headBefore);
    expect(cp.checkpointRef).toContain(`refs/flow/checkpoints/${wtA.id}/`);
    const refSha = git(wtA.path, ["rev-parse", cp.checkpointRef]);
    expect(refSha).toBe(cp.commitSha);

    // 7. Spawn live PTY terminal in wtA and verify WebSocket streaming
    const { terminal } = await server.executeCommand({
      type: "terminal.create",
      worktreeId: wtA.id,
      title: "Alpha PTY",
    });

    const ptyOutput = await new Promise<string>((resolveOut, rejectOut) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server!.port}/ws`);
      let acc = "";
      const timer = setTimeout(() => {
        ws.close();
        rejectOut(new Error(`Timed out waiting for PTY output. Collected: ${acc}`));
      }, 12_000);

      ws.on("open", () => {
        ws.send(JSON.stringify({ kind: "pty.attach", terminalId: terminal.id }));
        const eol = process.platform === "win32" ? "\r" : "\n";
        setTimeout(() => {
          ws.send(
            JSON.stringify({
              kind: "pty.input",
              terminalId: terminal.id,
              data: `echo FLOW_STEP1_PTY_OK${eol}`,
            })
          );
        }, 250);
      });

      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as WsServerMessage;
        if (
          (msg.kind === "pty.output" || msg.kind === "pty.scrollback") &&
          msg.terminalId === terminal.id
        ) {
          acc += msg.data;
          if (acc.includes("FLOW_STEP1_PTY_OK")) {
            clearTimeout(timer);
            ws.close();
            resolveOut(acc);
          }
        }
      });
    });

    expect(ptyOutput).toContain("FLOW_STEP1_PTY_OK");

    // 8. Clean removal of isolated worktrees
    await server.executeCommand({ type: "worktree.remove", worktreeId: wtA.id, force: true });
    await server.executeCommand({ type: "worktree.remove", worktreeId: wtB.id, force: true });
    expect(server.store.getSnapshot().worktrees).toHaveLength(1);
  });
});
