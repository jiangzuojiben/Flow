import { once } from "node:events";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { workspaceSearchPattern } from "@flow/shared";
import type { WorkspaceFile, WorkspaceMatch, WorkspaceSearchOptions } from "@flow/shared";

// A wildcard can retry at the next input position. Only the most recent one
// needs a retry, avoiding exponential regex backtracking on repeated stars.
function wildcardMatch(input: string[], pattern: string[], star: string, equal: (a: string, b: string) => boolean) {
  let i = 0, j = 0, wildcard = -1, retry = 0;
  while (i < input.length) {
    if (pattern[j] === star) {
      wildcard = j++;
      retry = i;
    } else if (j < pattern.length && equal(input[i], pattern[j])) {
      i++;
      j++;
    } else if (wildcard >= 0) {
      j = wildcard + 1;
      i = ++retry;
    } else return false;
  }
  while (pattern[j] === star) j++;
  return j === pattern.length;
}

function matchName(name: string, mask: string) {
  if (mask === "*") return true;
  if (!/[*?]/.test(mask)) return name === mask;
  return wildcardMatch([...name], [...mask], "*", (a, b) => b === "?" || a === b);
}

function normalizePath(value: string) {
  return (process.platform === "win32" ? value.toLowerCase() : value).normalize();
}

function pathGlobs(value = "") {
  if (typeof value !== "string" || value.length > 2048) throw new Error("搜索路径无效或过长。");
  const patterns = normalizePath(value).replaceAll("\\", "/").split(/[,，]/).map(s => s.trim()).filter(Boolean);
  if (patterns.length > 32) throw new Error("每组搜索路径最多可填写 32 项。");
  return patterns.map(pattern => {
    if (/^\/|:|\0/.test(pattern) || pattern.split("/").includes("..")) {
      throw new Error("请填写工作区内的相对路径。");
    }
    if (/[{}]/.test(pattern)) throw new Error("路径支持 *、** 和 ?，多个路径请用逗号分隔。");
    const parts = pattern.split("/").filter(part => part && part !== ".");
    if (!parts.length) return ["**"];
    // A bare name matches at any depth. ./ anchors a name to the workspace.
    if (parts.length === 1 && !pattern.startsWith("./")) parts.unshift("**");
    if (pattern.endsWith("/")) parts.push("**", "*");
    else if (pattern.endsWith("/**")) parts.push("*");
    else if (!/[*?]/.test(pattern)) parts.push("**");
    return parts;
  });
}

type Start = { path: string; line: number; column: number };
type Batch = { files: (WorkspaceFile | null)[]; limit: number; positions: boolean; start?: Start };

function scan(pattern: RegExp, { files, limit, positions, start }: Batch, literal = false) {
  const matches: WorkspaceMatch[] = [];
  for (const file of files) {
    if (!file) continue;
    if (literal) {
      // A literal miss can skip splitting and scanning an entire large file.
      if (!pattern.test(file.text)) continue;
      pattern.lastIndex = 0;
    }
    const lines = file.text.split(/\r\n?|\n/);
    const resume = start?.path === file.path ? start : undefined;
    for (let i = resume ? resume.line - 1 : 0; i < lines.length; i++) {
      const line = lines[i];
      // matchAll also advances zero-width expressions by a Unicode code point.
      // Keep the whole line for anchors and lookbehind, including on the next page.
      pattern.lastIndex = resume?.line === i + 1 ? resume.column - 1 : 0;
      const hits = line.matchAll(pattern);
      pattern.lastIndex = 0;
      for (const hit of hits) {
        const at = hit.index;
        let start = Math.max(0, at - (positions ? 12 : 70));
        if (start && /[\uDC00-\uDFFF]/.test(line[start])) start--;
        const preview = line.slice(start, at + 120).replace(/[\uD800-\uDBFF]$/, "");
        matches.push(positions ? {
          path: file.path, fileVersion: file.version, line: i + 1, column: at + 1, matchLength: hit[0].length,
          preview, previewOffset: at - start,
        } : { path: file.path, line: i + 1, preview: preview.trim() });
        if (matches.length === limit) return matches;
        if (!positions) break;
      }
    }
  }
  return matches;
}

// A synchronous RegExp can outlive the I/O deadline. Run user expressions in
// a disposable worker, leaving guarded file reads and pending saves on the server.
if (parentPort && workerData?.type === "flow.search") {
  parentPort.on("message", (batch: Batch) => parentPort!.postMessage(scan(workerData.pattern, batch)));
}

export function createWorkspaceSearch(query: string, options: WorkspaceSearchOptions) {
  const pattern = workspaceSearchPattern(query, options);
  const directory = options.includeDirectory;
  if (directory !== undefined && (typeof directory !== "string" || !directory || directory.length > 2048 ||
      options.includePattern !== directory + "/**" || directory.split("/").some(p => !p || p === "." || p === ".."))) {
    throw new Error("搜索目录无效，请重新选择。");
  }
  const include = directory ? [] : pathGlobs(options.includePattern);
  const exclude = pathGlobs(options.excludePattern);
  let worker: Worker | undefined;
  return {
    accepts(path: string) {
      if (directory && !path.startsWith(directory + "/")) return false;
      if (!include.length && !exclude.length) return true;
      const parts = normalizePath(path).split("/");
      const matches = (glob: string[]) => wildcardMatch(parts, glob, "**", matchName);
      return (!include.length || include.some(matches)) && !exclude.some(matches);
    },
    async scan(files: Batch["files"], limit: number, cancel?: AbortSignal, start?: Start): Promise<WorkspaceMatch[]> {
      const batch = { files, limit, positions: !!options.includePositions, start };
      if (!options.useRegex) return scan(pattern, batch, true);
      worker ??= new Worker(new URL(import.meta.url), { workerData: { type: "flow.search", pattern } });
      const timeout = AbortSignal.timeout(1000);
      const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
      worker.postMessage(batch);
      try {
        const [matches] = await once(worker, "message", { signal });
        return matches;
      } catch (error) {
        if (timeout.aborted) throw new Error("正则表达式匹配超时，请简化表达式或缩小搜索范围。");
        throw error;
      }
    },
    close: () => worker?.terminate(),
  };
}
