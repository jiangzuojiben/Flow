import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import {
  Columns2, GalleryHorizontalEnd, ImageOff, Maximize2, Minimize2, Minus, MoveHorizontal,
  Plus, RotateCcw, SquareSplitHorizontal,
} from "lucide-react";
import type { ChatImage } from "@flow/shared";
import "./uiReview.css";

type Screenshot = ChatImage | string | null;
export interface UiCompareCanvasProps {
  before?: Screenshot;
  after?: Screenshot;
}

const modes = [
  { id: "side", label: "Side by side", icon: Columns2, hint: "拖动同步平移 · 滚轮缩放" },
  { id: "slider", label: "Slider", icon: SquareSplitHorizontal, hint: "拖动分割线 · ← → 微调" },
  { id: "flip", label: "Flip", icon: GalleryHorizontalEnd, hint: "点击或按 Space 切换 · 长按预览" },
] as const;
type Mode = typeof modes[number];
type Size = { width: number; height: number };
const origin = { x: 0, y: 0 };
const holdTime = 250;
const maxZoom = 8;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

function useScreenshot(label: string, image?: Screenshot) {
  const src = useMemo(() => typeof image === "string" ? image
    : image && `data:${image.mime};base64,${image.base64}`, [image]);
  const [size, setSize] = useState<Size | null>();
  useLayoutEffect(() => setSize(undefined), [src]);
  const status = !src ? "暂无图片" : size === null ? "加载失败" : !size ? "加载中…" : "";
  const content = src && size !== null && <img src={src} alt={label} draggable={false} hidden={!size}
    onLoad={({ currentTarget }) => setSize({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })}
    onError={() => setSize(null)}/>;
  return { label, src, size, status, content };
}

function Divider({ value, change }: { value: number; change: (value: number) => void }) {
  const handle = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => handle.current?.focus({ preventScroll: true }), []);
  return <div ref={handle} className="ui-compare-divider" role="slider" tabIndex={0} aria-label="Before 显示比例"
    aria-valuemin={0} aria-valuemax={100} aria-valuenow={value} aria-valuetext={value + "%"}
    style={{ left: value + "%" }} title="拖动分割线 · 方向键微调 · 双击居中"
    onPointerDown={e => {
      e.stopPropagation();
      if (e.button !== 0 || !e.isPrimary) return;
      e.currentTarget.focus({ preventScroll: true });
      e.currentTarget.setPointerCapture(e.pointerId);
    }}
    onPointerMove={e => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
      const rect = e.currentTarget.parentElement!.getBoundingClientRect();
      const percent = (e.clientX - rect.left) / rect.width * 100;
      change(clamp(Math.round(percent * 10) / 10, 0, 100));
    }}
    onDoubleClick={() => change(50)}
    onKeyDown={e => {
      const step = e.shiftKey ? 10 : 1;
      const positions: Record<string, number> = {
        ArrowLeft: value - step, ArrowRight: value + step, ArrowDown: value - step, ArrowUp: value + step,
        Home: 0, End: 100,
      };
      if (positions[e.key] === undefined || e.altKey || e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      change(clamp(positions[e.key], 0, 100));
    }}>
    <span><MoveHorizontal size={18}/></span>
  </div>;
}

