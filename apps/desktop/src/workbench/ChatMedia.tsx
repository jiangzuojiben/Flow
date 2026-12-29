import { useState, type ReactNode } from "react";
import { AudioLines, ImageIcon, ImageOff, Play, Video } from "lucide-react";
import { MediaViewer } from "./MediaViewer";
import { workspaceMedia, type MediaItem } from "./media";
import { useFlowStore } from "../store/useFlowStore";

// Plain user prompts stay plain, including pasted Markdown and code. Only
// expand the explicit workspace references written by the attachment picker.
export function UserMedia({ text, worktreeId }: { text: string; worktreeId: string }) {
  const server = useFlowStore(s => s.serverUrl);
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(/^工作区资源 @("(?:[^"\\\n]|\\.)*")$/gm)) {
    let path: unknown;
    try { path = JSON.parse(match[1]); } catch { continue; }
    if (typeof path !== "string") continue;
    const item = workspaceMedia(server, worktreeId, path);
    if (!item) continue;
    parts.push(text.slice(cursor, match.index), <ChatMedia key={match.index} item={item} caption={path}/>);
    cursor = match.index + match[0].length;
  }
  parts.push(text.slice(cursor));
  return <>{parts}</>;
}

// The DOM order also covers images in tables, lists and linked thumbnails.
// Only mounted, local tiles participate. Paging must never contact a new host.
const tiles = new WeakMap<Element, MediaItem>();
export function ChatMedia({ item, caption }: { item: MediaItem; caption?: ReactNode }) {
  const [open, setOpen] = useState<{ items: MediaItem[]; initial: number }>();
  const [failed, setFailed] = useState(false);
  const { kind, name, src, remoteHost, workspace } = item;
  const crossOrigin = workspace ? "anonymous" : undefined;
  const Icon = kind === "video" ? Video : kind === "audio" ? AudioLines : ImageIcon;
  const title = remoteHost ? "从 " + remoteHost + " 加载 " + name : "预览 " + name;
  return <>
    <button type="button" className="chat-media" title={title} data-kind={kind} data-compact={!!remoteHost || failed || kind === "audio"}
      ref={el => {
        if (el && !remoteHost && !failed) {
          tiles.set(el, item);
          return () => { tiles.delete(el); };
        }
      }}
      onClick={e => {
        const group = e.currentTarget.closest("article.message") ?? e.currentTarget.closest(".message-body");
        const items = group && !remoteHost && !failed ? Array.from(group.querySelectorAll(".chat-media"))
          .flatMap(el => tiles.get(el) ?? []) : [item];
        const initial = items.indexOf(item);
        setOpen(initial < 0 ? { items: [item], initial: 0 } : { items, initial });
      }}>
      {remoteHost || failed || kind === "audio"
        ? <>{failed ? <ImageOff size={15}/> : <Icon size={15}/>}<span>{caption || name}</span>
          {remoteHost ? <small>点击加载 · {remoteHost}</small> : failed && <small>预览不可用 · 重试</small>}</>
        : <>
          {kind === "image"
            ? <img loading={workspace ? "lazy" : "eager"} decoding="async" crossOrigin={crossOrigin} src={src} alt={name} onError={() => setFailed(true)}/>
            : <><video muted playsInline preload="metadata" crossOrigin={crossOrigin} src={src} onError={() => setFailed(true)}/>
              <i aria-hidden><Play size={17} fill="currentColor"/></i></>}
          {caption && <span>{caption}</span>}
        </>}
    </button>
    {open && <MediaViewer {...open} close={() => { setOpen(undefined); setFailed(false); }}/>}
  </>;
}
