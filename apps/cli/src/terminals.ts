import { stripVTControlCharacters } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { Terminal } from "@xterm/headless";
import { terminalShellNames, type FlowCommandResultMap, type TerminalShellId } from "@flow/shared";
import type { Runtime } from "./client.js";
import { check, CliError, usage } from "./errors.js";
import { scopeFilter, selectedTree, terminal } from "./selectors.js";

type Read = FlowCommandResultMap["terminal.read"];

/** Preserve VT parser state between reads, including partial escape sequences.
 * Cursor blinks, title changes and repeated identical repaints are not TUI work. */
export class TerminalScreen {
  private term?: Terminal;
  private cursor?: number;
  private text = "";
  changedAt = 0;

  async update(read: Read) {
    const { cols, rows } = read.terminal;
    check([cols, rows].every(n => Number.isSafeInteger(n) && n > 0 && n <= 1000), "终端尺寸异常。");
    const reset = !this.term || this.cursor !== read.nextCursor - read.data.length;
    const resize = this.term?.cols !== cols || this.term.rows !== rows;
    if (reset) {
      this.dispose();
      this.term = new Terminal({ allowProposedApi: true, cols, rows, scrollback: 0 });
    } else if (resize) this.term!.resize(cols, rows);
    else if (!read.data) return this.text;
    const term = this.term!;
    if (read.data) await new Promise<void>(resolve => term.write(read.data, resolve));
    const view = term.buffer.active;
    const text = Array.from({ length: rows }, (_, i) =>
      view.getLine(view.viewportY + i)?.translateToString(true) ?? "").join("\n").trimEnd();
    if (reset || resize || text !== this.text) this.changedAt = Date.now();
    this.cursor = read.nextCursor;
    this.text = text;
    return text;
  }

  dispose() {
    this.term?.dispose();
    this.term = undefined;
  }
}

async function screen(read: Read) {
  const view = new TerminalScreen();
  try { return await view.update(read); }
  finally { view.dispose(); }
}

async function waitForTerminal(runtime: Runtime, terminalId: string) {
  const args = runtime.args;
  const mode = args.optional("for") ?? (args.has("text") ? "output" : "exit");
  check(["exit", "idle", "tui-idle", "output", "text"].includes(mode), "--for 支持 exit、idle、tui-idle 或 output。");
  const text = mode === "text" || mode === "output" ? args.require("text") : undefined;
  check(text !== undefined || !args.has("text"), "--text 只能和 --for output 配合使用。");
  check(text !== undefined || !args.has("cursor"), "--cursor 只能和 --for output 配合使用。");
  check(!args.has("idle-ms") || mode === "idle" || mode === "tui-idle", "--idle-ms 仅用于 idle 和 tui-idle。");
  const deadline = Date.now() + args.int("timeout-ms", 30000, 1, 86400000);
  const idle = args.int("idle-ms", 1500, 100, 3600000);
  let cursor = args.has("cursor") ? args.int("cursor", 0, 0, Number.MAX_SAFE_INTEGER) : undefined;
  const view = mode === "tui-idle" ? new TerminalScreen() : undefined;
  let output = "";
  try {
    while (true) {
      const read = await runtime.command({ type: "terminal.read", terminalId, cursor, limit: 200000 });
      const { terminal, lastOutputAt, lastInputAt, nextCursor } = read;
      if (text !== undefined) {
        if (cursor !== undefined && cursor < read.oldestCursor) output = "";
        output = (output + read.data).slice(-200000);
      }
      if (view) await view.update(read);
      cursor = nextCursor;
      const exited = terminal.status === "exited";
      const quietSince = Math.max(lastInputAt ?? 0, view?.changedAt ?? lastOutputAt);
      const met = text !== undefined ? stripVTControlCharacters(output).includes(text) :
        mode === "exit" ? exited : Date.now() - quietSince >= idle;
      const remaining = deadline - Date.now();
      if (met || exited || remaining <= 0)
        return { terminal, nextCursor, condition: mode, met, outcome: met ? "success" : exited ? "exited" : "timed_out" };
      await pause(Math.min(remaining, 180));
    }
  } finally { view?.dispose(); }
}

