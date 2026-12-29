import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TerminalShellError, type TerminalShellOption } from "@flow/shared";
import { FlowSqliteStore } from "../db/sqliteStore.js";
import { createFlowServer } from "../server.js";
import { CliWriters } from "./cliWriters.js";
import { PtySessionManager } from "./ptyManager.js";
import { detectTerminalShells, resolveTerminalShell } from "./terminalShells.js";

const spawn = vi.hoisted(() => vi.fn((_file: string, _args: string[], _options: { env: NodeJS.ProcessEnv }) => ({
  onData() {}, onExit() {}, kill() {}, write() {},
})));
vi.mock("node-pty", () => ({ spawn }));

describe("Windows terminal shell discovery", () => {
  it("prefers pwsh, locates Git for Windows from its cmd directory and ignores unsafe PATH entries", async () => {
    const files = [
      "D:\\Power Shell\\pwsh.exe", "D:\\Win\\System32\\cmd.exe", "D:\\Utils\\PortableGit\\bin\\bash.exe",
    ];
    const check = vi.fn(async (file: string) => files.includes(file));
    const found = await detectTerminalShells("win32", {
      Path: '.;;relative;D:local;\\\\host\\share;"D:\\Power Shell";D:\\Utils\\PortableGit\\cmd',
      SystemRoot: "D:\\Win",
    }, check);
    expect(found).toEqual([
      { id: "powershell", path: files[0] }, { id: "cmd", path: files[1] }, { id: "git-bash", path: files[2] },
    ]);
    expect(check.mock.calls.every(([file]) => file.startsWith("D:\\"))).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("falls back to Windows PowerShell and never treats WSL or an unrelated bash.exe as Git Bash", async () => {
    const windows = "D:\\Win\\System32";
    const legacy = windows + "\\WindowsPowerShell\\v1.0\\powershell.exe";
    const found = await detectTerminalShells("win32", {
      SystemRoot: "D:\\Win", PATH: windows + ";D:\\msys64\\usr\\bin",
    }, async file => [legacy, windows + "\\bash.exe", "D:\\msys64\\usr\\bin\\bash.exe"].includes(file));
    expect(found).toEqual([{ id: "powershell", path: legacy }, { id: "cmd" }, { id: "git-bash" }]);
  });

  it("recognizes a custom Git install by its cmd launcher, not just a sibling bash.exe", async () => {
    const files = new Set(["D:\\custom\\bin\\bash.exe"]);
    const check = () => detectTerminalShells("win32", { PATH: "D:\\custom\\cmd" }, async file => files.has(file));
    expect((await check()).find(item => item.id === "git-bash")?.path).toBeUndefined();
    files.add("D:\\custom\\cmd\\git.exe");
    expect((await check()).find(item => item.id === "git-bash")?.path).toBe("D:\\custom\\bin\\bash.exe");
  });

  it("finds a per-user Git installation and rechecks paths before launch", async () => {
    const git = "D:\\Local\\Programs\\Git\\usr\\bin\\bash.exe";
    const files = new Set(["D:\\Win\\System32\\cmd.exe", git]);
    const detect = () => detectTerminalShells("win32", { LOCALAPPDATA: "D:\\Local", SystemRoot: "D:\\Win" },
      async file => files.has(file));
    expect(await resolveTerminalShell(undefined, undefined, detect)).toMatchObject({ id: "cmd", args: [] });
    expect(await resolveTerminalShell("git-bash", undefined, detect)).toEqual({
      id: "git-bash", file: git, args: ["--login", "-i"],
    });
    files.delete(git);
    await expect(resolveTerminalShell("git-bash", undefined, detect)).rejects.toThrow(/Git Bash.*重新检测/);
    files.clear();
    await expect(resolveTerminalShell(undefined, undefined, detect)).rejects.toThrow(TerminalShellError);
    files.add("D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(await resolveTerminalShell(undefined, undefined, detect)).toMatchObject({ id: "powershell", args: ["-NoLogo"] });
  });

  it("preserves other platforms and linked sessions and refuses untrusted launch specifications", async () => {
    const detect = vi.fn(async (): Promise<TerminalShellOption[]> => detectTerminalShells("linux"));
    for (const value of [null, "", "constructor", "__proto__", "cmd.exe /c echo", "D:\\Tools\\pwsh.exe", ["cmd"], { id: "cmd" }]) {
      await expect(resolveTerminalShell(value, undefined, detect)).rejects.toThrow(TerminalShellError);
    }
    expect(await resolveTerminalShell(undefined, "agent", detect)).toBeUndefined();
    await expect(resolveTerminalShell("cmd", "agent", detect)).rejects.toThrow(/智能体/);
    expect(detect).not.toHaveBeenCalled();
    expect(await resolveTerminalShell(undefined, undefined, detect)).toBeUndefined();
    await expect(resolveTerminalShell("cmd", undefined, detect)).rejects.toThrow(TerminalShellError);
  });
});

describe("ordinary terminal boundaries", () => {
  it("keeps an existing PTY and both native and command-based agent launches independent of the choice", async () => {
    spawn.mockClear();
    const store = new FlowSqliteStore(":memory:");
    const manager = new PtySessionManager({ onOutput() {}, onExit() {}, onLifecycleChange() {} }, new CliWriters(store));
    const base = { worktreeId: "worktree", cwd: "workspace" };
    const git = { id: "git-bash" as const, file: "Git/bin/bash.exe", args: ["--login", "-i"] };
    try {
      const first = manager.createSession({ ...base, terminalShell: git });
      expect(spawn.mock.calls[0][0]).toBe(git.file);
      expect(spawn.mock.calls[0][1]).toEqual(git.args);
      expect(spawn.mock.calls[0][2].env.CHERE_INVOKING).toBe("1");
      manager.createSession({ ...base, terminalShell: { id: "cmd", file: "cmd.exe", args: [] } });
      const native = manager.createSession({
        ...base, terminalShell: git, linkedAgentSessionId: "agent",
        executable: { file: "offline-agent.exe", args: ["resume"], env: { FIXTURE: "1" } },
      });
      if (process.platform === "win32") {
        expect(native.shell).toBe(process.execPath);
        expect(spawn.mock.calls[2][1]).toEqual([expect.stringMatching(/cmdShim\.ts$/), "offline-agent.exe", "resume"]);
      } else {
        expect(native.shell).toBe("offline-agent.exe");
        expect(spawn.mock.calls[2][1]).toEqual(["resume"]);
      }
      expect(spawn.mock.calls[2][2].env.CHERE_INVOKING).toBeUndefined();
      const mock = manager.createSession({ ...base, terminalShell: git, linkedAgentSessionId: "mock" });
      expect(mock.shell).not.toBe(git.file);
      expect(manager.listSessions()[0]).toMatchObject({ id: first.id, shell: git.file, status: "running" });
    } finally {
      await manager.disposeAll();
      store.close();
      spawn.mockClear();
    }
  });

  it("requires a local origin, rejects injected paths through HTTP and reports recoverable errors", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-shell-test-"));
    const repoPath = join(root, "workspace");
    mkdirSync(repoPath);
    vi.stubEnv("CODEX_HOME", root);
    const runtime = await createFlowServer({ dataDir: join(root, "data"), port: 0 });
    try {
      const { mainWorktree } = await runtime.executeCommand({ type: "project.import", repoPath });
      const post = (body: object, origin = "file://") => fetch("http://127.0.0.1:" + runtime.port + "/api/command", {
        method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body),
      });
      expect((await post({ type: "terminal.shells" }, "https://example.invalid")).status).toBe(403);
      for (const dims of [{ cols: 1001 }, { cols: 0 }, { rows: -1 }, { rows: "30" }, { cols: 23.5 }]) {
        expect((await post({ type: "terminal.create", worktreeId: mainWorktree.id, ...dims })).status).toBe(400);
      }
      const response = await post({ type: "terminal.create", worktreeId: mainWorktree.id, shell: { file: "other.exe" } });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false, code: "terminal.shell" });
      expect(runtime.ptys.listSessions()).toEqual([]);
      expect(spawn).not.toHaveBeenCalled();
      if (process.platform === "win32") {
        const { shells } = await runtime.executeCommand({ type: "terminal.shells" });
        const first = shells.find(item => item.path)!;
        // Simulate removal after stat, before the native ConPTY launch.
        spawn.mockImplementationOnce(() => { throw new Error("File not found: missing.exe"); });
        const vanished = await post({ type: "terminal.create", worktreeId: mainWorktree.id, shell: first.id });
        expect(vanished.status).toBe(400);
        expect(await vanished.json()).toMatchObject({ ok: false, code: TerminalShellError.code, error: expect.stringMatching(/程序路径/) });
        expect(spawn.mock.calls[0][0]).toBe(first.path);
        expect(runtime.ptys.listSessions()).toEqual([]);
      }
    } finally {
      await runtime.close();
      spawn.mockClear();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
