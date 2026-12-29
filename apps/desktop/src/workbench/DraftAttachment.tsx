import { useEffect, useRef, useState } from "react";
import { AudioLines, Paperclip, Video, X } from "lucide-react";
import { mediaType } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { imageSource, localPreviews } from "./attachments";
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
    if (!file.media) return { kind: "text", name, text: file.text };
    if (file.text) return workspaceMedia(server, worktreeId, file.text);
    const src = urls.get(file);
    const mime = mediaType(name);
    if (src && mime) return { name, src, kind: mime.startsWith("video/") ? "video" : mime.startsWith("audio/") ? "audio" : "image" };
  });
  const current = open && previews[files.indexOf(open)];
  const items = previews.filter((p): p is PreviewItem => !!p);
  return <div className="attachment-list">
    {files.map((file, i) => <DraftAttachment key={i} file={file} preview={previews[i]} show={() => setOpen(file)}
      replace={list => replace(list, file)} remove={() => remove(i)}/>)}
    {current && <MediaViewer items={items} initial={items.indexOf(current)} close={() => setOpen(undefined)}/>}
  </div>;
}

function DraftAttachment({ file, preview, show, replace, remove }: {
  file: Attachment; preview?: PreviewItem; show: () => void; replace: (files: FileList) => void; remove: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const enabled = useDesk(s => s.prefs.rememberDrafts && s.prefs.rememberDraftAttachments);
  const failed = useDraftStatus(s => s.indexError || s.failed.has(file));
  const issue = file.unavailable === "loading" ? "恢复中" : file.unavailable ? "缺失" :
    enabled && failed ? "未保存" : "";
  return <div className="attachment">
    <button type="button" className="attachment-preview" title={"预览附件 " + file.name}
      aria-label={"预览附件 " + file.name} disabled={!preview} onMouseDown={e => e.preventDefault()} onClick={show}>
      {preview?.kind === "image" ? <img crossOrigin={preview.workspace ? "anonymous" : undefined} src={preview.src} alt={file.name}/>
        : preview?.kind === "video" ? <Video size={15}/> : preview?.kind === "audio" ? <AudioLines size={15}/> : <Paperclip size={12}/>}
      <span className="truncate">{file.name}</span>
      {file.media && <small>{file.text ? "路径" : "仅预览"}</small>}{issue && <strong>{issue}</strong>}
    </button>
    <button type="button" className="attachment-remove" title={"移除附件 " + file.name}
      aria-label={"移除附件 " + file.name + (issue && " · " + issue)} onClick={remove}>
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
