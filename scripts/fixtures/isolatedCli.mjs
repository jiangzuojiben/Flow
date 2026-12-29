import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, sep } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { TranscriptResolver } from "../../apps/server/dist/sessions/transcriptResolver.js";

// Run protocol compatibility tests as separate scripts. Never forward the
// developer's tokens, proxy credentials, history directories or runtime URLs.
export function isolateCli(home, overrides) {
  const keep = new Set(["WINDIR", "SYSTEMROOT", "PATH", "PATHEXT", "COMSPEC", "LANG", "TEMP", "TMP", "TMPDIR", "PROGRAMFILES"]);
  for (const key of Object.keys(process.env)) if (!keep.has(key.toUpperCase())) delete process.env[key];
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
    HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost",
    DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1", DISABLE_ERROR_REPORTING: "1",
    ...overrides,
  });
}

export const fixtureRule = "仅使用本地模拟服务验证会话。";

export async function importFixture(cmd, cwd, memoryRules) {
  // Fixture roots can live inside a development checkout. Never let a repo
  // search walk up to the developer's actual repository.
  process.env.GIT_CEILING_DIRECTORIES = dirname(cwd);
  execFileSync("git", ["init", "--quiet", "--template=", "--initial-branch=main"], { cwd, windowsHide: true });
  const { mainWorktree } = await cmd({ type: "project.import", repoPath: cwd });
  assert.equal(realpathSync(mainWorktree.path), realpathSync(cwd));
  if (memoryRules) await cmd({ type: "project.update", projectId: mainWorktree.projectId, memoryRules });
  return mainWorktree;
}

// The same native file must work both for a CLI-first conversation and
// on the return trip from a conversation already displayed by Flow.
export function checkCliHistory(runtime, home, cwd) {
  const resolver = new TranscriptResolver(home);
  for (const session of runtime.store.getSnapshot().agentSessions) {
    const { providerId, providerSessionId, id } = session;
    const history = resolver.resolveAndParse({ providerId, providerSessionId, cwd });
    assert.ok(history, "Expected a real " + providerId + " conversation on disk");
    assert.ok(realpathSync(history.transcriptPath).startsWith(realpathSync(home) + sep));
    const userText = rows => rows.filter(m => m.role === "user").map(m => m.content);
    assert.deepEqual(userText(history.turns), userText(runtime.sessions.listMessages(id)));
    assert.equal(runtime.sessions.syncTranscriptFromDisk(id).importedCount, 0, "Should not duplicate turns on handoff");
    assert.equal(runtime.sessions.syncTranscriptFromDisk(id).importedCount, 0, "Repeated sync must be idempotent");
  }
  console.log("Native CLI history · user messages restored, no duplicate turns after switching back");
}

export async function checkNativeTerminal(runtime, sessionId, expectedText) {
  const cmd = runtime.executeCommand;
  const prior = runtime.store.getAgentSession(sessionId);
  const handoff = await cmd({ type: "session.switchSurface", sessionId, targetSurface: "cli" });
  const tid = handoff.terminal.id;
  assert.ok(prior.providerSessionId && handoff.resumeCommand.includes(prior.providerSessionId));
  if (prior.providerId === "codex") assert.ok(handoff.resumeCommand.includes("--no-daemon") || handoff.terminal.launchWarning);
  // Match terminal history, not the launch command. Only answer the terminal's
  // cursor query. No keystrokes, prompts or approval decisions are sent.
  let replied = false, restored = false;
  const limit = Date.now() + 45_000;
  while (Date.now() < limit && runtime.ptys.listSessions().some(t => t.id === tid && t.status === "running")) {
    const raw = runtime.ptys.getScrollback(tid);
    if (!replied && raw.includes("\x1b[6n")) {
      runtime.ptys.write(tid, "\x1b[1;1R");
      replied = true;
    }
    if (expectedText.test(stripVTControlCharacters(raw).replace(/\s/g, ""))) {
      restored = true;
      break;
    }
    await pause(100);
  }
  assert.ok(restored, "The native terminal did not display the previous conversation");
  const request = { type: "session.switchSurface", sessionId, targetSurface: "chat", sourceTerminalId: tid };
  // CLI startup can still be launching short-lived helpers when the first
  // frame appears. Allow them to settle before checking the process tree.
  if (process.platform === "win32") await pause(1500);
  let back = await cmd(request);
  for (let i = 0; i < 4 && back.terminalWarning?.reason === "unknown"; i++) {
    assert.equal(back.session.surface, "cli");
    assert.equal(back.session.activeTerminalId, tid);
    assert.equal(back.terminalWarning.token, undefined);
    await pause(500);
    back = await cmd(request);
  }
  // Native launchers may keep extra helper processes in this disposable
  // PTY. Exercise the same single-use confirmation a user sees in Chat.
  if (back.terminalWarning) {
    assert.equal(back.session.surface, "cli");
    assert.equal(back.session.activeTerminalId, tid);
    assert.equal(back.terminalWarning.reason, "other");
    assert.ok(back.terminalWarning.token);
    assert.ok(runtime.ptys.listSessions().some(t => t.id === tid && t.linkedAgentSessionId === sessionId));
    back = await cmd({ ...request, confirmTerminalClose: back.terminalWarning.token });
    console.log(prior.providerId, "· verified confirmation for the fixture's own terminal");
  }
  assert.equal(back.session.surface, "chat");
  assert.equal(back.session.providerSessionId, prior.providerSessionId);
  assert.equal(back.importedCount, 0);
  assert.equal(runtime.ptys.listSessions().some(t => t.id === tid), false);
  console.log(prior.providerId, "· PTY resumed chat history and returned to the same conversation");
}
