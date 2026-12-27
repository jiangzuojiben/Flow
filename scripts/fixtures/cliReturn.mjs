import assert from "node:assert/strict";
import { terminalTree } from "../../apps/server/dist/pty/terminalProcesses.js";

// Exercise a real replacement job in Flow Mock's reusable shell. The new
// job is also node, so comparing the executable name alone would kill it.
export async function checkCliReturn({ server, sessionId, page, button, until, composer }) {
  const session = () => server.store.getAgentSession(sessionId);
  assert.equal(session().providerId, "mock");
  await page.getByText("已返回聊天", { exact: true }).waitFor();
  await page.keyboard.press("Control+Shift+j");
  await until(() => session()?.surface === "cli", "Mock chat did not reopen its CLI");
  const id = session().activeTerminalId;
  const terminal = () => server.ptys.listSessions().find(t => t.id === id);
  const history = () => server.ptys.getScrollback(id);
  const line = text => server.ptys.write(id, text + (process.platform === "win32" ? "\r" : "\n"));
  await until(() => history().includes("mock-cli>"), "Mock CLI did not start");
  // Clear any device-query reply replayed by xterm before the first line.
  line("\x15exit");
  await until(() => terminalTree(terminal().pid)?.length === 1, "Mock CLI did not leave an idle shell");
  line("node -e \"console.log('\\x1b[?1004htask'+'-ready');process.stdin.on('data',d=>{if(d.includes('ping'))console.log('task'+'-alive')})\"");
  await until(() => history().includes("task-ready"), "Replacement job did not start");
  const warning = page.getByRole("dialog", { name: "终端中有其他任务正在运行" });
  await button("返回聊天").click();
  await warning.getByText(/子进程.*丢失/).waitFor();
  await button("取消", warning).click();
  await warning.waitFor({ state: "hidden" });
  // Cancel dispatches session.cancelTerminalClose while switchingSurface stays true.
  // Wait for the button to re-enable before testing the keyboard shortcut again.
  await until(async () => !(await button("返回聊天").isDisabled()),
    "Cancel terminal close did not release surface switch lock");
  assert.equal(session().activeTerminalId, id);
  assert.equal(session().surface, "cli");
  line("ping");
  await until(() => history().includes("task-alive"), "Cancellation interrupted the replacement job");
  const reports = [];
  const rawFocus = [];
  // Inspect the actual PTY boundary. Typed focus reports must reach the
  // program without sharing the ordinary key/paste input path.
  const proc = server.ptys.sessions.get(id).ptyProcess;
  const send = proc.write;
  const write = server.ptys.write;
  proc.write = function (data) {
    if (data === "\x1b[I" || data === "\x1b[O") reports.push(data);
    return send.call(this, data);
  };
  server.ptys.write = function (target, data) {
    if (target === id && (data === "\x1b[I" || data === "\x1b[O")) rawFocus.push(data);
    return write.call(this, target, data);
  };
  try {
    await page.locator(".terminal-pane .xterm-helper-textarea").focus();
    await page.keyboard.press("Control+Shift+j");
    await button("关闭终端并返回聊天", warning).click();
    await composer.waitFor();
    assert.ok(reports.length, "Focused xterm did not report focus changes");
    assert.deepEqual(rawFocus, [], "xterm sent focus as ordinary input");
  } finally {
    proc.write = send;
    server.ptys.write = write;
  }
  assert.equal(session().surface, "chat");
  assert.equal(terminal(), undefined);
  console.log("CLI return kept the replacement job on cancel and closed it only after confirmation");
}
