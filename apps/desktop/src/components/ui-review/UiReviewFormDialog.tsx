import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown, ArrowUp, FolderSearch, ImagePlus, Images, LoaderCircle, RefreshCw,
  RotateCcw, Sparkles, Columns2, Trash2,
} from "lucide-react";
import type {
  ChatImage, TeamTicketRecord, UiReviewArtifactCandidate, UiReviewCaptureSource,
  UiReviewFrameImage, UiReviewItemRecord, UiReviewKind,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { imageSource, readAttachments } from "../../workbench/attachments";
import { IconButton, Modal } from "../../workbench/ui";

type Side = "before" | "after";
type Upload = { image: ChatImage; size: number };

interface DraftGalleryFrame {
  key: string;
  frameId?: string;
  originalLabel?: string;
  label: string;
  sourcePath?: string;
  image?: ChatImage;
  name: string;
  sizeBytes: number;
}

const MAX_COMPARE_BYTES = 6 * 1024 * 1024;
const MAX_SINGLE_BYTES = 6 * 1024 * 1024;
const MAX_GALLERY_FRAMES = 24;
const MAX_GALLERY_BYTES = 24 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = new Set<string>(["image/png", "image/jpeg", "image/webp"]);

function defaultFrameLabel(name: string) {
  const base = name.split(/[\\/]/).pop() ?? name;
  return base.replace(/\.(?:png|jpe?g|webp)$/i, "").trim() || base;
}

function formatSizeKb(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function readGalleryImageFile(file: File): Promise<ChatImage> {
  if (!ALLOWED_IMAGE_MIMES.has(file.type)) {
    return Promise.reject(new Error("仅支持 PNG、JPEG 或 WebP 图片。"));
  }
  if (file.size > MAX_SINGLE_BYTES) {
    return Promise.reject(new Error(`单张图片不能超过 6 MB（${file.name}）。`));
  }
  return new Promise<ChatImage>((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("error", () => reject(new Error(`无法读取图片：${file.name}`)));
    reader.addEventListener("load", async () => {
      try {
        const base64 = String(reader.result).split(",")[1] ?? "";
        const image: ChatImage = {
          name: file.name || "pasted.png",
          mime: file.type as ChatImage["mime"],
          base64,
        };
        const preview = new Image();
        preview.src = imageSource(image);
        if (typeof preview.decode === "function") await preview.decode();
        resolve(image);
      } catch (err) {
        reject(err instanceof DOMException
          ? new Error(`无法解码图片：${file.name}`)
          : err instanceof Error ? err : new Error(String(err)));
      }
    });
    reader.readAsDataURL(file);
  });
}

function isTicketVisualArtifact(candidate: UiReviewArtifactCandidate): boolean {
  return candidate.source === "session_file" ||
    candidate.source === "session_image" ||
    Boolean(candidate.changedInWorktree);
}

function artifactToSource(candidate: UiReviewArtifactCandidate): UiReviewCaptureSource | undefined {
  if (candidate.relativePath) return { relativePath: candidate.relativePath };
  if (candidate.sessionId && candidate.messageId && candidate.imageIndex !== undefined) {
    return {
      sessionImage: {
        sessionId: candidate.sessionId,
        messageId: candidate.messageId,
        imageIndex: candidate.imageIndex,
      },
    };
  }
  return undefined;
}

const sourceLabels: Record<UiReviewArtifactCandidate["source"], string> = {
  session_file: "会话提及",
  session_image: "会话图片",
  workspace: "工作区",
};

type FormProps = {
  projectId: string;
  worktreeId?: string;
  tickets: Pick<TeamTicketRecord, "id" | "priority" | "title">[];
  initialTicket?: TeamTicketRecord;
  initialKind?: UiReviewKind;
  item?: UiReviewItemRecord;
  images?: Record<Side, ChatImage>;
  frames?: UiReviewFrameImage[];
  loadDemo?: () => Promise<UiReviewItemRecord>;
  close: () => void;
  onSaved: (item: UiReviewItemRecord) => void;
};

export function UiReviewFormDialog({
  projectId,
  worktreeId,
  tickets,
  initialTicket,
  initialKind,
  item,
  images,
  frames,
  loadDemo,
  close,
  onSaved,
}: FormProps) {
  const dispatch = useFlowStore(s => s.dispatchCommand);
  const snap = useFlowStore(s => s.snapshot);
  const [kind, setKind] = useState<UiReviewKind>(item?.kind ?? initialKind ?? "compare");
  const [title, setTitle] = useState(item?.title ?? initialTicket?.title.slice(0, 200) ?? "");
  const [description, setDescription] = useState(item?.description ?? initialTicket?.uiVerify?.baselineNote ?? initialTicket?.useCase ?? "");
  const [ticketId, setTicketId] = useState(item?.ticketId ?? initialTicket?.id ?? "");

  const project = useMemo(
    () => snap.projects.find(p => p.id === projectId),
    [snap.projects, projectId]
  );
  const selectedTicketRecord = useMemo(
    () => ticketId ? snap.teamTickets.find(t => t.projectId === projectId && t.id === ticketId) : undefined,
    [snap.teamTickets, projectId, ticketId]
  );
  const resolvedWorktree = useMemo(() => {
    const preferredId = worktreeId ?? selectedTicketRecord?.worktreeId;
    if (preferredId) {
      const found = snap.worktrees.find(w => w.id === preferredId && w.projectId === projectId);
      if (found) return found;
    }
    return snap.worktrees.find(w => w.projectId === projectId && w.isMainCheckout)
      ?? snap.worktrees.find(w => w.projectId === projectId);
  }, [snap.worktrees, projectId, worktreeId, selectedTicketRecord?.worktreeId]);
  const isGitWorktree = Boolean(project?.isGitRepo && resolvedWorktree && resolvedWorktree.baseCommit !== "NONE");

  // Compare state
  const [uploads, setUploads] = useState<Partial<Record<Side, Upload>>>({});
  const [drag, setDrag] = useState<Side>();
  const inputs = useRef<Partial<Record<Side, HTMLInputElement | null>>>({});
  const latestFile = useRef<Partial<Record<Side, File>>>({});

  // Gallery state
  const [galleryFrames, setGalleryFrames] = useState<DraftGalleryFrame[]>(() => {
    if (item?.kind !== "gallery") return [];
    const byId = new Map(frames?.map(f => [f.id, f.image]) ?? []);
    return item.frames.map(meta => ({
      key: `existing:${meta.id}`,
      frameId: meta.id,
      originalLabel: meta.label,
      label: meta.label,
      sourcePath: meta.sourcePath,
      image: byId.get(meta.id),
      name: meta.name,
      sizeBytes: meta.sizeBytes,
    }));
  });
  const [galleryDrag, setGalleryDrag] = useState(false);
  const galleryInput = useRef<HTMLInputElement | null>(null);

  // Workspace candidates picker state
  const [candidatesOpen, setCandidatesOpen] = useState(false);
  const [browseAllWorkspace, setBrowseAllWorkspace] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState("");
  const [candidates, setCandidates] = useState<UiReviewArtifactCandidate[]>([]);
  const [selectedCandidates, setSelectedCandidates] = useState<Set<string>>(() => new Set());
  const [candidateThumbs, setCandidateThumbs] = useState<Record<string, ChatImage>>({});
  const [importingCandidates, setImportingCandidates] = useState(false);

  const [reading, setReading] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  // Hydrate existing gallery frame thumbnails if loaded after dialog opened.
  useEffect(() => {
    if (item?.kind !== "gallery" || !frames?.length) return;
    const byId = new Map(frames.map(f => [f.id, f.image]));
    setGalleryFrames(prev => prev.map(frame =>
      frame.frameId && !frame.image && byId.has(frame.frameId)
        ? { ...frame, image: byId.get(frame.frameId) }
        : frame
    ));
  }, [item?.kind, frames]);

  const before = uploads.before?.image;
  const after = uploads.after?.image;
  const compareBytes = (uploads.before?.size ?? item?.before?.sizeBytes ?? 0) +
    (uploads.after?.size ?? item?.after?.sizeBytes ?? 0);
  const compareTooLarge = kind === "compare" && compareBytes > MAX_COMPARE_BYTES;

  const galleryBytes = useMemo(
    () => galleryFrames.reduce((sum, f) => sum + f.sizeBytes, 0),
    [galleryFrames]
  );
  const galleryTooMany = kind === "gallery" && galleryFrames.length > MAX_GALLERY_FRAMES;
  const galleryTooLarge = kind === "gallery" && galleryBytes > MAX_GALLERY_BYTES;

  const galleryDiff = useMemo(() => {
    if (item?.kind !== "gallery") {
      return {
        removeFrameIds: [] as string[],
        additions: galleryFrames,
        orderChanged: false,
        visualChanged: galleryFrames.length > 0,
        labelPatches: [] as { frameId: string; label: string }[],
      };
    }
    const existingIds = item.frames.map(f => f.id);
    const kept = galleryFrames.filter(f => f.frameId);
    const keptSet = new Set(kept.map(f => f.frameId!));
    const removeFrameIds = existingIds.filter(id => !keptSet.has(id));
    const additions = galleryFrames.filter(f => !f.frameId);
    const originalSurvivingOrder = existingIds.filter(id => keptSet.has(id));
    const currentSurvivingOrder = kept.map(f => f.frameId!);
    const survivingReordered = currentSurvivingOrder.some((id, idx) => id !== originalSurvivingOrder[idx]);
    // Additions inserted before existing frames also require order change.
    const interleavedAdditions = additions.length > 0 && galleryFrames.slice(0, kept.length).some(f => !f.frameId);
    const orderChanged = survivingReordered || interleavedAdditions;
    const labelPatches = kept
      .map(f => ({
        frameId: f.frameId!,
        label: f.label.trim() || defaultFrameLabel(f.name),
        originalLabel: f.originalLabel,
      }))
      .filter(p => p.label !== p.originalLabel)
      .map(({ frameId, label }) => ({ frameId, label }));
    const visualChanged = removeFrameIds.length > 0 || additions.length > 0 || orderChanged;
    return { removeFrameIds, additions, orderChanged, visualChanged, labelPatches };
  }, [item, galleryFrames]);

  const needsFullReplaceImages = Boolean(
    item?.kind === "gallery" && galleryDiff.orderChanged && galleryDiff.additions.length > 0
      && galleryFrames.some(f => !f.image)
  );

  const canSubmit = !saving && !reading && !importingCandidates && !!title.trim() && (
    kind === "compare"
      ? !compareTooLarge && !!(item || (before && after))
      : !galleryTooMany && !galleryTooLarge && galleryFrames.length >= 1 && !needsFullReplaceImages
  );

  async function loadCompare(side: Side, files: FileList) {
    if (saving || !files.length) return;
    const file = files[0];
    latestFile.current[side] = file;
    if (files.length !== 1 || !file.type.startsWith("image/")) return setError("每个位置请选择一张 PNG、JPEG 或 WebP 图片。");
    if (file.size > MAX_COMPARE_BYTES) return setError("两张截图合计不能超过 6 MB。");
    setReading(n => n + 1);
    setError("");
    try {
      const [{ image }] = await readAttachments([file], true);
      if (!image) throw new Error("无法读取图片");
      const preview = new Image();
      preview.src = imageSource(image);
      if (typeof preview.decode === "function") await preview.decode();
      if (latestFile.current[side] === file) setUploads(prev => ({ ...prev, [side]: { image, size: file.size } }));
    } catch (err) {
      if (latestFile.current[side] === file) {
        setError(err instanceof DOMException ? "无法解码图片，请选择有效截图。" : err instanceof Error ? err.message : String(err));
      }
    } finally {
      setReading(n => n - 1);
    }
  }

  async function addGalleryFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (saving || !list.length) return;
    const imageFiles = list.filter(f => f.type.startsWith("image/"));
    if (!imageFiles.length) {
      setError("请选择 PNG、JPEG 或 WebP 图片。");
      return;
    }
    if (galleryFrames.length + imageFiles.length > MAX_GALLERY_FRAMES) {
      setError(`画廊最多支持 ${MAX_GALLERY_FRAMES} 张图片。`);
      return;
    }
    setReading(n => n + 1);
    setError("");
    try {
      const loaded: DraftGalleryFrame[] = [];
      for (const file of imageFiles) {
        const image = await readGalleryImageFile(file);
        loaded.push({
          key: `upload:${crypto.randomUUID()}`,
          label: defaultFrameLabel(image.name),
          image,
          name: image.name,
          sizeBytes: file.size,
        });
      }
      setGalleryFrames(prev => [...prev, ...loaded]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReading(n => n - 1);
    }
  }

  async function scanWorkspaceCandidates(includeAll = false) {
    setScanning(true);
    setScanError("");
    setBrowseAllWorkspace(includeAll);
    try {
      const resolvedSessionId = selectedTicketRecord?.sessionId
        ?? (initialTicket?.id === ticketId ? initialTicket.sessionId : undefined);
      const result = await dispatch({
        type: "uiReview.artifacts.scan",
        projectId,
        worktreeId,
        ticketId: ticketId || undefined,
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        ...(includeAll ? { includeAllWorkspace: true } : {}),
      });
      setCandidates(result.artifacts);
      if (includeAll) {
        setSelectedCandidates(new Set());
      } else {
        const remainingSlots = Math.max(0, MAX_GALLERY_FRAMES - galleryFrames.length);
        const autoSelectable = result.artifacts
          .filter(c => !c.tooLarge && isTicketVisualArtifact(c))
          .slice(0, Math.min(12, remainingSlots));
        setSelectedCandidates(new Set(autoSelectable.map(c => c.id)));
      }
      // Lazily fetch thumbnails for the top few non-oversized candidates.
      const previewTargets = result.artifacts.filter(c => !c.tooLarge).slice(0, 12);
      void Promise.all(previewTargets.map(async candidate => {
        const source = artifactToSource(candidate);
        if (!source) return;
        try {
          const { image } = await dispatch({
            type: "uiReview.artifact.read",
            projectId,
            worktreeId: result.worktreeId,
            source,
          });
          setCandidateThumbs(prev => prev[candidate.id] ? prev : { ...prev, [candidate.id]: image });
        } catch {
          // Ignore individual preview failures; candidate remains selectable or reports on import.
        }
      }));
    } catch (err) {
      setScanError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  }

  function toggleCandidatePicker() {
    const next = !candidatesOpen;
    setCandidatesOpen(next);
    if (next && !scanning) {
      void scanWorkspaceCandidates(false);
    }
  }

  function toggleCandidateSelection(id: string) {
    setSelectedCandidates(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function importSelectedCandidates() {
    const picked = candidates.filter(c => selectedCandidates.has(c.id) && !c.tooLarge);
    if (!picked.length || importingCandidates) return;
    if (galleryFrames.length + picked.length > MAX_GALLERY_FRAMES) {
      setError(`画廊最多支持 ${MAX_GALLERY_FRAMES} 张图片。`);
      return;
    }
    setImportingCandidates(true);
    setError("");
    try {
      const imported: DraftGalleryFrame[] = [];
      for (const candidate of picked) {
        const cached = candidateThumbs[candidate.id];
        let image = cached;
        let sourcePath = candidate.relativePath;
        if (!image) {
          const source = artifactToSource(candidate);
          if (!source) continue;
          const res = await dispatch({
            type: "uiReview.artifact.read",
            projectId,
            worktreeId,
            source,
          });
          image = res.image;
          sourcePath = res.sourcePath;
        } else if (!sourcePath && candidate.sessionId && candidate.messageId && candidate.imageIndex !== undefined) {
          sourcePath = `session://${candidate.sessionId}/${candidate.messageId}#${candidate.imageIndex}`;
        }
        imported.push({
          key: `candidate:${candidate.id}:${crypto.randomUUID()}`,
          label: defaultFrameLabel(candidate.name),
          sourcePath,
          image,
          name: image.name,
          sizeBytes: candidate.sizeBytes,
        });
      }
      setGalleryFrames(prev => [...prev, ...imported]);
      setSelectedCandidates(new Set());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingCandidates(false);
    }
  }

  function moveGalleryFrame(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= galleryFrames.length) return;
    setGalleryFrames(prev => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next;
    });
  }

  function removeGalleryFrame(key: string) {
    setGalleryFrames(prev => prev.filter(f => f.key !== key));
  }

  function updateGalleryFrameLabel(key: string, label: string) {
    setGalleryFrames(prev => prev.map(f => f.key === key ? { ...f, label } : f));
  }

  async function submit(demo = false) {
    if (saving || reading || importingCandidates || (!demo && !canSubmit)) return;
    setSaving(true);
    setError("");
    try {
      const fields = { projectId, title: title.trim(), description: description.trim() };
      if (demo && loadDemo) {
        onSaved(await loadDemo());
        return;
      }

      if (kind === "compare") {
        if (item) {
          const result = await dispatch({
            type: "uiReview.update",
            ...fields,
            itemId: item.id,
            ticketId: ticketId === (item.ticketId ?? "") ? undefined : ticketId || null,
            before,
            after,
          });
          onSaved(result.item);
        } else if (before && after) {
          const result = await dispatch({
            type: "uiReview.create",
            ...fields,
            kind: "compare",
            ticketId: ticketId || undefined,
            before,
            after,
          });
          onSaved(result.item);
        }
        return;
      }

      // Gallery submission
      if (!item) {
        const result = await dispatch({
          type: "uiReview.create",
          ...fields,
          kind: "gallery",
          ticketId: ticketId || undefined,
          frames: galleryFrames.map(frame => ({
            image: frame.image!,
            label: frame.label.trim() || defaultFrameLabel(frame.name),
            sourcePath: frame.sourcePath,
          })),
        });
        onSaved(result.item);
        return;
      }

      const nextTicketId = ticketId === (item.ticketId ?? "") ? undefined : ticketId || null;
      const { removeFrameIds, additions, orderChanged, labelPatches } = galleryDiff;
      if (orderChanged && additions.length > 0) {
        const result = await dispatch({
          type: "uiReview.update",
          ...fields,
          itemId: item.id,
          ticketId: nextTicketId,
          frames: galleryFrames.map(frame => ({
            image: frame.image!,
            label: frame.label.trim() || defaultFrameLabel(frame.name),
            sourcePath: frame.sourcePath,
          })),
        });
        onSaved(result.item);
      } else {
        const currentSurvivingOrder = galleryFrames.filter(f => f.frameId).map(f => f.frameId!);
        const result = await dispatch({
          type: "uiReview.update",
          ...fields,
          itemId: item.id,
          ticketId: nextTicketId,
          ...(removeFrameIds.length ? { removeFrameIds } : {}),
          ...(labelPatches.length ? { updateFrames: labelPatches } : {}),
          ...(additions.length ? {
            addFrames: additions.map(frame => ({
              image: frame.image!,
              label: frame.label.trim() || defaultFrameLabel(frame.name),
              sourcePath: frame.sourcePath,
            })),
          } : {}),
          ...(orderChanged ? { frameOrder: currentSurvivingOrder } : {}),
        });
        onSaved(result.item);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  const sizeError = compareTooLarge
    ? "两张截图合计不能超过 6 MB。"
    : galleryTooMany
      ? `画廊最多支持 ${MAX_GALLERY_FRAMES} 张图片。`
      : galleryTooLarge
        ? "画廊图片合计不能超过 24 MB。"
        : "";

  const visualResetWarning = item && item.decision !== "pending" && (
    kind === "compare" ? Boolean(before || after) : galleryDiff.visualChanged
  );

  return <Modal title={item ? "编辑 UI 评审项" : "新建 UI 评审项"} width={kind === "gallery" ? 720 : 640}
    close={() => { if (!saving) close(); }}>
    <form className="form-body" onSubmit={e => { e.preventDefault(); void submit(); }}
      onDragOver={e => e.preventDefault()} onDrop={e => e.preventDefault()}
      onPaste={e => {
        const target = e.target as HTMLElement;
        const pastedFiles = e.clipboardData.files.length
          ? Array.from(e.clipboardData.files)
          : Array.from(e.clipboardData.items ?? [])
              .filter(entry => entry.kind === "file")
              .map(entry => entry.getAsFile())
              .filter((file): file is File => Boolean(file));
        if (kind === "gallery") {
          const files = pastedFiles.filter(f => f.type.startsWith("image/"));
          if (!files.length) return;
          e.preventDefault();
          void addGalleryFiles(files);
          return;
        }
        if (!e.clipboardData.files.length) return;
        e.preventDefault();
        const side = target.closest<HTMLElement>("[data-shot]")?.dataset.shot as Side | undefined;
        void loadCompare(side ?? (before && !after ? "after" : "before"), e.clipboardData.files);
      }}>
      {!item && <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-neutral-300">评审类型</span>
        <div className="ui-compare-modes" role="group" aria-label="评审类型">
          <button type="button" aria-pressed={kind === "compare"} disabled={saving}
            onClick={() => { setKind("compare"); setError(""); }}>
            <Columns2 size={14}/>Before / After 对比
          </button>
          <button type="button" aria-pressed={kind === "gallery"} disabled={saving}
            onClick={() => { setKind("gallery"); setError(""); }}>
            <Images size={14}/>多图画廊
          </button>
        </div>
      </div>}

      <label>评审标题
        <input data-autofocus required maxLength={200} value={title} disabled={saving}
          placeholder={kind === "gallery" ? "描述这组多图渲染效果" : "简要描述这次 UI 变更"}
          onChange={e => setTitle(e.target.value)}/>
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

      {kind === "compare" ? <>
        <div className="form-pair">
          {(["before", "after"] as const).map(side => {
            const label = side === "before" ? "Before" : "After";
            const image = uploads[side]?.image ?? images?.[side];
            return <section key={side} data-shot={side} className="min-w-0"
              onDragOver={e => { e.preventDefault(); setDrag(side); }}
              onDragLeave={() => setDrag(undefined)}
              onDrop={e => { e.preventDefault(); setDrag(undefined); void loadCompare(side, e.dataTransfer.files); }}>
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
                  if (e.target.files) void loadCompare(side, e.target.files);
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
      </> : <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong className="text-xs text-neutral-200">
            画廊帧 ({galleryFrames.length} / {MAX_GALLERY_FRAMES})
            {galleryFrames.length > 0 && <span className="ml-2 font-normal text-neutral-400">
              合计 {formatSizeKb(galleryBytes)} / 24 MB
            </span>}
          </strong>
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" className="secondary" disabled={saving || importingCandidates}
              aria-expanded={candidatesOpen} onClick={toggleCandidatePicker}>
              <FolderSearch size={14}/>从工作区截图候选勾选
            </button>
            <button type="button" className="secondary" disabled={saving || !!reading}
              onClick={() => galleryInput.current?.click()}>
              <ImagePlus size={14}/>选择多张图片
            </button>
          </div>
        </div>

        <input type="file" hidden multiple aria-label="画廊图片文件" accept="image/png,image/jpeg,image/webp"
          ref={el => { galleryInput.current = el; }} onChange={e => {
            if (e.target.files) void addGalleryFiles(e.target.files);
            e.target.value = "";
          }}/>

        <div tabIndex={0} role="group" aria-label="拖入或粘贴多张画廊截图" data-gallery-drop="true"
          data-dragging={galleryDrag}
          onDragOver={e => { e.preventDefault(); setGalleryDrag(true); }}
          onDragLeave={() => setGalleryDrag(false)}
          onDrop={e => { e.preventDefault(); setGalleryDrag(false); void addGalleryFiles(e.dataTransfer.files); }}
          className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-white/20 bg-neutral-900/90 px-3 py-4 text-xs text-neutral-400 focus-within:border-blue-300 data-[dragging=true]:border-blue-300 data-[dragging=true]:bg-blue-400/10">
          <ImagePlus size={20}/>
          <span>拖入多张 PNG / JPEG / WebP 截图，或直接在此按 Ctrl/⌘ + V 粘贴多张图</span>
        </div>

        {candidatesOpen && <section aria-label="工作区截图候选"
          className="rounded-lg border border-white/15 bg-neutral-900/95 p-2.5 text-xs">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="font-medium text-neutral-200">
                {browseAllWorkspace ? "仓库全部图片" : "工作区截图候选"} ({candidates.length})
              </span>
              {browseAllWorkspace && <span className="text-[11px] text-neutral-400">默认不勾选，请手动选择</span>}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {isGitWorktree && !browseAllWorkspace && candidates.length > 0 && (
                <button type="button" className="secondary" disabled={scanning || importingCandidates}
                  onClick={() => void scanWorkspaceCandidates(true)}>
                  浏览仓库全部图片
                </button>
              )}
              {isGitWorktree && browseAllWorkspace && (
                <button type="button" className="secondary" disabled={scanning || importingCandidates}
                  onClick={() => void scanWorkspaceCandidates(false)}>
                  仅看本单产物
                </button>
              )}
              <button type="button" className="secondary" disabled={scanning}
                onClick={() => void scanWorkspaceCandidates(browseAllWorkspace)}>
                <RefreshCw size={12} className={scanning ? "animate-spin" : ""}/>重新扫描
              </button>
              <button type="button" className="primary" disabled={!selectedCandidates.size || importingCandidates}
                onClick={() => void importSelectedCandidates()}>
                {importingCandidates ? "导入中…" : `导入所选 (${selectedCandidates.size})`}
              </button>
            </div>
          </div>
          {scanError && <p role="alert" className="error-text">{scanError}</p>}
          {scanning ? <div className="flex items-center gap-2 py-3 text-neutral-400">
            <LoaderCircle size={14} className="animate-spin"/>
            {browseAllWorkspace ? "正在扫描仓库全部图片…" : "正在扫描本单会话与分支改动中的截图…"}
          </div> : !candidates.length ? <div className="space-y-2 py-2 text-neutral-400">
            <p className="m-0 leading-relaxed">
              {isGitWorktree && !browseAllWorkspace
                ? "本单会话与分支改动中暂未发现新增或修改的截图（已自动过滤仓库历史静态图）。你可以直接向上方区域拖入或按 Ctrl/⌘ + V 粘贴截图，也可手动浏览仓库全部图片。"
                : "当前工作区未发现 PNG / JPEG / WebP 截图文件，可直接向上方区域拖入或粘贴截图。"}
            </p>
            {isGitWorktree && !browseAllWorkspace && (
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className="secondary" disabled={scanning || importingCandidates}
                  onClick={() => void scanWorkspaceCandidates(true)}>
                  <FolderSearch size={12}/>浏览仓库全部图片
                </button>
              </div>
            )}
          </div> : <div className="max-h-44 space-y-1 overflow-y-auto pr-1">
            {candidates.map(candidate => {
              const checked = selectedCandidates.has(candidate.id);
              const thumb = candidateThumbs[candidate.id];
              return <label key={candidate.id}
                className="flex cursor-pointer items-center gap-2.5 rounded-md border border-white/10 bg-white/[0.03] px-2 py-1.5 hover:bg-white/[0.06]">
                <input type="checkbox" checked={checked} disabled={candidate.tooLarge || importingCandidates}
                  aria-label={`选择工作区截图 ${candidate.relativePath ?? candidate.name}`}
                  onChange={() => toggleCandidateSelection(candidate.id)}/>
                <span className="flex h-9 w-12 shrink-0 items-center justify-center overflow-hidden rounded bg-black/50">
                  {thumb ? <img src={imageSource(thumb)} alt={candidate.name} className="h-full w-full object-cover"/>
                    : <Images size={14} className="text-neutral-500"/>}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-neutral-200">{candidate.name}</span>
                  <span className="block truncate font-mono text-[10px] text-neutral-400">
                    {candidate.relativePath ?? "会话图片"} · {formatSizeKb(candidate.sizeBytes)}
                  </span>
                </span>
                <span className="shrink-0 rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-neutral-300">
                  {candidate.tooLarge
                    ? "超 6MB"
                    : candidate.changedInWorktree
                      ? "工作区变更"
                      : candidate.source === "workspace" && isGitWorktree
                        ? "历史静态图"
                        : sourceLabels[candidate.source]}
                </span>
              </label>;
            })}
          </div>}
        </section>}

        {galleryFrames.length > 0 && <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1" aria-label="已添加画廊帧">
          {galleryFrames.map((frame, index) => <div key={frame.key}
            className="flex items-center gap-2 rounded-lg border border-white/10 bg-neutral-900/90 p-2">
            <span className="w-5 shrink-0 text-center font-mono text-[11px] text-neutral-400">#{index + 1}</span>
            <span className="flex h-10 w-14 shrink-0 items-center justify-center overflow-hidden rounded bg-black/60">
              {frame.image ? <img src={imageSource(frame.image)} alt={frame.label} className="h-full w-full object-cover"/>
                : <Images size={14} className="text-neutral-500"/>}
            </span>
            <div className="min-w-0 flex-1">
              <input value={frame.label} maxLength={120} disabled={saving}
                aria-label={`第 ${index + 1} 帧标签`} placeholder="输入帧标签"
                className="h-7 w-full rounded border border-white/15 bg-neutral-950 px-2 text-xs text-neutral-100"
                onChange={e => updateGalleryFrameLabel(frame.key, e.target.value)}/>
              <span className="mt-0.5 block truncate font-mono text-[10px] text-neutral-400">
                {frame.sourcePath ?? frame.name} · {formatSizeKb(frame.sizeBytes)}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <IconButton label={`上移第 ${index + 1} 帧`} disabled={saving || index === 0}
                onClick={() => moveGalleryFrame(index, -1)}><ArrowUp size={13}/></IconButton>
              <IconButton label={`下移第 ${index + 1} 帧`} disabled={saving || index === galleryFrames.length - 1}
                onClick={() => moveGalleryFrame(index, 1)}><ArrowDown size={13}/></IconButton>
              <IconButton label={`移除第 ${index + 1} 帧`} disabled={saving || (Boolean(item) && galleryFrames.length <= 1)}
                onClick={() => removeGalleryFrame(frame.key)}><Trash2 size={13}/></IconButton>
            </div>
          </div>)}
        </div>}
      </div>}

      {visualResetWarning && <p className="text-xs text-amber-200">
        {kind === "compare" ? "更换截图后将清除原决策和意见，重新进入待评审。" : "增删或调整截图顺序后将清除原决策和意见，重新进入待评审。"}
      </p>}
      {(sizeError || error) && <p className="error-text" role="alert">{sizeError || error}</p>}
      <footer>
        {loadDemo && !item && !title && !description && !ticketId && !before && !after && !galleryFrames.length &&
          <button className="secondary mr-auto" type="button" disabled={saving || !!reading} onClick={() => void submit(true)}>
            <Sparkles size={14}/>载入内置示例
          </button>}
        <button className="secondary" type="button" disabled={saving} onClick={close}>取消</button>
        <button className="primary" disabled={!canSubmit}>
          {saving ? "保存中…" : reading || importingCandidates ? "读取中…" : item ? "保存修改" : "创建评审项"}
        </button>
      </footer>
    </form>
  </Modal>;
}
