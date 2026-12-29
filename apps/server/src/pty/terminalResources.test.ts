import { expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentSettingsService } from "../adapters/agentSettings.js";
import { createFlowServer } from "../server.js";
import { FlowSqliteStore } from "../db/sqliteStore.js";
import { CliWriters } from "./cliWriters.js";
import { PtySessionManager } from "./ptyManager.js";
import { trackRootMemory } from "./terminalProcesses.js";

const ports = vi.hoisted(() => new Map<string, {
  cwd: string; root: string;
  data: (s: string) => void; exit: (event: { exitCode: number }) => void; writes: string[];
}>());
vi.mock("./terminalShells.js", () => ({
  resolveTerminalShell: async () => ({ id: "cmd", file: "offline", args: [] }),
}));
vi.mock("node-pty", () => ({
  spawn(_file: string, _args: string[], { env, cwd }: { cwd: string; env: Record<string, string> }) {
    const port = { cwd, root: env.FLOW_WORKTREE_PATH, data: (_s: string) => {},
      exit: (_event: { exitCode: number }) => {}, writes: [] as string[] };
    ports.set(env.FLOW_TERMINAL_ID, port);
    return {
      onData(fn: typeof port.data) { port.data = fn; },
      onExit(fn: typeof port.exit) { port.exit = fn; },
      write(s: string) { port.writes.push(s); },
    };
  },
}));

it("isolates prefill from existing input and CLI, and reports only live activity", () => {
  const store = new FlowSqliteStore(":memory:");
  try {
    const manager = new PtySessionManager({ onOutput() {}, onExit() {}, onLifecycleChange() {} }, new CliWriters(store));
    const params = { cwd: "/one", worktreeId: "one", terminalShell: { id: "cmd" as const, file: "cmd.exe", args: [] } };
    const old = manager.createSession(params);
    manager.write(old.id, "old input");
    const cli = manager.createSession({ ...params, linkedAgentSessionId: "agent" });
    const fresh = manager.createSession(params);
    const command = { terminalId: fresh.id, worktreeId: "one", createdAt: fresh.createdAt, text: " npm test " };
    expect(manager.resources().find(r => r.id === fresh.id)).toMatchObject({ lastActivityAt: undefined, rssBytes: undefined });
    expect(() => manager.prefill(command, params.cwd)).toThrow();
    for (const t of [fresh, old, cli]) ports.get(t.id)!.data("ready");
    for (const t of [old, cli])
      expect(() => manager.prefill({ ...command, terminalId: t.id, createdAt: t.createdAt }, params.cwd)).toThrow();
    for (const text of ["x\ry", "x\n", "\u001b[200~x", "x\u2028", "x\u0085"])
      expect(() => manager.prefill({ ...command, text }, params.cwd)).toThrow();
    expect(() => manager.prefill(command, "/two")).toThrow();
    expect(() => manager.prefill({ ...command, worktreeId: "two" }, params.cwd)).toThrow();
    manager.prefill(command, params.cwd);
    expect(() => manager.prefill(command, params.cwd)).toThrow();
    expect(ports.get(fresh.id)?.writes).toEqual([" npm test "]);
    expect(ports.get(old.id)?.writes).toEqual(["old input"]);
    expect(ports.get(cli.id)?.writes).toEqual([]);
    expect(manager.resources().every(r => !!r.lastActivityAt)).toBe(true);
    ports.get(fresh.id)!.exit({ exitCode: 0 });
    expect(manager.resources().map(r => r.id)).toEqual([old.id, cli.id]);
  } finally { store.db.close(); ports.clear(); }
});

it("samples only an identified root and leaves missing PIDs unknown", () => {
  expect(trackRootMemory(0)).toBeUndefined();
  expect(trackRootMemory(-1)).toBeUndefined();
  if (process.platform === "linux" || process.platform === "win32")
    expect(trackRootMemory(process.pid)?.()).toBeGreaterThan(0);
});

it("checks project and reverse CLI ownership on the isolated runtime before writing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flow-terminal-rpc-"));
  const scan = vi.spyOn(AgentSettingsService.prototype, "refresh").mockResolvedValue({ detected: 0 });
  const runtime = await createFlowServer({ port: 0, dataDir: dir });
  try {
    const stamps = { createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    runtime.store.upsertProjectWithMainWorktree({
      ...stamps, id: "p", name: "Fixture", repoPath: dir, isGitRepo: false, defaultBranch: "folder",
    }, {
      ...stamps, id: "w", projectId: "p", name: "Fixture", path: dir, branch: "folder",
      baseRef: "folder", baseCommit: "NONE", isMainCheckout: true, status: "ready",
    });
    const { terminal } = await runtime.executeCommand({ type: "terminal.create", worktreeId: "w" });
    const port = ports.get(terminal.id)!;
    port.data("ready");
    const cwd = "my dir & echo test";
    mkdirSync(join(dir, cwd));
    writeFileSync(join(dir, "file"), "");
    symlinkSync(join(dir, cwd), join(dir, "alias"), "junction");
    const create = { type: "terminal.create" as const, worktreeId: "w", cwd };
    for (const bad of ["", ".", "../outside", ".git", join(dir, cwd), "file", "missing", "alias", "alias/child", "C:rel"]) {
      await expect(runtime.executeCommand({ ...create, cwd: bad })).rejects.toThrow();
    }
    await expect(runtime.executeCommand({ ...create, command: "echo" })).rejects.toThrow();
    await expect(runtime.executeCommand({ ...create, linkedAgentSessionId: "cli" })).rejects.toThrow();
    expect(ports.size).toBe(1);
    const { terminal: child } = await runtime.executeCommand(create);
    expect(child.cwd).toBe(realpathSync(join(dir, cwd)));
    const childPort = ports.get(child.id)!;
    expect(childPort).toMatchObject({ cwd: child.cwd, root: dir, writes: [] });
    expect(child.id).not.toBe(terminal.id);
    childPort.exit({ exitCode: 0 });
    const prefill = { type: "terminal.prefill" as const, terminalId: terminal.id,
      createdAt: terminal.createdAt, projectId: "p", worktreeId: "w", text: "echo ok" };
    await expect(runtime.executeCommand({ ...prefill, projectId: "other" })).rejects.toThrow(/目标/);
    runtime.store.db.prepare(`INSERT INTO agent_sessions
      (id, project_id, worktree_id, title, provider_id, active_terminal_id, created_at, updated_at)
      VALUES ('agent','p','w','Fixture','mock',?,'','')`).run(terminal.id);
    await expect(runtime.executeCommand(prefill)).rejects.toThrow(/目标/);
    expect(port.writes).toEqual([]);
    runtime.store.db.exec("UPDATE agent_sessions SET active_terminal_id = NULL WHERE id = 'agent'");
    await runtime.executeCommand(prefill);
    expect(port.writes).toEqual(["echo ok"]);
    const { terminals } = await runtime.executeCommand({ type: "terminal.resources" });
    expect(terminals).toEqual([{ id: terminal.id, createdAt: terminal.createdAt, lastActivityAt: expect.any(Number) }]);
    expect(await runtime.executeCommand({ type: "usage.history", from: "2026-02-01", to: "2026-02-07" })).toEqual({ rows: [] });
    port.exit({ exitCode: 0 });
  } finally {
    await runtime.close();
    scan.mockRestore();
    ports.clear();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
