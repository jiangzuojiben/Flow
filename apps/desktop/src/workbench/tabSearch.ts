import type { AppStateSnapshot, WorktreeRecord } from "@flow/shared";
import { previewAddress } from "./browserPreview";
import type { Preview } from "./previews";
import { fileLink } from "./fileLink";
import { fileLocation, matchingFiles, matchingTargets, workspaceFileQuery } from "./fileSearch";
import { tabName, type Group, type Layout } from "./tabs";

type Checkout = Pick<WorktreeRecord, "id" | "path" | "branch">;
const paneId = (group: Group & { paneId?: string }) => group.paneId;

export function tabOrigin(wt: Checkout, groups: Group[], index: number) {
  const group = groups[index];
  return { wtId: wt.id, path: wt.path, branch: wt.branch, paneId: paneId(group), index, active: group.active, count: groups.length };
}

export type TabOrigin = ReturnType<typeof tabOrigin>;

export function originPane(origin: TabOrigin, wt?: Checkout, layout?: Layout) {
  if (!layout || !wt || wt.id !== origin.wtId || wt.path !== origin.path || wt.branch !== origin.branch) return -1;
  if (origin.paneId) return layout.groups.findIndex(group => paneId(group) === origin.paneId);
  // Older layouts only have positional panes. Cancel if that position may have been reused.
  return layout.groups.length === origin.count && layout.groups[origin.index]?.active === origin.active ? origin.index : -1;
}

export type TabSearchRow = { key: string; title: string; detail: string } & (
  | { kind: "tab"; id: string; line?: number; column?: number }
  | { kind: "file"; path: string; line?: number; column?: number }
  | { kind: "create"; path: string }
  | { kind: "url"; url: string }
);

type SearchInput = {
  groups: Group[]; index: number; snapshot: AppStateSnapshot; previews: Record<string, Preview>;
  root: string; paths: string[]; recent?: string[]; loading: boolean; error: string; truncated: boolean;
  serverUrl: string; rendererUrl: string; canPreview: boolean;
};

// An explicit HTTP(S) scheme always works for domains ending in a common file extension.
const fileExtensions = new Set([
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "json", "jsonc", "md", "mdx", "markdown", "css", "scss",
  "less", "htm", "html", "vue", "svelte", "py", "rs", "go", "mod", "sum", "java", "kt", "rb", "sh", "ps1", "cmd",
  "bat", "cpp", "cs", "php", "sql", "toml", "yaml", "yml", "xml", "txt", "lock", "log", "env", "ini", "conf", "csv",
  "svg", "png", "jpg", "jpeg", "gif", "pdf", "zip",
]);

