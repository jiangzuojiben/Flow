import { Terminal } from "@xterm/xterm";
import { expect, it } from "vitest";
import { observeTerminalInput, replayTerminalHistory } from "./terminalHistory";

it("distinguishes xterm's synchronous focus report on mode restore from identical user bytes", async () => {
  const terminal = new Terminal();
  const data: string[] = [], focus: boolean[] = [];
  const listener = observeTerminalInput(terminal, text => data.push(text), state => focus.push(state));
  try {
    replayTerminalHistory(terminal, "\x1b[c\x1b[?1004h");
    terminal.input("\x1b[I");
    await new Promise<void>(done => terminal.write("\x1b[?1004;2004h", done));
    terminal.input("\x1b[O");
    expect(focus).toEqual([false, false]);
    expect(data).toEqual(["\x1b[I", "\x1b[O"]);
  } finally {
    listener.dispose();
    terminal.dispose();
  }
});

it("renders history without answering old queries and keeps live input and device requests", async () => {
  const terminal = new Terminal();
  const data: string[] = [];
  terminal.onData(chunk => data.push(chunk));
  try {
    replayTerminalHistory(terminal, "first\x1b[c\x1b[0c\x1b[>c\x1b[6n\x1b[?6n\x1b[?1$p\x1bP$qm\x1b\\last");
    // A real key or pasted response during the asynchronous write must pass.
    terminal.input("x");
    terminal.input("\x1b[?1;2c");
    await new Promise<void>(done => terminal.write("live\x1b[c", done));
    expect(data).toEqual(["x", "\x1b[?1;2c", "\x1b[?1;2c"]);
    expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("firstlastlive");
  } finally { terminal.dispose(); }
});