export async function terminals(runtime: Runtime): Promise<unknown> {
  const args = runtime.args;
  const state = await runtime.state();
  if (args.path === "terminal list") return { terminals: state.terminals.filter(scopeFilter(args, state))
    .filter(t => !args.bool("running") || t.status === "running")
    .slice(0, args.has("limit") ? args.int("limit", 50, 1, 10000) : undefined) };
  if (args.path === "terminal create" || args.path === "terminal split") {
    const source = args.path === "terminal split" ? terminal(state, args.optional("terminal", "id")) : undefined;
    const worktreeId = source?.worktreeId ?? selectedTree(args, state).id;
    const shell = args.optional("shell");
    if (shell !== undefined) check(Object.hasOwn(terminalShellNames, shell), "请运行 flow terminal shells 查看可用 Shell。");
    const direction = args.optional("direction") ?? "vertical";
    check(direction === "vertical" || direction === "horizontal", "请选择 vertical 或 horizontal。");
    if (source || args.bool("activate"))
      check((await runtime.health()).desktop, "请先连接 Flow 桌面端。");
    const result = await runtime.command({ type: "terminal.create", worktreeId,
      title: args.optional("title"), command: args.optional("command"), shell: shell as TerminalShellId | undefined,
      cols: args.int("cols", 110, 20, 1000), rows: args.int("rows", 30, 8, 1000) });
    const handle = result.terminal.id;
    if (!source && !args.bool("activate")) return { ...result, handle };
    try {
      const view = await runtime.command({ type: "desktop.request", worktreeId,
        request: { action: "terminal", terminalId: handle, beside: source?.id, direction } });
      return { ...result, handle, ...view };
    } catch (error) {
      throw new CliError("terminal_created", "终端已创建 " + handle + "，未确认桌面切换。" + String(error), result);
    }
  }
  const chosen = terminal(state, args.optional("terminal", "id"));
  const terminalId = chosen.id;
  switch (args.path) {
    case "terminal show": return { terminal: chosen };
    case "terminal wait": return waitForTerminal(runtime, terminalId);
    case "terminal read": {
      const view = args.bool("screen");
      check(!view || (!args.has("cursor") && !args.has("limit")), "--screen 不能与 --cursor 或 --limit 组合。");
      const read = await runtime.command({ type: "terminal.read", terminalId,
        cursor: args.has("cursor") ? args.int("cursor", 0, 0, Number.MAX_SAFE_INTEGER) : undefined,
        limit: view ? 200000 : args.int("limit", 16000, 2, 200000) });
      return view ? { ...read, screen: true, data: await screen(read) } : read;
    }
    case "terminal send": {
      const text = args.text("text");
      check(!args.bool("ctrl-c") || text === undefined && !args.bool("enter"), "--ctrl-c 不能与文本或 --enter 混用。");
      check(text || args.bool("enter") || args.bool("ctrl-c"), "请提供 --text、--enter 或 --ctrl-c。");
      return runtime.command({ type: "terminal.send", terminalId, text: args.bool("ctrl-c") ? "\u0003" : text ?? "",
        enter: args.bool("enter") });
    }
    case "terminal close":
      check(args.optional("terminal", "id"), "关闭终端需要明确指定终端 ID。");
      return runtime.command({ type: "terminal.close", terminalId });
    case "terminal switch": return runtime.command({ type: "desktop.request", worktreeId: chosen.worktreeId,
      request: { action: "terminal", terminalId } });
    case "terminal rename": return runtime.command({ type: "terminal.rename", terminalId, title: args.require("title", "name") });
    default: return usage("未知的终端命令。");
  }
}
