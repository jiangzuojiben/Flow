import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Maximize, Minimize, ZoomIn, ZoomOut } from "lucide-react";
import { inputMethodActive } from "./inputMethod";
import type { PreviewItem } from "./media";
import { useDismissOnNotice } from "./notifications";
import { IconButton, Modal } from "./ui";
import "./media.css";

type Size = { width: number; height: number };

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
        e.target instanceof HTMLMediaElement) return;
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
