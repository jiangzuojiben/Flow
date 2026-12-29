export type TreeEntry = { name: string; path: string; children?: FileTree };
export type FileTree = Map<string, TreeEntry>;

export function absolutePath(root: string, path: string) {
  const full = root.replace(/[\\/]+$/, "") + "/" + path;
  return /^(?:[a-z]:|\\\\|\/\/)/i.test(root) ? full.replaceAll("/", "\\") : full;
}

export function makeTree(paths: string[], directories: string[], filter: string) {
  const root: FileTree = new Map();
  const query = filter.toLowerCase().replaceAll("\\", "/");
  let matches = 0;
  for (const list of [paths, directories]) {
    for (const path of list) {
      if (query && !path.toLowerCase().includes(query)) continue;
      if (query && ++matches > 500) return root;
      let level = root;
      let full = "";
      for (const name of path.split("/")) {
        full = full ? full + "/" + name : name;
        let node = level.get(name);
        if (!node) {
          node = { name, path: full };
          level.set(name, node);
        }
        if (full !== path || list === directories) level = node.children ??= new Map();
      }
    }
  }
  return root;
}

// A new or renamed item may fall beyond the current page. Show just that branch
// in addition to the page, without mounting thousands of intervening rows.
export function visibleEntries(sorted: TreeEntry[], limit: number, reveal?: string, expanded?: Set<string>) {
  const visible = sorted.slice(0, limit);
  if ((reveal || expanded?.size) && visible.length < sorted.length) {
    for (let i = limit; i < sorted.length; i++) {
      const node = sorted[i];
      if (node.path === reveal || reveal?.startsWith(node.path + "/") || expanded?.has(node.path)) visible.push(node);
    }
  }
  return visible;
}
