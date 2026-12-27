import { describe, expect, it } from "vitest";
import * as processes from "../pty/terminalProcesses.js";
import { createCliReturnHarness } from "./cliReturnWindowsHarness.js";

// Real ConPTY processes, an offline provider and a new runtime per case.
// Split across sibling test files so Vitest schedules Windows ConPTY cases
// across multiple workers without a single long tail.
describe.runIf(process.platform === "win32")("Windows CLI launch identity and stop", () => {
  const h = createCliReturnHarness();

  it.each(["original", "exe", "silent A", "visible A"])("checks Windows launch identity (%s)", async mode => {
    const { session, terminal, output, initial } = await h.launchAgent(mode === "visible A", mode === "exe" ? "exe" : "direct");
    if (mode === "original" || mode === "exe") {
      const mismatched = initial.map(p => ({ ...p }));
      mismatched.at(-1)!.started = String(BigInt(mismatched.at(-1)!.started) - 1n);
      expect(processes.pinTerminalProcesses(mismatched)).toBeUndefined();
      expect(h.liveTree(terminal.pid!)).toEqual(initial);
      const result = await h.back(session.id);
      expect(result.session).toMatchObject({ surface: "chat", providerSessionId: "local" });
      expect(result.importedCount).toBe(1);
      expect(h.server.ptys.listSessions()).toHaveLength(0);
      h.expectStopped(initial);
      return;
    }
    const first = initial.at(-1)!;
    h.file("next");
    await h.waitFor(() => output().includes("B-ready"), "B did not start");
    const second = (await h.taskTree(terminal.pid!, "second")).at(-1)!;
    expect(second.name).toBe(first.name);
    expect(second.parent).toBe(first.parent);
    expect(second.started).not.toBe(first.started);
    const result = await h.back(session.id);
    expect(result.terminalWarning?.reason).toBe("other");
    expect(result.session.surface).toBe("cli");
    expect(h.server.sessions.listMessages(session.id)).toHaveLength(0);
    await h.ping(terminal.id);
  });

  it("stops a confirmed shell task without advancing the shell to B", async () => {
    const { session, initial } = await h.launchReplacement("shell");
    const { terminalWarning } = await h.back(session.id);
    expect(terminalWarning?.reason).toBe("other");
    expect((await h.back(session.id, terminalWarning!.token)).session.surface).toBe("chat");
    expect(h.server.ptys.listSessions()).toHaveLength(0);
    h.expectStopped(initial);
  });

  it("holds the verified task still through the final check and releases every hold on refusal", async () => {
    const { terminal } = await h.launchReplacement("silent child");
    h.file("next");
    const tree = await h.taskTree(terminal.pid!, "second");
    await h.ping(terminal.id);
    const pinned = processes.pinTerminalProcesses(tree)!;
    const samples: number[] = [];
    try {
      const stopped = pinned.stop(() => {
        samples.push(h.read("beats").length);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 260);
        samples.push(h.read("beats").length);
        throw new Error("Refuse the final verification");
      });
      expect(stopped).toBe(false);
      expect(samples).toHaveLength(2);
      expect(samples[0]).toBeGreaterThan(0);
      expect(samples[1]).toBe(samples[0]);
      expect(pinned.running()).toBe(true);
    } finally { pinned.release(); }
    expect(h.liveTree(terminal.pid!)).toEqual(tree);
    await h.ping(terminal.id);
  });
});
