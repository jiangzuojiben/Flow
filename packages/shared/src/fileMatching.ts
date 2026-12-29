export function fileQuery(input: string, hashLocation = true) {
  const text = input.trim();
  // A copied range opens at its start. Flow review notes use an en dash.
  const match = /:(\d{1,8})(?::(\d{1,8}))?(?:[-–]\d{1,8})?:?$/.exec(text)
    ?? (hashLocation ? /#L?(\d{1,8})(?:C(\d{1,8}))?(?:-L?\d{1,8}(?:C\d{1,8})?)?:?$/i.exec(text) : null)
    ?? /\((\d{1,8}),\s*(\d{1,8})\):?$/.exec(text);
  if (!match?.index) return { name: text };
  return { name: text.slice(0, match.index).trimEnd(), line: Math.max(1, Number(match[1])),
    column: match[2] ? Math.max(1, Number(match[2])) : undefined };
}

// Paths pasted from a shell are literal filesystem names, not URL fragments.
// Resolve against the current checkout before matching any file or tab.
export function workspaceFileQuery(input: string, root: string, paths: readonly string[]) {
  let value = input.trim().replaceAll("\\", "/");
  if (/^[a-z]:[^/]/i.test(value)) return;
  const windows = /^[a-z]:/i.test(root);
  const absolute = /^(?:[a-z]:)?\//i.test(value);
  if (absolute) {
    const prefix = root.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
    if (!root || value.startsWith("//") ||
      !(windows ? value.toLowerCase().startsWith(prefix.toLowerCase()) : value.startsWith(prefix))) return;
    value = value.slice(prefix.length);
  }
  value = value.replace(/^(?:\.\/)+/, "");
  const parsed = fileQuery(value);
  // A literal "notes#2" or "draft(1,2)" may itself be a listed file.
  const lower = value.toLowerCase();
  const literal = parsed.line && !value.includes(":") && paths.some(p => p === value || windows && p.toLowerCase() === lower);
  const { name: path, line, column } = literal ? { name: value } : parsed;
  if (!path || /[<>:"|?*\x00-\x1f]/.test(path) || /^(?:~\/|\/)/.test(path)) return;
  if (path.split("/").some(p => p === ".." || /^\.git[. ]*$/i.test(p))) return;
  return { path, line, column, absolute, windows };
}

export function matchingTargets(paths: readonly string[], target: NonNullable<ReturnType<typeof workspaceFileQuery>>,
  limit: number, recent?: string[]) {
  if (!target.absolute) return matchingFiles(paths, target.path, limit, recent);
  const lower = target.path.toLowerCase();
  const match = paths.find(p => target.windows ? p.toLowerCase() === lower : p === target.path);
  return match ? [match] : [];
}

// Prefer literal file names and path fragments. Short abbreviations can also
// skip characters, with a lower cost for consecutive runs and word starts.
function cost(path: string, query: string) {
  const lower = path.toLowerCase();
  const filename = lower.slice(lower.lastIndexOf("/") + 1);
  if (lower === query) return -1;
  if (filename === query) return 0;
  if (filename.startsWith(query)) return 1;
  if (filename.includes(query)) return 2;
  if (lower.includes(query)) return 3;
  if (query.length < 2 || query.length > lower.length) return Infinity;
  let previous = -1;
  let score = 4;
  for (const letter of query) {
    const position = lower.indexOf(letter, previous + 1);
    if (position < 0) return Infinity;
    const skipped = position - previous - 1;
    if (skipped > 0) {
      const boundary = /[_.\-/ ]/.test(lower[position - 1]) || path[position] !== lower[position];
      score += (boundary ? 0.5 : 3) + Math.min(skipped, 15) / 10;
    }
    previous = position + letter.length - 1;
  }
  return score;
}

export function matchingFiles(paths: readonly string[], query: string, limit = 50, recent: string[] = []) {
  const q = query.trim().toLowerCase().replaceAll("\\", "/");
  const priority = new Map([...new Set(recent)].map((path, index) => [path, index]));
  if (!q) {
    if (!priority.size) return paths.slice(0, limit);
    const listed = new Set(paths);
    const first = [...priority.keys()].filter(path => listed.has(path));
    return first.concat(paths.slice(0, limit).filter(path => !priority.has(path))).slice(0, limit);
  }
  const results: { path: string; score: number }[] = [];
  for (const path of paths) {
    const score = path === query ? -2 : cost(path, q);
    if (Number.isFinite(score)) results.push({ path, score });
  }
  return results.sort((a, b) => a.score - b.score ||
    (priority.get(a.path) ?? priority.size) - (priority.get(b.path) ?? priority.size) || a.path.length - b.path.length)
    .slice(0, limit).map(result => result.path);
}

export function fileCandidates(paths: readonly string[], input: string, root: string, recent: string[], markdown = false,
  mention = false, limit = 100) {
  const target = workspaceFileQuery(input, root, paths);
  if (!target && input.trim()) return [];
  const pool = markdown ? paths.filter(p => /\.(md|markdown)$/i.test(p)) : paths;
  if (!mention || target?.absolute) {
    return target ? matchingTargets(pool, target, limit, recent) : matchingFiles(pool, "", limit, recent);
  }

  const name = target?.path ?? "";
  const parent = name.slice(0, name.lastIndexOf("/") + 1).toLowerCase();
  const folders = new Set<string>();
  const files: string[] = [];
  const spaced = /\s/.test(input);
  const literal = (name + (/ $/.test(input) ? " " : "")).toLowerCase();
  for (const path of pool) {
    if (parent && !path.toLowerCase().startsWith(parent)) continue;
    if (!spaced || path.toLowerCase().includes(literal)) files.push(path);
    const end = path.indexOf("/", parent.length);
    if (!target?.line && end >= 0) {
      const folder = path.slice(0, end + 1);
      if (!spaced || folder.toLowerCase().includes(literal)) folders.add(folder);
    }
  }
  const hits = matchingFiles(files, name, limit, recent);
  const dirs = matchingFiles([...folders], name, Math.min(3, Math.max(0, limit - Number(hits.length > 0))));
  // Navigation rows must remain reachable even in a directory with thousands of files.
  const visible = hits.slice(0, limit - dirs.length);
  const first = visible.findIndex(path => !recent.includes(path) && path.toLowerCase() !== name.toLowerCase()
    && path.split("/").at(-1)?.toLowerCase() !== name.toLowerCase());
  visible.splice(first < 0 ? visible.length : first, 0, ...dirs);
  return visible;
}