export function UiCompareCanvas({ before, after }: UiCompareCanvasProps) {
  const root = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const left = useScreenshot("Before", before);
  const right = useScreenshot("After", after);
  const [mode, setMode] = useState<Mode>(modes[0]);
  const [split, setSplit] = useState(50);
  const [showAfter, setShowAfter] = useState(false);
  const [preview, setPreview] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<number | null>(null);
  const [pan, setPan] = useState(origin);
  const drag = useRef<{
    id: number; x: number; y: number; ratio: number; moved: boolean; timer?: number;
  } | null>(null);
  const space = useRef<number | null>(null);
  const sideBySide = mode.id === "side";
  const flip = mode.id === "flip";
  const visible = showAfter !== preview ? right : left;

  useLayoutEffect(() => {
    const el = stage.current!;
    const measure = () => setViewport({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Both layers share a pixel origin, including the empty area of a smaller screenshot.
  const width = Math.max(left.size?.width ?? 0, right.size?.width ?? 0);
  const height = Math.max(left.size?.height ?? 0, right.size?.height ?? 0);
  const mismatch = left.size && right.size &&
    (left.size.width !== right.size.width || left.size.height !== right.size.height);
  const paneWidth = viewport.width / (sideBySide ? 2 : 1);
  const fit = width ? Math.min(1, Math.max(1, paneWidth - 40) / width, Math.max(1, viewport.height - 96) / height) : 1;
  const scale = zoom ?? fit;
  const minZoom = Math.min(0.1, fit / 2);
  const limitX = Math.max(0, (paneWidth + width * scale) / 2 - 48);
  const limitY = Math.max(0, (viewport.height + height * scale) / 2 - 48);
  const x = clamp(pan.x, -limitX, limitX);
  const y = clamp(pan.y, -limitY, limitY);
  const transform = `translate(-50%, -50%) translate(${x}px, ${y}px) scale(${scale})`;

  function zoomTo(next: number, cx = 0, cy = 0) {
    const target = clamp(next, minZoom, maxZoom);
    const ratio = target / scale;
    setZoom(target);
    setPan({ x: cx + (x - cx) * ratio, y: cy + (y - cy) * ratio });
  }

  useEffect(() => {
    const el = stage.current!;
    function wheel(e: WheelEvent) {
      if (!width || !e.deltaY || drag.current) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const px = (e.clientX - rect.left) * el.clientWidth / rect.width;
      const py = (e.clientY - rect.top) * el.clientHeight / rect.height;
      const center = sideBySide && px >= paneWidth ? 1.5 : 0.5;
      zoomTo(scale * Math.exp(clamp(-e.deltaY / 500, -0.4, 0.4)), px - paneWidth * center, py - el.clientHeight / 2);
    }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [sideBySide, paneWidth, scale, x, y, minZoom, width]);

  function cancelGesture() {
    window.clearTimeout(drag.current?.timer);
    drag.current = null;
    space.current = null;
    setPreview(false);
  }
  function reset() {
    cancelGesture();
    setZoom(null);
    setPan(origin);
    setSplit(50);
    setShowAfter(false);
  }
  useLayoutEffect(reset, [left.src, right.src]);

  function selectMode(next: Mode) {
    cancelGesture();
    setMode(next);
    const target = next.id === "slider" ? stage.current?.querySelector<HTMLElement>('[role="slider"]') : stage.current;
    target?.focus({ preventScroll: true });
  }
  useEffect(() => {
    function keyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const el = root.current!;
      if (e.target instanceof Element && e.target !== document.body && !el.contains(e.target)) return;
      if (!el.getClientRects().length || el.closest("[inert]")) return;
      const next = modes.find((_, i) => e.key === String(i + 1));
      if (next) {
        e.preventDefault();
        if (!e.repeat) selectMode(next);
      } else if (flip && e.key === " " && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        if (e.repeat || drag.current) return;
        space.current = e.timeStamp;
        setPreview(true);
      } else if (expanded && e.key === "Escape") {
        e.preventDefault();
        if (!e.repeat) void toggleFullscreen();
      }
    }
    function keyUp(e: KeyboardEvent) {
      if (e.key !== " " || space.current === null) return;
      if (e.timeStamp - space.current < holdTime) setShowAfter(value => !value);
      cancelGesture();
    }
    function fullscreenChange() { setExpanded(document.fullscreenElement === root.current); }
    window.addEventListener("keydown", keyDown);
    window.addEventListener("keyup", keyUp);
    window.addEventListener("blur", cancelGesture);
    document.addEventListener("fullscreenchange", fullscreenChange);
    return () => {
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("keyup", keyUp);
      window.removeEventListener("blur", cancelGesture);
      document.removeEventListener("fullscreenchange", fullscreenChange);
      window.clearTimeout(drag.current?.timer);
    };
  }, [flip, expanded]);

  async function toggleFullscreen() {
    const el = root.current!;
    if (document.fullscreenElement === el) await document.exitFullscreen();
    else if (expanded) setExpanded(false);
    else {
      try { await el.requestFullscreen(); }
      catch { setExpanded(true); } // Embedded hosts may only allow filling the workbench.
    }
  }

  function pointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || !e.isPrimary || space.current !== null) return;
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    const ratio = e.currentTarget.clientWidth / e.currentTarget.getBoundingClientRect().width;
    drag.current = { id: e.pointerId, x: e.clientX * ratio - x, y: e.clientY * ratio - y, ratio, moved: false };
    if (flip) drag.current.timer = window.setTimeout(() => setPreview(true), holdTime);
  }
  function pointerMove(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const next = { x: e.clientX * d.ratio - d.x, y: e.clientY * d.ratio - d.y };
    if (!d.moved && Math.hypot(next.x - x, next.y - y) < 4) return;
    d.moved = true;
    window.clearTimeout(d.timer);
    setPan(next);
  }
  function pointerUp(e: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== e.pointerId) return;
    if (flip && !drag.current.moved && !preview) setShowAfter(value => !value);
    cancelGesture();
  }

  const fullscreenLabel = expanded ? "退出全屏" : "全屏展开";
  return <section ref={root} className="ui-compare" data-expanded={expanded} aria-label="UI 视觉对比">
    <div className="ui-compare-tools">
      <div className="ui-compare-modes" role="group" aria-label="对比模式">
        {modes.map(({ id, icon: Icon, label }, i) =>
          <button key={id} type="button" aria-label={label} aria-keyshortcuts={String(i + 1)}
            aria-pressed={mode.id === id} title={`${label} [${i + 1}]`} onClick={() => selectMode(modes[i])}>
            <Icon size={15}/>{label}<kbd>{i + 1}</kbd>
          </button>)}
      </div>
      <div className="ui-compare-zoom" role="group" aria-label="画布视图">
        <button type="button" aria-label="缩小" title="缩小" disabled={!width || scale <= minZoom}
          onClick={() => zoomTo(scale / 1.25)}><Minus size={15}/></button>
        <button type="button" className="ui-compare-percent" title="原始尺寸 (100%)" aria-label="原始尺寸 (100%)"
          disabled={!width} onClick={() => zoomTo(1)}>{scale < 0.01 ? "<1" : Math.round(scale * 100)}%</button>
        <button type="button" aria-label="放大" title="放大" disabled={!width || scale >= maxZoom}
          onClick={() => zoomTo(scale * 1.25)}><Plus size={15}/></button>
        <button type="button" title="适应画布" aria-pressed={zoom === null && !x && !y}
          onClick={() => { setZoom(null); setPan(origin); }}>Fit</button>
        <button type="button" aria-label="复位" title="复位" onClick={reset}><RotateCcw size={15}/></button>
        <button type="button" aria-label={fullscreenLabel} title={fullscreenLabel} onClick={toggleFullscreen}>
          {expanded ? <Minimize2 size={15}/> : <Maximize2 size={15}/>}
        </button>
      </div>
    </div>
    <div ref={stage} className="ui-compare-stage" data-mode={mode.id} tabIndex={0}
      role={flip ? "button" : "group"} aria-label={flip ? `正在显示 ${visible.label}，切换图片` : mode.label}
      onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp}
      onLostPointerCapture={e => { if (drag.current?.id === e.pointerId) cancelGesture(); }}
      onKeyDown={e => { if (flip && e.key === "Enter" && !e.repeat) setShowAfter(value => !value); }}
      onClick={e => { if (flip && e.detail === 0) setShowAfter(value => !value); }}>
      {[left, right].map((shot, index) => {
        const hidden = flip && visible !== shot;
        const clipPath = mode.id === "slider" ? index ? `inset(0 0 0 ${split}%)` : `inset(0 ${100 - split}% 0 0)` : undefined;
        return <div key={shot.label} className="ui-compare-pane" data-side={shot.label} aria-hidden={hidden}>
          <div className="ui-compare-layer" style={{ clipPath }}>
            <div className="ui-compare-frame" data-mismatch={mismatch} style={{ width, height, transform }}>
              {shot.content}
            </div>
            {shot.status && <div className="ui-compare-empty"
              style={mode.id === "slider" ? { left: (index * 50 + split / 2) + "%" } : undefined}>
              <ImageOff size={21}/>{shot.label} · {shot.status}
            </div>}
          </div>
          <div className="ui-compare-label">
            {shot.label}<span>{shot.size ? `${shot.size.width} × ${shot.size.height}` : shot.status}</span>
          </div>
        </div>;
      })}
      {mode.id === "slider" && <Divider value={split} change={setSplit}/>}
      <div className="ui-compare-hint">{mismatch && <span>尺寸不同，左上对齐</span>}{mode.hint}</div>
    </div>
  </section>;
}
