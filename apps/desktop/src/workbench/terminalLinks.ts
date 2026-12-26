import { fileLink } from "./fileLink";

export type TerminalTarget =
  | { kind: "file"; path: string; line?: number; column?: number }
  | { kind: "preview"; url: string };

type Match = { start: number; end: number; target: TerminalTarget };

// Only literal loopback hosts are eligible. Never reinterpret a rejected URL's
// path, query or credentials as a separate workspace link.
const local = /^(https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?(?:[/?#][^\s\\]*)?$/i;
function targetFor(value: string, root: string, cwd: string): TerminalTarget | undefined {
  const preview = value.match(local);
  if (preview) {
    if (!preview[1] && !preview[2]) return;
    try {
      const url = new URL(preview[1] ? value : "http://" + value);
      return { kind: "preview", url: url.href };
    } catch { return; }
  }
  if (/^(?:[a-z][\w+.-]*:\/\/(?!\/)|localhost\b|127\.0\.0\.1\b|\[::1\]|~[\\/])/i.test(value)) return;
  // TypeScript prints path(line,column), Node prints path:line:column.
  const href = value.replace(/ *\((\d{1,8}),\s*(\d{1,8})\)$/, ":$1:$2");
  const absolute = /^(?:[a-z]:[\\/]|[\\/]|file:)/i.test(href);
  const file = fileLink(absolute || cwd === root ? href : cwd + "/" + href, root);
  if (!file || !/[\\/.]/.test(value) && (!file.line || /^\d+:/.test(value))) return;
  const column = href.match(/(?::\d{1,8}:|#L?\d{1,8}C)(\d{1,8})$/i);
  return { kind: "file", ...file, column: column && file.line ? Math.max(1, Number(column[1])) : undefined };
}

// Consume the entire candidate before checking its root. In particular, the
// tail of an out-of-workspace path containing spaces must not become a link.
const pathHead = /^(?:file:\/\/(?:\/[a-z]:)?|[\\/]{2}[?.][\\/](?:[a-z]:)?|[a-z]:[\\/]|[\\/]|[^\s:"'<>\x60|\\/]+[\\/])/i;
const withPosition = /^[^:"<>\x60|?\r\n]*?(?=:\d|#L?\d|\(\d)/i;
const withExtension = /^[^:"<>\x60|?\r\n]*?\.[\p{L}\p{N}_+-]+(?=[:\s),;\]}>"'\x60，。：]|$|\.\s)/iu;
const suffix = /^(?::\d{1,8}(?::\d{1,8})?|#L?\d{1,8}(?:C\d{1,8})?| *\(\d{1,8},\s*\d{1,8}\))/i;

function pathLength(rest: string, root: string) {
  const head = rest.match(pathHead)?.[0];
  if (!head) return rest.match(/^[^\s:()]+\(\d{1,8},\s*\d{1,8}\)/)?.[0].length ?? 0;
  const body = rest.slice(head.length, 4096);
  const positioned = body.match(withPosition)?.[0];
  const plain = body.match(withExtension)?.[0];
  // Stop at the first complete file before another path or localhost:port.
  // An apparent extension inside an unfinished checkout prefix is not a file.
  const name = positioned && (!plain || positioned.length <= plain.length || !fileLink(head + plain, root))
    ? positioned : plain;
  if (!name) return 0;
  const location = body.slice(name.length).match(suffix)?.[0] ?? "";
  return head.length + name.length + location.length;
}

export function terminalLinks(text: string, root: string, cwd = root): Match[] {
  const result: Match[] = [];
  const words = /\S+/g;
  let word: RegExpExecArray | null;
  while ((word = words.exec(text))) {
    let start = word.index + (word[0].match(/^[^\s:\\/]+：/)?.[0].length ?? 0);
    while (/[({<（【]/.test(text[start]) || text[start] === "[" && !text.startsWith("[::1]", start)) start++;
    const rest = text.slice(start);
    const quote = /^["'\x60]/.test(rest) ? rest[0] : "";
    const close = quote ? rest.indexOf(quote, 1) : -1;
    let value: string;
    let end: number;
    if (close > 0) {
      const location = rest.slice(close + 1).match(suffix)?.[0] ?? "";
      value = rest.slice(1, close) + location;
      end = start + close + 1 + location.length;
    } else {
      end = Math.max(words.lastIndex, start + pathLength(rest, root));
      while (end < text.length && !/\s/.test(text[end])) end++;
      value = text.slice(start, end).replace(/[,;.:>\]}，。；：）】"'\x60]+$/u, "");
      if (value.endsWith(")") && value.split(")").length > value.split("(").length) value = value.slice(0, -1);
      end = start + value.length;
    }
    words.lastIndex = Math.max(words.lastIndex, end);
    const target = targetFor(value, root, cwd);
    if (target) result.push({ start, end, target });
  }
  return result;
}
