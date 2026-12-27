import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { createFlowServer } from "../server.js";
import * as jobs from "../pty/cmdJob.js";
import * as processes from "../pty/terminalProcesses.js";
import { encodeClaudeCwd } from "./transcriptResolver.js";

const waitFor = async (test: () => boolean, message: string) => {
  const end = Date.now() + 10_000;
  while (!test()) {
    if (Date.now() > end) throw new Error(message);
    await pause(40);
  }
};

// A detached provider can continue writing after the actual ConPTY exit
// event. Prove exclusive ownership from its records, not the tab or pipe.
it.runIf(process.platform === "win32").each([
  "partial", "cancel", "sync", "unseen", "exe", "lost query", "restored query", "empty query", "clean",
])(
  "does not overlap native CLI writers after launcher exit (%s)", async mode => {
    const root = mkdtempSync(join(tmpdir(), "flow-writer-"));
    const cwd = join(root, "fixture");
    const home = join(root, "offline");
    const dataDir = join(root, "runtime");
    const history = join(home, "projects", encodeClaudeCwd(cwd));
    const log = join(history, "local.jsonl");
    mkdirSync(cwd);
    mkdirSync(history, { recursive: true });
    const file = (name: string, data = "") => writeFileSync(join(cwd, name), data);
    const lines = (path: string) => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
    const entries = () => lines(log).map(line => JSON.parse(line).message.content as string);
    const writers = () => lines(join(cwd, "pids")).map(line => JSON.parse(line) as {
      pid: number; parent: number; resumed: boolean; id: string;
    });
    // Count each recorded writer by its original birth, even when Windows
    // reuses a finished writer's PID during a restart.
    const births = new Map<number, string>();
    const live = () => writers().filter((writer, index) => {
      const started = processes.terminalStart(writer.pid);
      if (!started) return false;
      if (!births.has(index)) births.set(index, started);
      return births.get(index) === started;
    });
    const command = join(cwd, mode === "exe" ? "claude.exe" : "Offline.cmd");
    if (mode === "exe") copyFileSync(process.execPath, command);
    file("Offline.cmd", '@echo off\r\nif "%~1"=="--version" (echo 2.1.1& exit /b 0)\r\n"' +
      process.execPath + '" launcher.mjs %*\r\n');
    file("launcher.mjs", [
      'import { spawn } from "node:child_process";',
      'import { existsSync } from "node:fs";',
      'spawn(process.execPath, ["writer.mjs", ...process.argv.slice(2)],',
      '  { stdio: "ignore", detached: true, windowsHide: true }).unref();',
      'setInterval(() => { if (existsSync("leave"+process.pid) || existsSync("done")) process.exit(0); }, 30);',
      'setTimeout(() => process.exit(1), 45_000);',
    ].join("\n"));
    file("writer.mjs", [
      'import { appendFileSync, existsSync } from "node:fs";',
      'const pid=process.pid, parent=process.ppid, index=process.argv.indexOf("--resume"), resumed=index!==-1;',
      'const id=resumed ? process.argv[index+1] : "local";',
      'const log=' + JSON.stringify(log) + ';',
      'appendFileSync("pids", JSON.stringify({pid,parent,resumed,id})+"\\n");',
      'let sequence=0;',
      'setInterval(() => {',
      '  if (existsSync("stop"+pid) || existsSync("done")) process.exit(0);',
      '  if (sequence && !existsSync("emit"+pid+"-"+sequence)) return;',
      '  const content=[id,pid,sequence++].join("-");',
      '  appendFileSync(log, JSON.stringify({cwd:process.cwd(),type:"user",message:{content}})+"\\n");',
      '}, 40);',
      'setTimeout(() => process.exit(1), 45_000);',
    ].join("\n"));
    let server = await createFlowServer({ port: 0, dataDir });
    try {
      const { mainWorktree } = await server.executeCommand({ type: "project.import", repoPath: cwd });
      await server.executeCommand({ type: "agents.update", change: {
        kind: "profile", id: "claude", patch: {
          command, enabled: true, permission: "ask", ...(mode === "exe" && { args: "launcher.mjs" }),
        },
      } });
      await server.executeCommand({ type: "agents.update", change: {
        kind: "environment", id: "claude", name: "CLAUDE_CONFIG_DIR", value: home,
      } });
      const { session: { id: sessionId } } = await server.executeCommand({
        type: "session.create", worktreeId: mainWorktree.id, providerId: "claude", surface: "chat", policy: "ask",
      });
      for (const prompt of ["first", "second"]) {
        await server.executeCommand({ type: "session.queue", sessionId, operation: { action: "add", prompt } });
      }
      const queue = () => server.store.getSnapshot().agentSessions.find(s => s.id === sessionId)!.queue;
      const paused = queue()!;
      expect(paused.paused).toBe(true);
      expect(paused.items.map(item => item.preview)).toEqual(["first", "second"]);
      const reconnect = () => server.executeCommand({ type: "session.switchSurface", sessionId, targetSurface: "cli" });
      const back = (confirmTerminalClose?: string) => server.executeCommand({
        type: "session.switchSurface", sessionId, targetSurface: "chat", confirmTerminalClose,
      });
      const sync = () => server.executeCommand({ type: "session.syncTranscript", sessionId });
      let unreadable = mode.endsWith("query");
      if (unreadable) {
        const create = jobs.createCmdJob;
        vi.spyOn(jobs, "createCmdJob").mockImplementationOnce(id => {
          const job = create(id)!;
          return { ...job, members(ended) {
            if (!ended || !unreadable) return job.members(ended);
            if (mode === "restored query") throw new Error("Temporary query failure");
            if (mode === "empty query") return []; // Conflict with the job's real active count.
            return undefined;
          } };
        });
      }
      const terminal = (await reconnect()).terminal!;
      await waitFor(() => entries().length > 0, "Offline writer did not start");
      const [old] = live();
      const started = processes.terminalStart(old.pid)!;
      expect(started).toBeTruthy();
      for (const time of ["", "unreadable", started, String(BigInt(started) + 1n)]) {
        expect(processes.hasExited({ pid: old.pid, started: time })).toBe(false);
      }
      expect(processes.hasExited({ pid: old.pid, started: String(BigInt(started) - 1n) })).toBe(true);
      expect(old).toMatchObject({ id: "local", resumed: false });
      expect(entries()).toEqual(["local-" + old.pid + "-0"]);
      const stopWriter = async () => {
        file("stop" + old.pid);
        await waitFor(() => processes.hasExited({ pid: old.pid, started }), "Old CLI writer did not exit");
      };

      const unseen = mode === "unseen" || mode === "exe" || unreadable;
      const warning = unseen ? undefined : (await back()).terminalWarning;
      if (!unseen) expect(warning?.reason).toBe("other");
      if (mode === "partial") {
        const pin = processes.pinTerminalProcesses;
        vi.spyOn(processes, "pinTerminalProcesses").mockImplementationOnce(tree => {
          expect(tree.at(-1)).toMatchObject({ pid: old.pid, started });
          const actual = pin(tree)!;
          // Simulate a refused stop of the final writer. All other processes
          // really exit and we still receive the console's real exit event.
          return { ...actual, stop(verify) { verify?.(); file("leave" + old.parent); return false; } };
        });
        await expect(back(warning!.token)).rejects.toThrow(/已保留终端/);
      } else {
        if (mode === "sync" || mode === "clean") expect((await sync()).importedCount).toBe(1);
        if (mode === "clean") await stopWriter();
        file("leave" + old.parent);
      }
      await waitFor(() => server.ptys.listSessions().find(t => t.id === terminal.id)?.status === "exited",
        "Missing real ConPTY exit");
      if (mode !== "clean") {
        const denied = async () => {
          expect((await back()).terminalWarning).toEqual({ reason: "unknown" });
          await Promise.all([reconnect(), reconnect()].map(attempt => expect(attempt).rejects.toThrow(/避免重复写入/)));
          await expect(server.sessions.sendMessage(sessionId, "should not send")).rejects.toThrow(/已保留终端/);
          await expect(server.sessions.sendMessage(sessionId, "first", [], paused.items[0].id)).rejects.toThrow(/聊天/);
          await expect(server.sessions.manageQueue(sessionId, { action: "resume" })).rejects.toThrow(/聊天/);
          await expect(server.sessions.manageQueue(sessionId, { action: "add", prompt: "blocked" })).rejects.toThrow(/聊天/);
          expect(queue()).toEqual(paused);
          expect(server.store.getAgentSession(sessionId)).toMatchObject({
            policy: "ask", surface: "cli", activeTerminalId: terminal.id,
          });
          expect(live()).toEqual([old]);
          expect(processes.terminalStart(old.pid)).toBe(started);
        };
        await denied();
        await sync();
        expect((await sync()).importedCount).toBe(0);
        expect(server.sessions.listMessages(sessionId)).toHaveLength(1);
        if (mode === "empty query") {
          await server.executeCommand({ type: "terminal.close", terminalId: terminal.id });
          await denied();
        }
        if (mode === "restored query" || mode === "empty query") {
          unreadable = false;
          await denied(); // An identified live writer still blocks reuse.
        }
        if (mode === "sync") await server.executeCommand({ type: "terminal.close", terminalId: terminal.id });
        await server.close();
        server = await createFlowServer({ port: 0, dataDir });
        await denied();
        file("emit" + old.pid + "-1");
        await waitFor(() => entries().length >= 2, "Original writer did not respond after restart");
        expect(entries()).toEqual(["local-" + old.pid + "-0", "local-" + old.pid + "-1"]);
        await stopWriter();
        if (mode === "lost query") {
          // The restarted service never saw this writer's PID. The fixture
          // knows it has exited, but Flow has no evidence to lift the lock.
          expect(live()).toEqual([]);
          expect((await back()).terminalWarning).toEqual({ reason: "unknown" });
          await expect(reconnect()).rejects.toThrow(/避免重复写入/);
          expect(writers()).toHaveLength(1);
          return;
        }
      }
      expect(live()).toEqual([]);
      expect((await back()).session).toMatchObject({ providerSessionId: "local", surface: "chat", policy: "ask" });
      expect((await sync()).importedCount).toBe(0);
      expect(server.sessions.listMessages(sessionId).map(m => m.content)).toEqual(entries());
      const attempts = await Promise.allSettled([reconnect(), reconnect()]);
      expect(attempts.filter(r => r.status === "fulfilled")).toHaveLength(1);
      await waitFor(() => writers().length >= 2 && entries().at(-1) === "local-" + writers()[1].pid + "-0",
        "Replacement did not resume the same native session");
      expect(writers()).toHaveLength(2);
      expect(live()).toEqual([expect.objectContaining({ resumed: true, id: "local" })]);
      expect(queue()).toEqual(paused);
    } finally {
      vi.restoreAllMocks();
      file("done");
      try {
        await waitFor(() => !live().length && server.ptys.listSessions().every(t => t.status === "exited"),
          "Fixture writers or terminal did not exit");
      } finally {
        await server.close();
        rmSync(root, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  });
