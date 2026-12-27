import { useRef } from "react";
import { Paperclip, X } from "lucide-react";
import { imageSource } from "./attachments";
import { useDesk, type Attachment } from "./desk";
import { useDraftStatus } from "./promptDrafts";

export function DraftAttachment({ file, replace, remove }: {
  file: Attachment; replace: (files: FileList) => void; remove: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const enabled = useDesk(s => s.prefs.rememberDrafts && s.prefs.rememberDraftAttachments);
  const failed = useDraftStatus(s => s.indexError || s.failed.has(file));
  const issue = file.unavailable === "loading" ? "恢复中" : file.unavailable ? "缺失" :
    enabled && failed ? "未保存" : "";
  return <div className="attachment">
    <button title={"移除附件 " + file.name} aria-label={"移除附件 " + file.name + (issue && " · " + issue)} onClick={remove}>
      {file.image ? <img src={imageSource(file.image)} alt={file.name}/> : <Paperclip size={12}/>}
      <span className="truncate">{file.name}</span>{issue && <strong>{issue}</strong>}<X size={12}/>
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
