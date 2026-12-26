export function fileQuery(input: string) {
  const match = input.trim().match(/^(.+?)[:#](\d{1,8})$/);
  return match ? { name: match[1], line: Math.max(1, Number(match[2])) } : { name: input, line: undefined };
}

// Prefer literal file names and path fragments. Short abbreviations can also
// skip characters, with a lower cost for consecutive runs and word starts.
function cost(path: string, query: string) {
  const lower = path.toLowerCase();
  const filename = lower.slice(lower.lastIndexOf("/") + 1);
  if (lower === query || filename === query) return 0;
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

export function matchingFiles(paths: string[], query: string, limit = 50) {
  const q = query.trim().toLowerCase().replaceAll("\\", "/");
  if (!q) return paths.slice(0, limit);
  const results: { path: string; score: number }[] = [];
  for (const path of paths) {
    const score = cost(path, q);
    if (Number.isFinite(score)) results.push({ path, score });
  }
  return results.sort((a, b) => a.score - b.score || a.path.length - b.path.length)
    .slice(0, limit).map(result => result.path);
}