function hostQuery(input: string) {
  if (/[\s\\]/.test(input)) return;
  const host = input.split(/[/?#]/, 1)[0].replace(/:\d+$/, "").toLowerCase();
  if (/^(?:localhost|\[::1\]|\d+(?:\.\d+){3})$/.test(host)) return "address";
  if (fileExtensions.has(host.slice(host.lastIndexOf(".") + 1))) return;
  if (/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(host)) return "domain";
}

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

function tabRank(q: string, name: string | undefined, title: string, path?: string, address?: string) {
  const label = title.toLowerCase();
  if (name && path?.toLowerCase() === name) return 0;
  if (label === q || name && path && basename(path).toLowerCase() === name) return 1;
  if (label.startsWith(q)) return 2;
  if (label.includes(q) || address?.toLowerCase().includes(q) || name && path?.toLowerCase().includes(name)) return 3;
  if (name && path && matchingFiles([path], name).length) return 4;
  return -1;
}

export function searchTabEntries(query: string, context: SearchInput): { rows: TabSearchRow[]; message?: string } {
  const input = query.trim();
  if (!input) return { rows: [] };
  if (input.length > 2048) return { rows: [], message: "搜索内容过长" };
  const { groups, index, snapshot, previews, root, paths, loading, error, truncated } = context;
  const explicit = /^https?:/i.test(input);
  const host = !explicit && hostQuery(input);
  let url: string | undefined;
  let message: string | undefined;
  if (explicit || host) {
    try {
      if (explicit && (!/^https?:\/\/[^/\\\s]/i.test(input) || /[\\\s]/.test(input))) throw new TypeError();
      url = previewAddress(input, context.serverUrl, context.rendererUrl);
    } catch (e) { message = e instanceof TypeError ? "请输入正确的网址" : (e as Error).message; }
  }
  // A dotted filename with :line can also parse as a domain and port. Keep both choices until the list settles.
  const file = !explicit && host !== "address" ? workspaceFileQuery(input, root, paths) : undefined;
  const q = input.toLowerCase();
  const name = file?.path.toLowerCase();
  const windows = /^[a-z]:[\\/]/i.test(root);
  const pathKey = (path: string) => windows ? path.toLowerCase() : path;
  const openPaths = new Set<string>();
  const matches: { row: TabSearchRow; rank: number; local: boolean }[] = [];
  let openUrl = false;
  groups.forEach((group, pane) => group.tabs.forEach((tab, position) => {
    const preview = tab.kind === "browser" ? previews[tab.id] : undefined;
    const title = preview?.title || tabName(tab, snapshot);
    const path = tab.kind === "file" || tab.kind === "diff" ? tab.path.replaceAll("\\", "/") : undefined;
    if (file?.line && tab.kind !== "file") return;
    const line = tab.kind === "file" ? file?.line : undefined;
    const column = tab.kind === "file" ? file?.column : undefined;
    if (file?.absolute && (!path || pathKey(path) !== pathKey(file.path))) return;
    const sameUrl = !!url && preview?.url === url;
    if (sameUrl) openUrl = true;
    if (tab.kind === "file" && path) openPaths.add(pathKey(path));
    const address = preview?.url?.split(/[?#]/)[0];
    const rank = sameUrl ? 0 : tabRank(q, name, title, path, explicit ? undefined : address);
    if (rank < 0) return;
    const location = "窗格 " + (pane + 1) + " · 标签 " + (position + 1);
    const detail = [location, path ? fileLocation(path, line, column) : address].filter(Boolean).join(" · ");
    matches.push({ rank, local: pane === index, row: { kind: "tab", key: "tab:" + tab.id, id: tab.id, title, detail, line, column } });
  }));
  matches.sort((a, b) => a.rank - b.rank || Number(b.local) - Number(a.local));
  const rows: TabSearchRow[] = [];
  for (const match of matches) if (!file?.line || match.rank <= 1) rows.push(match.row);
  const candidates = file ? matchingTargets(paths, file, 8 + openPaths.size, context.recent) : [];
  const files = candidates.filter(path => !openPaths.has(pathKey(path))).slice(0, 8);
  const exact = (path: string) => path.toLowerCase() === name || basename(path).toLowerCase() === name;
  const addFile = (path: string) => rows.push({
    kind: "file", key: "file:" + path, title: basename(path), path, detail: fileLocation(path, file?.line, file?.column),
    line: file?.line, column: file?.column,
  });
  files.filter(exact).forEach(addFile);
  // A fuzzy tab match must not steal a line jump to an exact file in the listing.
  if (file?.line && !loading) {
    for (const match of matches) if (match.rank > 1) rows.push(match.row);
  }
  if (url && !openUrl) {
    if (!context.canPreview) message = "请使用新版 Flow 桌面窗口预览网址";
    else if (file && (error || truncated)) message = "文件清单不完整，预览网址请加上 http:// 或 https://";
    else if (!file || !loading) rows.push({ kind: "url", key: "url:" + url, title: url, url, detail: "在当前窗格预览" });
  }
  files.filter(path => !exact(path)).forEach(addFile);
  if (file && !file.line && !host && !loading && !error && !truncated && !files.some(exact) && ![...openPaths].some(exact) &&
    file.path.length <= 260 && /[/.]/.test(file.path) && !file.path.endsWith("/") && fileLink(file.path, root)?.path === file.path) {
    rows.push({ kind: "create", key: "create:" + file.path, title: basename(file.path), path: file.path, detail: file.path });
  }
  if (!message && file) {
    message = loading ? "正在读取工作区文件…" : error ? "无法读取工作区文件" : truncated ? "仅显示部分工作区文件" : undefined;
  }
  if (!rows.length && !message) message = file ? "没有匹配的标签或文件" : "请输入工作区内的文件路径或 HTTP、HTTPS 网址";
  return { rows, message };
}
