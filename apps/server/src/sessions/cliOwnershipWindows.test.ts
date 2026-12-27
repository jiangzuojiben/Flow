import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { expect, it } from "vitest";
import { hasExited, terminalStart } from "../pty/terminalProcesses.js";
import { createFlowServer } from "../server.js";
import { encodeClaudeCwd } from "./transcriptResolver.js";

async function waitFor(test: () => boolean, message: string) {
  const deadline = Date.now() + 10_000;
  while (!test()) {
    if (Date.now() >= deadline) throw new Error(message);
    await pause(30);
  }
}

// Two unbound CLIs can share a provider directory. Another case has just
// one launch but changes its writer while Flow no longer owns the terminal.
// Drive both through ordinary commands, without faking job or exit events.
it.runIf(process.platform === "win32").each([
  "B returns first", "A syncs after restart", "both active", "A already gone",
  "handoff while closed", "handoff after restart", "handoff after tab close", "handoff with alias", "handoff open alias",
])("keeps native transcript ownership across %s", async mode => {
  const root = mkdtempSync(join(tmpdir(), "flow-ownership-"));
  const cwd = join(root, "demo"), home = join(root, "offline"), dataDir = join(root, "data");
  const folder = join(home, "projects", encodeClaudeCwd(cwd));
  const path = join(folder, "local.jsonl");
  mkdirSync(cwd);
  mkdirSync(folder, { recursive: true });
  const file = (name: string, data = "") => writeFileSync(join(cwd, name), data);
  const lines = (name: string) => existsSync(name) ? readFileSync(name, "utf8").trim().split("\n").filter(Boolean) : [];
  const turns = () => lines(path).map(line => JSON.parse(line).message.content as string);
  const writers = () => lines(join(cwd, "writers")).map(line => JSON.parse(line) as {
    pid: number; parent: number; key: string; args: string[];
  });
  file("Local.cmd", '@echo off\r\nif "%~1"=="--version" (echo 2.1.1& exit /b 0)\r\n"' +
    process.execPath + '" offline.mjs %*\r\n');
  file("offline.mjs", [
    'import { spawn } from "node:child_process";',
    'import { randomUUID } from "node:crypto";',
    'import { appendFileSync, existsSync } from "node:fs";',
    // Do not let a recycled PID inherit an earlier writer's stop or output markers.
    'const pid = process.pid, args = process.argv.slice(2), launch = randomUUID();',
    'const start = argv => spawn(process.execPath, ["offline.mjs", "writer", launch, ...argv],',
    '  { windowsHide:true, detached:true, stdio:"ignore" }).unref();',
    'const exit = () => process.exit(0); setTimeout(exit, 45_000);',
    'if (args[0] !== "writer") {',
    '  start(args); setInterval(() => { if (existsSync("leave"+launch) || existsSync("done")) exit(); }, 30);',
    '} else {',
    '  const key = args[1];',
    '  appendFileSync("writers", JSON.stringify({ pid, parent:process.ppid, key, args:args.slice(2) })+"\\n");',
    '  let next = 0, handed = false;',
    '  setInterval(() => {',
    '    if (existsSync("stop"+key) || existsSync("done")) exit();',
    '    if (!handed && existsSync("pass"+key)) { handed = true; start(["--resume", "local"]); }',
    '    if (!existsSync("emit"+key+"-"+next)) return;',
    '    const content = [pid, key, next++].join("-");',
    '    appendFileSync(' + JSON.stringify(path) + ', JSON.stringify({cwd:process.cwd(),type:"user",message:{content}})+"\\n");',
    '  }, 35);',
    '}',
  ].join("\n"));
  const identities: { pid: number; started: string }[] = [];
  const writer = async (index: number) => {
    await waitFor(() => writers().length > index, "Missing offline writer");
    const row = writers()[index];
    const started = terminalStart(row.pid);
    expect(started).toBeTruthy();
    const identity = { pid: row.pid, started: started! };
    identities.push(identity);
    return { ...row, ...identity };
  };
  type Writer = Awaited<ReturnType<typeof writer>>;
  const entry = (w: Writer, index: number) => [w.pid, w.key, index].join("-");
  const emit = async (w: Writer, index = 0) => {
    expect(terminalStart(w.pid)).toBe(w.started);
    file("emit" + w.key + "-" + index);
    await waitFor(() => turns().includes(entry(w, index)), "Writer stopped responding");
  };
  const stop = async (w: Writer) => {
    file("stop" + w.key);
    await waitFor(() => hasExited(w), "Writer did not exit");
  };
  const open = () => createFlowServer({ port: 0, dataDir });
  let server = await open();
  let closed = false;
  const leave = async (w: Writer, terminalId: string) => {
    file("leave" + w.key);
    await waitFor(() => server.ptys.listSessions().some(t => t.id === terminalId && t.status === "exited"),
      "The original ConPTY did not disconnect");
  };
  const sync = (sessionId: string) => server.executeCommand({ type: "session.syncTranscript", sessionId });
  const back = (sessionId: string) => server.executeCommand({ type: "session.switchSurface", sessionId, targetSurface: "chat" });
  const reconnect = (sessionId: string) => server.executeCommand({ type: "session.switchSurface", sessionId, targetSurface: "cli" });
  try {
    const { mainWorktree: { id: worktreeId } } = await server.executeCommand({ type: "project.import", repoPath: cwd });
    await server.executeCommand({ type: "agents.update", change: {
      kind: "profile", id: "claude", patch: { command: join(cwd, "Local.cmd"), permission: "ask", enabled: true },
    } });
    await server.executeCommand({ type: "agents.update", change: {
      kind: "environment", id: "claude", name: "CLAUDE_CONFIG_DIR", value: home,
    } });
    const launch = () => server.executeCommand({
      type: "session.create", worktreeId, providerId: "claude", policy: "ask", surface: "cli",
    });
    const a = (await launch()).session, first = await writer(0);
    expect(first.args).not.toContain("--resume");
    if (!mode.startsWith("handoff")) {
      expect((await back(a.id)).preservedTerminal).toBe(true);
      const b = (await launch()).session, second = await writer(1);
      expect(second.args).not.toContain("--resume");
      if (mode !== "both active") {
        await stop(second);
        await leave(second, b.activeTerminalId!);
      }
      if (mode === "A syncs after restart") {
        await leave(first, a.activeTerminalId!);
        await server.close(); closed = true;
        server = await open(); closed = false;
      }
      await emit(first);
      if (mode === "A syncs after restart" || mode === "A already gone") {
        expect((await sync(a.id)).session.providerSessionId).toBe("local");
        expect(server.store.db.prepare("SELECT native_id FROM cli_writers WHERE session_id = ? AND pid = ?")
          .get(a.id, first.pid)?.native_id).toBe("local");
      }
      if (mode === "A already gone") {
        expect((await sync(b.id)).importedCount).toBe(0);
        await stop(first);
        await leave(first, a.activeTerminalId!);
      }
      const [returned, synced] = await Promise.all([back(b.id), sync(b.id)]);
      expect(returned.preservedTerminal).toBe(true);
      expect(synced).toMatchObject({ importedCount: 0, messages: [] });
      expect(server.store.getAgentSession(b.id)?.providerSessionId).toBeUndefined();
      await expect(server.sessions.sendMessage(b.id, "private")).rejects.toThrow(/已保留/);
      await expect(server.sessions.manageQueue(b.id, { action: "resume" })).rejects.toThrow(/聊天/);
      expect(server.sessions.listMessages(b.id)).toEqual([]);
      if (mode === "both active") {
        await stop(second);
        await leave(second, b.activeTerminalId!);
        // Ending one candidate cannot retroactively make the file unambiguous.
        expect((await sync(a.id)).messages).toEqual([]);
        expect((await sync(b.id)).messages).toEqual([]);
      } else {
        const [accepted, other, repeated] = await Promise.all([sync(a.id), sync(b.id), sync(a.id)]);
        expect(accepted.messages.map(m => m.content)).toEqual(turns());
        expect(other).toMatchObject({ importedCount: 0, messages: [] });
        expect(repeated.importedCount).toBe(0);
      }
      expect(writers()).toHaveLength(2);
      return;
    }
    await emit(first);
    expect((await sync(a.id)).session.providerSessionId).toBe("local");
    await leave(first, a.activeTerminalId!);
    await expect(reconnect(a.id)).rejects.toThrow(/避免重复写入/);
    if (mode === "handoff after tab close") {
      await server.executeCommand({ type: "terminal.close", terminalId: a.activeTerminalId! });
    } else if (mode !== "handoff open alias") {
      await server.close(); closed = true;
      if (mode === "handoff after restart") { server = await open(); closed = false; }
    }
    file("pass" + first.key);
    const next = await writer(1);
    expect(next.parent).toBe(first.pid);
    expect(next.args).toEqual(["--resume", "local"]);
    await emit(next);
    await stop(first);
    if (closed) { server = await open(); closed = false; }
    await Promise.all([reconnect(a.id), reconnect(a.id)].map(p => expect(p).rejects.toThrow(/避免重复写入/)));
    expect((await back(a.id)).terminalWarning).toEqual({ reason: "unknown" });
    await expect(server.sessions.sendMessage(a.id, "blocked")).rejects.toThrow(/已保留/);
    let restoredAlias: typeof a | undefined;
    if (mode.endsWith("alias")) {
      // A second Flow session restored with the same native ID is also
      // subject to the original launch's fence, regardless of ID casing.
      const { session: alias } = await server.executeCommand({
        type: "session.create", worktreeId, surface: "chat", providerId: "claude", policy: "ask",
      });
      restoredAlias = server.store.updateAgentSession(alias.id, { providerSessionId: "LOCAL" });
      const attempts = [
        server.sessions.sendMessage(alias.id, "private"),
        server.sessions.manageQueue(alias.id, { action: "resume" }),
        server.sessions.manageQueue(alias.id, { action: "add", prompt: "blocked" }),
        reconnect(alias.id),
      ];
      await Promise.all(attempts.map(p => expect(p).rejects.toThrow(/避免重复写入/)));
      expect(server.sessions.listMessages(alias.id)).toEqual([]);
    }
    await emit(next, 1);
    expect(writers()).toHaveLength(2);
    expect(turns()).toEqual([entry(first, 0), entry(next, 0), entry(next, 1)]);
    expect((await sync(a.id)).messages.map(m => m.content)).toEqual(turns());
    await stop(next);
    // The alias must not need the original tab to be focused or retried.
    if (restoredAlias) server.ptys.assertCanResume(restoredAlias);
    const results = await Promise.allSettled([reconnect(a.id), reconnect(a.id)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const resumed = await writer(2);
    expect(resumed.args).toContain("--resume");
    expect(resumed.args[resumed.args.indexOf("--resume") + 1]).toBe("local");
    await emit(resumed);
    expect(turns()).toEqual([entry(first, 0), entry(next, 0), entry(next, 1), entry(resumed, 0)]);
    expect(identities.filter(w => !hasExited(w))).toEqual([{ pid: resumed.pid, started: resumed.started }]);
  } finally {
    file("done");
    try {
      await waitFor(() => identities.every(hasExited) &&
        (closed || server.ptys.listSessions().every(t => t.status === "exited")), "Leaked fixture writer or terminal");
    } finally {
      if (!closed) await server.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  }
});
