import type { FlowCommandResultMap, WorktreeRecord } from "@flow/shared";
import { readOrSaveFile } from "./workspaceFiles.js";
import type { WorkspaceIndexes } from "./workspaceIndex.js";

type Result = FlowCommandResultMap["files.symbols"];
type Hit = Result["matches"][number];
const fileLimit = 1500;
const byteLimit = 16 * 1024 * 1024;
const resultLimit = 100;
const identifier = /^[$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*$/u;

// Mask trivia and literals without changing UTF-16 offsets. Do not load a
// project's compiler, tsconfig, plugins or executable code into the server.
function mask(text: string) {
  const literals = /\/\/[^\r\n]*|\/\*[^]*?(?:\*\/|$)|"(?:\\[^]|[^"\\\r\n])*(?:"|$)|'(?:\\[^]|[^'\\\r\n])*(?:'|$)|\x60(?:\\[^]|[^\x60\\])*(?:\x60|$)|(?=\/)(?<=[=(:,!&|?]\s*)\/(?:\\.|[^\r\n/\\])+\/[a-z]*/g;
  return text.replace(literals, part => part.replace(/[^\r\n]/g, " "));
}

const kinds: Record<string, string> = {
  function: "函数", type: "类型", interface: "接口", class: "类", enum: "枚举", namespace: "命名空间",
  const: "常量", var: "变量", let: "变量",
};

function* definitions(path: string, text: string, needle: string): Generator<Hit> {
  if (!text.toLowerCase().includes(needle)) return;
  const masked = mask(text);
  // Text children in JSX can themselves look like source examples.
  const code = path.endsWith("x") ? masked.replace(/(<\/?[\w.:-]+(?:\s[^<>]*?)?>)([^<>]*)(?=<\/)/g,
    (_, tag: string, body: string) => tag + body.replace(/[^\r\n]/g, " ")) : masked;
  // Require a declaration boundary and check the token following the name.
  // This excludes references, property access, imports and "export type { ... }".
  const declaration = /(?:^|[;{}])[^\S\r\n]*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+|async\s+|const\s+(?=enum\b))?(function|type|interface|class|enum|namespace|const|var|let)(?:\s+|\s*\*\s*)([$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*)/gmu;
  const names: { at: number; name: string; kind: string }[] = [];
  for (const match of code.matchAll(declaration)) {
    const [, keyword, name] = match;
    if (name.length > 256 || !name.toLowerCase().includes(needle)) continue;
    const end = match.index + match[0].length;
    const after = code.slice(end, end + 256).trimStart();
    if (keyword === "function" && !/^[<(]/.test(after) ||
        keyword === "type" && !/^[<=]/.test(after) ||
        ["class", "interface", "enum", "namespace"].includes(keyword) && !/^(?:[<{.]|extends\b|implements\b)/.test(after) ||
        ["const", "let", "var"].includes(keyword) && !/^[=:!,;]/.test(after)) continue;
    names.push({ at: end - name.length, name, kind: kinds[keyword] });
  }
  // Only an alias introduces a new name here. Plain export { local }
  // should continue to point to the original declaration.
  for (const block of code.matchAll(/\bexport\s+(?:type\s+)?\{([^{}]+)\}/g)) {
    const base = block.index + block[0].indexOf("{") + 1;
    for (const alias of block[1].matchAll(/\bas\s+([$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*)/gu)) {
      const name = alias[1];
      if (name !== "default" && name.length <= 256 && name.toLowerCase().includes(needle)) {
        names.push({ at: base + alias.index + alias[0].length - name.length, name, kind: "导出" });
      }
    }
  }
  let line = 1, start = 0, offset = 0;
  for (const { at, name, kind } of names.sort((a, b) => a.at - b.at)) {
    while (offset < at) {
      const char = code[offset++];
      if (char === "\r" && code[offset] === "\n") offset++;
      if (char === "\n" || char === "\r") { line++; start = offset; }
    }
    yield { path, name, kind, line, column: at - start + 1 };
  }
}

export async function searchSymbols(index: WorkspaceIndexes, wt: WorktreeRecord, query: string, signal?: AbortSignal): Promise<Result> {
  if (typeof query !== "string" || query.length > 128 || !identifier.test(query)) throw new Error("请输入有效的 TypeScript 标识符");
  signal?.throwIfAborted();
  const paths = await index.indexedPaths(wt, signal);
  signal?.throwIfAborted();
  const needle = query.toLowerCase();
  const matches: Hit[] = [];
  const deadline = Date.now() + 5000;
  let bytes = 0, files = 0, truncated = false;
  const finish = () => {
    const rank = (hit: Hit) => hit.name === query ? 0 : hit.name.toLowerCase() === needle ? 1 : 2;
    return { matches: matches.sort((a, b) => rank(a) - rank(b)).slice(0, resultLimit), truncated };
  };
  let examined = 0;
  for (const path of paths) {
    signal?.throwIfAborted();
    if (++examined > 100_000 || Date.now() >= deadline) { truncated = true; break; }
    if (!/\.[cm]?tsx?$/i.test(path)) continue;
    if (++files > fileLimit || bytes >= byteLimit) { truncated = true; break; }
    let text: string;
    try {
      // Uses workspacePath, regular-file and hard-link checks, and UTF-8 validation.
      ({ text } = await readOrSaveFile(wt.path, path, undefined, Math.min(256 * 1024, byteLimit - bytes)));
    } catch {
      signal?.throwIfAborted();
      truncated = true;
      continue;
    }
    signal?.throwIfAborted();
    bytes += Buffer.byteLength(text);
    for (const hit of definitions(path, text, needle)) {
      matches.push(hit);
      if (matches.length > resultLimit) { truncated = true; return finish(); }
    }
  }
  return finish();
}
