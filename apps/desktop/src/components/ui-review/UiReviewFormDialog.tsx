import { useRef, useState } from "react";
import { ImagePlus, RotateCcw, Sparkles } from "lucide-react";
import type { ChatImage, TeamTicketRecord, UiReviewItemRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { imageSource, readAttachments } from "../../workbench/attachments";
import { IconButton, Modal } from "../../workbench/ui";

type Side = "before" | "after";
type Upload = { image: ChatImage; size: number };
type FormProps = {
  projectId: string;
  tickets: Pick<TeamTicketRecord, "id" | "priority" | "title">[];
  initialTicket?: TeamTicketRecord;
  item?: UiReviewItemRecord;
  images?: Record<Side, ChatImage>;
  loadDemo?: () => Promise<UiReviewItemRecord>;
  close: () => void;
  onSaved: (item: UiReviewItemRecord) => void;
};

export function UiReviewFormDialog({ projectId, tickets, initialTicket, item, images, loadDemo, close, onSaved }: FormProps) {
  const dispatch = useFlowStore(s => s.dispatchCommand);
  const [title, setTitle] = useState(item?.title ?? initialTicket?.title.slice(0, 200) ?? "");
  const [description, setDescription] = useState(item?.description ?? initialTicket?.uiVerify?.baselineNote ?? initialTicket?.useCase ?? "");
  const [ticketId, setTicketId] = useState(item?.ticketId ?? initialTicket?.id ?? "");
  const [uploads, setUploads] = useState<Partial<Record<Side, Upload>>>({});
  const [reading, setReading] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [drag, setDrag] = useState<Side>();
  const inputs = useRef<Partial<Record<Side, HTMLInputElement | null>>>({});
  const latestFile = useRef<Partial<Record<Side, File>>>({});
  const before = uploads.before?.image;
  const after = uploads.after?.image;
  const bytes = (uploads.before?.size ?? item?.before?.sizeBytes ?? 0) +
    (uploads.after?.size ?? item?.after?.sizeBytes ?? 0);
  const tooLarge = bytes > 6 * 1024 * 1024;
  const canSubmit = !saving && !reading && !!title.trim() && !tooLarge && !!(item || (before && after));

  async function load(side: Side, files: FileList) {
    if (saving || !files.length) return;
    const file = files[0];
    latestFile.current[side] = file;
    if (files.length !== 1 || !file.type.startsWith("image/")) return setError("每个位置请选择一张 PNG、JPEG 或 WebP 图片。");
    if (file.size > 6 * 1024 * 1024) return setError("两张截图合计不能超过 6 MB。");
    setReading(n => n + 1);
    setError("");
    try {
      const [{ image }] = await readAttachments([file], true);
      if (!image) throw new Error("无法读取图片");
      const preview = new Image();
      preview.src = imageSource(image);
      await preview.decode();
      if (latestFile.current[side] === file) setUploads(prev => ({ ...prev, [side]: { image, size: file.size } }));
    } catch (err) {
      if (latestFile.current[side] === file) {
        setError(err instanceof DOMException ? "无法解码图片，请选择有效截图。" : err instanceof Error ? err.message : String(err));
      }
    } finally {
      setReading(n => n - 1);
    }
  }

  async function submit(demo = false) {
    if (saving || reading || (!demo && !canSubmit)) return;
    setSaving(true);
    setError("");
    try {
      const fields = { projectId, title: title.trim(), description: description.trim() };
      if (demo && loadDemo) {
        onSaved(await loadDemo());
      } else if (item) {
        // Only send replacements. The server clears the decision when either screenshot changes.
        const result = await dispatch({ type: "uiReview.update", ...fields, itemId: item.id,
          ticketId: ticketId === (item.ticketId ?? "") ? undefined : ticketId || null, before, after });
        onSaved(result.item);
      } else if (before && after) {
        const result = await dispatch({ type: "uiReview.create", ...fields, ticketId: ticketId || undefined, before, after });
        onSaved(result.item);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return <Modal title={item ? "编辑 UI 评审项" : "新建 UI 评审项"} width={640} close={() => { if (!saving) close(); }}>
    <form className="form-body" onSubmit={e => { e.preventDefault(); void submit(); }}
      onDragOver={e => e.preventDefault()} onDrop={e => e.preventDefault()}
      onPaste={e => {
        if (!e.clipboardData.files.length) return;
        e.preventDefault();
        const side = (e.target as HTMLElement).closest<HTMLElement>("[data-shot]")?.dataset.shot as Side | undefined;
        void load(side ?? (before && !after ? "after" : "before"), e.clipboardData.files);
      }}>
      <label>评审标题
        <input data-autofocus required maxLength={200} value={title} disabled={saving}
          placeholder="简要描述这次 UI 变更" onChange={e => setTitle(e.target.value)}/>
      </label>
      <label>关联单子（可选，优先级跟随单子）
        <select value={ticketId} disabled={saving} onChange={e => setTicketId(e.target.value)}>
          <option value="">不关联</option>
          {tickets.map(t => <option key={t.id} value={t.id}>{t.priority} · {t.id} · {t.title}</option>)}
        </select>
      </label>
      <label>变更说明
        <textarea rows={2} value={description} maxLength={8000} disabled={saving}
          placeholder="说明需要关注的位置与预期效果（可选）" onChange={e => setDescription(e.target.value)}/>
      </label>
      <div className="form-pair">
        {(["before", "after"] as const).map(side => {
          const label = side === "before" ? "Before" : "After";
          const image = uploads[side]?.image ?? images?.[side];
          return <section key={side} data-shot={side} className="min-w-0"
            onDragOver={e => { e.preventDefault(); setDrag(side); }}
            onDragLeave={() => setDrag(undefined)}
            onDrop={e => { e.preventDefault(); setDrag(undefined); void load(side, e.dataTransfer.files); }}>
            <div className="mb-1.5 flex h-6 items-center gap-2">
              <strong>{label}</strong>
              <span className="truncate text-xs text-neutral-400">{image?.name ?? item?.[side]?.name}</span>
              {uploads[side] && <IconButton label={"还原 " + label} className="ml-auto" disabled={saving || !!reading}
                onClick={() => {
                  delete latestFile.current[side];
                  setUploads(prev => ({ ...prev, [side]: undefined }));
                  setError("");
                }}><RotateCcw/></IconButton>}
            </div>
            <input type="file" hidden aria-label={label + " 文件"} accept="image/png,image/jpeg,image/webp"
              ref={el => { inputs.current[side] = el; }} onChange={e => {
                if (e.target.files) void load(side, e.target.files);
                e.target.value = "";
              }}/>
            <div tabIndex={0} role="group" aria-label={"粘贴 " + label + " 截图"} data-dragging={drag === side}
              className="flex h-44 cursor-default flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-white/20 bg-neutral-900 p-2 text-xs text-neutral-400 focus-within:border-blue-300 data-[dragging=true]:border-blue-300 data-[dragging=true]:bg-blue-400/10">
              {image ? <img className="min-h-0 flex-1 object-contain" draggable={false} alt={label + " 预览"} src={imageSource(image)}/>
                : <><ImagePlus size={22}/>{item ? "保留原图" : "拖入截图或点此后粘贴"}</>}
              <button type="button" className="secondary" aria-label={"选择 " + label + " 截图"}
                disabled={saving} onClick={() => inputs.current[side]?.click()}>{image ? "更换图片" : "选择图片"}</button>
            </div>
          </section>;
        })}
      </div>
      <p className="modal-sub">点选 Before 或 After 区域后粘贴 · PNG、JPEG、WebP 合计最多 6 MB</p>
      {item && item.decision !== "pending" && (before || after) &&
        <p className="text-xs text-amber-200">更换截图后将清除原决策和意见，重新进入待评审。</p>}
      {(tooLarge || error) && <p className="error-text" role="alert">{tooLarge ? "两张截图合计不能超过 6 MB。" : error}</p>}
      <footer>
        {loadDemo && !item && !title && !description && !ticketId && !before && !after &&
          <button className="secondary mr-auto" type="button" disabled={saving || !!reading} onClick={() => void submit(true)}>
            <Sparkles size={14}/>载入内置示例
          </button>}
        <button className="secondary" type="button" disabled={saving} onClick={close}>取消</button>
        <button className="primary" disabled={!canSubmit}>
          {saving ? "保存中…" : reading ? "读取中…" : item ? "保存修改" : "创建评审项"}
        </button>
      </footer>
    </form>
  </Modal>;
}
