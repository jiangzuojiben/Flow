import { mediaKind, mediaType, type MediaKind, type WorktreeRecord } from "@flow/shared";
import { fileLink } from "./fileLink";

export type { MediaKind };

export type MediaItem = {
  kind: MediaKind;
  src: string;
  name: string;
  ext?: string;
  workspace?: boolean;
  workspacePath?: string;
  worktreeId?: string;
  sessionId?: string;
  inlineHtml?: string;
  remoteHost?: string;
};
export type PreviewItem = MediaItem | { kind: "text"; name: string; text: string };

export const FLOW_ASSET_PREFIX = "__flow_asset__/";

function fileExtension(path: string): string | undefined {
  return /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase();
}

function normalizeRelativePath(raw: string): string | undefined {
  if (!raw || raw.length > 4096 || /[\u0000-\u001f\u007f]/.test(raw)) return;
  const cleaned = raw.replaceAll("\\", "/");
  if (cleaned.startsWith("/") || cleaned.includes(":")) return;
  const parts: string[] = [];
  for (const segment of cleaned.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) return;
      parts.pop();
    } else {
      if (/^\.git[. ]*$/i.test(segment) || /[. ]$/.test(segment)) return;
      parts.push(segment);
    }
  }
  return parts.length ? parts.join("/") : undefined;
}

export function workspaceMedia(server: string, worktreeId: string, path: string): MediaItem | undefined {
  const normalized = normalizeRelativePath(path);
  if (!normalized || !worktreeId) return;
  const kind = mediaKind(normalized);
  if (!kind) return;
  return {
    kind,
    name: normalized.split("/").at(-1)!,
    ext: fileExtension(normalized),
    workspace: true,
    workspacePath: normalized,
    worktreeId,
    src: server + "/api/media?" + new URLSearchParams({ worktreeId, path: normalized }),
  };
}

export function sessionScratchMedia(
  server: string,
  sessionId: string,
  path: string,
  title?: string,
): MediaItem | undefined {
  const normalized = normalizeRelativePath(path);
  if (!normalized || !sessionId) return;
  const kind = mediaKind(normalized);
  if (!kind) return;
  return {
    kind,
    name: title?.trim() || normalized.split("/").at(-1)!,
    ext: fileExtension(normalized),
    workspace: true,
    workspacePath: normalized,
    sessionId,
    src: server + "/api/media?" + new URLSearchParams({ sessionId, path: normalized }),
  };
}

export function inlineHtmlMedia(html: string, name = "HTML 视觉预览"): MediaItem {
  return {
    kind: "html",
    src: "",
    name,
    ext: "html",
    inlineHtml: html,
  };
}

function serverOriginFromSrc(src: string): string | undefined {
  try {
    return new URL(src).origin;
  } catch {
    return undefined;
  }
}

// Rewrites relative 3D companion URLs (textures, .bin, .mtl) into /api/media
// requests scoped to the same worktree/session while blocking external hosts.
export function resolveCompanionMediaUrl(item: MediaItem, rawUrl: string): string {
  if (!rawUrl || /[\u0000-\u001f\u007f]/.test(rawUrl)) return "";
  const trimmed = rawUrl.trim();
  if (/^(?:data|blob):/i.test(trimmed)) return trimmed;

  const origin = serverOriginFromSrc(item.src);
  if (origin && trimmed.startsWith(origin + "/api/media?")) return trimmed;

  const hadPrefix = trimmed.startsWith(FLOW_ASSET_PREFIX);
  let target = hadPrefix ? trimmed.slice(FLOW_ASSET_PREFIX.length) : trimmed;

  if (/^(?:https?:|wss?:|ftp:|javascript:|\/\/)/i.test(target)) return "";

  if (!item.workspace || !item.workspacePath || !origin || (!item.worktreeId && !item.sessionId)) {
    return "";
  }

  target = target.split(/[?#]/, 1)[0] ?? "";
  try { target = decodeURIComponent(target); } catch { /* keep raw if malformed percent */ }
  target = target.replaceAll("\\", "/");

  // Hardcoded artist export paths (e.g. C:/Projects/textures/albedo.png or /Users/.../albedo.png)
  // fall back to looking up the same filename inside the model's directory.
  if (/^file:\/\//i.test(target) || /^[a-z]:\//i.test(target) || target.startsWith("/")) {
    const basename = target.split("/").filter(Boolean).at(-1);
    if (!basename) return "";
    target = basename;
  }

  const baseDir = item.workspacePath.split("/").slice(0, -1);
  const parts = [...baseDir];
  for (const segment of target.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) return "";
      parts.pop();
    } else {
      if (/^\.git[. ]*$/i.test(segment) || /[. ]$/.test(segment) || segment.includes(":")) return "";
      parts.push(segment);
    }
  }
  if (!parts.length) return "";
  const resolved = parts.join("/");
  if (!mediaType(resolved)) return "";

  const params = item.worktreeId
    ? new URLSearchParams({ worktreeId: item.worktreeId, path: resolved })
    : new URLSearchParams({ sessionId: item.sessionId!, path: resolved });
  return origin + "/api/media?" + params;
}

// Keep raw Markdown URLs out of DOM media attributes. A checkout reference
// always goes through the workspace reader, never through file://.
export function resolveMedia(
  href: string, server: string, wt?: Pick<WorktreeRecord, "id" | "path">, document?: string, embedded = false,
): MediaItem | undefined {
  if (!href || /[\u0000-\u001f\u007f]/.test(href)) return;
  if (/^data:/i.test(href)) {
    const match = /^data:image\/(png|jpeg|webp|gif|avif);base64,[a-z0-9+/]+={0,2}$/i.exec(href);
    if (href.length <= 8 * 1024 * 1024 + 64 && match) {
      return { name: "内嵌图片", kind: "image", ext: match[1].toLowerCase(), src: href };
    }
    return;
  }
  if (href.length > 4096) return;
  if (/^https?:\/\//i.test(href)) {
    try {
      const url = new URL(href);
      if (url.username || url.password || url.origin === new URL(server).origin) return;
      const path = decodeURIComponent(url.pathname);
      const kind = mediaKind(path);
      // External .html/.htm URLs remain normal web links unless explicitly embedded.
      if (!embedded && (!kind || kind === "html")) return;
      const resolvedKind: MediaKind = kind && kind !== "html" ? kind : "image";
      return {
        name: path.split("/").at(-1) || url.host,
        ext: fileExtension(path),
        src: url.href,
        remoteHost: url.host,
        kind: resolvedKind,
      };
    } catch { return; }
  }
  const file = wt && fileLink(href, wt.path, document);
  if (wt && file) return workspaceMedia(server, wt.id, file.path);
}
