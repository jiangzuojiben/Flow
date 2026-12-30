import { useEffect, useRef, useState } from "react";
import { Layers, LoaderCircle, Maximize2, RotateCcw, Sun, ZoomIn, ZoomOut } from "lucide-react";
import type { MediaItem } from "../media";
import "./viewers.css";

type ChannelMode = "rgba" | "rgb" | "r" | "g" | "b" | "a";

interface DecodedTexture {
  width: number;
  height: number;
  data: Float32Array | Uint8Array | Uint8ClampedArray;
  isHdr: boolean;
  flipY: boolean;
  channels: number;
}

function acesToneMap(x: number): number {
  const v = Math.max(0, x);
  return Math.min(1, Math.max(0, (v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14)));
}

function linearToSrgbByte(linear: number): number {
  const c = Math.min(1, Math.max(0, linear));
  const srgb = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, srgb)) * 255);
}

function renderTextureToCanvas(
  canvas: HTMLCanvasElement,
  tex: DecodedTexture,
  exposure: number,
  channel: ChannelMode,
) {
  canvas.width = tex.width;
  canvas.height = tex.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const img = ctx.createImageData(tex.width, tex.height);
  const out = img.data;
  const src = tex.data;
  const stride = tex.channels;
  const gain = Math.pow(2, exposure);

  const sampleHdr = (v: number) => linearToSrgbByte(acesToneMap(v * gain));
  const sampleAlphaHdr = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255);

  for (let y = 0; y < tex.height; y++) {
    const srcY = tex.flipY ? y : tex.height - 1 - y;
    const srcRow = srcY * tex.width * stride;
    const dstRow = y * tex.width * 4;
    for (let x = 0; x < tex.width; x++) {
      const si = srcRow + x * stride;
      const di = dstRow + x * 4;

      let r: number, g: number, b: number, a: number;
      if (tex.isHdr) {
        const sr = src[si] ?? 0;
        const sg = stride >= 2 ? (src[si + 1] ?? sr) : sr;
        const sb = stride >= 3 ? (src[si + 2] ?? sr) : sr;
        const sa = stride >= 4 ? (src[si + 3] ?? 1) : 1;
        r = sampleHdr(sr);
        g = sampleHdr(sg);
        b = sampleHdr(sb);
        a = sampleAlphaHdr(sa);
      } else {
        r = src[si] ?? 0;
        g = stride >= 2 ? (src[si + 1] ?? r) : r;
        b = stride >= 3 ? (src[si + 2] ?? r) : r;
        a = stride >= 4 ? (src[si + 3] ?? 255) : 255;
      }

      if (channel === "rgba") {
        out[di] = r; out[di + 1] = g; out[di + 2] = b; out[di + 3] = a;
      } else if (channel === "rgb") {
        out[di] = r; out[di + 1] = g; out[di + 2] = b; out[di + 3] = 255;
      } else if (channel === "r") {
        out[di] = r; out[di + 1] = r; out[di + 2] = r; out[di + 3] = 255;
      } else if (channel === "g") {
        out[di] = g; out[di + 1] = g; out[di + 2] = g; out[di + 3] = 255;
      } else if (channel === "b") {
        out[di] = b; out[di + 1] = b; out[di + 2] = b; out[di + 3] = 255;
      } else {
        out[di] = a; out[di + 1] = a; out[di + 2] = a; out[di + 3] = 255;
      }
    }
  }
  ctx.putImageData(img, 0, 0);
}

