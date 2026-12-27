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

// Pure structured chat B creates a native JSONL in the same workspace while
// unbound CLI A is alive. Deleting B (with or without prior sync, late/unknown
// ID, multiple chats, or two services sharing one SQLite DB) must never let A
// adopt B's native transcript, while a trusted CLI still resumes normally.
it.runIf(process.platform === "win32").each([
  "deleted chat after sync",
  "deleted chat without prior sync",
  "multiple chats late and unknown ID",
  "two services same SQLite delete race",
])("never lets an unbound CLI adopt a deleted or unknown independent chat: %s", async mode => {
  const root = mkdtempSync(join(tmpdir(), "flow-deleted-chat-"));
  const cwd = join(root, "demo"), home = join(root, "offline"), dataDir = join(root, "data");
  const folder = join(home, "projects", encodeClaudeCwd(cwd));
  mkdirSync(cwd);
  mkdirSync(folder, { recursive: true });
  const file = (name: string, data = "") => writeFileSync(join(cwd, name), data);
  const readLines = (name: string) => existsSync(name) ? readFileSync(name, "utf8").trim().split("\n").filter(Boolean) : [];
  const writers = () => readLines(join(cwd, "writers")).map(line => JSON.parse(line) as {
    pid: number; parent: number; key: string; args: string[];
  });
  const structured = () => readLines(join(cwd, "structured")).map(line => JSON.parse(line) as {
    pid: number; args: string[]; stdinId: string; content: string; id: string;
  });
  file("Local.cmd", '@echo off\r\nif "%~1"=="--version" (echo 2.1.1& exit /b 0)\r\n"' +
    process.execPath + '" offline.mjs %*\r\n');
  file("offline.mjs", [
    'import { spawn } from "node:child_process";',
    'import { randomUUID } from "node:crypto";',
    'import { appendFileSync, existsSync } from "node:fs";',
    'import { join } from "node:path";',
    'const folder = ' + JSON.stringify(folder) + ';',
    'const pid = process.pid, args = process.argv.slice(2);',
    'const exit = (code = 0) => process.exit(code); setTimeout(() => exit(0), 45_000);',
    'if (args.includes("-p")) {',
    '  const resumeIdx = args.indexOf("--resume");',
    '  let input = "";',
    '  process.stdin.on("data", chunk => {',
    '    input += chunk.toString();',
    '    if (!input.includes("\\n")) return;',
    '    const msg = JSON.parse(input.trim().split("\\n")[0]);',
    '    const prompt = msg.message.content[0].text;',
    '    const id = resumeIdx >= 0 ? args[resumeIdx + 1] : `chat-${pid}-${prompt.replace(/[^a-z0-9]/gi, "").slice(0, 12)}`;',
    '    appendFileSync("structured", JSON.stringify({ pid, args, stdinId: msg.session_id, content: prompt, id }) + "\\n");',
    '    const filePath = join(folder, id + ".jsonl");',
    '    const row = (type, content) => JSON.stringify({ type, uuid: randomUUID(), sessionId: id, cwd: process.cwd(), message: { role: type, content } }) + "\\n";',
    '    appendFileSync(filePath, row("user", prompt) + row("assistant", "reply:" + prompt));',
    '    if (prompt.includes("UNKNOWN_ID")) {',
    '      setTimeout(() => exit(1), 80);',
    '      return;',
    '    }',
    '    const finish = () => {',
    '      console.log(JSON.stringify({ type: "system", subtype: "init", session_id: id }));',
    '      console.log(JSON.stringify({ type: "assistant", session_id: id, message: { content: [{ type: "text", text: "reply:" + prompt }] } }));',
    '      console.log(JSON.stringify({ type: "result", session_id: id, result: "reply:" + prompt, is_error: false }));',
    '      setTimeout(() => exit(0), 60);',
    '    };',
    '    if (prompt.includes("LATE_ID")) {',
    '      const timer = setInterval(() => { if (existsSync("release-late") || existsSync("done")) { clearInterval(timer); finish(); } }, 25);',
    '    } else finish();',
    '  });',
    '} else if (args[0] !== "writer") {',
    '  const launch = randomUUID();',
    '  spawn(process.execPath, ["offline.mjs", "writer", launch, ...args], { windowsHide: true, detached: true, stdio: "ignore" }).unref();',
    '  setInterval(() => { if (existsSync("leave" + launch) || existsSync("done")) exit(0); }, 25);',
    '} else {',
    '  const key = args[1], cliArgs = args.slice(2);',
    '  appendFileSync("writers", JSON.stringify({ pid, parent: process.ppid, key, args: cliArgs }) + "\\n");',
    '  let next = 0;',
    '  setInterval(() => {',
    '    if (existsSync("stop" + key) || existsSync("done")) exit(0);',
    '    const emitPrefix = "emit" + key + "-";',
    '    if (!existsSync(emitPrefix + next)) return;',
    '    const nativeId = cliArgs.includes("--resume") ? cliArgs[cliArgs.indexOf("--resume") + 1] : `trusted-${pid}`;',
    '    const content = `cli-${pid}-${next++}`;',
    '    appendFileSync(join(folder, nativeId + ".jsonl"), JSON.stringify({ cwd: process.cwd(), type: "user", uuid: content, sessionId: nativeId, message: { role: "user", content } }) + "\\n");',
    '  }, 30);',
    '}',
  ].join("\n"));

  const identities: { pid: number; started: string }[] = [];
  const waitWriter = async (index: number) => {
    await waitFor(() => writers().length > index, "Missing CLI writer " + index);
    const row = writers()[index];
    const started = terminalStart(row.pid);
    expect(started).toBeTruthy();
    const id = { pid: row.pid, started: started! };
    identities.push(id);
    return { ...row, ...id };
  };
  const stopWriter = async (w: { pid: number; started: string; key: string }) => {
    file("stop" + w.key);
    await waitFor(() => hasExited(w), "CLI writer did not exit");
  };
  const open = () => createFlowServer({ port: 0, dataDir });
  let server = await open();
  let peer: Awaited<ReturnType<typeof open>> | undefined;
  let closed = false;

  const leaveWriter = async (srv: typeof server, w: { key: string }, terminalId: string) => {
    file("leave" + w.key);
    await waitFor(() => srv.ptys.listSessions().some(t => t.id === terminalId && t.status === "exited"),
      "ConPTY did not exit");
  };

  try {
    const { mainWorktree: { id: worktreeId } } = await server.executeCommand({ type: "project.import", repoPath: cwd });
    await server.executeCommand({ type: "agents.update", change: {
      kind: "profile", id: "claude", patch: { command: join(cwd, "Local.cmd"), permission: "ask", enabled: true },
    } });
    await server.executeCommand({ type: "agents.update", change: {
      kind: "environment", id: "claude", name: "CLAUDE_CONFIG_DIR", value: home,
    } });

    // Start CLI A with paused queued prompts and ask policy, no native ID
    const { session: aInit } = await server.executeCommand({
      type: "session.create", worktreeId, providerId: "claude", policy: "ask", surface: "chat",
    });
    await server.executeCommand({ type: "session.queue", sessionId: aInit.id, operation: { action: "add", prompt: "hold-1" } });
    await server.executeCommand({ type: "session.queue", sessionId: aInit.id, operation: { action: "add", prompt: "hold-2" } });
    const originalQueue = server.store.db.prepare("SELECT * FROM queued_prompts WHERE session_id = ? ORDER BY position").all(aInit.id);
    const { session: a, terminal: termA } = await server.executeCommand({
      type: "session.switchSurface", sessionId: aInit.id, targetSurface: "cli",
    });
    const writerA = await waitWriter(0);
    expect(writerA.args).not.toContain("--resume");
    expect((await server.executeCommand({
      type: "session.switchSurface", sessionId: a.id, targetSurface: "chat", sourceTerminalId: termA!.id,
    })).preservedTerminal).toBe(true);

    const runChatTurn = async (prompt: string, expectError = false) => {
      const { session: b } = await server.executeCommand({
        type: "session.create", worktreeId, providerId: "claude", policy: "ask", surface: "chat",
      });
      await server.executeCommand({ type: "session.send", sessionId: b.id, prompt });
      if (!expectError) {
        await waitFor(() => server.store.getAgentSession(b.id)?.status === "idle", "Chat turn did not finish");
      } else {
        await waitFor(() => server.store.getAgentSession(b.id)?.status === "error", "Chat error turn did not settle");
      }
      return b.id;
    };

    if (mode === "deleted chat after sync" || mode === "deleted chat without prior sync") {
      const prompt = "B-only-secret-" + writerA.pid;
      const bId = await runChatTurn(prompt);
      const bSession = server.store.getAgentSession(bId)!;
      expect(bSession.providerSessionId).toBeTruthy();
      const bRec = structured()[0];
      expect(bRec.stdinId).toBe("");
      expect(bRec.args).not.toContain("--resume");
      const jsonlPath = join(folder, bSession.providerSessionId + ".jsonl");
      const rawBytes = readFileSync(jsonlPath);

      await stopWriter(writerA);
      await leaveWriter(server, writerA, termA!.id);

      if (mode === "deleted chat after sync") {
        const beforeSync = await server.executeCommand({ type: "session.syncTranscript", sessionId: a.id });
        expect(beforeSync.importedCount).toBe(0);
        expect(beforeSync.session.providerSessionId).toBeUndefined();
      }

      await server.executeCommand({ type: "session.delete", sessionId: bId });
      expect(server.store.getAgentSession(bId)).toBeUndefined();
      expect(server.sessions.listMessages(bId)).toEqual([]);
      expect(readFileSync(jsonlPath).equals(rawBytes)).toBe(true);

      const ret = await server.executeCommand({
        type: "session.switchSurface", sessionId: a.id, targetSurface: "chat", sourceTerminalId: termA!.id,
      });
      expect(ret.preservedTerminal).toBe(true);
      expect(ret.importedCount).toBe(0);
      expect(ret.session.providerSessionId).toBeUndefined();
      expect(server.sessions.listMessages(a.id)).toEqual([]);
      expect(server.store.getAgentSession(a.id)?.policy).toBe("ask");
      expect(server.store.db.prepare("SELECT * FROM queued_prompts WHERE session_id = ? ORDER BY position").all(a.id))
        .toEqual(originalQueue);

      // Restart server and verify repeated sync & return still refuse adoption
      await server.close(); closed = true;
      server = await open(); closed = false;
      for (let i = 0; i < 3; i++) {
        expect((await server.executeCommand({ type: "session.syncTranscript", sessionId: a.id })).importedCount).toBe(0);
        expect((await server.executeCommand({ type: "session.switchSurface", sessionId: a.id, targetSurface: "chat" })).preservedTerminal).toBe(true);
      }
      expect(server.store.getAgentSession(a.id)?.providerSessionId).toBeUndefined();
      expect(server.sessions.listMessages(a.id)).toEqual([]);
      expect(readFileSync(jsonlPath).equals(rawBytes)).toBe(true);
      expect(server.store.db.prepare("SELECT * FROM queued_prompts WHERE session_id = ? ORDER BY position").all(a.id))
        .toEqual(originalQueue);
      return;
    }

    if (mode === "multiple chats late and unknown ID") {
      // B1: normal chat, deleted while its file is the ONLY file in folder
      const b1 = await runChatTurn("chat-one-secret");
      const b1Native = server.store.getAgentSession(b1)!.providerSessionId!;
      await server.executeCommand({ type: "session.delete", sessionId: b1 });
      expect((await server.executeCommand({ type: "session.syncTranscript", sessionId: a.id })).importedCount).toBe(0);
      expect((await server.executeCommand({ type: "session.switchSurface", sessionId: a.id, targetSurface: "chat" })).preservedTerminal).toBe(true);
      rmSync(join(folder, b1Native + ".jsonl"));

      // B2: late ID — file is the ONLY file before session_init arrives and after deletion
      const { session: b2 } = await server.executeCommand({
        type: "session.create", worktreeId, providerId: "claude", policy: "ask", surface: "chat",
      });
      await server.executeCommand({ type: "session.send", sessionId: b2.id, prompt: "LATE_ID_turn" });
      await waitFor(() => structured().some(r => r.content === "LATE_ID_turn"), "Late-ID file not created");
      expect(server.store.getAgentSession(b2.id)?.providerSessionId).toBeUndefined();
      expect((await server.executeCommand({ type: "session.syncTranscript", sessionId: a.id })).importedCount).toBe(0);
      file("release-late");
      await waitFor(() => server.store.getAgentSession(b2.id)?.status === "idle", "Late-ID turn did not finish");
      const b2Native = server.store.getAgentSession(b2.id)!.providerSessionId!;
      await server.executeCommand({ type: "session.delete", sessionId: b2.id });
      expect((await server.executeCommand({ type: "session.syncTranscript", sessionId: a.id })).importedCount).toBe(0);
      expect((await server.executeCommand({ type: "session.switchSurface", sessionId: a.id, targetSurface: "chat" })).preservedTerminal).toBe(true);
      rmSync(join(folder, b2Native + ".jsonl"));

      // B3: unknown ID — writes the ONLY file and exits non-zero without emitting session_id
      const b3 = await runChatTurn("UNKNOWN_ID_turn", true);
      expect(server.store.getAgentSession(b3)?.providerSessionId).toBeUndefined();
      expect((await server.executeCommand({ type: "session.syncTranscript", sessionId: a.id })).importedCount).toBe(0);
      await server.executeCommand({ type: "session.delete", sessionId: b3 });
      await stopWriter(writerA);
      await leaveWriter(server, writerA, termA!.id);
      expect((await server.executeCommand({ type: "session.syncTranscript", sessionId: a.id })).importedCount).toBe(0);
      expect((await server.executeCommand({ type: "session.switchSurface", sessionId: a.id, targetSurface: "chat" })).preservedTerminal).toBe(true);

      const b3Rec = structured().find(r => r.content === "UNKNOWN_ID_turn")!;
      rmSync(join(folder, b3Rec.id + ".jsonl"));
      // Wait >1.1s then verify trusted CLI C starting cleanly CAN resume its own transcript
      await pause(1150);
      const { session: c, terminal: termC } = await server.executeCommand({
        type: "session.create", worktreeId, providerId: "claude", policy: "ask", surface: "cli",
      });
      const writerC = await waitWriter(1);
      file("emit" + writerC.key + "-0");
      const trustedId = `trusted-${writerC.pid}`;
      await waitFor(() => existsSync(join(folder, trustedId + ".jsonl")), "Trusted CLI did not write");
      await stopWriter(writerC);
      await leaveWriter(server, writerC, termC!.id);
      const retC = await server.executeCommand({
        type: "session.switchSurface", sessionId: c.id, targetSurface: "chat", sourceTerminalId: termC!.id,
      });
      expect(retC.session.surface).toBe("chat");
      expect(retC.session.providerSessionId).toBe(trustedId);
      expect(retC.importedCount).toBe(1);
      await server.executeCommand({ type: "session.switchSurface", sessionId: c.id, targetSurface: "cli" });
      const resumedC = await waitWriter(2);
      expect(resumedC.args).toContain("--resume");
      expect(resumedC.args[resumedC.args.indexOf("--resume") + 1]).toBe(trustedId);
      return;
    }

    // Mode: two services sharing the same SQLite DB with late ID + concurrent deletion & candidate discovery
    const { session: b } = await server.executeCommand({
      type: "session.create", worktreeId, providerId: "claude", policy: "ask", surface: "chat",
    });
    await server.executeCommand({ type: "session.send", sessionId: b.id, prompt: "LATE_ID_twodb" });
    await waitFor(() => structured().some(r => r.content === "LATE_ID_twodb"), "Two-DB late-ID file not created");
    // Open second service on the same DB while B is running (triggers recoverInterruptedWork!)
    peer = await open();
    expect(peer.store.getAgentSession(b.id)?.status).toBe("idle");
    // Peer must NOT let A claim B's file even though recoverInterruptedWork reset B's displayed status
    expect((await peer.executeCommand({ type: "session.syncTranscript", sessionId: a.id })).importedCount).toBe(0);
    expect((await peer.executeCommand({ type: "session.switchSurface", sessionId: a.id, targetSurface: "chat" })).preservedTerminal).toBe(true);

    // Finish B, exit A, then race delete(B) on primary with sync(A)/return(A) on peer
    file("release-late");
    await waitFor(() => server.store.getAgentSession(b.id)?.status === "idle" &&
      Boolean(server.store.getAgentSession(b.id)?.providerSessionId), "Two-DB B did not finish");
    await stopWriter(writerA);
    await leaveWriter(server, writerA, termA!.id);
    const [delRes, peerSync, peerBack] = await Promise.all([
      server.executeCommand({ type: "session.delete", sessionId: b.id }),
      peer.executeCommand({ type: "session.syncTranscript", sessionId: a.id }),
      peer.executeCommand({ type: "session.switchSurface", sessionId: a.id, targetSurface: "chat" }),
    ]);
    expect(delRes.deletedId).toBe(b.id);
    expect(peerSync.importedCount).toBe(0);
    expect(peerBack.preservedTerminal).toBe(true);
    expect(peer.store.getAgentSession(a.id)?.providerSessionId).toBeUndefined();
    expect(server.store.getAgentSession(a.id)?.providerSessionId).toBeUndefined();
    expect(server.sessions.listMessages(a.id)).toEqual([]);
  } finally {
    file("done");
    try {
      await waitFor(() => identities.every(hasExited) &&
        (closed || server.ptys.listSessions().every(t => t.status === "exited")), "Leaked writer or terminal");
    } finally {
      if (peer) await peer.close();
      if (!closed) await server.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  }
});
