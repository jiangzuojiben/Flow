import type { IBuffer, ILink, Terminal } from "@xterm/xterm";
import { terminalLinks, type TerminalTarget } from "./terminalLinks";

const maxRows = 128;
const maxLength = 8192;

// xterm uses 1-based, inclusive cell coordinates. JavaScript offsets are UTF-16
// units, so a wide glyph, surrogate pair or combining mark can shift every hit.
export function terminalLine(buffer: IBuffer, row: number, cols: number) {
  let first = row - 1;
  while (first > 0 && buffer.getLine(first)?.isWrapped) {
    if (row - first >= maxRows) return;
    first--;
  }
  const cells: number[] = [];
  let text = "";
  const cell = buffer.getNullCell();
  for (let y = first; ; y++) {
    const line = buffer.getLine(y);
    const next = buffer.getLine(y + 1);
    if (!line || y - first >= maxRows) return;
    for (let x = 0; x < cols; x++) {
      const current = line.getCell(x, cell);
      if (!current?.getWidth()) continue;
      const chars = current.getChars();
      // A wide character that did not fit leaves an empty cell at the wrap.
      if (!chars && x === cols - 1 && next?.isWrapped && next.getCell(0)?.getWidth() === 2) continue;
      text += chars || " ";
      if (text.length > maxLength) return;
      while (cells.length < text.length) cells.push(y * cols + x);
    }
    if (!next?.isWrapped) {
      cells.push((y + 1) * cols);
      break;
    }
  }
  const point = (offset: number) => ({ x: offset % cols + 1, y: Math.floor(offset / cols) + 1 });
  return { text, range: (start: number, end: number) => ({
    start: point(cells[start]), end: point(cells[end] - 1),
  }) };
}

export function registerTerminalLinks(terminal: Terminal, root: string, cwd: string, open: (target: TerminalTarget) => void) {
  // Only link visible text. An OSC 8 target hidden behind the same label must
  // not take priority or invoke xterm's default external-window handler.
  const osc = terminal.parser.registerOscHandler(8, () => true);
  const provider = terminal.registerLinkProvider({
    provideLinks(row, callback) {
      const line = terminalLine(terminal.buffer.active, row, terminal.cols);
      if (!line) return callback(undefined);
      const links: ILink[] = [];
      for (const { start, end, target } of terminalLinks(line.text, root, cwd)) {
        const range = line.range(start, end);
        if (range.start.y > row || range.end.y < row) continue;
        links.push({
          text: line.text.slice(start, end), range,
          hover() {
            if (terminal.element) terminal.element.title = target.kind === "file"
              ? "按住 Ctrl 单击打开工作区文件" : "按住 Ctrl 单击在浏览器标签中预览";
          },
          leave() { terminal.element?.removeAttribute("title"); },
          activate(event) {
            if (event.button !== 0 || !event.ctrlKey || event.altKey || event.shiftKey || terminal.hasSelection()) return;
            // The PTY can redraw the row between hover and mouseup.
            if (terminalLine(terminal.buffer.active, row, terminal.cols)?.text !== line.text) return;
            event.preventDefault();
            open(target);
          },
        });
      }
      callback(links);
    },
  });
  return () => { provider.dispose(); osc.dispose(); };
}
