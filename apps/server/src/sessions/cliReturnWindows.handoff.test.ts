import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as processes from "../pty/terminalProcesses.js";
import { createCliReturnHarness } from "./cliReturnWindowsHarness.js";

describe.runIf(process.platform === "win32")("Windows CLI handoff preservation", () => {
  const h = createCliReturnHarness();

  it.each([
    ["readable", "shell"], ["unreadable", "shell"], ["unreadable", "silent child"], ["lost", "silent child"],
  ])("preserves B during handoff (%s, %s)", async (probe, parent) => {
    const { session, terminal: { id, pid }, initial: original } = await h.launchReplacement(parent);
    const start = processes.terminalStart(pid!);
    expect(start).toBeTruthy();
    let unreadable = probe === "unreadable";
    vi.spyOn(processes, "terminalTree").mockImplementation(p => unreadable && p === pid ? undefined : h.liveTree(p));
    const { terminalWarning } = await h.back(session.id);
    expect(terminalWarning?.reason).toBe(unreadable ? "unknown" : "other");
    unreadable = probe !== "readable";
    h.file("next"); // No input to the PTY during the handoff.
    const replacement = await h.taskTree(pid!, "second");
    expect(replacement.slice(0, -1)).toEqual(original.slice(0, -1));
    expect(replacement.at(-1)?.pid).toBe(Number(readFileSync(join(h.cwd, "second"), "utf8")));
    expect(replacement.at(-1)?.started).not.toBe(original.at(-1)?.started);
    expect(processes.terminalStart(pid!)).toBe(start);
    await expect(h.back(session.id, terminalWarning!.token ?? "unissued")).rejects.toThrow(/变更|过期/);
    if (probe === "unreadable") expect(terminalWarning).toEqual({ reason: "unknown" });
    expect(h.server.store.getAgentSession(session.id)).toMatchObject({ surface: "cli", activeTerminalId: id });
    await h.ping(id);
  });

  it.each(["automatic", "confirmed"])("stops a stable nested %s launch before B starts", async path => {
    const { session, initial } = path === "automatic" ? await h.launchAgent(false, "nested") : await h.launchReplacement("silent child");
    const warning = path === "confirmed" ? (await h.back(session.id)).terminalWarning : undefined;
    if (path === "confirmed") expect(warning?.reason).toBe("other");
    expect((await h.back(session.id, warning?.token)).session.surface).toBe("chat");
    expect(h.server.ptys.listSessions()).toHaveLength(0);
    h.expectStopped(initial);
  });
});
