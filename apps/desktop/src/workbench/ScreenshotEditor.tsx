import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { ArrowUpRight, Check, Crop, Redo2, Type, Undo2, X } from "lucide-react";
import { readAttachments } from "./attachments";
import type { Attachment } from "./desk";
import { localPoint, renderScreenshot, type Mark, type Point } from "./screenshot";
import { ScreenshotPreview } from "./ScreenshotPreview";
import { IconButton } from "./ui";

type Props = {
  wtId: string; image: HTMLImageElement; scale: number;
  reselect: () => void; close: () => void; isCurrent: () => boolean;
};
const colors = [["红色", "#db3245"], ["蓝色", "#1964d9"], ["绿色", "#087d60"]];
const point = (e: PointerEvent<HTMLCanvasElement>) =>
  localPoint(e, e.currentTarget.getBoundingClientRect(), e.currentTarget);

export function ScreenshotEditor({ wtId, image, scale, reselect, close, isCurrent }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [tool, setTool] = useState<Mark["kind"]>("arrow");
  const [color, setColor] = useState(colors[0][1]);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [redo, setRedo] = useState<Mark[]>([]);
  const [drag, setDrag] = useState<{ pointer: number; from: Point; to: Point }>();
  const [label, setLabel] = useState<{ at: Point; text: string }>();
  const [invalid, setInvalid] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Attachment>();
  const encoded = useRef<{ marks: Mark[]; file: Attachment } | undefined>(undefined);
  const [destination, setDestination] = useState<{ targetId: string; text?: string }>({ targetId: "" });
  const locked = !!(busy || label || drag);

  useLayoutEffect(() => { canvas.current?.focus({ preventScroll: true }); }, [preview]);
  useLayoutEffect(() => {
    if (preview) return;
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) { setError("无法绘制截图，请重新框选。"); return; }
    const next = marks.slice();
    if (drag) next.push({ kind: "arrow", from: drag.from, to: drag.to, color });
    if (label?.text.trim()) next.push({ kind: "text", at: label.at, text: label.text.trim(), color });
    setInvalid(!renderScreenshot(ctx, image, scale, next));
  }, [image, scale, marks, drag, label, color, preview]);

  const add = (mark: Mark) => {
    setMarks([...marks, mark]);
    setRedo([]);
    setError("");
  };
  const undo = () => {
    if (locked || !marks.length) return;
    setRedo([...redo, marks.at(-1)!]);
    setMarks(marks.slice(0, -1));
  };
  const restore = () => {
    if (locked || !redo.length) return;
    setMarks([...marks, redo.at(-1)!]);
    setRedo(redo.slice(0, -1));
  };
  const stopLabel = () => {
    setLabel(undefined);
    canvas.current?.focus();
  };
  const confirmLabel = () => {
    if (!label?.text.trim() || invalid) return;
    add({ kind: "text", at: label.at, text: label.text.trim(), color });
    stopLabel();
  };
  const cancelDrag = (e: PointerEvent) => { if (drag?.pointer === e.pointerId) setDrag(undefined); };
  const compose = async () => {
    const surface = canvas.current;
    if (!surface?.getContext("2d") || locked || !isCurrent()) return;
    // Reopening an unchanged preview should keep the exact reviewed bytes,
    // even if the canvas was remounted at a different display size.
    if (encoded.current?.marks === marks) { setPreview(encoded.current.file); return; }
    setError("");
    setBusy(true);
    try {
      const blob = await new Promise<Blob | null>(resolve => surface.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("无法生成截图，请缩小截图范围。");
      const [file] = await readAttachments([new File([blob], "网页截图.png", { type: "image/png" })], true);
      if (canvas.current === surface && isCurrent()) {
        encoded.current = { marks, file };
        setPreview(file);
      }
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  if (preview) return <ScreenshotPreview wtId={wtId} attachment={preview} isCurrent={isCurrent}
    targetId={destination.targetId} text={destination.text ?? marks.flatMap(m => m.kind === "text" ? [m.text] : []).join("\n")}
    update={patch => setDestination({ ...destination, ...patch })} back={() => setPreview(undefined)} close={close}/>;

  return <section className="screenshot-panel" aria-label="截图标注"
    onKeyDown={e => {
      if (locked || e.nativeEvent.isComposing || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.code !== "KeyZ" && e.code !== "KeyY") return;
      e.preventDefault();
      if (e.shiftKey || e.code === "KeyY") restore(); else undo();
    }}>
    <header>
      <strong>截图标注</strong>
      <small>{image.naturalWidth} × {image.naturalHeight} px</small>
      <div className="spacer"/>
      <IconButton label="重新框选" onClick={reselect}><Crop/></IconButton>
      <IconButton label="取消截图" onClick={close}><X/></IconButton>
    </header>
    <div className="screenshot-stage">
      <canvas ref={canvas} width={image.naturalWidth} height={image.naturalHeight} tabIndex={-1} aria-label="截图标注画布"
        style={{ cursor: locked && !drag ? "default" : tool === "arrow" ? "crosshair" : "text" }}
        onPointerDown={e => {
          if (locked || e.button !== 0 || !e.isPrimary) return;
          const at = point(e);
          if (tool === "text") { e.preventDefault(); setLabel({ at, text: "" }); return; }
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag({ pointer: e.pointerId, from: at, to: at });
        }}
        onPointerMove={e => { if (drag?.pointer === e.pointerId) setDrag({ ...drag, to: point(e) }); }}
        onLostPointerCapture={cancelDrag} onPointerCancel={cancelDrag}
        onPointerUp={e => {
          if (drag?.pointer !== e.pointerId) return;
          const { from } = drag, to = point(e);
          if (Math.hypot(to.x - from.x, to.y - from.y) >= 4 * scale) add({ kind: "arrow", from, to, color });
          setDrag(undefined);
        }}/>
    </div>
    {invalid || error ? <div role="alert">{invalid ? "标注放不下，请缩短文字或重新框选更大的区域。" : error}</div> :
      <p>{label ? "输入文字，按 Enter 确认" : tool === "text" ? "点击截图放置文字" : "在截图上拖动绘制箭头"}</p>}
    <footer>
      {label ? <>
        <input autoFocus aria-label="标注文字" placeholder="输入标注文字" maxLength={120} value={label.text}
          onChange={e => setLabel({ ...label, text: e.target.value })}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter") { e.preventDefault(); confirmLabel(); }
            if (e.key === "Escape") { e.preventDefault(); stopLabel(); }
          }}/>
        <IconButton label="取消文字" onClick={stopLabel}><X/></IconButton>
        <button className="primary" disabled={!label.text.trim() || invalid} onClick={confirmLabel}><Check size={14}/>确认文字</button>
      </> : <>
        <div className="screenshot-tools">
          <button aria-pressed={tool === "arrow"} disabled={locked} onClick={() => setTool("arrow")}><ArrowUpRight/>箭头</button>
          <button aria-pressed={tool === "text"} disabled={locked} onClick={() => setTool("text")}><Type/>文字</button>
          {colors.map(([name, hex]) => <button key={hex} className="screenshot-color" style={{ background: hex }}
            aria-label={name + "标注"} title={name} aria-pressed={color === hex} disabled={locked} onClick={() => setColor(hex)}/>)}
        </div>
        <div className="screenshot-tools">
          <IconButton label="撤销标注" disabled={locked || !marks.length} onClick={undo}><Undo2/></IconButton>
          <IconButton label="重做标注" disabled={locked || !redo.length} onClick={restore}><Redo2/></IconButton>
        </div>
        <div className="spacer"/>
        <button className="primary" disabled={locked} onClick={() => void compose()}>{busy ? "生成中…" : "预览截图"}</button>
      </>}
    </footer>
  </section>;
}