export default function TextureViewer({ item, mode = "modal" }: {
  item: MediaItem;
  mode?: "inline" | "modal";
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ x: number; y: number } | null>(null);
  const [texture, setTexture] = useState<DecodedTexture>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [exposure, setExposure] = useState(0);
  const [channel, setChannel] = useState<ChannelMode>("rgba");
  const [zoom, setZoom] = useState<number>();

  const ext = (item.ext ?? item.name.split(".").at(-1) ?? "").toLowerCase();
  const isHdr = ext === "hdr" || ext === "exr";

  useEffect(() => {
    let cancelled = false;
    const abort = new AbortController();
    setLoading(true);
    setError(undefined);
    setTexture(undefined);
    setExposure(0);
    setChannel("rgba");
    setZoom(undefined);

    const load = async () => {
      const response = await fetch(item.src, { mode: "cors", signal: abort.signal });
      if (!response.ok) throw new Error(`贴图加载失败 (HTTP ${response.status})`);
      const buffer = await response.arrayBuffer();
      if (cancelled) return;

      const THREE = await import("three");
      let parsed: {
        width?: number;
        height?: number;
        data?: ArrayLike<number>;
        flipY?: boolean;
        format?: number;
      };

      if (ext === "tga") {
        const { TGALoader } = await import("three/examples/jsm/loaders/TGALoader.js");
        parsed = new TGALoader().parse(buffer);
      } else if (ext === "hdr") {
        const { RGBELoader } = await import("three/examples/jsm/loaders/RGBELoader.js");
        const loader = new RGBELoader();
        loader.setDataType(THREE.FloatType);
        parsed = loader.parse(buffer);
      } else if (ext === "exr") {
        const { EXRLoader } = await import("three/examples/jsm/loaders/EXRLoader.js");
        const loader = new EXRLoader();
        loader.setDataType(THREE.FloatType);
        parsed = loader.parse(buffer);
      } else {
        throw new Error(`不支持的贴图格式: .${ext || "unknown"}`);
      }

      if (cancelled) return;
      const width = parsed.width ?? 0;
      const height = parsed.height ?? 0;
      const raw = parsed.data;
      if (!width || !height || !raw) throw new Error("贴图数据为空或已损坏");

      const channels = Math.max(1, Math.round(raw.length / (width * height)));
      const data = raw instanceof Float32Array || raw instanceof Uint8Array || raw instanceof Uint8ClampedArray
        ? raw
        : isHdr ? Float32Array.from(raw) : Uint8Array.from(raw);

      setTexture({
        width,
        height,
        data,
        isHdr,
        flipY: parsed.flipY !== false,
        channels,
      });
      setLoading(false);
    };

    void load().catch(err => {
      if (cancelled || abort.signal.aborted) return;
      setLoading(false);
      setError(err instanceof Error ? err.message : "贴图解码失败");
    });

    return () => {
      cancelled = true;
      abort.abort();
    };
  }, [item.src, ext, isHdr]);

  useEffect(() => {
    if (!texture || !canvasRef.current) return;
    renderTextureToCanvas(canvasRef.current, texture, exposure, channel);
  }, [texture, exposure, channel]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || !texture) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.deltaY) return;
      e.preventDefault();
      setZoom(prev => {
        const current = prev ?? 1;
        return Math.min(8, Math.max(0.1, current * (e.deltaY < 0 ? 1.2 : 1 / 1.2)));
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [texture]);

  return (
    <div className="flow-viewer flow-texture" data-mode={mode}>
      <div className="flow-viewer-toolbar">
        <div className="flow-viewer-group" role="group" aria-label="贴图通道">
          {(["rgba", "rgb", "r", "g", "b", "a"] as const).map(ch => (
            <button
              key={ch}
              type="button"
              className="flow-viewer-btn"
              data-active={channel === ch}
              onClick={() => setChannel(ch)}
            >
              {ch.toUpperCase()}
            </button>
          ))}
        </div>

        {isHdr && (
          <>
            <span className="flow-viewer-sep" aria-hidden/>
            <label className="flow-texture-exposure">
              <Sun size={13}/>
              <span>曝光</span>
              <input
                type="range"
                min={-3}
                max={3}
                step={0.1}
                value={exposure}
                aria-label="HDR 曝光 EV"
                onChange={e => setExposure(Number(e.target.value))}
              />
              <span className="flow-texture-ev">{exposure >= 0 ? `+${exposure.toFixed(1)}` : exposure.toFixed(1)} EV</span>
              {exposure !== 0 && (
                <button
                  type="button"
                  className="flow-viewer-btn"
                  title="重置曝光为 0 EV"
                  onClick={() => setExposure(0)}
                >
                  <RotateCcw size={12}/>
                </button>
              )}
            </label>
          </>
        )}

        <span className="flow-viewer-spacer"/>

        {texture && (
          <div className="flow-viewer-group">
            <button
              type="button"
              className="flow-viewer-btn"
              title="缩小"
              onClick={() => setZoom(prev => Math.max(0.1, (prev ?? 1) / 1.25))}
            >
              <ZoomOut size={13}/>
            </button>
            <button
              type="button"
              className="flow-viewer-btn"
              title="适应窗口"
              onClick={() => setZoom(undefined)}
            >
              {zoom === undefined ? <Maximize2 size={12}/> : `${Math.round(zoom * 100)}%`}
            </button>
            <button
              type="button"
              className="flow-viewer-btn"
              title="放大"
              onClick={() => setZoom(prev => Math.min(8, (prev ?? 1) * 1.25))}
            >
              <ZoomIn size={13}/>
            </button>
          </div>
        )}
      </div>

      <div
        className="flow-texture-stage"
        ref={stageRef}
        data-checker={channel === "rgba"}
        data-zoomed={zoom !== undefined}
        onPointerDown={e => {
          if (zoom === undefined || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          dragRef.current = { x: e.clientX + e.currentTarget.scrollLeft, y: e.clientY + e.currentTarget.scrollTop };
        }}
        onPointerMove={e => {
          if (!dragRef.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
          e.currentTarget.scrollLeft = dragRef.current.x - e.clientX;
          e.currentTarget.scrollTop = dragRef.current.y - e.clientY;
        }}
        onLostPointerCapture={() => { dragRef.current = null; }}
      >
        {texture && (
          <canvas
            ref={canvasRef}
            className="flow-texture-canvas"
            style={zoom !== undefined
              ? { width: Math.round(texture.width * zoom), height: Math.round(texture.height * zoom) }
              : undefined}
          />
        )}
        {loading && (
          <div className="flow-viewer-status">
            <LoaderCircle size={18} className="animate-spin"/>
            <span>正在解码 {ext.toUpperCase() || "贴图"}…</span>
          </div>
        )}
        {error && (
          <div className="flow-viewer-status is-error" role="alert">
            <Layers size={18}/>
            <span>{error}</span>
          </div>
        )}
        {texture && !error && (
          <div className="flow-model3d-hud" aria-label="贴图信息">
            <span className="flow-viewer-badge">{(ext || "TEX").toUpperCase()}</span>
            <span>{texture.width} × {texture.height}</span>
            <span>{texture.isHdr ? "HDR Float" : "8-bit sRGB"}</span>
            <span>{channel.toUpperCase()}</span>
          </div>
        )}
      </div>
    </div>
  );
}
