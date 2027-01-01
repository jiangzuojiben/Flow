import { useEffect, useId, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { Scan, Trash2, X } from "lucide-react";
import { ignoredPixelCount, parseIgnoreRegions, rectWithin, visualPercent,
  type ChatImage, type PixelRect, type WorkflowArtifactRef } from "@flow/shared";
import { useArtifact } from "./ArtifactSession";
import { shortId, type ViewerBinding } from "./presentation";

interface Props {
  workflowId: string;
  source?: ViewerBinding;
  value: string;
  set: (value: string) => void;
}

export function IgnoreRegions({ workflowId, source, value, set }: Props) {
  const [open, show] = useState(false);
  let areas: PixelRect[] = [];
  try { areas = parseIgnoreRegions(value); }
  catch { return <small className="warn">修正坐标格式后可在图上框选。</small>; }
  const artifact = source?.ref?.type.id === "flow.image" && source.ref.type.major === 1 ? source.ref : undefined;
  const url = source?.sampleImage;
  if (!artifact && !url) return <small>先运行候选截图节点，即可在已归档的图片上框选忽略区域。</small>;
  const props = { areas, close: () => show(false), apply: (rects: PixelRect[]) => {
    set(rects.map(rect => rect.join(",")).join("\n"));
    show(false);
  } };
  return <>
    <button className="fg-region-trigger" type="button" onClick={() => show(true)}>
      <Scan/>框选忽略区域{areas.length > 0 && " · " + areas.length}
    </button>
    {open && (artifact ? <ArchivedEditor workflowId={workflowId} artifact={artifact} {...props}/> :
      <RegionEditor {...props} url={url} label="内置样图"/>)}
  </>;
}

interface EditorProps {
  areas: PixelRect[];
  close: () => void;
  apply: (rects: PixelRect[]) => void;
}
function ArchivedEditor({ workflowId, artifact, ...props }: EditorProps & { workflowId: string; artifact: WorkflowArtifactRef }) {
  const data = useArtifact(workflowId, artifact);
  const image = data?.value as ChatImage | undefined;
  const url = image && "data:" + image.mime + ";base64," + image.base64;
  return <RegionEditor {...props} url={url} label={"归档 " + shortId(artifact.attemptId)} error={data?.error}/>;
}

type Point = { x: number; y: number };
type Size = { width: number; height: number };
function pixel(e: PointerEvent, { width, height }: Size): Point {
  const r = e.currentTarget.getBoundingClientRect();
  const x = Math.max(0, Math.min(width, (e.clientX - r.left) / r.width * width));
  const y = Math.max(0, Math.min(height, (e.clientY - r.top) / r.height * height));
  return { x, y };
}
function bounds(a: Point, b: Point): PixelRect {
  const x = Math.floor(Math.min(a.x, b.x)), y = Math.floor(Math.min(a.y, b.y));
  return [x, y, Math.ceil(Math.max(a.x, b.x)) - x, Math.ceil(Math.max(a.y, b.y)) - y];
}

function RegionEditor({ areas, close, apply, url, label, error }: EditorProps & { url?: string; label: string; error?: string }) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [rects, edit] = useState(areas);
  const [size, resize] = useState<Size>();
  const [broken, fail] = useState(false);
  const [drag, move] = useState<{ id: number; start: Point; rect?: PixelRect }>();
  const ignored = ignoredPixelCount(rects);
  const total = size ? size.width * size.height : 0;
  const invalid = size && rects.some(rect => !rectWithin(rect, size.width, size.height));
  useEffect(() => {
    const current = dialog.current!;
    current.showModal();
    return () => current.close();
  }, []);
  function draw(e: PointerEvent<HTMLDivElement>) {
    if (!size || e.button !== 0 || rects.length >= 32 || drag) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    move({ id: e.pointerId, start: pixel(e, size) });
  }
  function update(e: PointerEvent<HTMLDivElement>, commit: boolean) {
    if (!drag || !size || drag.id !== e.pointerId) return;
    const p = pixel(e, size);
    const rect = bounds(drag.start, p);
    if (!commit) { move({ ...drag, rect }); return; }
    move(undefined);
    if (p.x !== drag.start.x && p.y !== drag.start.y && rectWithin(rect, size.width, size.height))
      edit(prev => [...prev, rect]);
  }
  return createPortal(<dialog className="fg-template fg-regions" ref={dialog} aria-labelledby={id}
    onCancel={e => { e.preventDefault(); close(); }} onKeyDown={e => e.stopPropagation()}>
    <div className="fg-studio">
      <header className="fg-tools">
        <Scan/><h2 id={id}>框选忽略区域</h2>
        <small>候选图 · {label}{size && " · " + size.width + " × " + size.height}</small>
        <span className="fg-space"/><button type="button" aria-label="关闭框选" onClick={close}><X/></button>
      </header>
      <div className="fg-region-body">
        <div className="fg-region-stage">
          {error || broken ? <p className="danger">{error || "候选图无法显示。"}</p> : !url ? "读取候选图…" :
            <div className="fg-region-plane" style={size ? { width: "min(100%, " + 52 * size.width / size.height + "vh)" } : {}}
              onPointerDown={draw} onPointerMove={e => update(e, false)} onPointerUp={e => update(e, true)}
              onLostPointerCapture={() => move(undefined)}>
              <img src={url} draggable={false} alt="框选用候选图" onError={() => fail(true)}
                onLoad={e => resize({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}/>
              {size && (drag?.rect ? [...rects, drag.rect] : rects).map(([x, y, w, h], i) => <span key={i} style={{
                left: 100 * x / size.width + "%", top: 100 * y / size.height + "%",
                width: 100 * w / size.width + "%", height: 100 * h / size.height + "%",
              }}>{i + 1}</span>)}
            </div>}
        </div>
        <section>
          <strong>已选区域 · {rects.length} / 32</strong>
          <p>在图上拖出矩形。蓝色区域不参与测量，重叠部分只计一次。</p>
          {rects.map((rect, i) => <div key={i} className="fg-inline">
            <code className={size && !rectWithin(rect, size.width, size.height) ? "danger" : ""}>{i + 1} · {rect.join(",")}</code>
            <button type="button" aria-label={"移除区域 " + (i + 1)} onClick={() => edit(rects.filter((_, n) => n !== i))}><Trash2/></button>
          </div>)}
          {!!rects.length && <button type="button" onClick={() => edit([])}>清空区域</button>}
        </section>
      </div>
      <footer className="fg-tools">
        {invalid ? <span className="danger">请移除超出图片边界的区域。</span> :
          size && ignored === total ? <span className="danger">至少保留一个可比较像素。</span> :
          size && <span>忽略 {ignored} px · {visualPercent(100 * ignored / total)}</span>}
        <span className="fg-space"/>
        <button type="button" onClick={close}>取消</button>
        <button type="button" className="fg-primary" disabled={!size || invalid || !!drag || ignored >= total}
          onClick={() => apply(rects)}>应用到参数</button>
      </footer>
    </div>
  </dialog>, document.body);
}
