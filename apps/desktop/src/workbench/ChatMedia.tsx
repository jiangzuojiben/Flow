import { lazy, Suspense, useRef, useState, type ReactNode } from "react";
import {
  AudioLines, Box, ChevronDown, ChevronUp, FileText, Globe, ImageIcon, ImageOff,
  Layers, LoaderCircle, Maximize2, Play, Video,
} from "lucide-react";
import { MediaViewer, PdfViewer } from "./MediaViewer";
import { workspaceMedia, type MediaItem } from "./media";
import { useFlowStore } from "../store/useFlowStore";

const Model3DViewer = lazy(() => import("./viewers/Model3DViewer"));
const TextureViewer = lazy(() => import("./viewers/TextureViewer"));
const HtmlVisualViewer = lazy(() => import("./viewers/HtmlVisualViewer"));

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

function isRichCardKind(kind: MediaItem["kind"]): kind is "model3d" | "texture" | "html" | "pdf" {
  return kind === "model3d" || kind === "texture" || kind === "html" || kind === "pdf";
}

function cardMeta(item: MediaItem) {
  const badge = (item.ext || (item.kind === "html" ? "html" : item.kind === "pdf" ? "pdf" : item.kind)).toUpperCase();
  switch (item.kind) {
    case "model3d": return { Icon: Box, badge, kindLabel: "3D 模型" };
    case "texture": return { Icon: Layers, badge, kindLabel: "游戏贴图" };
    case "html": return { Icon: Globe, badge, kindLabel: "HTML 视觉" };
    case "pdf": return { Icon: FileText, badge, kindLabel: "PDF 文档" };
    default: return { Icon: ImageIcon, badge, kindLabel: "媒体" };
  }
}

function collectTileGroup(el: Element | null, item: MediaItem, failed: boolean) {
  const group = el?.closest("article.message") ?? el?.closest(".message-body");
  const items = group && !item.remoteHost && !failed
    ? Array.from(group.querySelectorAll(".chat-media, .chat-media-card")).flatMap(node => tiles.get(node) ?? [])
    : [item];
  const initial = items.indexOf(item);
  return initial < 0 ? { items: [item], initial: 0 } : { items, initial };
}

function InlineFallback({ label }: { label: string }) {
  return (
    <div className="chat-media-inline-loading">
      <LoaderCircle size={16} className="animate-spin"/>
      <span>{label}</span>
    </div>
  );
}

export function ChatMedia({
  item,
  caption,
  defaultExpanded,
}: {
  item: MediaItem;
  caption?: ReactNode;
  defaultExpanded?: boolean;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<{ items: MediaItem[]; initial: number }>();
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(() =>
    defaultExpanded ?? (item.kind === "html" && Boolean(item.inlineHtml)),
  );
  const { kind, name, src, remoteHost, workspace } = item;

  if (isRichCardKind(kind)) {
    const { Icon, badge, kindLabel } = cardMeta(item);
    const openModal = () => setOpen(collectTileGroup(cardRef.current, item, failed));
    const subtitle = remoteHost
      ? `外部资源 · ${remoteHost}`
      : typeof caption === "string" && caption && caption !== name
        ? caption
        : item.workspacePath && item.workspacePath !== name
          ? item.workspacePath
          : kindLabel;

    return <>
      <div
        className="chat-media-card"
        data-kind={kind}
        data-expanded={expanded}
        ref={el => {
          cardRef.current = el;
          if (el && !remoteHost && !failed) {
            tiles.set(el, item);
            return () => { tiles.delete(el); };
          }
        }}
      >
        <div className="chat-media-card-head">
          <button
            type="button"
            className="chat-media-card-main"
            title={remoteHost ? `从 ${remoteHost} 加载 ${name}` : `放大预览 ${name}`}
            onClick={openModal}
          >
            <span className="chat-media-card-icon" data-kind={kind}><Icon size={16}/></span>
            <span className="chat-media-card-info">
              <span className="chat-media-card-title">
                <strong className="truncate">{name}</strong>
                <span className="chat-media-card-badge" data-kind={kind}>{badge}</span>
              </span>
              <small className="truncate">{subtitle}</small>
            </span>
          </button>
          <div className="chat-media-card-actions">
            <button
              type="button"
              className="chat-media-card-btn"
              aria-expanded={expanded}
              title={expanded ? "收起内联预览" : "展开内联预览"}
              onClick={() => setExpanded(v => !v)}
            >
              {expanded ? <ChevronUp size={14}/> : <ChevronDown size={14}/>}
              <span>{expanded ? "收起" : "预览"}</span>
            </button>
            <button
              type="button"
              className="chat-media-card-btn is-icon"
              title="放大查看"
              aria-label={`放大查看 ${name}`}
              onClick={openModal}
            >
              <Maximize2 size={13}/>
            </button>
          </div>
        </div>

        {/* Unmount inline viewer while modal is open to avoid duplicate WebGL contexts. */}
        {expanded && !open && (
          <div className="chat-media-card-body">
            {kind === "model3d" && (
              <Suspense fallback={<InlineFallback label="正在加载 3D 预览器…"/>}>
                <Model3DViewer item={item} mode="inline"/>
              </Suspense>
            )}
            {kind === "texture" && (
              <Suspense fallback={<InlineFallback label="正在解码贴图…"/>}>
                <TextureViewer item={item} mode="inline"/>
              </Suspense>
            )}
            {kind === "html" && (
              <Suspense fallback={<InlineFallback label="正在加载 HTML 沙箱…"/>}>
                <HtmlVisualViewer item={item} mode="inline" onExpand={openModal}/>
              </Suspense>
            )}
            {kind === "pdf" && <PdfViewer item={item} mode="inline"/>}
          </div>
        )}
      </div>
      {open && <MediaViewer {...open} close={() => { setOpen(undefined); setFailed(false); }}/>}
    </>;
  }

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
        setOpen(collectTileGroup(e.currentTarget, item, failed));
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
