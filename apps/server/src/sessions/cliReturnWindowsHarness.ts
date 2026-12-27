import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import * as processes from "../pty/terminalProcesses.js";
import { encodeClaudeCwd } from "./transcriptResolver.js";

// Shared harness for Windows ConPTY handoff/return tests. Keeps each sibling
// test file independently schedulable across Vitest workers.
export function createCliReturnHarness() {
  let server!: FlowServerHandle;
  let root!: string;
  let cwd!: string;
  let worktreeId!: string;
  let active: { id: string; root: processes.ProcessIdentity } | undefined;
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
  const read = (path: string) => marker(path) ? readFileSync(join(cwd, path), "utf8") : "";
  const waitForSwitch = 'while (!existsSync("next")) await new Promise(r => setTimeout(r, 50));';
  const writeB = (silent: boolean) => file("b.mjs", [
    'import { appendFileSync, existsSync, writeFileSync } from "node:fs";',
    'writeFileSync("second", String(process.pid));',
    silent ? "" : 'console.log("B-ready", process.pid);',
    'setInterval(() => { if (existsSync("stop")) { writeFileSync("stopped", String(process.pid)); process.exit(0); }',
    '  appendFileSync("beats", "x"); }, 50);',
    'process.stdin.on("data", data => { if (data.includes("ping")) console.log("B-alive"); });',
    'setTimeout(() => process.exit(0), 30_000);',
  ].join("\n"));

  const taskTree = async (pid: number, markerFile: string) => {
    let snapshot: processes.TerminalProcess[] | undefined;
    await waitFor(() => {
      const child = Number(read(markerFile));
      if (!child) return false;
      snapshot = liveTree(pid);
      return snapshot?.some(p => p.pid === child) ?? false;
    }, "Fixture process absent from the terminal tree");
    expect(snapshot!.at(-1)?.pid).toBe(Number(read(markerFile)));
    return snapshot!;
  };

  const ping = async (id: string) => {
    const initial = read("beats").length;
    const previous = server.ptys.getScrollback(id).split("B-alive").length;
    server.ptys.write(id, "ping\r");
    await waitFor(() => read("beats").length >= initial + 3 &&
      server.ptys.getScrollback(id).split("B-alive").length > previous, "B lost its heartbeat or terminal input");
  };

  async function stopFixture() {
    if (!active || !marker("second")) return;
    const { id, root: rootProc } = active;
    const runtime = server;
    const pid = Number(read("second"));
    const started = processes.terminalStart(pid);
    file("stop");
    if (started) await waitFor(() => read("stopped") === String(pid) && processes.hasExited({ pid, started }),
      "B did not acknowledge shutdown");
    await waitFor(() => processes.hasExited(rootProc) &&
      !runtime.ptys.listSessions().some(t => t.id === id && t.status === "running"), "Fixture console did not exit");
    if (active?.id === id) active = undefined;
  }

  beforeEach(async () => {
    active = undefined;
    root = mkdtempSync(join(tmpdir(), "flow-switch-"));
    cwd = join(root, "fixture");
    mkdirSync(cwd);
    server = await createFlowServer({ dataDir: join(root, "runtime"), port: 0 });
    const { mainWorktree } = await server.executeCommand({ type: "project.import", repoPath: cwd });
    worktreeId = mainWorktree.id;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const runtime = server;
    const directory = root;
    try { await stopFixture(); }
    finally {
      await runtime?.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  async function launchAgent(visible: boolean, mode: "direct" | "nested" | "leaf" | "exe" = "direct") {
    const home = join(root, "offline");
    const command = mode === "exe" ? process.execPath : join(cwd, "Offline Agent.cmd");
    const history = join(home, "projects", encodeClaudeCwd(cwd));
    mkdirSync(history, { recursive: true });
    file("a.mjs", [
      'import { existsSync, writeFileSync } from "node:fs";',
      'writeFileSync(' + JSON.stringify(join(history, "local.jsonl")) +
        ', JSON.stringify({type:"user", cwd:process.cwd(), message:{content:"from A"}})+"\\n");',
      'writeFileSync("ready", String(process.pid));',
      visible ? 'console.log("A-ready");' : "",
      waitForSwitch,
    ].join("\n"));
    writeB(false);
    const nested = mode === "nested" || mode === "leaf";
    if (nested) {
      copyFileSync(process.execPath, join(cwd, "claude.exe"));
      file("parent.mjs", [
        'import { spawn } from "node:child_process";',
        'const run = name => spawn(' + JSON.stringify(join(cwd, "claude.exe")) + ', [name], { stdio: "inherit" });',
        mode === "leaf" ? 'await import("./a.mjs"); run("b.mjs");' : 'run("a.mjs").once("exit", () => run("b.mjs"));',
      ].join("\n"));
    }
    file("Offline Agent.cmd", '@echo off\r\n"' + process.execPath +
      (nested ? '" parent.mjs\r\n' : '" a.mjs\r\n"' + process.execPath + '" b.mjs\r\n'));
    const updated = await server.executeCommand({ type: "agents.update", change: {
      kind: "profile", id: "claude", patch: {
        command, enabled: true, permission: "ask", ...(mode === "exe" && { args: "a.mjs" }),
      },
    } });
    expect(updated.agents.find(a => a.providerId === "claude")?.binaryPath).toBe(command);
    await server.executeCommand({ type: "agents.update", change: {
      kind: "environment", id: "claude", name: "CLAUDE_CONFIG_DIR", value: home,
    } });
    const { session, terminal } = await server.executeCommand({
      type: "session.create", worktreeId, providerId: "claude", surface: "cli", policy: "ask",
    });
    const output = () => server.ptys.getScrollback(terminal!.id);
    await waitFor(() => marker("ready") && (!visible || output().includes("A-ready")), "A did not start");
    const initial = await taskTree(terminal!.pid!, "ready");
    active = { id: terminal!.id, root: initial[0] };
    return { session, terminal: terminal!, output, initial };
  }

  async function launchReplacement(parent: string) {
    const { session, terminal } = await server.executeCommand({
      type: "session.create", worktreeId, providerId: "mock", surface: "cli",
    });
    const { id, pid } = terminal!;
    const output = () => server.ptys.getScrollback(id);
    await waitFor(() => output().includes("mock-cli>"), "Mock did not start");
    let mock: processes.TerminalProcess | undefined;
    await waitFor(() => {
      mock = liveTree(pid!)?.find(p => p.parent === pid && p.name === "node");
      return !!mock;
    }, "Mock missing from the terminal tree");
    expect(mock).toBeDefined();
    server.ptys.write(id, "\x15exit\r");
    await waitFor(() => processes.hasExited(mock!), "Mock did not exit");
    await waitFor(() => liveTree(pid!)?.length === 1, "Mock exited but the shell did not become idle");
    file("a.mjs", 'import { existsSync, writeFileSync } from "node:fs"; writeFileSync("ready", String(process.pid));' + waitForSwitch);
    writeB(true);
    file("parent.mjs", [
      'import { spawn } from "node:child_process";',
      'const run = name => spawn(process.execPath, [name], { stdio: "inherit" });',
      'run("a.mjs").once("exit", () => run("b.mjs"));',
    ].join("\n"));
    server.ptys.write(id, parent === "shell" ? "node a.mjs; node b.mjs; exit\r" : "node parent.mjs; exit\r");
    const initial = await taskTree(pid!, "ready");
    active = { id, root: initial[0] };
    return { session, terminal: terminal!, initial };
  }

  function expectStopped(initial: processes.TerminalProcess[]) {
    for (const p of initial) expect(processes.terminalStart(p.pid)).not.toBe(p.started);
    expect(marker("second")).toBe(false);
    expect(read("beats")).toBe("");
  }

  return {
    get server() { return server; },
    get cwd() { return cwd; },
    liveTree,
    back,
    waitFor,
    file,
    marker,
    read,
    taskTree,
    ping,
    stopFixture,
    launchAgent,
    launchReplacement,
    expectStopped,
  };
}
