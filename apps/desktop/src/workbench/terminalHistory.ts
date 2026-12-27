import type { Terminal } from "@xterm/xterm";

// xterm reports focus synchronously in two places: the textarea's focus
// events and DECSET 1004 (including when restoring this mode from history).
// A keystroke or paste outside these callbacks is always terminal input.
export function observeTerminalInput(terminal: Terminal, input: (data: string) => void, report: (focused: boolean) => void) {
  const textarea = terminal.textarea;
  let focus: boolean | undefined;
  const begin = (event: FocusEvent) => { if (event.isTrusted) focus = event.type === "focus"; };
  const end = () => { focus = undefined; };
  for (const event of ["focus", "blur"] as const) {
    textarea?.addEventListener(event, begin, true);
    textarea?.addEventListener(event, end);
  }
  let requested = 0;
  const mode = terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, params => {
    requested = params.filter(value => value === 1004).length;
    if (requested) queueMicrotask(() => { requested = 0; });
    return false; // Let xterm apply the modes and produce the report.
  });
  const listener = terminal.onData(data => {
    const focused = data === "\x1b[I";
    if ((focused || data === "\x1b[O") && (requested || focus === focused)) {
      if (requested) requested--;
      report(focused);
    } else input(data);
  });
  return { dispose() {
    listener.dispose();
    mode.dispose();
    for (const event of ["focus", "blur"] as const) {
      textarea?.removeEventListener(event, begin, true);
      textarea?.removeEventListener(event, end);
    }
  } };
}

// Scrollback can include device queries addressed to a previous program.
// Consume the queries while xterm parses this write, never the bytes coming
// from onData: a key or paste can legitimately contain the same response.
export function replayTerminalHistory(terminal: Terminal, data: string) {
  const parser = terminal.parser;
  const queries = [
    { final: "c" }, { prefix: ">", final: "c" },
    { final: "n" }, { prefix: "?", final: "n" },
    { intermediates: "$", final: "p" }, { prefix: "?", intermediates: "$", final: "p" },
  ].map(id => parser.registerCsiHandler(id, () => true));
  queries.push(parser.registerDcsHandler({ intermediates: "$", final: "q" }, () => true));
  for (const code of [4, 10, 11, 12]) {
    queries.push(parser.registerOscHandler(code, value => value.split(";").includes("?")));
  }
  // write is asynchronous. Its completion runs before the next live chunk
  // is parsed, even if it was already queued while replaying this one.
  terminal.write(data, () => queries.forEach(query => query.dispose()));
}
