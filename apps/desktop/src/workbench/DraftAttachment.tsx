import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { mediaKind, mediaType } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { openFileAt } from "./actions";
import { formatBytes, imageSource, localPreviews } from "./attachments";
import { fileExtensionBadge, MediaKindIcon } from "./AttachmentChips";
import { useDesk, type Attachment } from "./desk";
import { useDraftStatus } from "./promptDrafts";
import { MediaViewer } from "./MediaViewer";
import { workspaceMedia, type PreviewItem } from "./media";

export function DraftAttachments({ files, worktreeId, replace, remove }: {
  files: Attachment[]; worktreeId: string;
  replace: (list: FileList, file: Attachment) => void; remove: (index: number) => void;
}) {
  const server = useFlowStore(s => s.serverUrl);
  const [open, setOpen] = useState<Attachment>();
  const [urls, setUrls] = useState(new Map<Attachment, string>());
  useEffect(() => {
    const next = new Map<Attachment, string>();
    for (const file of files) {
      const local = localPreviews.get(file);
      if (local) next.set(file, URL.createObjectURL(local));
    }
    setUrls(previous => previous.size || next.size ? next : previous);
    return () => next.forEach(url => URL.revokeObjectURL(url));
  }, [files]);
  const previews = files.map((file): PreviewItem | undefined => {
    if (file.unavailable) return;
    const name = file.name;
    if (file.image) return { kind: "image", name, src: imageSource(file.image) };
    if (!file.media && !file.stagedPath) return { kind: "text", name, text: file.text };
    if (file.text && file.delivery !== "staged_ref") {
      return workspaceMedia(server, worktreeId, file.text);
    }
    const src = urls.get(file);
    const mime = mediaType(name);
    if (src && mime) {
      if (mime.startsWith("image/")) return { name, src, kind: "image" };
      if (mime.startsWith("video/")) return { name, src, kind: "video" };
      if (mime.startsWith("audio/")) return { name, src, kind: "audio" };
    }
  });
  const current = open && previews[files.indexOf(open)];
  const items = previews.filter((p): p is PreviewItem => !!p);
  return <div className="attachment-list">
    {files.map((file, i) => (
      <DraftAttachment
        key={i}
        file={file}
        worktreeId={worktreeId}
        preview={previews[i]}
        show={() => setOpen(file)}
        replace={list => replace(list, file)}
        remove={() => remove(i)}
      />
    ))}
    {current && <MediaViewer items={items} initial={items.indexOf(current)} close={() => setOpen(undefined)}/>}
  </div>;
}

function deliveryMeta(file: Attachment): { label: string; kind: string; detail: string } {
  if (file.delivery === "compressed") {
    const saved = file.originalSizeBytes && file.sizeBytes
      ? `已自动压缩：${formatBytes(file.originalSizeBytes)} → ${formatBytes(file.sizeBytes)}`
      : "已自动压缩以适配当前智能体限额";
    return { label: "已压缩", kind: "compressed", detail: saved };
  }
  if (file.delivery === "staged_ref" || file.stagedPath) {
    return {
      label: "暂存",
      kind: "staged_ref",
      detail: file.stagedPath ? `已暂存到会话目录：${file.stagedPath}` : "会话临时附件引用",
    };
  }
  if (file.delivery === "workspace_ref" || (file.media && file.text)) {
    return {
      label: "路径",
      kind: "workspace_ref",
      detail: file.text ? `工作区路径引用：${file.text}` : "工作区路径引用",
    };
  }
  if (file.media && !file.text) {
    return { label: "仅预览", kind: "preview_only", detail: "工作区外资源未能暂存，仅本地预览" };
  }
  if (file.image) {
    return {
      label: "内联",
      kind: "inline",
      detail: file.sizeBytes ? `内联图片 · ${formatBytes(file.sizeBytes)}` : "内联图片",
    };
  }
  return {
    label: "文本",
    kind: "inline",
    detail: file.sizeBytes ? `内联文本 · ${formatBytes(file.sizeBytes)}` : "内联文本",
  };
}

function DraftAttachment({ file, worktreeId, preview, show, replace, remove }: {
  file: Attachment; worktreeId: string; preview?: PreviewItem; show: () => void; replace: (files: FileList) => void; remove: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const enabled = useDesk(s => s.prefs.rememberDrafts && s.prefs.rememberDraftAttachments);
  const failed = useDraftStatus(s => s.indexError || s.failed.has(file));
  const issue = file.unavailable === "loading" ? "恢复中" : file.unavailable ? "缺失" :
    enabled && failed ? "未保存" : "";
  const kind = file.mediaKind ?? mediaKind(file.name);
  const ext = fileExtensionBadge(file.name);
  const delivery = deliveryMeta(file);
  const canOpenWorkspaceFile = !preview && file.delivery === "workspace_ref" && Boolean(file.text);
  const interactive = Boolean(preview) || canOpenWorkspaceFile;
  const title = [file.name, delivery.detail, issue].filter(Boolean).join(" · ");

  return <div className="attachment attachment-card" data-delivery={delivery.kind}>
    <button
      type="button"
      className="attachment-preview"
      title={title}
      aria-label={"预览附件 " + file.name}
      disabled={!interactive}
      onMouseDown={e => e.preventDefault()}
      onClick={() => {
        if (preview) show();
        else if (canOpenWorkspaceFile) openFileAt(worktreeId, file.text);
      }}
    >
      <span className="attachment-card-visual">
        {preview?.kind === "image"
          ? <img crossOrigin={preview.workspace ? "anonymous" : undefined} src={preview.src} alt={file.name}/>
          : <MediaKindIcon kind={kind} size={15}/>}
      </span>
      <span className="attachment-card-info">
        <span className="attachment-card-name truncate">{file.name}</span>
        <span className="attachment-card-badges">
          {ext && <span className="attachment-format-badge">{ext}</span>}
          <span className="attachment-delivery" data-delivery={delivery.kind}>{delivery.label}</span>
          {issue && <strong>{issue}</strong>}
        </span>
      </span>
    </button>
    <button
      type="button"
      className="attachment-remove"
      title={"移除附件 " + file.name}
      aria-label={"移除附件 " + file.name + (issue && " · " + issue)}
      onClick={remove}
    >
      <X size={12}/>
    </button>
    {issue && file.unavailable !== "loading" && <>
      <button className="repair" aria-label={"补回附件 " + file.name} onClick={() => input.current?.click()}>补回</button>
      <input type="file" ref={input} hidden aria-label={"重新选择 " + file.name} onChange={e => {
        if (e.target.files?.length) replace(e.target.files);
        e.target.value = "";
      }}/>
    </>}
  </div>;
}
