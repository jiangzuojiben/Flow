import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  // A detached ConPTY client may still hold the fixture directory after the
  // manager finishes. Wait for the actual child and console, in that order.
  async function stopFixture() {
    if (!active || !marker("second")) return;
    const { id, root } = active;
    const runtime = server;
    const pid = Number(read("second"));
    const started = processes.terminalStart(pid);
    file("stop");
    if (started) await waitFor(() => read("stopped") === String(pid) && processes.hasExited({ pid, started }),
      "B did not acknowledge shutdown");
    await waitFor(() => processes.hasExited(root) &&
      !runtime.ptys.listSessions().some(t => t.id === id && t.status === "running"), "Fixture console did not exit");
    if (active?.id === id) active = undefined;
  }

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

  it.each(["original", "exe", "silent A", "visible A"])("checks Windows launch identity (%s)", async mode => {
    const { session, terminal, output, initial } = await launchAgent(mode === "visible A", mode === "exe" ? "exe" : "direct");
    if (mode === "original" || mode === "exe") {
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
    // Both children inherit the PTY and stay silent until pinged.
    file("parent.mjs", [
      'import { spawn } from "node:child_process";',
      'const run = name => spawn(process.execPath, [name], { stdio: "inherit" });',
      'run("a.mjs").once("exit", () => run("b.mjs"));',
    ].join("\n"));
    // Let the dedicated shell finish on its own after B acknowledges stop.
    // A second command during PSReadLine reinitialization can be dropped.
    server.ptys.write(id, parent === "shell" ? "node a.mjs; node b.mjs; exit\r" : "node parent.mjs; exit\r");
    const initial = await taskTree(pid!, "ready");
    active = { id, root: initial[0] };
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

  it.each(["automatic", "confirmed"])("stops a stable nested %s launch before B starts", async path => {
    const { session, initial } = path === "automatic" ? await launchAgent(false, "nested") : await launchReplacement("silent child");
    const warning = path === "confirmed" ? (await back(session.id)).terminalWarning : undefined;
    if (path === "confirmed") expect(warning?.reason).toBe("other");
    expect((await back(session.id, warning?.token)).session.surface).toBe("chat");
    expect(server.ptys.listSessions()).toHaveLength(0);
    expectStopped(initial);
  });

  it("holds the verified task still through the final check and releases every hold on refusal", async () => {
    const { terminal } = await launchReplacement("silent child");
    file("next");
    const tree = await taskTree(terminal.pid!, "second");
    await ping(terminal.id);
    const pinned = processes.pinTerminalProcesses(tree)!;
    const samples: number[] = [];
    try {
      const stopped = pinned.stop(() => {
        samples.push(read("beats").length);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 260);
        samples.push(read("beats").length);
        throw new Error("Refuse the final verification");
      });
      expect(stopped).toBe(false);
      expect(samples).toHaveLength(2);
      expect(samples[0]).toBeGreaterThan(0);
      expect(samples[1]).toBe(samples[0]);
      expect(pinned.running()).toBe(true);
    } finally { pinned.release(); }
    expect(liveTree(terminal.pid!)).toEqual(tree);
    await ping(terminal.id);
  });

  it.each([
    ["automatic", "direct", 4], ["confirmed", "direct", 4],
    ["automatic", "nested", 7], ["confirmed", "nested", 18], ["automatic", "leaf", 7],
  ] as const)("leaves late B fully interactive during %s close (%s)", async (path, mode, beats) => {
    const { session, terminal, initial } = path === "automatic" ? await launchAgent(false, mode)
      : await launchReplacement(mode === "direct" ? "shell" : "silent child");
    const warning = path === "confirmed" ? (await back(session.id)).terminalWarning : undefined;
    if (path === "confirmed") expect(warning?.reason).toBe("other");
    const pin = processes.pinTerminalProcesses;
    // Block only this test worker at the last possible boundary. The real
    // command, shell and PTY run independently. Let A exit and B start after
    // verification but before the first TerminateProcess on a pinned handle.
    vi.spyOn(processes, "pinTerminalProcesses").mockImplementationOnce(tree => {
      expect(tree).toEqual(initial);
      const pinned = pin(tree)!;
      const running = vi.fn(pinned.running);
      return { ...pinned, running, stop(verify) {
        expect(running).toHaveReturnedWith(true);
        file("next");
        const signal = new Int32Array(new SharedArrayBuffer(4));
        const deadline = Date.now() + 5_000;
        while (read("beats").length < beats && Date.now() < deadline) Atomics.wait(signal, 0, 0, 20);
        expect(read("beats").length).toBeGreaterThanOrEqual(beats);
        return pinned.stop(verify);
      } };
    });
    const broadClose = vi.spyOn(server.ptys, "closeSession");
    await expect(back(session.id, warning?.token)).rejects.toThrow(/已保留终端/);
    expect(broadClose).not.toHaveBeenCalled();
    expect(server.store.getAgentSession(session.id)).toMatchObject({ surface: "cli", activeTerminalId: terminal.id });
    expect(server.ptys.listSessions()).toContainEqual(expect.objectContaining({ id: terminal.id, status: "running" }));
    // Even a targeted stop of the original Node parent can tear down its
    // kill-on-close job. The entire live ancestry must remain attached to B.
    const replacement = await taskTree(initial[0].pid, "second");
    expect(replacement.slice(0, -1)).toEqual(mode === "leaf" ? initial : initial.slice(0, -1));
    if (mode !== "leaf") {
      expect(processes.hasExited(initial.at(-1)!)).toBe(true);
      expect(replacement.at(-1)!.name).toBe(initial.at(-1)!.name);
    }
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
    expect(liveTree(initial[0].pid)).toEqual(replacement);
    await stopFixture();
    for (const p of initial) expect(processes.terminalStart(p.pid)).not.toBe(p.started);
    const retry = await back(session.id);
    expect(retry).toMatchObject({ session: { surface: "chat" }, detachedTerminal: true, importedCount: 0 });
    expect(server.ptys.listSessions().find(t => t.id === terminal.id)?.linkedAgentSessionId).toBeUndefined();
  });
});
