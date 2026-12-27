import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import type { WebviewTag } from "electron";
import { Scan } from "lucide-react";
import { flow, notice, selected } from "./actions";
import { captureBounds, localPoint, selection, type Point } from "./screenshot";
import { ScreenshotEditor } from "./ScreenshotEditor";
import "./screenshot.css";

type Props = { wtId: string; id: string; url: string; guest: () => WebviewTag | undefined; close: () => void };
type Capture = { image: HTMLImageElement; scale: number; viewId: number };
type Drag = {
  pointer: number; start: Point; frame: DOMRect; zoom: number; scale: number; guestZoom: number; viewId: number;
};

const changed = "网页或缩放已变化，请重新框选。";
const failed = "无法截取此区域，请重新框选或刷新网页后重试。";

export function ScreenshotPicker({ wtId, id, url, guest, close }: Props) {
  const cover = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | undefined>(undefined);
  const [box, setBox] = useState<ReturnType<typeof selection>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [capture, setCapture] = useState<Capture>();

  useLayoutEffect(() => { if (!capture) cover.current?.focus({ preventScroll: true }); }, [capture]);

  // Only the webview mounted beside this overlay can be captured. Never look
  // up a window by a caller-provided ID or read from the host's screen.
  const source = () => {
    const { wt, tab } = selected();
    const view = guest();
    if (!cover.current || !view?.isConnected || view.ownerDocument !== document ||
        view.parentElement !== cover.current.parentElement || view.partition !== "flow-preview-" + wtId ||
        flow().activeNav !== "workspace" || wt?.id !== wtId || tab?.kind !== "browser" || tab.id !== id ||
        !/^https?:\/\//i.test(url) || view.getURL() !== url || view.isLoadingMainFrame()) throw new Error(changed);
    return view;
  };
  const start = (e: PointerEvent) => {
    if (busy || drag.current || e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    try {
      const view = source(), frame = view.getBoundingClientRect();
      const point = localPoint(e, frame);
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = {
        pointer: e.pointerId, start: point, frame, zoom: window.flowDesktop!.getWindowZoom(),
        scale: devicePixelRatio, guestZoom: view.getZoomFactor(), viewId: view.getWebContentsId(),
      };
      setError("");
      setBox(selection(point, point));
    } catch { setError(failed); }
  };
  const finish = async (e: PointerEvent) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    drag.current = undefined;
    const area = selection(d.start, localPoint(e, d.frame));
    const check = () => {
      const view = source(), frame = view.getBoundingClientRect();
      if (view.getWebContentsId() !== d.viewId || view.getZoomFactor() !== d.guestZoom ||
          d.zoom !== window.flowDesktop!.getWindowZoom() || d.scale !== devicePixelRatio ||
          d.frame.width !== frame.width || d.frame.height !== frame.height ||
          d.frame.left !== frame.left || d.frame.top !== frame.top) throw new Error(changed);
      return view;
    };
    let bounds;
    try { bounds = captureBounds(area, d.frame, d.zoom, d.scale); }
    catch (err) { setError((err as Error).message); setBox(undefined); return; }
    setBox(area);
    setBusy(true);
    const timeout = setTimeout(() => { if (cover.current) { close(); notice(failed); } }, 10_000);
    try {
      const png = await check().capturePage(bounds);
      check();
      // Refuse an unexpected full-viewport result as well as an empty one.
      const pixels = png.getSize(), density = d.scale / d.zoom;
      if (png.isEmpty() || pixels.width > Math.ceil(bounds.width * density) + 1 ||
          pixels.height > Math.ceil(bounds.height * density) + 1) throw new Error(failed);
      const image = new Image();
      image.src = png.toDataURL();
      await image.decode();
      check();
      setCapture({ image, scale: d.scale, viewId: d.viewId });
    } catch (err) {
      if (cover.current) setError(err instanceof Error && err.message === changed ? changed : failed);
    } finally {
      clearTimeout(timeout);
      setBox(undefined);
      setBusy(false);
    }
  };
  const cancelDrag = (e: PointerEvent) => {
    if (drag.current?.pointer !== e.pointerId) return;
    drag.current = undefined;
    setBox(undefined);
  };

  return <div className="screenshot-picker" ref={cover} tabIndex={-1}
    onKeyDown={e => {
      if (e.key !== "Escape" || e.nativeEvent.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      e.preventDefault();
      close();
    }}>
    {capture ? <ScreenshotEditor wtId={wtId} image={capture.image} scale={capture.scale}
      close={close} reselect={() => setCapture(undefined)} isCurrent={() => {
        try { if (source().getWebContentsId() === capture.viewId) return true; } catch { /* detached guest */ }
        close();
        notice("网页已变化，请重新截图。");
        return false;
      }}/> :
      <div className="screenshot-region" aria-label="选择截图区域"
        onPointerDown={start} onPointerUp={e => void finish(e)}
        onPointerCancel={cancelDrag} onLostPointerCapture={cancelDrag}
        onPointerMove={e => {
          const d = drag.current;
          if (d?.pointer === e.pointerId) setBox(selection(d.start, localPoint(e, d.frame)));
        }}>
        {box && <div className="screenshot-box" style={box}/>}
        {(!box || busy) && <div className="picker-hint" role={error ? "alert" : "status"}>
          <Scan size={14}/>{error || (busy ? "正在截取选区…" : "拖动选择截图区域，按 Esc 取消")}
        </div>}
      </div>}
  </div>;
}
