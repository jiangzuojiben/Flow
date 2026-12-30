import { useMemo, useState } from "react";
import {
  AudioLines,
  Box,
  FileCode2,
  FileText,
  Globe,
  ImageIcon,
  Layers,
  Paperclip,
  Video,
  X,
} from "lucide-react";
import type { MediaKind } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { copyText, openFileAt } from "./actions";
import {
  parseUserMessageAttachments,
  type LocationMention,
  type ParsedUserAttachment,
} from "./attachments";
import { workspaceMedia, type PreviewItem } from "./media";
import { MediaViewer } from "./MediaViewer";

export function fileExtensionBadge(name: string): string {
  const match = /\.([a-z0-9]{1,6})$/i.exec(name.trim());
  return match ? match[1].toUpperCase() : "";
}

export function MediaKindIcon({ kind, size = 14 }: { kind?: MediaKind; size?: number }) {
  switch (kind) {
    case "image":
      return <ImageIcon size={size} aria-hidden/>;
    case "video":
      return <Video size={size} aria-hidden/>;
    case "audio":
      return <AudioLines size={size} aria-hidden/>;
    case "model3d":
      return <Box size={size} aria-hidden/>;
    case "texture":
      return <Layers size={size} aria-hidden/>;
    case "html":
      return <Globe size={size} aria-hidden/>;
    case "pdf":
      return <FileText size={size} aria-hidden/>;
    default:
      return <Paperclip size={size} aria-hidden/>;
  }
}

function fileBasename(path: string): string {
  return path.replaceAll("\\", "/").split("/").pop() || path;
}

export interface LocationChipProps {
  mention: LocationMention;
  worktreeId?: string;
  onRemove?: () => void;
}

export function LocationChip({ mention, worktreeId, onRemove }: LocationChipProps) {
  const baseName = fileBasename(mention.path);
  const fullLabel = mention.rangeLabel ? `${mention.path}${mention.rangeLabel}` : mention.path;
  const clickable = Boolean(worktreeId);

  return <span className="location-chip" data-has-range={Boolean(mention.rangeLabel)}>
    <button
      type="button"
      className="location-chip-main"
      title={clickable ? `打开 ${fullLabel}` : fullLabel}
      aria-label={clickable ? `跳转到 ${fullLabel}` : fullLabel}
      disabled={!clickable}
      onMouseDown={e => e.preventDefault()}
      onClick={() => {
        if (worktreeId) openFileAt(worktreeId, mention.path, mention.startLine, mention.column);
      }}
    >
      <FileCode2 size={12} aria-hidden/>
      <span className="location-chip-name truncate">{baseName}</span>
      {mention.rangeLabel && <span className="location-chip-range">{mention.rangeLabel}</span>}
    </button>
    {onRemove && (
      <button
        type="button"
        className="location-chip-remove"
        title={`移除引用 ${fullLabel}`}
        aria-label={`移除引用 ${fullLabel}`}
        onMouseDown={e => e.preventDefault()}
        onClick={onRemove}
      >
        <X size={11} aria-hidden/>
      </button>
    )}
  </span>;
}

export interface UserAttachmentStripProps {
  text: string;
  worktreeId?: string;
}

export function UserAttachmentStrip({ text, worktreeId }: UserAttachmentStripProps) {
  const server = useFlowStore(s => s.serverUrl);
  const parsed = useMemo(() => parseUserMessageAttachments(text), [text]);
  const [viewer, setViewer] = useState<{ items: PreviewItem[]; initial: number }>();

  const previewItems = useMemo(() => {
    const map = new Map<ParsedUserAttachment, PreviewItem>();
    for (const item of parsed.attachments) {
      if (item.kind === "workspace_ref" && worktreeId && item.path) {
        const media = workspaceMedia(server, worktreeId, item.path);
        if (media) map.set(item, media);
      } else if (item.kind === "text_attachment") {
        map.set(item, { kind: "text", name: item.name, text: item.text ?? "" });
      }
    }
    return map;
  }, [parsed.attachments, server, worktreeId]);

  if (!parsed.attachments.length && !parsed.locations.length) {
    return <>{text}</>;
  }

  const allPreviews = [...previewItems.values()];

  const openAttachment = (item: ParsedUserAttachment) => {
    const preview = previewItems.get(item);
    if (preview) {
      const initial = Math.max(0, allPreviews.indexOf(preview));
      setViewer({ items: allPreviews, initial });
      return;
    }
    if (item.kind === "workspace_ref" && worktreeId && item.path) {
      openFileAt(worktreeId, item.path);
      return;
    }
    if (item.kind === "staged_ref" && item.path) {
      copyText(item.path);
    }
  };

  return <div className="user-message-rich">
    {parsed.attachments.length > 0 && (
      <div className="user-attachment-cards" aria-label="附件与资源">
        {parsed.attachments.map((item, idx) => {
          const ext = fileExtensionBadge(item.name);
          const preview = previewItems.get(item);
          const deliveryLabel = item.kind === "workspace_ref"
            ? "路径"
            : item.kind === "staged_ref"
              ? "暂存"
              : "文本";
          const deliveryKind = item.kind === "workspace_ref"
            ? "workspace_ref"
            : item.kind === "staged_ref"
              ? "staged_ref"
              : "inline";
          const tooltip = item.kind === "staged_ref"
            ? `${item.name} · 临时路径（点击复制）：${item.path}`
            : item.kind === "workspace_ref"
              ? `工作区资源：${item.path}`
              : `查看附件内容：${item.name}`;

          return (
            <button
              key={`${item.kind}:${item.path ?? item.name}:${idx}`}
              type="button"
              className="user-attachment-card"
              title={tooltip}
              onClick={() => openAttachment(item)}
            >
              <span className="attachment-card-visual">
                {preview && preview.kind === "image"
                  ? <img crossOrigin={preview.workspace ? "anonymous" : undefined} src={preview.src} alt={item.name}/>
                  : item.kind === "text_attachment"
                    ? <FileText size={14} aria-hidden/>
                    : <MediaKindIcon kind={item.mediaKind} size={14}/>}
              </span>
              <span className="attachment-card-info">
                <span className="attachment-card-name truncate">{item.name}</span>
                <span className="attachment-card-badges">
                  {ext && <span className="attachment-format-badge">{ext}</span>}
                  <span className="attachment-delivery" data-delivery={deliveryKind}>{deliveryLabel}</span>
                </span>
              </span>
            </button>
          );
        })}
      </div>
    )}
    {parsed.locations.length > 0 && (
      <div className="location-chip-list" aria-label="代码位置引用">
        {parsed.locations.map((mention, idx) => (
          <LocationChip
            key={`${mention.path}:${mention.rangeLabel}:${idx}`}
            mention={mention}
            worktreeId={worktreeId}
          />
        ))}
      </div>
    )}
    {parsed.body && <div className="user-message-text">{parsed.body}</div>}
    {viewer && <MediaViewer {...viewer} close={() => setViewer(undefined)}/>}
  </div>;
}
