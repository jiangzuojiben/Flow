import { fileLink } from "./fileLink";

export type TerminalTarget =
  | { kind: "file"; path: string; line?: number; column?: number }
  | { kind: "preview"; url: string };

type Match = { start: number; end: number; target: TerminalTarget };

// Only literal loopback hosts are eligible. Never reinterpret a rejected URL's
// path, query or credentials as a separate workspace link.
const local = /^(https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?(?:[/?#][^\s\\]*)?$/i;
function resolveFile(value: string, root: string, cwd: string) {
  if (/^(?:[a-z][\w+.-]*:\/\/(?!\/)|localhost\b|127\.0\.0\.1\b|\[::1\]|~[\\/])/i.test(value)) return;
  // TypeScript prints path(line,column), Node prints path:line:column.
  const href = value.replace(/ *\((\d{1,8}),\s*(\d{1,8})\)$/, ":$1:$2");
  const absolute = /^(?:[a-z]:[\\/]|[\\/]|file:)/i.test(href);
  const file = fileLink(absolute || cwd === root ? href : cwd + "/" + href, root);
  if (!file || !/[\\/.]/.test(value) && (!file.line || /^\d+:/.test(value))) return;
  return { file, href };
}

function targetFor(value: string, root: string, cwd: string): TerminalTarget | undefined {
  const preview = value.match(local);
  if (preview) {
    if (!preview[1] && !preview[2]) return;
    try {
      const url = new URL(preview[1] ? value : "http://" + value);
      return { kind: "preview", url: url.href };
    } catch { return; }
  }
  const resolved = resolveFile(value, root, cwd);
  if (!resolved) return;
  const column = resolved.href.match(/(?::\d{1,8}:|#L?\d{1,8}C)(\d{1,8})$/i);
  return { kind: "file", ...resolved.file, column: column && resolved.file.line ? Math.max(1, Number(column[1])) : undefined };
}

// Consume the entire candidate before checking its root. In particular, the
// tail of an out-of-workspace path containing spaces must not become a link,
// while an out-of-workspace path must not swallow a following link on the line.
const pathHead = /^(?:file:\/\/(?:\/[a-z]:[\\/])?|[\\/]{2}(?:[?.][\\/](?:[a-z]:[\\/])?)?|[a-z]:[\\/]|[\\/]|[^\s:"'<>\x60|\\/]+[\\/])/i;
const withPosition = /^[^:"<>\x60|?\r\n]*?(?=:\d|#L?\d| *\(\d{1,8},\s*\d{1,8}\))/i;
const withExtension = /^[^:"<>\x60|?\r\n]*?\.[\p{L}\p{N}_+-]+(?=[:\s),;\]}>"'\x60，。：]|$|\.\s)/iu;
const suffix = /^(?::\d{1,8}(?::\d{1,8})?|#L?\d{1,8}(?:C\d{1,8})?| *\(\d{1,8},\s*\d{1,8}\))/i;
const bodyStop = /(?:[ \t](?:[a-z][\w+.-]*:\/\/|(?:localhost|127\.0\.0\.1|\[::1\])(?::\d|[/?#])|[a-z]:[\\/]|[\\/]|~[\\/]|\.\.?[\\/])|(?<=[\\/])[ \t]|(?<!\(\d{1,8})[,;](?=[ \t]|$))/i;
const fileExt = /\.(?:[cm]?[jt]sx?|jsonc?|md|markdown|mdx|html?|css|scss|less|svg|xml|ya?ml|toml|ini|conf|cfg|env|txt|log|csv|sql|py|pyi|go|rs|java|kt|kts|scala|rb|php|cs|fs|swift|c|cc|cpp|cxx|h|hh|hpp|sh|bash|zsh|fish|ps1|bat|cmd|vue|svelte|astro|graphql|gql|proto|tf|lock|map|wasm|exe|dll|so|dylib|png|jpe?g|gif|webp|ico|pdf|zip|tar|gz)$/i;
const proseConnector = /^(?:and|or|with|without|to|from|in|into|on|onto|at|by|for|of|as|vs|versus|via|over|under|before|after|against|between|is|are|was|were|not|but|then|than|while|when|where|if|else|using|calling|reading|writing|loading|serving|comparing|matching|referencing|importing|imports|requires|expects|expected|found|got|see|check|diff|failed|error|和|与|及|或|到|向|从|在|为|对|比|对比|比较)$/i;
const directSegment = /^[^:\s"'\x60<>|?,;()[\]{}，。；：）】【\\/]+[\\/]/;
const multiBackslash = /^[^:\s"'\x60<>|?,;()[\]{}，。；：）】【/\\]+(?:[ \t]+[^:\s"'\x60<>|?,;()[\]{}，。；：）】【/\\]+)+\\/;
const multiSlash = /^[^:\s"'\x60<>|?,;()[\]{}，。；：）】【/\\]+(?:[ \t]+[^:\s"'\x60<>|?,;()[\]{}，。；：）】【/\\]+)+\//;
const extensionlessTail = /^[^\s:"'<>\x60|?,;()[\]{}，。；：）】【]+(?:[ \t]+[^:\s"'\x60<>|?,;()[\]{}，。；：）】【\\/]+[\\/][^\s:"'<>\x60|?,;()[\]{}，。；：）】【]*)*/;
const extensionlessSpaced = /^[^\s:"'<>\x60|?,;()[\]{}，。；：）】【]+(?:[ \t]+[^:\s"'\x60<>|?,;()[\]{}，。；：）】【\\/]+[\\/][^\s:"'<>\x60|?,;()[\]{}，。；：）】【]*)+/;

function rootPrefixLength(rest: string, root: string): number {
  const base = root.replace(/[\\/]+$/, "");
  if (!base) return 0;
  const windows = /^[a-z]:/i.test(base);
  let i = 0;
  let fileUrl = false;
  if (/^file:\/\/\/(?!\/)/i.test(rest)) {
    fileUrl = true;
    i = windows ? 8 : 7;
  }
  for (const expected of base) {
    if (expected === "/" || expected === "\\") {
      if (rest[i] !== "/" && rest[i] !== "\\") return 0;
      i++;
      continue;
    }
    const actual = rest[i];
    if (!actual) return 0;
    if (windows ? actual.toLowerCase() === expected.toLowerCase() : actual === expected) {
      i++;
      continue;
    }
    if (fileUrl && actual === "%") {
      const encoded = encodeURIComponent(expected);
      if (encoded.length > 1 && rest.slice(i, i + encoded.length).toLowerCase() === encoded.toLowerCase()) {
        i += encoded.length;
        continue;
      }
    }
    return 0;
  }
  return rest[i] === "/" || rest[i] === "\\" ? i + 1 : 0;
}

function continuePastDot(head: string, candidate: string, after: string, root: string, cwd: string): number {
  const space = after.match(/^[ \t]+/)?.[0];
  if (!space) return 0;
  const restAfter = after.slice(space.length);
  const inWorkspace = !!resolveFile(candidate, root, cwd);
  const sep = head.includes("\\") ? "\\" : "/";
  const direct = restAfter.match(directSegment)?.[0];
  if (direct) {
    if (!inWorkspace || /\.\d+$/.test(candidate) && direct.endsWith(sep)) {
      return space.length + direct.length;
    }
    return 0;
  }
  if (!inWorkspace && !fileExt.test(candidate)) {
    const firstWord = restAfter.match(/^[^\s]+/)?.[0] ?? "";
    if (firstWord && !proseConnector.test(firstWord)) {
      const multi = restAfter.match(sep === "\\" ? multiBackslash : multiSlash)?.[0];
      if (multi) return space.length + multi.length;
    }
  }
  return 0;
}

function matchPlain(head: string, scanBody: string, root: string, cwd: string): string | undefined {
  let offset = 0;
  while (offset < scanBody.length) {
    const match = scanBody.slice(offset).match(withExtension)?.[0];
    if (!match) {
      if (!offset) return undefined;
      const tail = scanBody.slice(offset).match(extensionlessTail)?.[0] ?? "";
      return scanBody.slice(0, offset + tail.length);
    }
    const end = offset + match.length;
    const candidate = head + scanBody.slice(0, end);
    const step = continuePastDot(head, candidate, scanBody.slice(end), root, cwd);
    if (!step) return scanBody.slice(0, end);
    offset = end + step;
  }
  return offset ? scanBody.slice(0, offset) : undefined;
}

function pathLength(rest: string, root: string, cwd: string) {
  const rootLen = rootPrefixLength(rest, root);
  const head = rootLen ? rest.slice(0, rootLen) : rest.match(pathHead)?.[0];
  if (!head) return rest.match(/^[^\s:()]+\(\d{1,8},\s*\d{1,8}\)/)?.[0].length ?? 0;
  const rawBody = rest.slice(head.length, 4096);
  if (!rawBody || /^\s/.test(rawBody)) return head.length;
  const stop = rawBody.search(bodyStop);
  const scanBody = stop >= 0 ? rawBody.slice(0, stop) : rawBody;
  const positioned = scanBody.match(withPosition)?.[0];
  const plain = matchPlain(head, scanBody, root, cwd);
  let name: string | undefined;
  if (positioned && (!plain || positioned.length <= plain.length)) {
    name = positioned;
  } else if (plain) {
    if (positioned && positioned.length > plain.length && /\.\d+$/.test(plain) && fileExt.test(positioned)) {
      const between = positioned.slice(plain.length);
      const firstWord = between.trimStart().match(/^[^\s]+/)?.[0] ?? "";
      if (/^[ \t]+/.test(between) && !/[\\/]/.test(between) && firstWord && !proseConnector.test(firstWord)) {
        name = positioned;
      }
    }
    name ??= plain;
  } else {
    name = scanBody.match(extensionlessSpaced)?.[0];
  }
  if (!name) return 0;
  const location = rawBody.slice(name.length).match(suffix)?.[0] ?? "";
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
      end = Math.max(words.lastIndex, start + pathLength(rest, root, cwd));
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
