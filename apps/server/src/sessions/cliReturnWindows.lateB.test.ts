import { describe, expect, it, vi } from "vitest";
import * as processes from "../pty/terminalProcesses.js";
import { createCliReturnHarness } from "./cliReturnWindowsHarness.js";

describe.runIf(process.platform === "win32")("Windows CLI handoff (late B)", () => {
  const h = createCliReturnHarness();

  it.each([
    ["automatic", "direct", 4], ["confirmed", "direct", 4],
    ["automatic", "nested", 7], ["confirmed", "nested", 18], ["automatic", "leaf", 7],
  ] as const)("leaves late B fully interactive during %s close (%s)", async (path, mode, beats) => {
    const { session, terminal, initial } = path === "automatic" ? await h.launchAgent(false, mode)
      : await h.launchReplacement(mode === "direct" ? "shell" : "silent child");
    const warning = path === "confirmed" ? (await h.back(session.id)).terminalWarning : undefined;
    if (path === "confirmed") expect(warning?.reason).toBe("other");
    const pin = processes.pinTerminalProcesses;
    vi.spyOn(processes, "pinTerminalProcesses").mockImplementationOnce(tree => {
      expect(tree).toEqual(initial);
      const pinned = pin(tree)!;
      const running = vi.fn(pinned.running);
      return { ...pinned, running, stop(verify) {
        expect(running).toHaveReturnedWith(true);
        h.file("next");
        const signal = new Int32Array(new SharedArrayBuffer(4));
        const deadline = Date.now() + 5_000;
        while (h.read("beats").length < beats && Date.now() < deadline) Atomics.wait(signal, 0, 0, 20);
        expect(h.read("beats").length).toBeGreaterThanOrEqual(beats);
        return pinned.stop(verify);
      } };
    });
    const broadClose = vi.spyOn(h.server.ptys, "closeSession");
    await expect(h.back(session.id, warning?.token)).rejects.toThrow(/已保留终端/);
    expect(broadClose).not.toHaveBeenCalled();
    expect(h.server.store.getAgentSession(session.id)).toMatchObject({ surface: "cli", activeTerminalId: terminal.id });
    expect(h.server.ptys.listSessions()).toContainEqual(expect.objectContaining({ id: terminal.id, status: "running" }));
    const replacement = await h.taskTree(initial[0].pid, "second");
    expect(replacement.slice(0, -1)).toEqual(mode === "leaf" ? initial : initial.slice(0, -1));
    if (mode !== "leaf") {
      expect(processes.hasExited(initial.at(-1)!)).toBe(true);
      expect(replacement.at(-1)!.name).toBe(initial.at(-1)!.name);
    }
    const b = Number(h.read("second"));
    const bStart = processes.terminalStart(b);
    expect(bStart).toBeTruthy();
    await h.ping(terminal.id);
    if (warning) await expect(h.back(session.id, warning.token)).rejects.toThrow(/确认/);
    expect((await h.back(session.id)).terminalWarning).toEqual({ reason: "unknown" });
    expect(h.server.sessions.syncTranscriptFromDisk(session.id).importedCount).toBe(0);
    expect(h.server.sessions.listMessages(session.id)).toHaveLength(path === "automatic" ? 1 : 0);
    await h.ping(terminal.id);
    expect(processes.terminalStart(b)).toBe(bStart);
    expect(h.liveTree(initial[0].pid)).toEqual(replacement);
    await h.stopFixture();
    for (const p of initial) expect(processes.terminalStart(p.pid)).not.toBe(p.started);
    const retry = await h.back(session.id);
    expect(retry).toMatchObject({ session: { surface: "chat" }, detachedTerminal: true, importedCount: 0 });
    expect(h.server.ptys.listSessions().find(t => t.id === terminal.id)?.linkedAgentSessionId).toBeUndefined();
  });
});
