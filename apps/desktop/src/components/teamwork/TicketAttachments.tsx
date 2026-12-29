import { useRef, useState } from "react";
import { Paperclip, X } from "lucide-react";
import type { TeamTicketRecord, TicketAttachmentMeta, TicketAttachmentPayload } from "@flow/shared";
import { copyText, flow, report } from "../../workbench/actions";
import { useFlowStore } from "../../store/useFlowStore";
import { checkLimits, imageSource, readAttachments } from "../../workbench/attachments";
import { MediaViewer } from "../../workbench/MediaViewer";
import type { Attachment } from "../../workbench/desk";
import { Modal } from "../../workbench/ui";

export function useTicketFiles() {
  const upload = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<Attachment[]>([]);
  const [viewing, setViewing] = useState<number>();
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const paired = useFlowStore(s => s.snapshot.teamHub.paired);
  const add = async (list: File[]) => {
    if (reading || !list.length) return;
    setReading(true);
    setError("");
    try {
      const next = [...files, ...await readAttachments(list, true)];
      checkLimits(next);
      setFiles(next);
    } catch (err) { setError((err as Error).message); }
    finally { setReading(false); }
  };
  const paste = (e: React.ClipboardEvent) => {
    if (!e.clipboardData.files.length) return;
    e.preventDefault();
    void add(Array.from(e.clipboardData.files));
  };
  const drop = (e: React.DragEvent) => {
    e.preventDefault();
    void add(Array.from(e.dataTransfer.files));
  };
  const picker = <div className="ticket-stack">
    <input hidden multiple type="file" ref={upload} aria-label="选择单子附件"
      accept="image/png,image/jpeg,image/webp,text/*,.log,.txt,.json,.csv,.md,.xml,.jsonl,.yaml,.yml"
      onChange={e => { void add(Array.from(e.target.files ?? [])); e.target.value = ""; }}/>
    <button type="button" className="ticket-drop" disabled={reading} onClick={() => upload.current?.click()}
      onPaste={e => {
        const text = e.clipboardData.getData("text/plain");
        if (text && !e.clipboardData.files.length) {
          e.preventDefault();
          void add([new File([text], "粘贴文本.txt", { type: "text/plain" })]);
        }
      }}>
      <Paperclip size={16}/>{reading ? "读取中…" : "点击上传、拖放或粘贴截图与日志"}
      <small>PNG / JPEG / WebP 合计 6 MB · 文本合计 256 KB</small>
    </button>
    {!paired && <small className="modal-sub">Git 模式只在本机保存附件正文。跨机器交接请先配对 Hub。</small>}
    {!!files.length && <div className="ticket-row">
      {files.map((file, i) => <div key={i} className="ticket-file">
        <button type="button" title={"预览 " + file.name} onClick={() => setViewing(i)}>
          {file.image ? <img src={imageSource(file.image)} alt=""/> : <Paperclip size={12}/>}
          <span className="truncate">{file.name}</span>
        </button>
        <button type="button" title={"移除 " + file.name} disabled={reading}
          onClick={() => setFiles(files.filter((_, n) => n !== i))}><X size={12}/></button>
      </div>)}
      {viewing !== undefined && <MediaViewer initial={viewing} close={() => setViewing(undefined)}
        items={files.map(file => file.image ? { name: file.name, kind: "image", src: imageSource(file.image) }
          : { name: file.name, kind: "text", text: file.text })}/>}
    </div>}
    {error && <span role="alert" className="error-text">{error}</span>}
  </div>;
  return {
    picker, paste, drop, reading,
    attachments: files.map(f => f.image ?? { name: f.name, mime: "text/plain", text: f.text }),
  };
}

async function read(ticket: TeamTicketRecord, file: TicketAttachmentMeta) {
  const { attachment } = await flow().dispatchCommand({
    type: "ticket.attachment.read", projectId: ticket.projectId, ticketId: ticket.id, attachmentId: file.id,
  });
  return attachment;
}

export async function textLogs(ticket: TeamTicketRecord) {
  const files = ticket.attachments?.filter(f => f.kind === "text") ?? [];
  const results = await Promise.allSettled(files.map(f => read(ticket, f)));
  return results.map((result, i) => result.status === "fulfilled"
    ? `\n\n附件 · ${files[i].name}（复现资料）\n${result.value.text}`
    : `\n\n附件 · ${files[i].name} 读取失败，请在看板查看`).join("");
}

export function TicketFiles({ ticket }: { ticket: TeamTicketRecord }) {
  const [preview, setPreview] = useState<TicketAttachmentPayload>();
  const [loading, setLoading] = useState("");
  const view = async (file: TicketAttachmentMeta) => {
    setLoading(file.id);
    try { setPreview(await read(ticket, file)); }
    finally { setLoading(""); }
  };
  return <div className="ticket-row">
    {ticket.attachments?.map(file => <button key={file.id} className="ticket-file"
      title={file.name} disabled={!!loading} onClick={() => report(view(file))}>
      <Paperclip size={12}/><span className="truncate">{loading === file.id ? "读取中…" : file.name}</span>
      <small>{(file.sizeBytes / 1024).toFixed(1)} KB</small>
    </button>)}
    {preview && (preview.kind === "image"
      ? <MediaViewer items={[{ name: preview.name, kind: "image", src: `data:${preview.mime};base64,${preview.base64}` }]}
        close={() => setPreview(undefined)}/>
      : <Modal title={preview.name} width={880} close={() => setPreview(undefined)}>
      <div className="form-body ticket-preview">
        <pre>{preview.text}</pre>
        <footer><button className="secondary" onClick={() => copyText(preview.text ?? "")}>复制文本</button></footer>
      </div>
    </Modal>)}
  </div>;
}
