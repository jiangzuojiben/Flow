import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft, ChevronRight, Copy, FileText, Image as ImageIcon, LoaderCircle, Maximize2, Minimize2, Paperclip, Trash2, Upload, X, ZoomIn,
} from "lucide-react";
import type {
  TeamTicketRecord, TicketAttachmentInput, TicketAttachmentMeta, TicketAttachmentPayload,
} from "@flow/shared";
import { copyText, flow, notice, report } from "../../workbench/actions";
import { useFlowStore } from "../../store/useFlowStore";
import { checkLimits, imageSource, readAttachments } from "../../workbench/attachments";
import { MediaViewer } from "../../workbench/MediaViewer";
import type { Attachment } from "../../workbench/desk";
import { Modal } from "../../workbench/ui";

const MAX_ATTACHMENTS = 20;
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_CACHE_ENTRIES = 64;

const ACCEPT_ATTR = "image/png,image/jpeg,image/webp,text/*,.log,.txt,.json,.csv,.md,.xml,.jsonl,.yaml,.yml";

const payloadCache = new Map<string, TicketAttachmentPayload>();

function cacheKey(projectId: string, ticketId: string, attachmentId: string) {
  return `${projectId}:${ticketId}:${attachmentId}`;
}

function setCachedPayload(projectId: string, ticketId: string, payload: TicketAttachmentPayload) {
  const key = cacheKey(projectId, ticketId, payload.id);
  payloadCache.delete(key);
  payloadCache.set(key, payload);
  while (payloadCache.size > MAX_CACHE_ENTRIES) {
    const oldest = payloadCache.keys().next().value;
    if (!oldest) break;
    payloadCache.delete(oldest);
  }
}

function evictCachedPayload(projectId: string, ticketId: string, attachmentId: string) {
  payloadCache.delete(cacheKey(projectId, ticketId, attachmentId));
}

export function evictTicketAttachmentPayloads(projectId: string, ticketId: string, attachmentIds: string[]) {
  for (const attachmentId of attachmentIds) {
    evictCachedPayload(projectId, ticketId, attachmentId);
  }
}

export async function readTicketAttachmentPayload(projectId: string, ticketId: string, attachmentId: string) {
  const cached = payloadCache.get(cacheKey(projectId, ticketId, attachmentId));
  if (cached) return cached;
  const { attachment } = await flow().dispatchCommand({
    type: "ticket.attachment.read",
    projectId,
    ticketId,
    attachmentId,
  });
  setCachedPayload(projectId, ticketId, attachment);
  return attachment;
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function imageExt(mime: string) {
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/webp") return "webp";
  return "png";
}

function normalizePastedFile(file: File, index: number): File {
  const rawName = file.name?.trim() ?? "";
  if (file.type.startsWith("image/") && (!rawName || /^image\.(png|jpe?g|webp)$/i.test(rawName) || rawName === "blob")) {
    const now = new Date();
    const stamp = [
      String(now.getHours()).padStart(2, "0"),
      String(now.getMinutes()).padStart(2, "0"),
      String(now.getSeconds()).padStart(2, "0"),
    ].join("");
    const suffix = index > 0 ? `-${index + 1}` : "";
    return new File([file], `截图-${stamp}${suffix}.${imageExt(file.type)}`, {
      type: file.type,
      lastModified: file.lastModified || Date.now(),
    });
  }
  return file;
}

export function extractClipboardFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const direct = Array.from(data.files ?? []);
  if (direct.length) {
    return direct.map((file, index) => normalizePastedFile(file, index));
  }
  const fromItems: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) fromItems.push(normalizePastedFile(file, fromItems.length));
  }
  return fromItems;
}

function toAttachmentInput(file: Attachment): TicketAttachmentInput {
  return file.image ?? { name: file.name, mime: "text/plain", text: file.text };
}

