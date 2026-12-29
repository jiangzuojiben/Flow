import { mediaType, type WorktreeRecord } from "@flow/shared";
import { fileLink } from "./fileLink";

export type MediaItem = {
  kind: "image" | "video" | "audio";
  src: string;
  name: string;
  workspace?: boolean;
  remoteHost?: string;
};
export type PreviewItem = MediaItem | { kind: "text"; name: string; text: string };

export function workspaceMedia(server: string, worktreeId: string, path: string): MediaItem | undefined {
  const mime = mediaType(path);
  if (!mime) return;
  return {
    kind: mime.startsWith("image/") ? "image" : mime.startsWith("video/") ? "video" : "audio",
    name: path.split("/").at(-1)!, workspace: true,
    src: server + "/api/media?" + new URLSearchParams({ worktreeId, path }),
  };
}

// Keep raw Markdown URLs out of DOM media attributes. A checkout reference
// always goes through the workspace reader, never through file://.
export function resolveMedia(
  href: string, server: string, wt?: Pick<WorktreeRecord, "id" | "path">, document?: string, embedded = false,
): MediaItem | undefined {
  if (!href || /[\u0000-\u001f\u007f]/.test(href)) return;
  if (/^data:/i.test(href)) {
    if (href.length <= 8 * 1024 * 1024 + 64 &&
        /^data:image\/(png|jpeg|webp|gif|avif);base64,[a-z0-9+/]+={0,2}$/i.test(href)) {
      return { name: "内嵌图片", kind: "image", src: href };
    }
    return;
  }
  if (href.length > 4096) return;
  if (/^https?:\/\//i.test(href)) {
    try {
      const url = new URL(href);
      if (url.username || url.password || url.origin === new URL(server).origin) return;
      const path = decodeURIComponent(url.pathname);
      const mime = mediaType(path);
      if (!embedded && !mime) return;
      return {
        name: path.split("/").at(-1) || url.host, src: url.href, remoteHost: url.host,
        kind: mime?.startsWith("video/") ? "video" : mime?.startsWith("audio/") ? "audio" : "image",
      };
    } catch { return; }
  }
  const file = wt && fileLink(href, wt.path, document);
  if (wt && file) return workspaceMedia(server, wt.id, file.path);
}
