import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import * as processes from "../pty/terminalProcesses.js";
import { encodeClaudeCwd } from "./transcriptResolver.js";

// Real ConPTY processes, an offline provider and a new runtime per case.
// Only the fixture's own terminal may have its process snapshot withheld.
describe.runIf(process.platform === "win32")("Windows CLI handoff", () => {
  let server: FlowServerHandle;
  let root: string;
  let cwd: string;
  let worktreeId: string;
  const liveTree = processes.terminalTree;
  const back = (sessionId: string, confirmTerminalClose?: string) =>
    server.executeCommand({ type: "session.switchSurface", sessionId, targetSurface: "chat", confirmTerminalClose });
  const waitFor = async (test: () => boolean, message: string) => {
    const end = Date.now() + 10_000;
    while (!test()) {
      if (Date.now() > end) throw new Error(message);
      await pause(50);
    }
  };
  const file = (path: string, data = "") => writeFileSync(join(cwd, path), data);
  const marker = (path: string) => existsSync(join(cwd, path));
  const waitForSwitch = 'while (!existsSync("next")) await new Promise(r => setTimeout(r, 50));';
  const echo = 'process.stdin.on("data", data => { if (data.includes("ping")) console.log("B-alive"); });';

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "flow-switch-"));
    cwd = join(root, "fixture");
    mkdirSync(cwd);
    server = await createFlowServer({ dataDir: join(root, "runtime"), port: 0 });
    const { mainWorktree } = await server.executeCommand({ type: "project.import", repoPath: cwd });
    worktreeId = mainWorktree.id;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await server?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it.each(["original", "silent A", "visible A"])("verifies the first .cmd task even with %s", async mode => {
    const home = join(root, "offline");
    const command = join(cwd, "Offline Agent.cmd");
    const history = join(home, "projects", encodeClaudeCwd(cwd));
    mkdirSync(history, { recursive: true });
    file("a.mjs", [
      'import { existsSync, writeFileSync } from "node:fs";',
      'writeFileSync(' + JSON.stringify(join(history, "local.jsonl")) +
        ', JSON.stringify({type:"user", cwd:process.cwd(), message:{content:"from A"}})+"\\n");',
      'writeFileSync("ready", "");',
      mode === "visible A" ? 'console.log("A-ready");' : "",
      waitForSwitch,
    ].join("\n"));
    file("b.mjs", 'console.log("B-ready");' + echo);
    file("Offline Agent.cmd", '@echo off\r\n"' + process.execPath + '" a.mjs\r\n"' + process.execPath + '" b.mjs\r\n');
    const updated = await server.executeCommand({ type: "agents.update", change: {
      kind: "profile", id: "claude", patch: { command, enabled: true, permission: "ask" },
    } });
    expect(updated.agents.find(a => a.providerId === "claude")?.binaryPath).toBe(command);
    await server.executeCommand({ type: "agents.update", change: {
      kind: "environment", id: "claude", name: "CLAUDE_CONFIG_DIR", value: home,
    } });
    const { session, terminal } = await server.executeCommand({
      type: "session.create", worktreeId, providerId: "claude", surface: "cli", policy: "ask",
    });
    const output = () => server.ptys.getScrollback(terminal!.id);
    await waitFor(() => marker("ready") && (mode !== "visible A" || output().includes("A-ready")), "A did not start");
    if (mode === "original") {
      const result = await back(session.id);
      expect(result.session).toMatchObject({ surface: "chat", providerSessionId: "local" });
      expect(result.importedCount).toBe(1);
      expect(server.ptys.listSessions()).toHaveLength(0);
      return;
    }
    const first = liveTree(terminal!.pid!)!.at(-1)!;
    file("next");
    await waitFor(() => output().includes("B-ready"), "B did not start");
    const second = liveTree(terminal!.pid!)!.at(-1)!;
    expect(second.name).toBe(first.name);
    expect(second.parent).toBe(first.parent);
    expect(second.started).not.toBe(first.started);
    const result = await back(session.id);
    expect(result.terminalWarning?.reason).toBe("other");
    expect(result.session.surface).toBe("cli");
    expect(server.sessions.listMessages(session.id)).toHaveLength(0);
    server.ptys.write(terminal!.id, "ping\r");
    await waitFor(() => output().includes("B-alive"), "Cancelling interrupted B");
  });

  it.each([
    ["readable", "shell"], ["unreadable", "shell"], ["unreadable", "silent child"], ["lost", "silent child"],
  ])("preserves B when a %s snapshot changes under a fixed %s", async (probe, parent) => {
    const { session, terminal } = await server.executeCommand({
      type: "session.create", worktreeId, providerId: "mock", surface: "cli",
    });
    const { id, pid } = terminal!;
    const output = () => server.ptys.getScrollback(id);
    await waitFor(() => output().includes("mock-cli>"), "Mock did not start");
    server.ptys.write(id, "\x15exit\r");
    await waitFor(() => liveTree(pid!)?.length === 1, "Mock did not exit");
    file("a.mjs", 'import { existsSync, writeFileSync } from "node:fs"; writeFileSync("ready", "");' + waitForSwitch);
    file("b.mjs", 'import { writeFileSync } from "node:fs"; writeFileSync("second", String(process.pid));' + echo);
    // A fixed parent forwards input to its current child. Neither child
    // writes to the terminal before the test explicitly pings B.
    file("parent.mjs", [
      'import { spawn } from "node:child_process";',
      'const run = name => spawn(process.execPath, [name], { stdio: "inherit" });',
      'run("a.mjs").once("exit", () => run("b.mjs"));',
    ].join("\n"));
    server.ptys.write(id, parent === "shell" ? "node a.mjs; node b.mjs\r" : "node parent.mjs\r");
    await waitFor(() => marker("ready"), "A did not start");
    const start = processes.terminalStart(pid!);
    const original = liveTree(pid!)!;
    expect(start).toBeTruthy();
    let unreadable = probe === "unreadable";
    vi.spyOn(processes, "terminalTree").mockImplementation(p => unreadable && p === pid ? undefined : liveTree(p));
    const { terminalWarning } = await back(session.id);
    expect(terminalWarning?.reason).toBe(unreadable ? "unknown" : "other");
    unreadable = probe !== "readable";
    file("next"); // No input to the PTY during the handoff.
    await waitFor(() => marker("second"), "B did not start");
    const replacement = liveTree(pid!)!;
    expect(replacement.slice(0, -1)).toEqual(original.slice(0, -1));
    expect(replacement.at(-1)?.pid).toBe(Number(readFileSync(join(cwd, "second"), "utf8")));
    expect(replacement.at(-1)?.started).not.toBe(original.at(-1)?.started);
    expect(processes.terminalStart(pid!)).toBe(start);
    await expect(back(session.id, terminalWarning!.token ?? "unissued")).rejects.toThrow(/变更|过期/);
    if (probe === "unreadable") expect(terminalWarning).toEqual({ reason: "unknown" });
    expect(server.store.getAgentSession(session.id)).toMatchObject({ surface: "cli", activeTerminalId: id });
    server.ptys.write(id, "ping\r");
    await waitFor(() => output().includes("B-alive"), "Stale confirmation interrupted B");
  });
});
