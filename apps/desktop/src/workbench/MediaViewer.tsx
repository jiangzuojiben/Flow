import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, FileText, LoaderCircle, Maximize, Minimize, ZoomIn, ZoomOut } from "lucide-react";
import { inputMethodActive } from "./inputMethod";
import type { MediaItem, PreviewItem } from "./media";
import { useDismissOnNotice } from "./notifications";
import { IconButton, Modal } from "./ui";
import "./media.css";
import "./viewers/viewers.css";

const Model3DViewer = lazy(() => import("./viewers/Model3DViewer"));
const TextureViewer = lazy(() => import("./viewers/TextureViewer"));
const HtmlVisualViewer = lazy(() => import("./viewers/HtmlVisualViewer"));

type Size = { width: number; height: number };

export function PdfViewer({ item, mode = "modal" }: { item: MediaItem; mode?: "inline" | "modal" }) {
  const [blobUrl, setBlobUrl] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | undefined;
    const abort = new AbortController();
    setLoading(true);
    setError(undefined);
    setBlobUrl(undefined);

    fetch(item.src, { mode: "cors", signal: abort.signal })
      .then(async res => {
        if (!res.ok) throw new Error(`PDF 加载失败 (HTTP ${res.status})`);
        const buffer = await res.arrayBuffer();
        return new Blob([buffer], { type: "application/pdf" });
      })
      .then(blob => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setBlobUrl(objectUrl);
        setLoading(false);
      })
      .catch(err => {
        if (cancelled || abort.signal.aborted) return;
        setLoading(false);
        setError(err instanceof Error ? err.message : "PDF 预览不可用");
      });

    return () => {
      cancelled = true;
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [item.src]);

  return (
    <div className="flow-pdf-viewer" data-mode={mode}>
      {loading && (
        <div className="flow-viewer-status">
          <LoaderCircle size={18} className="animate-spin"/>
          <span>正在加载 PDF 文档…</span>
        </div>
      )}
      {error && (
        <div className="flow-viewer-status is-error" role="alert">
          <FileText size={18}/>
          <span>{error}</span>
        </div>
      )}
      {blobUrl && !error && (
        <iframe className="flow-pdf-iframe" src={blobUrl} title={item.name}/>
      )}
    </div>
  );
}

function ViewerFallback({ label }: { label: string }) {
  return (
    <div className="flow-viewer-status">
      <LoaderCircle size={18} className="animate-spin"/>
      <span>{label}</span>
    </div>
  );
}

export function MediaViewer({ items, initial = 0, close }: {
  items: PreviewItem[]; initial?: number; close: () => void;
}) {
  const [index, setIndex] = useState(initial);
  useDismissOnNotice(true, close);
  const item = items[index];
  if (!item) return null;
  const move = (step: number) => setIndex((index + items.length + step) % items.length);
  return <Modal title={item.name} width={1240} close={close} backdropClose="click">
    <MediaStage key={index} item={item} move={items.length > 1 ? move : undefined}
      navigation={items.length > 1 && <>
        <IconButton label="上一个资源" onClick={() => move(-1)}><ChevronLeft/></IconButton>
        <span aria-live="polite">{index + 1} / {items.length}</span>
        <IconButton label="下一个资源" onClick={() => move(1)}><ChevronRight/></IconButton>
      </>}/>
  </Modal>;
}