function estimateBase64Bytes(base64: string) {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

function checkCombinedTicketLimits(existing: TicketAttachmentMeta[], added: TicketAttachmentInput[]) {
  if (existing.length + added.length > MAX_ATTACHMENTS) {
    throw new Error(`单子最多保留 ${MAX_ATTACHMENTS} 个附件，请先删除旧附件再上传`);
  }
  let images = existing.filter(a => a.kind === "image").length;
  let imageBytes = existing.filter(a => a.kind === "image").reduce((sum, a) => sum + a.sizeBytes, 0);
  let textBytes = existing.filter(a => a.kind === "text").reduce((sum, a) => sum + a.sizeBytes, 0);
  for (const item of added) {
    if (typeof item.base64 === "string") {
      images += 1;
      imageBytes += estimateBase64Bytes(item.base64);
    } else if (typeof item.text === "string") {
      textBytes += new Blob([item.text]).size;
    }
  }
  if (images > MAX_IMAGES || imageBytes > MAX_IMAGE_BYTES) {
    throw new Error(`单子最多 ${MAX_IMAGES} 张图片，合计不能超过 6 MB`);
  }
  if (textBytes > MAX_TEXT_BYTES) {
    throw new Error("文本附件合计不能超过 256 KB");
  }
}

export interface UseTicketFilesOptions {
  /** Existing saved attachments (e.g. when editing a Demo ticket or inheriting into a formal ticket). */
  existing?: TicketAttachmentMeta[];
  /** Project ID required to load previews for `existing` attachments. */
  projectId?: string;
  /** Ticket or Demo ID required to load previews for `existing` attachments. */
  ticketId?: string;
  /** "edit" removes from Demo on save; "inherit" selects which Demo attachments are inherited by the formal ticket. */
  existingMode?: "edit" | "inherit";
  /** Hide the Hub sync hint when attachments are intentionally local-first (e.g. Demo draft). */
  localOnly?: boolean;
  /** Optional custom dropzone prompt text. */
  dropLabel?: string;
}

export function useTicketFiles(options: UseTicketFilesOptions = {}) {
  const {
    existing = [],
    projectId,
    ticketId,
    existingMode = "edit",
    localOnly = false,
    dropLabel,
  } = options;
  const upload = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<Attachment[]>([]);
  const [excludedIds, setExcludedIds] = useState<string[]>([]);
  const [viewing, setViewing] = useState<number>();
  const [previewExisting, setPreviewExisting] = useState<TicketAttachmentPayload>();
  const [loadingExistingId, setLoadingExistingId] = useState("");
  const [thumbs, setThumbs] = useState<Record<string, TicketAttachmentPayload>>({});
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const paired = useFlowStore(s => s.snapshot.teamHub.paired);

  const existingIdsSig = existing.map(a => a.id).join(",");
  const existingImageSig = existing.filter(a => a.kind === "image").map(a => a.id).join(",");

  useEffect(() => {
    setExcludedIds(prev => prev.filter(id => existing.some(a => a.id === id)));
  }, [projectId, ticketId, existingIdsSig]);

  useEffect(() => {
    if (!projectId || !ticketId || !existingImageSig) return;
    let cancelled = false;
    const cached: Record<string, TicketAttachmentPayload> = {};
    const missing: TicketAttachmentMeta[] = [];
    for (const file of existing) {
      if (file.kind !== "image") continue;
      const hit = payloadCache.get(cacheKey(projectId, ticketId, file.id));
      if (hit && hit.kind === "image" && hit.base64) {
        cached[file.id] = hit;
      } else {
        missing.push(file);
      }
    }
    if (Object.keys(cached).length) {
      setThumbs(prev => ({ ...prev, ...cached }));
    }
    if (!missing.length) return () => { cancelled = true; };
    void Promise.allSettled(missing.map(async file => {
      try {
        const payload = await readTicketAttachmentPayload(projectId, ticketId, file.id);
        if (cancelled) return;
        setThumbs(prev => ({ ...prev, [file.id]: payload }));
      } catch {
        if (!cancelled) flow().clearError();
      }
    }));
    return () => { cancelled = true; };
  }, [projectId, ticketId, existingImageSig]);

  const excludedSet = useMemo(() => new Set(excludedIds), [excludedIds]);
  const keptExisting = useMemo(
    () => existing.filter(a => !excludedSet.has(a.id)),
    [existing, excludedSet],
  );
  const excludedExisting = useMemo(
    () => existing.filter(a => excludedSet.has(a.id)),
    [existing, excludedSet],
  );

  const add = async (list: File[]) => {
    if (reading || !list.length) return;
    setReading(true);
    setError("");
    try {
      const next = [...files, ...await readAttachments(list, true)];
      if (keptExisting.length > 0) {
        checkCombinedTicketLimits(keptExisting, next.map(toAttachmentInput));
      } else {
        checkLimits(next);
      }
      setFiles(next);
    } catch (err) { setError((err as Error).message); }
    finally { setReading(false); }
  };

  const viewExisting = async (file: TicketAttachmentMeta) => {
    if (!projectId || !ticketId) return;
    const hit = thumbs[file.id] ?? payloadCache.get(cacheKey(projectId, ticketId, file.id));
    if (hit) {
      setPreviewExisting(hit);
      return;
    }
    setLoadingExistingId(file.id);
    setError("");
    try {
      const payload = await readTicketAttachmentPayload(projectId, ticketId, file.id);
      if (payload.kind === "image") {
        setThumbs(prev => ({ ...prev, [file.id]: payload }));
      }
      setPreviewExisting(payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      flow().clearError();
    } finally {
      setLoadingExistingId("");
    }
  };

  const excludeExisting = (file: TicketAttachmentMeta) => {
    setError("");
    setExcludedIds(prev => (prev.includes(file.id) ? prev : [...prev, file.id]));
  };

  const restoreExisting = (file: TicketAttachmentMeta) => {
    setError("");
    try {
      checkCombinedTicketLimits([...keptExisting, file], files.map(toAttachmentInput));
      setExcludedIds(prev => prev.filter(id => id !== file.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const restoreAllExisting = () => {
    setError("");
    try {
      checkCombinedTicketLimits(existing, files.map(toAttachmentInput));
      setExcludedIds([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const paste = (e: React.ClipboardEvent) => {
    const pasted = extractClipboardFiles(e.clipboardData);
    if (!pasted.length) return;
    e.preventDefault();
    void add(pasted);
  };
  const drop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    void add(Array.from(e.dataTransfer.files));
  };

  const picker = <div className="ticket-stack">
    {existing.length > 0 && (
      <div className="demo-existing-attachments" aria-label={existingMode === "inherit" ? "继承 Demo 图文列表" : "已有附件列表"}>
        <div className="demo-existing-head">
          <span>
            {existingMode === "inherit"
              ? `继承 Demo 图文附件（${keptExisting.length}/${existing.length}）`
              : `已有附件（${keptExisting.length}/${existing.length}）`}
          </span>
          {excludedExisting.length > 0 && (
            <button type="button" className="feishu-link-btn" onClick={restoreAllExisting}>
              {existingMode === "inherit" ? "恢复全部继承" : "撤销全部移除"}
            </button>
          )}
        </div>
        {keptExisting.length > 0 ? (
          <div className="ticket-row">
            {keptExisting.map(file => {
              const loaded = thumbs[file.id];
              return <div key={file.id} className="ticket-file demo-existing-file">
                <button
                  type="button"
                  title={"预览 " + file.name}
                  disabled={loadingExistingId === file.id}
                  onClick={() => void viewExisting(file)}
                >
                  {file.kind === "image"
                    ? (loaded?.base64
                        ? <img src={`data:${loaded.mime};base64,${loaded.base64}`} alt={file.name}/>
                        : <ImageIcon size={12}/>)
                    : <FileText size={12}/>}
                  <span className="truncate">{loadingExistingId === file.id ? "读取中…" : file.name}</span>
                  <small>{formatSize(file.sizeBytes)}</small>
                </button>
                <button
                  type="button"
                  aria-label={(existingMode === "inherit" ? "取消继承 " : "移除已有附件 ") + file.name}
                  title={(existingMode === "inherit" ? "取消继承 " : "移除 ") + file.name}
                  disabled={reading}
                  onClick={() => excludeExisting(file)}
                >
                  <X size={12}/>
                </button>
              </div>;
            })}
          </div>
        ) : (
          <small className="modal-sub">
            {existingMode === "inherit" ? "已取消继承全部 Demo 附件" : "已有附件将在保存时全部移除"}
          </small>
        )}
        {excludedExisting.length > 0 && (
          <div className="demo-excluded-row">
            <small>{existingMode === "inherit" ? "不继承：" : "待移除："}</small>
            {excludedExisting.map(file => (
              <button
                key={file.id}
                type="button"
                className="demo-restore-chip"
                title={`点击恢复 ${file.name}`}
                onClick={() => restoreExisting(file)}
              >
                <span className="truncate">{file.name}</span>
                <span>恢复</span>
              </button>
            ))}
          </div>
        )}
      </div>
    )}
    <input hidden multiple type="file" ref={upload} aria-label="选择单子附件"
      accept={ACCEPT_ATTR}
      onChange={e => { void add(Array.from(e.target.files ?? [])); e.target.value = ""; }}/>
    <button
      type="button"
      className={"ticket-drop" + (dragging ? " is-dragging" : "")}
      disabled={reading}
      onClick={() => upload.current?.click()}
      onDragOver={e => {
        e.preventDefault();
        if (!dragging) setDragging(true);
      }}
      onDragLeave={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={drop}
      onPaste={e => {
        const pasted = extractClipboardFiles(e.clipboardData);
        if (pasted.length) {
          e.preventDefault();
          void add(pasted);
          return;
        }
        const text = e.clipboardData.getData("text/plain");
        if (text) {
          e.preventDefault();
          void add([new File([text], "粘贴文本.txt", { type: "text/plain" })]);
        }
      }}
    >
      <Paperclip size={16}/>{reading ? "读取中…" : (dropLabel ?? "点击上传、拖放或粘贴截图与日志")}
      <small>PNG / JPEG / WebP 合计 6 MB · 文本合计 256 KB</small>
    </button>
    {!localOnly && !paired && <small className="modal-sub">Git 模式只在本机保存附件正文。跨机器交接请先配对 Hub。</small>}
    {!!files.length && <div className="ticket-row">
      {files.map((file, i) => <div key={i} className="ticket-file">
        <button type="button" title={"预览 " + file.name} onClick={() => setViewing(i)}>
          {file.image ? <img src={imageSource(file.image)} alt={file.name}/> : <Paperclip size={12}/>}
          <span className="truncate">{file.name}</span>
        </button>
        <button type="button" title={"移除 " + file.name} aria-label={"移除 " + file.name} disabled={reading}
          onClick={() => setFiles(files.filter((_, n) => n !== i))}><X size={12}/></button>
      </div>)}
      {viewing !== undefined && <MediaViewer initial={viewing} close={() => setViewing(undefined)}
        items={files.map(file => file.image ? { name: file.name, kind: "image", src: imageSource(file.image) }
          : { name: file.name, kind: "text", text: file.text })}/>}
    </div>}
    {previewExisting && <Modal title={previewExisting.name} width={920} close={() => setPreviewExisting(undefined)}>
      <div className="form-body ticket-preview ticket-lightbox">
        {previewExisting.kind === "image" ? (
          <>
            <img src={`data:${previewExisting.mime};base64,${previewExisting.base64}`} alt={previewExisting.name}/>
            <footer className="ticket-lightbox-meta">
              <span>{previewExisting.mime} · {formatSize(previewExisting.sizeBytes)}</span>
              <span className="spacer"/>
              <button type="button" className="secondary" onClick={() => setPreviewExisting(undefined)}>关闭</button>
            </footer>
          </>
        ) : (
          <>
            <pre>{previewExisting.text}</pre>
            <footer>
              <button type="button" className="secondary" onClick={() => copyText(previewExisting.text ?? "")}>复制文本</button>
              <span className="spacer"/>
              <button type="button" className="secondary" onClick={() => setPreviewExisting(undefined)}>关闭</button>
            </footer>
          </>
        )}
      </div>
    </Modal>}
    {error && <span role="alert" className="error-text">{error}</span>}
  </div>;

  return {
    picker,
    paste,
    drop,
    reading,
    attachments: files.map(toAttachmentInput),
    keptExistingIds: keptExisting.map(a => a.id),
    removedAttachmentIds: excludedExisting.map(a => a.id),
  };
}

export function DemoAttachmentStrip({
  projectId,
  ticketId,
  attachments,
}: {
  projectId: string;
  ticketId: string;
  attachments?: TicketAttachmentMeta[];
}) {
  const list = attachments ?? [];
  const [thumbs, setThumbs] = useState<Record<string, TicketAttachmentPayload>>({});
  const [preview, setPreview] = useState<TicketAttachmentPayload>();
  const [loadingId, setLoadingId] = useState("");
  const imageKeySig = list.filter(a => a.kind === "image").map(a => a.id).join(",");

  useEffect(() => {
    if (!imageKeySig) return;
    let cancelled = false;
    const cached: Record<string, TicketAttachmentPayload> = {};
    const missing: TicketAttachmentMeta[] = [];
    for (const file of list) {
      if (file.kind !== "image") continue;
      const hit = payloadCache.get(cacheKey(projectId, ticketId, file.id));
      if (hit && hit.kind === "image" && hit.base64) {
        cached[file.id] = hit;
      } else {
        missing.push(file);
      }
    }
    if (Object.keys(cached).length) setThumbs(prev => ({ ...prev, ...cached }));
    if (!missing.length) return () => { cancelled = true; };
    void Promise.allSettled(missing.map(async file => {
      try {
        const payload = await readTicketAttachmentPayload(projectId, ticketId, file.id);
        if (!cancelled) setThumbs(prev => ({ ...prev, [file.id]: payload }));
      } catch {
        if (!cancelled) flow().clearError();
      }
    }));
    return () => { cancelled = true; };
  }, [projectId, ticketId, imageKeySig]);

  if (!list.length) return null;

  const openPreview = async (file: TicketAttachmentMeta) => {
    const cached = thumbs[file.id] ?? payloadCache.get(cacheKey(projectId, ticketId, file.id));
    if (cached) {
      setPreview(cached);
      return;
    }
    setLoadingId(file.id);
    try {
      const payload = await readTicketAttachmentPayload(projectId, ticketId, file.id);
      if (payload.kind === "image") setThumbs(prev => ({ ...prev, [file.id]: payload }));
      setPreview(payload);
    } finally {
      setLoadingId("");
    }
  };

  return <div className="demo-attach-strip" aria-label="Demo 图文附件">
    {list.map(file => {
      const loaded = thumbs[file.id];
      return <button
        key={file.id}
        type="button"
        className="demo-attach-chip"
        title={`点击预览 ${file.name} (${formatSize(file.sizeBytes)})`}
        disabled={loadingId === file.id}
        onClick={() => report(openPreview(file))}
      >
        {file.kind === "image"
          ? (loaded?.base64
              ? <img src={`data:${loaded.mime};base64,${loaded.base64}`} alt={file.name}/>
              : <ImageIcon size={12}/>)
          : <FileText size={12}/>}
        <span className="truncate">{loadingId === file.id ? "读取中…" : file.name}</span>
        <small>{formatSize(file.sizeBytes)}</small>
      </button>;
    })}
    {preview && <Modal title={preview.name} width={920} close={() => setPreview(undefined)}>
      <div className="form-body ticket-preview ticket-lightbox">
        {preview.kind === "image" ? (
          <>
            <div className="ticket-lightbox-stage">
              <img src={`data:${preview.mime};base64,${preview.base64}`} alt={preview.name}/>
            </div>
            <footer className="ticket-lightbox-meta">
              <span>{preview.mime} · {formatSize(preview.sizeBytes)}</span>
              <span className="spacer"/>
              <button type="button" className="secondary" onClick={() => setPreview(undefined)}>关闭</button>
            </footer>
          </>
        ) : (
          <>
            <pre>{preview.text}</pre>
            <footer>
              <button type="button" className="secondary" onClick={() => copyText(preview.text ?? "")}>复制文本</button>
              <span className="spacer"/>
              <button type="button" className="secondary" onClick={() => setPreview(undefined)}>关闭</button>
            </footer>
          </>
        )}
      </div>
    </Modal>}
  </div>;
}

async function read(ticket: TeamTicketRecord, file: TicketAttachmentMeta) {
  const { attachment } = await flow().dispatchCommand({
    type: "ticket.attachment.read", projectId: ticket.projectId, ticketId: ticket.id, attachmentId: file.id,
  });
  setCachedPayload(ticket.projectId, ticket.id, attachment);
  return attachment;
}

export async function textLogs(ticket: TeamTicketRecord) {
  const files = ticket.attachments?.filter(f => f.kind === "text") ?? [];
  const results = await Promise.allSettled(files.map(f => read(ticket, f)));
  return results.map((result, i) => result.status === "fulfilled"
    ? `\n\n附件 · ${files[i].name}（复现资料）\n${result.value.text}`
    : `\n\n附件 · ${files[i].name} 读取失败，请在看板查看`).join("");
}

export interface TicketAttachmentUploader {
  uploading: boolean;
  error: string;
  clearError: () => void;
  uploadFiles: (list: File[]) => Promise<void>;
  uploadPastedText: (text: string) => Promise<void>;
}

export function useTicketAttachmentUploader(ticket: TeamTicketRecord, disabled = false): TicketAttachmentUploader {
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const ticketRef = useRef(ticket);
  ticketRef.current = ticket;

  useEffect(() => {
    setError("");
  }, [ticket.projectId, ticket.id]);

  const uploadFiles = useCallback(async (list: File[]) => {
    if (disabled || uploading || !list.length) return;
    setUploading(true);
    setError("");
    try {
      const current = ticketRef.current;
      const prepared = await readAttachments(list, true);
      const inputs = prepared.map(toAttachmentInput);
      checkCombinedTicketLimits(current.attachments ?? [], inputs);
      const { added } = await flow().dispatchCommand({
        type: "ticket.attachment.add",
        projectId: current.projectId,
        ticketId: current.id,
        attachments: inputs,
      });
      // Prime thumbnail cache directly from uploaded payloads to render immediately without a second fetch.
      added.forEach((meta, idx) => {
        const input = inputs[idx];
        if (!input) return;
        if (meta.kind === "image" && typeof input.base64 === "string") {
          setCachedPayload(current.projectId, current.id, { ...meta, base64: input.base64 });
        } else if (meta.kind === "text" && typeof input.text === "string") {
          setCachedPayload(current.projectId, current.id, { ...meta, text: input.text });
        }
      });
      notice(added.length === 1 ? `已上传附件 ${added[0].name}` : `已上传 ${added.length} 个附件`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      flow().clearError();
    } finally {
      setUploading(false);
    }
  }, [disabled, uploading]);

  const uploadPastedText = useCallback(async (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    const now = new Date();
    const stamp = [
      String(now.getHours()).padStart(2, "0"),
      String(now.getMinutes()).padStart(2, "0"),
      String(now.getSeconds()).padStart(2, "0"),
    ].join("");
    await uploadFiles([new File([text], `粘贴文本-${stamp}.txt`, { type: "text/plain" })]);
  }, [uploadFiles]);

  const clearError = useCallback(() => setError(""), []);

  return { uploading, error, clearError, uploadFiles, uploadPastedText };
}

export function TicketFiles({
  ticket,
  editable = false,
  disabled = false,
  uploader: externalUploader,
}: {
  ticket: TeamTicketRecord;
  editable?: boolean;
  disabled?: boolean;
  uploader?: TicketAttachmentUploader;
}) {
  const internalUploader = useTicketAttachmentUploader(ticket, disabled);
  const uploader = externalUploader ?? internalUploader;
  const paired = useFlowStore(s => s.snapshot.teamHub.paired);
  const uploadInputRef = useRef<HTMLInputElement>(null);

  const [preview, setPreview] = useState<TicketAttachmentPayload>();
  const [lightboxActualSize, setLightboxActualSize] = useState(false);
  const [loadingId, setLoadingId] = useState("");
  const [copyingId, setCopyingId] = useState("");
  const [deletingId, setDeletingId] = useState("");
  const [dragging, setDragging] = useState(false);
  const [thumbs, setThumbs] = useState<Record<string, TicketAttachmentPayload>>({});
  const [thumbFailed, setThumbFailed] = useState<Record<string, boolean>>({});

  const attachments = ticket.attachments ?? [];
  const imageFiles = useMemo(() => attachments.filter(f => f.kind === "image"), [attachments]);
  const textFiles = useMemo(() => attachments.filter(f => f.kind === "text"), [attachments]);
  const imageKeySig = imageFiles.map(f => f.id).join(",");

  useEffect(() => {
    setPreview(undefined);
    setLightboxActualSize(false);
    setThumbFailed({});
  }, [ticket.projectId, ticket.id]);

  // Eagerly hydrate image thumbnails for inline grid preview
  useEffect(() => {
    let cancelled = false;
    const cached: Record<string, TicketAttachmentPayload> = {};
    const missing: TicketAttachmentMeta[] = [];

    for (const file of imageFiles) {
      const hit = payloadCache.get(cacheKey(ticket.projectId, ticket.id, file.id));
      if (hit && hit.kind === "image" && hit.base64) {
        cached[file.id] = hit;
      } else {
        missing.push(file);
      }
    }

    if (Object.keys(cached).length) {
      setThumbs(prev => ({ ...prev, ...cached }));
    }

    if (!missing.length) return () => { cancelled = true; };

    void Promise.allSettled(missing.map(async file => {
      try {
        const payload = await read(ticket, file);
        if (cancelled) return;
        setThumbs(prev => ({ ...prev, [file.id]: payload }));
        setThumbFailed(prev => {
          if (!prev[file.id]) return prev;
          const next = { ...prev };
          delete next[file.id];
          return next;
        });
      } catch {
        if (cancelled) return;
        setThumbFailed(prev => ({ ...prev, [file.id]: true }));
        flow().clearError();
      }
    }));

    return () => { cancelled = true; };
  }, [ticket.projectId, ticket.id, imageKeySig]);

  const view = useCallback(async (file: TicketAttachmentMeta) => {
    setLightboxActualSize(false);
    const cached = thumbs[file.id] ?? payloadCache.get(cacheKey(ticket.projectId, ticket.id, file.id));
    if (cached) {
      setPreview(cached);
      return;
    }
    setLoadingId(file.id);
    try {
      const payload = await read(ticket, file);
      if (payload.kind === "image") {
        setThumbs(prev => ({ ...prev, [file.id]: payload }));
        setThumbFailed(prev => {
          if (!prev[file.id]) return prev;
          const next = { ...prev };
          delete next[file.id];
          return next;
        });
      }
      setPreview(payload);
    } finally {
      setLoadingId("");
    }
  }, [thumbs, ticket]);

  const copyTextAttachment = useCallback(async (file: TicketAttachmentMeta) => {
    const cached = payloadCache.get(cacheKey(ticket.projectId, ticket.id, file.id));
    if (cached && cached.kind === "text") {
      copyText(cached.text ?? "");
      return;
    }
    setCopyingId(file.id);
    try {
      const payload = await read(ticket, file);
      if (payload.kind === "text") {
        copyText(payload.text ?? "");
      }
    } finally {
      setCopyingId("");
    }
  }, [ticket]);

  const previewImageIndex = preview?.kind === "image"
    ? imageFiles.findIndex(f => f.id === preview.id)
    : -1;
  const hasPrevImage = previewImageIndex > 0;
  const hasNextImage = previewImageIndex >= 0 && previewImageIndex < imageFiles.length - 1;

  const stepPreviewImage = useCallback((delta: -1 | 1) => {
    if (previewImageIndex < 0) return;
    const target = imageFiles[previewImageIndex + delta];
    if (target) report(view(target));
  }, [imageFiles, previewImageIndex, view]);

  useEffect(() => {
    if (!preview || preview.kind !== "image" || imageFiles.length <= 1) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft" && hasPrevImage) {
        e.preventDefault();
        stepPreviewImage(-1);
      } else if (e.key === "ArrowRight" && hasNextImage) {
        e.preventDefault();
        stepPreviewImage(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [preview, imageFiles.length, hasPrevImage, hasNextImage, stepPreviewImage]);

  const removeFile = async (file: TicketAttachmentMeta) => {
    if (disabled || deletingId) return;
    setDeletingId(file.id);
    try {
      await flow().dispatchCommand({
        type: "ticket.attachment.delete",
        projectId: ticket.projectId,
        ticketId: ticket.id,
        attachmentId: file.id,
      });
      evictCachedPayload(ticket.projectId, ticket.id, file.id);
      setThumbs(prev => {
        if (!prev[file.id]) return prev;
        const next = { ...prev };
        delete next[file.id];
        return next;
      });
      setPreview(prev => (prev?.id === file.id ? undefined : prev));
      notice(`已删除附件 ${file.name}`);
    } finally {
      setDeletingId("");
    }
  };

  const busy = disabled || uploader.uploading;

  return <div className="drawer-attach-section">
    {imageFiles.length > 0 && (
      <div className="ticket-thumb-grid" role="list" aria-label="图片附件缩略图网格">
        {imageFiles.map(file => {
          const loaded = thumbs[file.id];
          const isFailed = Boolean(thumbFailed[file.id]);
          const isDeleting = deletingId === file.id;
          return <div key={file.id} className="ticket-thumb-card" role="listitem">
            <button
              type="button"
              className="ticket-thumb-open"
              title={`点击放大查看原图 · ${file.name} (${formatSize(file.sizeBytes)})`}
              disabled={loadingId === file.id || isDeleting}
              onClick={() => report(view(file))}
            >
              <div className="ticket-thumb-stage">
                {loaded?.base64 ? (
                  <>
                    <img
                      className="ticket-thumb-img"
                      src={`data:${loaded.mime};base64,${loaded.base64}`}
                      alt={file.name}
                    />
                    <span className="ticket-thumb-zoom" aria-hidden="true">
                      <ZoomIn size={14}/>
                    </span>
                  </>
                ) : (
                  <span className="ticket-thumb-placeholder">
                    {isFailed ? <ImageIcon size={18}/> : <LoaderCircle size={16} className="animate-spin"/>}
                    <small>{isFailed ? "点击重试" : "加载中…"}</small>
                  </span>
                )}
              </div>
              <div className="ticket-thumb-caption">
                <span className="truncate">{file.name}</span>
                <small>{formatSize(file.sizeBytes)}</small>
              </div>
            </button>
            {editable && (
              <button
                type="button"
                className="ticket-thumb-remove"
                aria-label={`删除附件 ${file.name}`}
                title={`删除 ${file.name}`}
                disabled={busy || Boolean(deletingId)}
                onClick={e => {
                  e.stopPropagation();
                  report(removeFile(file));
                }}
              >
                <Trash2 size={12}/>
              </button>
            )}
          </div>;
        })}
      </div>
    )}

    {textFiles.length > 0 && (
      <div className="ticket-text-files" role="list" aria-label="文本附件列表">
        {textFiles.map(file => (
          <div key={file.id} className="ticket-file-row" role="listitem">
            <button
              type="button"
              className="ticket-file"
              title={`点击查看 ${file.name} (${formatSize(file.sizeBytes)})`}
              disabled={loadingId === file.id || deletingId === file.id}
              onClick={() => report(view(file))}
            >
              <FileText size={13}/>
              <span className="truncate">{loadingId === file.id ? "读取中…" : file.name}</span>
              <small>{formatSize(file.sizeBytes)}</small>
            </button>
            <button
              type="button"
              className="ticket-file-copy"
              aria-label={`复制文本附件 ${file.name}`}
              title={`一键复制 ${file.name} 内容`}
              disabled={copyingId === file.id || deletingId === file.id}
              onClick={() => report(copyTextAttachment(file))}
            >
              {copyingId === file.id ? <LoaderCircle size={12} className="animate-spin"/> : <Copy size={12}/>}
            </button>
            {editable && (
              <button
                type="button"
                className="ticket-file-remove"
                aria-label={`删除附件 ${file.name}`}
                title={`删除 ${file.name}`}
                disabled={busy || Boolean(deletingId)}
                onClick={() => report(removeFile(file))}
              >
                <Trash2 size={12}/>
              </button>
            )}
          </div>
        ))}
      </div>
    )}

    {!editable && !attachments.length && (
      <p className="drawer-muted">暂无截图或日志附件</p>
    )}

    {editable && (
      <div className="drawer-attach-uploader">
        <input
          hidden
          multiple
          ref={uploadInputRef}
          type="file"
          aria-label="补传单子附件"
          accept={ACCEPT_ATTR}
          onChange={e => {
            const list = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (list.length) void uploader.uploadFiles(list);
          }}
        />
        <button
          type="button"
          className={"drawer-attach-dropzone" + (dragging ? " is-dragging" : "")}
          disabled={busy}
          onClick={() => uploadInputRef.current?.click()}
          onDragOver={e => {
            e.preventDefault();
            e.stopPropagation();
            if (!dragging) setDragging(true);
          }}
          onDragLeave={e => {
            e.stopPropagation();
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDragging(false);
            }
          }}
          onDrop={e => {
            e.preventDefault();
            e.stopPropagation();
            setDragging(false);
            const dropped = Array.from(e.dataTransfer.files ?? []);
            if (dropped.length) void uploader.uploadFiles(dropped);
          }}
          onPaste={e => {
            const pasted = extractClipboardFiles(e.clipboardData);
            if (pasted.length) {
              e.preventDefault();
              e.stopPropagation();
              void uploader.uploadFiles(pasted);
              return;
            }
            const text = e.clipboardData.getData("text/plain");
            if (text.trim()) {
              e.preventDefault();
              e.stopPropagation();
              void uploader.uploadPastedText(text);
            }
          }}
        >
          <Upload size={14}/>
          <span>{uploader.uploading ? "正在上传附件…" : "点击上传、拖拽或 Ctrl+V 粘贴补传截图/文本"}</span>
          <small>图片 {imageFiles.length}/{MAX_IMAGES} · 附件 {attachments.length}/{MAX_ATTACHMENTS} · 支持 PNG/JPEG/WebP 与文本</small>
        </button>
        {!paired && <small className="drawer-attach-hint">Git 模式仅在本机保存附件正文，跨机器交接请配对 Hub。</small>}
        {uploader.error && <span role="alert" className="error-text">{uploader.error}</span>}
      </div>
    )}

    {preview && <Modal title={preview.name} width={960} close={() => setPreview(undefined)}>
      <div className={"form-body ticket-preview ticket-lightbox" + (lightboxActualSize ? " is-actual-size" : "")}>
        {preview.kind === "image" ? (
          <>
            <div className="ticket-lightbox-stage">
              <img
                src={`data:${preview.mime};base64,${preview.base64}`}
                alt={preview.name}
                onClick={() => setLightboxActualSize(v => !v)}
                title={lightboxActualSize ? "点击适应窗口大小" : "点击查看原图尺寸"}
              />
            </div>
            <footer className="ticket-lightbox-meta">
              <span>{preview.mime} · {formatSize(preview.sizeBytes)}</span>
              {imageFiles.length > 1 && previewImageIndex >= 0 && (
                <span className="ticket-lightbox-counter" aria-label="当前图片序号">
                  {previewImageIndex + 1} / {imageFiles.length}
                </span>
              )}
              <span className="spacer"/>
              {imageFiles.length > 1 && (
                <div className="ticket-lightbox-nav">
                  <button
                    type="button"
                    className="secondary"
                    aria-label="上一张图片"
                    disabled={!hasPrevImage || Boolean(loadingId)}
                    onClick={() => stepPreviewImage(-1)}
                  >
                    <ChevronLeft size={13}/>上一张
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    aria-label="下一张图片"
                    disabled={!hasNextImage || Boolean(loadingId)}
                    onClick={() => stepPreviewImage(1)}
                  >
                    下一张<ChevronRight size={13}/>
                  </button>
                </div>
              )}
              <button
                type="button"
                className="secondary"
                aria-pressed={lightboxActualSize}
                onClick={() => setLightboxActualSize(v => !v)}
              >
                {lightboxActualSize ? <><Minimize2 size={12}/>适应窗口</> : <><Maximize2 size={12}/>原图尺寸</>}
              </button>
              <button type="button" className="secondary" onClick={() => setPreview(undefined)}>关闭</button>
            </footer>
          </>
        ) : (
          <>
            <pre>{preview.text}</pre>
            <footer>
              <button type="button" className="secondary" onClick={() => copyText(preview.text ?? "")}>复制文本</button>
              <span className="spacer"/>
              <button type="button" className="secondary" onClick={() => setPreview(undefined)}>关闭</button>
            </footer>
          </>
        )}
      </div>
    </Modal>}
  </div>;
}
