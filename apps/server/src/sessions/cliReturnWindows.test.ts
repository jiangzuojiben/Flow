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
  const read = (path: string) => marker(path) ? readFileSync(join(cwd, path), "utf8") : "";
  const waitForSwitch = 'while (!existsSync("next")) await new Promise(r => setTimeout(r, 50));';
  const writeB = (silent: boolean) => file("b.mjs", [
    'import { appendFileSync, existsSync, writeFileSync } from "node:fs";',
    'writeFileSync("second", String(process.pid));',
    silent ? "" : 'console.log("B-ready", process.pid);',
    'setInterval(() => { if (existsSync("stop")) process.exit(0); appendFileSync("beats", "x"); }, 50);',
    'process.stdin.on("data", data => { if (data.includes("ping")) console.log("B-alive"); });',
    'setTimeout(() => process.exit(0), 30_000);',
  ].join("\n"));
  const taskTree = async (pid: number, marker: string) => {
    let snapshot: processes.TerminalProcess[] | undefined;
    await waitFor(() => {
      const child = Number(read(marker));
      if (!child) return false;
      snapshot = liveTree(pid);
      return snapshot?.some(p => p.pid === child) ?? false;
    }, "Fixture process absent from the terminal tree");
    // Verify which process the snapshot represents, even if another PID on
    // the machine has an obsolete parent link into this tree.
    expect(snapshot!.at(-1)?.pid).toBe(Number(read(marker)));
    return snapshot!;
  };
  const ping = async (id: string) => {
    const initial = read("beats").length;
    const previous = server.ptys.getScrollback(id).split("B-alive").length;
    server.ptys.write(id, "ping\r");
    await waitFor(() => read("beats").length >= initial + 3 &&
      server.ptys.getScrollback(id).split("B-alive").length > previous, "B lost its heartbeat or terminal input");
  };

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
    file("stop");
    await server?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  async function launchBatch(visible: boolean) {
    const home = join(root, "offline");
    const command = join(cwd, "Offline Agent.cmd");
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
    await waitFor(() => marker("ready") && (!visible || output().includes("A-ready")), "A did not start");
    const initial = await taskTree(terminal!.pid!, "ready");
    return { session, terminal: terminal!, output, initial };
  }

  it.each(["original", "silent A", "visible A"])("checks .cmd launch identity (%s)", async mode => {
    const { session, terminal, output, initial } = await launchBatch(mode === "visible A");
    if (mode === "original") {
      const mismatched = initial.map(p => ({ ...p }));
      mismatched.at(-1)!.started = String(BigInt(mismatched.at(-1)!.started) - 1n);
      expect(processes.pinTerminalProcesses(mismatched)).toBeUndefined();
      expect(liveTree(terminal.pid!)).toEqual(initial);
      const result = await back(session.id);
      expect(result.session).toMatchObject({ surface: "chat", providerSessionId: "local" });
      expect(result.importedCount).toBe(1);
      expect(server.ptys.listSessions()).toHaveLength(0);
      expectStopped(initial);
      return;
    }
    const first = initial.at(-1)!;
    file("next");
    await waitFor(() => output().includes("B-ready"), "B did not start");
    const second = (await taskTree(terminal.pid!, "second")).at(-1)!;
    expect(second.name).toBe(first.name);
    expect(second.parent).toBe(first.parent);
    expect(second.started).not.toBe(first.started);
    const result = await back(session.id);
    expect(result.terminalWarning?.reason).toBe("other");
    expect(result.session.surface).toBe("cli");
    expect(server.sessions.listMessages(session.id)).toHaveLength(0);
    await ping(terminal.id);
  });

  async function launchReplacement(parent: string) {
    const { session, terminal } = await server.executeCommand({
      type: "session.create", worktreeId, providerId: "mock", surface: "cli",
    });
    const { id, pid } = terminal!;
    const output = () => server.ptys.getScrollback(id);
    await waitFor(() => output().includes("mock-cli>"), "Mock did not start");
    const mock = liveTree(pid!)!.find(p => p.parent === pid && p.name === "node")!;
    expect(mock).toBeDefined();
    server.ptys.write(id, "\x15exit\r");
    await waitFor(() => processes.terminalStart(mock.pid) !== mock.started, "Mock did not exit");
    await waitFor(() => liveTree(pid!)?.length === 1, "Mock exited but the shell did not become idle");
    file("a.mjs", 'import { existsSync, writeFileSync } from "node:fs"; writeFileSync("ready", String(process.pid));' + waitForSwitch);
    writeB(true);
    // Both children inherit the PTY and stay silent until pinged.
    file("parent.mjs", [
      'import { spawn } from "node:child_process";',
      'const run = name => spawn(process.execPath, [name], { stdio: "inherit" });',
      'run("a.mjs").once("exit", () => run("b.mjs"));',
    ].join("\n"));
    server.ptys.write(id, parent === "shell" ? "node a.mjs; node b.mjs\r" : "node parent.mjs\r");
    const initial = await taskTree(pid!, "ready");
    return { session, terminal: terminal!, initial };
  }

  it.each([
    ["readable", "shell"], ["unreadable", "shell"], ["unreadable", "silent child"], ["lost", "silent child"],
  ])("preserves B during handoff (%s, %s)", async (probe, parent) => {
    const { session, terminal: { id, pid }, initial: original } = await launchReplacement(parent);
    const start = processes.terminalStart(pid!);
    expect(start).toBeTruthy();
    let unreadable = probe === "unreadable";
    vi.spyOn(processes, "terminalTree").mockImplementation(p => unreadable && p === pid ? undefined : liveTree(p));
    const { terminalWarning } = await back(session.id);
    expect(terminalWarning?.reason).toBe(unreadable ? "unknown" : "other");
    unreadable = probe !== "readable";
    file("next"); // No input to the PTY during the handoff.
    const replacement = await taskTree(pid!, "second");
    expect(replacement.slice(0, -1)).toEqual(original.slice(0, -1));
    expect(replacement.at(-1)?.pid).toBe(Number(readFileSync(join(cwd, "second"), "utf8")));
    expect(replacement.at(-1)?.started).not.toBe(original.at(-1)?.started);
    expect(processes.terminalStart(pid!)).toBe(start);
    await expect(back(session.id, terminalWarning!.token ?? "unissued")).rejects.toThrow(/变更|过期/);
    if (probe === "unreadable") expect(terminalWarning).toEqual({ reason: "unknown" });
    expect(server.store.getAgentSession(session.id)).toMatchObject({ surface: "cli", activeTerminalId: id });
    await ping(id);
  });

  function expectStopped(initial: processes.TerminalProcess[]) {
    for (const p of initial) expect(processes.terminalStart(p.pid)).not.toBe(p.started);
    expect(marker("second")).toBe(false);
    expect(read("beats")).toBe("");
  }

  it("stops a confirmed shell task without advancing the shell to B", async () => {
    const { session, initial } = await launchReplacement("shell");
    const { terminalWarning } = await back(session.id);
    expect(terminalWarning?.reason).toBe("other");
    expect((await back(session.id, terminalWarning!.token)).session.surface).toBe("chat");
    expect(server.ptys.listSessions()).toHaveLength(0);
    expectStopped(initial);
  });

  it.each(["automatic", "confirmed"])("leaves late B fully interactive during %s close", async path => {
    const { session, terminal, initial } = path === "automatic" ? await launchBatch(false) : await launchReplacement("shell");
    const warning = path === "confirmed" ? (await back(session.id)).terminalWarning : undefined;
    if (path === "confirmed") expect(warning?.reason).toBe("other");
    const pin = processes.pinTerminalProcesses;
    // Block only this test worker at the last possible boundary. The real
    // command, shell and PTY run independently. Let A exit and B start after
    // verification but before the first TerminateProcess on a pinned handle.
    vi.spyOn(processes, "pinTerminalProcesses").mockImplementationOnce(tree => {
      expect(tree).toEqual(initial);
      const pinned = pin(tree)!;
      return { ...pinned, stop() {
        file("next");
        const signal = new Int32Array(new SharedArrayBuffer(4));
        const deadline = Date.now() + 5_000;
        while (read("beats").length < 4 && Date.now() < deadline) Atomics.wait(signal, 0, 0, 20);
        expect(read("beats").length).toBeGreaterThanOrEqual(4);
        return pinned.stop();
      } };
    });
    const broadClose = vi.spyOn(server.ptys, "closeSession");
    await expect(back(session.id, warning?.token)).rejects.toThrow(/已保留终端/);
    expect(broadClose).not.toHaveBeenCalled();
    expect(server.store.getAgentSession(session.id)).toMatchObject({ surface: "cli", activeTerminalId: terminal.id });
    expect(server.ptys.listSessions()).toContainEqual(expect.objectContaining({ id: terminal.id, status: "running" }));
    for (const p of initial) expect(processes.terminalStart(p.pid)).not.toBe(p.started);
    const b = Number(read("second"));
    const bStart = processes.terminalStart(b);
    expect(bStart).toBeTruthy();
    await ping(terminal.id);
    if (warning) await expect(back(session.id, warning.token)).rejects.toThrow(/确认/);
    expect((await back(session.id)).terminalWarning).toEqual({ reason: "unknown" });
    expect(server.sessions.syncTranscriptFromDisk(session.id).importedCount).toBe(0);
    expect(server.sessions.listMessages(session.id)).toHaveLength(path === "automatic" ? 1 : 0);
    await ping(terminal.id);
    expect(processes.terminalStart(b)).toBe(bStart);
  });
});