function MediaStage({ item, navigation, move }: {
  item: PreviewItem; navigation: ReactNode; move?: (step: number) => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const anchor = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [natural, setNatural] = useState<Size>();
  const [viewport, setViewport] = useState<Size>();
  const [scale, setScale] = useState<number>();
  const fit = natural && viewport ? Math.min(viewport.width / natural.width, viewport.height / natural.height, 1) : 1;
  const zoom = scale ?? fit;
  const ready = item.kind === "image" && natural && viewport && !failed;
  const pannable = ready && (natural.width * zoom > viewport.width + .5 || natural.height * zoom > viewport.height + .5);
  const crossOrigin = item.kind !== "text" && item.workspace ? "anonymous" : undefined;

  function change(next?: number, point?: { clientX: number; clientY: number }) {
    const el = stage.current;
    if (!el || !natural) return;
    const bounds = el.getBoundingClientRect();
    const left = point ? point.clientX - bounds.left : el.clientWidth / 2;
    const top = point ? point.clientY - bounds.top : el.clientHeight / 2;
    anchor.current = {
      left, top,
      x: (el.scrollLeft + left - Math.max(0, (el.clientWidth - natural.width * zoom) / 2)) / zoom,
      y: (el.scrollTop + top - Math.max(0, (el.clientHeight - natural.height * zoom) / 2)) / zoom,
    };
    setScale(next === undefined ? undefined : Math.min(8, Math.max(Math.min(fit, .1), next)));
  }

  useLayoutEffect(() => {
    const el = stage.current!;
    el.focus({ preventScroll: true });
    if (item.kind !== "image") return;
    // The child's layout effect runs before the parent calls showModal().
    // Wait for a real layout instead of briefly fitting to a zero-sized box.
    const measure = () => {
      const width = el.clientWidth, height = el.clientHeight;
      if (width && height) setViewport({ width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [item.kind]);
  useLayoutEffect(() => {
    const el = stage.current!;
    const a = anchor.current;
    if (a) {
      el.scrollLeft = a.x * zoom - a.left;
      el.scrollTop = a.y * zoom - a.top;
      anchor.current = null;
    }
    if (!ready) return;
    const wheel = (e: WheelEvent) => {
      if (!e.deltaY) return;
      e.preventDefault();
      change(zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2), e);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [zoom, ready, fit]);

  return <div className="media-viewer" onKeyDown={e => {
    if (inputMethodActive(e.nativeEvent) || e.ctrlKey || e.altKey || e.metaKey ||
        e.target instanceof HTMLMediaElement ||
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLSelectElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLIFrameElement) return;
    if (move && (e.key === "ArrowLeft" || e.key === "ArrowRight")) move(e.key === "ArrowLeft" ? -1 : 1);
    else if (ready && (e.key === "+" || e.key === "=")) change(zoom * 1.25);
    else if (ready && e.key === "-") change(zoom / 1.25);
    else if (ready && e.key === "0") change();
    else return;
    e.preventDefault();
  }}>
    <div className="media-stage" ref={stage} tabIndex={-1} data-autofocus data-kind={item.kind}
      data-pan={!!pannable}
      onPointerDown={e => {
        if (!pannable || e.button !== 0 || e.target === e.currentTarget && e.pointerType !== "touch") return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX + e.currentTarget.scrollLeft, y: e.clientY + e.currentTarget.scrollTop };
      }}
      onPointerMove={e => {
        if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        e.currentTarget.scrollLeft = drag.current.x - e.clientX;
        e.currentTarget.scrollTop = drag.current.y - e.clientY;
      }}
      onLostPointerCapture={() => { drag.current = null; }}>
      {failed ? <p role="alert">无法预览，请检查文件是否存在或浏览器是否支持该格式。</p> :
        item.kind === "image" ? <img className="image-preview" crossOrigin={crossOrigin}
          referrerPolicy="no-referrer" src={item.src} alt={item.name} draggable={false}
          style={ready ? { width: natural.width * zoom, height: natural.height * zoom } : { maxWidth: "100%", maxHeight: "100%" }}
          onLoad={e => setNatural({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
          onError={() => setFailed(true)} onDoubleClick={e => change(scale === undefined ? (fit < 1 ? 1 : 2) : undefined, e)}/> :
        item.kind === "video" ? <video controls playsInline preload="metadata" aria-label={item.name}
          crossOrigin={crossOrigin} src={item.src} onError={() => setFailed(true)}/> :
        item.kind === "audio" ? <audio controls preload="metadata" aria-label={item.name}
          crossOrigin={crossOrigin} src={item.src} onError={() => setFailed(true)}/> :
        item.kind === "model3d" ? <Suspense fallback={<ViewerFallback label="正在初始化 3D 预览器…"/>}>
          <Model3DViewer item={item} mode="modal"/>
        </Suspense> :
        item.kind === "texture" ? <Suspense fallback={<ViewerFallback label="正在初始化贴图预览器…"/>}>
          <TextureViewer item={item} mode="modal"/>
        </Suspense> :
        item.kind === "html" ? <Suspense fallback={<ViewerFallback label="正在加载 HTML 沙箱预览…"/>}>
          <HtmlVisualViewer item={item} mode="modal"/>
        </Suspense> :
        item.kind === "pdf" ? <PdfViewer item={item} mode="modal"/> :
        item.kind === "text" && <pre>{item.text || "空文件"}</pre>}
    </div>
    {(navigation || ready) && <div className="media-toolbar">
      {navigation}
      {navigation && ready && <i/>}
      {ready && <>
        <IconButton label="缩小" disabled={zoom <= Math.min(.1, fit)} onClick={() => change(zoom / 1.25)}><ZoomOut/></IconButton>
        <button type="button" title="原始大小" aria-label="原始大小" onClick={() => change(1)}>{Math.round(zoom * 100)}%</button>
        <IconButton label="放大" disabled={zoom >= 8} onClick={() => change(zoom * 1.25)}><ZoomIn/></IconButton>
        <IconButton label="适应窗口" onClick={() => change()}>{scale === undefined ? <Minimize/> : <Maximize/>}</IconButton>
      </>}
    </div>}
  </div>;
}
