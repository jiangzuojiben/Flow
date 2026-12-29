import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ChevronLeft, ChevronRight, Expand, Film, Grid2x2, ImageOff, Maximize2, Minimize2,
  Minus, Plus, RotateCcw,
} from "lucide-react";
import type { ChatImage, UiReviewFrameImage, UiReviewItemRecord, UiReviewKind } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { Modal } from "../../workbench/ui";
import { UiCompareCanvas } from "./UiCompareCanvas";
import "./uiReview.css";

export type VisualImage = ChatImage | string | null;

export interface UiVisualFrame {
  id: string;
  label: string;
  name?: string;
  sourcePath?: string;
  badge?: string;
  image?: VisualImage;
}

export type GalleryViewMode = "filmstrip" | "grid";

export interface UiVisualReviewStageProps {
  kind: UiReviewKind;
  before?: VisualImage;
  after?: VisualImage;
  frames?: UiVisualFrame[];
  initialGalleryMode?: GalleryViewMode;
  loading?: boolean;
  failed?: boolean;
  onRetry?: () => void;
  className?: string;
}

export interface UiGalleryLightboxProps {
  frames: UiVisualFrame[];
  activeIndex: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  title?: string;
  extraActions?: (frame: UiVisualFrame, index: number) => ReactNode;
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const MAX_ZOOM = 6;

export function resolveVisualImageSrc(image?: VisualImage): string | undefined {
  if (!image) return undefined;
  return typeof image === "string" ? image : `data:${image.mime};base64,${image.base64}`;
}

/**
 * Fetches all frame image payloads for a UI review item (both compare and gallery).
 * Keeps metadata labels in sync with snapshot updates without re-reading image bytes.
 */
export function useReviewFrames(item?: UiReviewItemRecord) {
  const dispatch = useFlowStore(s => s.dispatchCommand);
  const [rawFrames, setRawFrames] = useState<UiReviewFrameImage[]>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { id: itemId, ticketId, projectId } = item ?? {};
  const framesKey = item?.frames.map(f => f.id).join(",") ?? "";

  useLayoutEffect(() => {
    setRawFrames(undefined);
    setFailed(false);
    if (!projectId || !itemId || !framesKey) return;
    let active = true;
    dispatch({ type: "uiReview.image.read", projectId, itemId, ticketId })
      .then(result => {
        if (!active) return;
        if (result.images?.length) setRawFrames(result.images);
        else setFailed(true);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => { active = false; };
  }, [projectId, itemId, ticketId, framesKey, attempt, dispatch]);

  const frames = useMemo(() => {
    if (!rawFrames || !item) return rawFrames;
    const metaById = new Map(item.frames.map(f => [f.id, f]));
    return rawFrames.map(frame => {
      const meta = metaById.get(frame.id);
      if (!meta) return frame;
      return {
        ...frame,
        label: meta.label,
        sourcePath: meta.sourcePath,
      };
    });
  }, [rawFrames, item]);

  const before = useMemo(() => {
    if (!frames || !item || item.kind !== "compare") return undefined;
    return frames.find(f => f.id === item.before?.id)?.image ?? frames[0]?.image;
  }, [frames, item]);

  const after = useMemo(() => {
    if (!frames || !item || item.kind !== "compare") return undefined;
    return frames.find(f => f.id === item.after?.id)?.image ?? frames[1]?.image;
  }, [frames, item]);

  const loading = Boolean(item && !frames && !failed);
  return {
    frames,
    before,
    after,
    loading,
    failed,
    retry: () => setAttempt(n => n + 1),
  };
}

export function UiGalleryLightbox({
  frames,
  activeIndex,
  onIndexChange,
  onClose,
  title,
  extraActions,
}: UiGalleryLightboxProps) {
  const safeIndex = clamp(activeIndex, 0, Math.max(0, frames.length - 1));
  const current = frames[safeIndex];
  const src = resolveVisualImageSrc(current?.image);
  const [zoom, setZoom] = useState<number>(1);

  useEffect(() => {
    setZoom(1);
  }, [safeIndex, src]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (safeIndex > 0) onIndexChange(safeIndex - 1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        if (safeIndex < frames.length - 1) onIndexChange(safeIndex + 1);
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        setZoom(z => clamp(Number((z * 1.25).toFixed(2)), 0.25, MAX_ZOOM));
      } else if (e.key === "-") {
        e.preventDefault();
        setZoom(z => clamp(Number((z / 1.25).toFixed(2)), 0.25, MAX_ZOOM));
      } else if (e.key === "0") {
        e.preventDefault();
        setZoom(1);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [safeIndex, frames.length, onIndexChange]);

  if (!current) return null;
  const heading = title ?? `大图灯箱 · ${current.label}`;

  return <Modal title={heading} width={1040} close={onClose}>
    <div className="ui-lightbox" data-visual-lightbox="true">
      <div className="ui-lightbox-bar">
        <div className="ui-lightbox-meta">
          <span className="ui-lightbox-index">{safeIndex + 1} / {frames.length}</span>
          <strong className="truncate">{current.label}</strong>
          {current.badge && <span className="ui-gallery-badge">{current.badge}</span>}
          {current.sourcePath && <code className="truncate" title={current.sourcePath}>{current.sourcePath}</code>}
        </div>
        <div className="ui-lightbox-actions">
          <button type="button" className="secondary" aria-label="缩小灯箱图像" disabled={zoom <= 0.25}
            onClick={() => setZoom(z => clamp(Number((z / 1.25).toFixed(2)), 0.25, MAX_ZOOM))}>
            <Minus size={14}/>
          </button>
          <button type="button" className="secondary" aria-label="重置缩放" onClick={() => setZoom(1)}>
            {Math.round(zoom * 100)}%
          </button>
          <button type="button" className="secondary" aria-label="放大灯箱图像" disabled={zoom >= MAX_ZOOM}
            onClick={() => setZoom(z => clamp(Number((z * 1.25).toFixed(2)), 0.25, MAX_ZOOM))}>
            <Plus size={14}/>
          </button>
          {extraActions?.(current, safeIndex)}
        </div>
      </div>

      <div className="ui-lightbox-stage">
        {frames.length > 1 && <button type="button" className="ui-lightbox-nav prev" aria-label="上一帧"
          disabled={safeIndex <= 0} onClick={() => onIndexChange(safeIndex - 1)}>
          <ChevronLeft size={20}/>
        </button>}
        <div className="ui-lightbox-canvas">
          {src ? <img src={src} alt={current.label} draggable={false}
            style={{ transform: zoom === 1 ? undefined : `scale(${zoom})` }}/>
            : <div className="ui-gallery-empty"><ImageOff size={24}/>暂无图像预览</div>}
        </div>
        {frames.length > 1 && <button type="button" className="ui-lightbox-nav next" aria-label="下一帧"
          disabled={safeIndex >= frames.length - 1} onClick={() => onIndexChange(safeIndex + 1)}>
          <ChevronRight size={20}/>
        </button>}
      </div>

      {frames.length > 1 && <div className="ui-lightbox-strip" role="list" aria-label="灯箱缩略图条">
        {frames.map((frame, index) => {
          const thumbSrc = resolveVisualImageSrc(frame.image);
          const active = index === safeIndex;
          return <button key={frame.id} type="button" role="listitem"
            className="ui-filmstrip-thumb" aria-current={active ? "true" : undefined}
            title={`${index + 1}. ${frame.label}`} onClick={() => onIndexChange(index)}>
            <span className="ui-filmstrip-box">
              {thumbSrc ? <img src={thumbSrc} alt={frame.label} draggable={false}/> : <ImageOff size={14}/>}
              <span className="ui-filmstrip-num">{index + 1}</span>
            </span>
            <span className="ui-filmstrip-label">{frame.label}</span>
          </button>;
        })}
      </div>}
    </div>
  </Modal>;
}

function UiGalleryCanvas({
  frames,
  initialMode = "filmstrip",
}: {
  frames: UiVisualFrame[];
  initialMode?: GalleryViewMode;
}) {
  const root = useRef<HTMLElement>(null);
  const [viewMode, setViewMode] = useState<GalleryViewMode>(initialMode);
  const [activeIndex, setActiveIndex] = useState(0);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [zoom, setZoom] = useState<number>(1);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);

  const frameSignature = frames.map(f => f.id).join(",");
  useLayoutEffect(() => {
    setActiveIndex(prev => clamp(prev, 0, Math.max(0, frames.length - 1)));
  }, [frameSignature, frames.length]);

  const safeIndex = clamp(activeIndex, 0, Math.max(0, frames.length - 1));
  const current = frames[safeIndex];
  const currentSrc = resolveVisualImageSrc(current?.image);

  useLayoutEffect(() => {
    setZoom(1);
    setNaturalSize(null);
  }, [current?.id, currentSrc]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || lightboxOpen) return;
      const el = root.current;
      if (!el || !el.getClientRects().length || el.closest("[inert]")) return;
      if (e.target instanceof Element && e.target !== document.body && !el.contains(e.target)) return;
      if (e.key === "1") {
        e.preventDefault();
        setViewMode("filmstrip");
      } else if (e.key === "2") {
        e.preventDefault();
        setViewMode("grid");
      } else if (e.key === "Escape" && expanded) {
        e.preventDefault();
        void toggleFullscreen();
      }
    }
    function onFullscreenChange() {
      setExpanded(document.fullscreenElement === root.current);
    }
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
    };
  }, [expanded, lightboxOpen]);

  async function toggleFullscreen() {
    const el = root.current!;
    if (document.fullscreenElement === el) await document.exitFullscreen();
    else if (expanded) setExpanded(false);
    else {
      try { await el.requestFullscreen(); }
      catch { setExpanded(true); }
    }
  }

  const fullscreenLabel = expanded ? "退出全屏" : "全屏展开";

  return <section ref={root} className="ui-gallery" data-expanded={expanded} aria-label="UI 多图画廊">
    <div className="ui-compare-tools">
      <div className="ui-compare-modes" role="group" aria-label="画廊视图模式">
        <button type="button" aria-pressed={viewMode === "filmstrip"} aria-label="胶片条视图"
          title="胶片条视图 [1]" onClick={() => setViewMode("filmstrip")}>
          <Film size={15}/>胶片条<kbd>1</kbd>
        </button>
        <button type="button" aria-pressed={viewMode === "grid"} aria-label="网格总览"
          title="网格总览 [2]" onClick={() => setViewMode("grid")}>
          <Grid2x2 size={15}/>网格总览<kbd>2</kbd>
        </button>
        <button type="button" aria-label="大图灯箱" title="打开大图灯箱预览"
          disabled={!frames.length} onClick={() => setLightboxOpen(true)}>
          <Expand size={15}/>大图灯箱
        </button>
      </div>

      <div className="ui-compare-zoom" role="group" aria-label="画廊控制">
        {frames.length > 0 && <span className="ui-gallery-counter" aria-live="polite">
          {safeIndex + 1} / {frames.length}
        </span>}
        {viewMode === "filmstrip" && <>
          <button type="button" aria-label="上一帧" title="上一帧" disabled={safeIndex <= 0}
            onClick={() => setActiveIndex(safeIndex - 1)}><ChevronLeft size={15}/></button>
          <button type="button" aria-label="下一帧" title="下一帧" disabled={safeIndex >= frames.length - 1}
            onClick={() => setActiveIndex(safeIndex + 1)}><ChevronRight size={15}/></button>
          <button type="button" aria-label="缩小" title="缩小" disabled={!currentSrc || zoom <= 0.25}
            onClick={() => setZoom(z => clamp(Number((z / 1.25).toFixed(2)), 0.25, MAX_ZOOM))}><Minus size={15}/></button>
          <button type="button" className="ui-compare-percent" aria-label="重置缩放" title="重置为 100%"
            disabled={!currentSrc} onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
          <button type="button" aria-label="放大" title="放大" disabled={!currentSrc || zoom >= MAX_ZOOM}
            onClick={() => setZoom(z => clamp(Number((z * 1.25).toFixed(2)), 0.25, MAX_ZOOM))}><Plus size={15}/></button>
          <button type="button" aria-label="复位" title="复位缩放" disabled={!currentSrc || zoom === 1}
            onClick={() => setZoom(1)}><RotateCcw size={15}/></button>
        </>}
        <button type="button" aria-label={fullscreenLabel} title={fullscreenLabel} onClick={() => void toggleFullscreen()}>
          {expanded ? <Minimize2 size={15}/> : <Maximize2 size={15}/>}
        </button>
      </div>
    </div>

    {!frames.length ? <div className="ui-gallery-empty-stage">
      <ImageOff size={24}/>暂无画廊图像
    </div> : viewMode === "filmstrip" ? <div className="ui-gallery-filmstrip-layout">
      <div className="ui-gallery-stage" role="region" aria-label={`当前帧 ${current.label}`}>
        <div className="ui-gallery-stage-label">
          <span>#{safeIndex + 1}</span>
          <strong>{current.label}</strong>
          {naturalSize && <small>{naturalSize.width} × {naturalSize.height}</small>}
          {current.sourcePath && <code title={current.sourcePath}>{current.sourcePath}</code>}
        </div>
        {frames.length > 1 && <button type="button" className="ui-gallery-arrow prev" aria-label="切换到上一帧"
          disabled={safeIndex <= 0} onClick={() => setActiveIndex(safeIndex - 1)}>
          <ChevronLeft size={18}/>
        </button>}
        <div className="ui-gallery-viewport">
          {currentSrc ? <button type="button" className="ui-gallery-image-trigger"
            aria-label={`在大图灯箱查看 ${current.label}`} title="点击打开大图灯箱"
            onClick={() => setLightboxOpen(true)}>
            <img src={currentSrc} alt={current.label} draggable={false}
              style={{ transform: zoom === 1 ? undefined : `scale(${zoom})` }}
              onLoad={e => setNaturalSize({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}/>
          </button> : <div className="ui-gallery-empty"><ImageOff size={22}/>无法加载当前帧</div>}
        </div>
        {frames.length > 1 && <button type="button" className="ui-gallery-arrow next" aria-label="切换到下一帧"
          disabled={safeIndex >= frames.length - 1} onClick={() => setActiveIndex(safeIndex + 1)}>
          <ChevronRight size={18}/>
        </button>}
      </div>

      <div className="ui-filmstrip" role="list" aria-label="横向缩略图胶片条">
        {frames.map((frame, index) => {
          const thumbSrc = resolveVisualImageSrc(frame.image);
          const active = index === safeIndex;
          return <button key={frame.id} type="button" role="listitem"
            className="ui-filmstrip-thumb" aria-current={active ? "true" : undefined}
            aria-label={`选择第 ${index + 1} 帧 ${frame.label}`}
            title={frame.sourcePath ? `${frame.label}\n${frame.sourcePath}` : frame.label}
            onClick={() => setActiveIndex(index)}>
            <span className="ui-filmstrip-box">
              {thumbSrc ? <img src={thumbSrc} alt={frame.label} draggable={false}/> : <ImageOff size={15}/>}
              <span className="ui-filmstrip-num">{index + 1}</span>
            </span>
            <span className="ui-filmstrip-label">{frame.label}</span>
          </button>;
        })}
      </div>
    </div> : <div className="ui-gallery-grid" role="list" aria-label="网格总览">
      {frames.map((frame, index) => {
        const thumbSrc = resolveVisualImageSrc(frame.image);
        const active = index === safeIndex;
        return <article key={frame.id} role="listitem" className="ui-gallery-card" data-active={active}>
          <button type="button" className="ui-gallery-card-preview"
            aria-label={`在大图灯箱打开第 ${index + 1} 帧 ${frame.label}`}
            onClick={() => { setActiveIndex(index); setLightboxOpen(true); }}>
            {thumbSrc ? <img src={thumbSrc} alt={frame.label} draggable={false}/>
              : <div className="ui-gallery-empty"><ImageOff size={20}/>暂无图像</div>}
            <span className="ui-filmstrip-num">{index + 1}</span>
          </button>
          <div className="ui-gallery-card-meta">
            <button type="button" className="ui-gallery-card-title"
              onClick={() => { setActiveIndex(index); setViewMode("filmstrip"); }}
              title="切到胶片条查看此帧">
              <strong className="truncate">{frame.label}</strong>
              {frame.sourcePath && <code className="truncate" title={frame.sourcePath}>{frame.sourcePath}</code>}
            </button>
            <button type="button" className="ui-gallery-card-zoom" aria-label={`灯箱查看 ${frame.label}`}
              title="大图灯箱" onClick={() => { setActiveIndex(index); setLightboxOpen(true); }}>
              <Expand size={13}/>
            </button>
          </div>
        </article>;
      })}
    </div>}

    {lightboxOpen && <UiGalleryLightbox frames={frames} activeIndex={safeIndex}
      onIndexChange={setActiveIndex} onClose={() => setLightboxOpen(false)}/>}
  </section>;
}

export function UiVisualReviewStage({
  kind,
  before,
  after,
  frames,
  initialGalleryMode = "filmstrip",
  loading,
  failed,
  onRetry,
  className = "",
}: UiVisualReviewStageProps) {
  const resolvedBefore = before ?? (kind === "compare" ? frames?.[0]?.image : undefined);
  const resolvedAfter = after ?? (kind === "compare" ? frames?.[1]?.image : undefined);
  const galleryFrames = frames ?? [];

  return <div className={`ui-visual-stage ${className}`.trim()}>
    {kind === "gallery"
      ? <UiGalleryCanvas frames={galleryFrames} initialMode={initialGalleryMode}/>
      : <UiCompareCanvas before={resolvedBefore} after={resolvedAfter}/>}
    {(loading || failed) && <div className="ui-visual-overlay">
      {failed ? <>
        <span>截图加载失败</span>
        {onRetry && <button type="button" className="secondary" onClick={onRetry}>重试</button>}
      </> : "正在读取截图…"}
    </div>}
  </div>;
}
