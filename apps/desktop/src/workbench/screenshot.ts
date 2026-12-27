export type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Box = Size & { left: number; top: number };
export type Mark =
  | { kind: "arrow"; from: Point; to: Point; color: string }
  | { kind: "text"; at: Point; text: string; color: string };

const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max));

// Pointer capture keeps reporting coordinates outside the preview. Clamp both
// ends, including after the image has been scaled to fit a narrower pane.
export function localPoint(client: { clientX: number; clientY: number }, box: Box, image: Size = box): Point {
  return {
    x: clamp((client.clientX - box.left) * (image.width / box.width), image.width),
    y: clamp((client.clientY - box.top) * (image.height / box.height), image.height),
  };
}

export function selection(a: Point, b: Point): Box {
  return {
    left: Math.min(a.x, b.x), top: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y),
  };
}

// capturePage takes device-independent coordinates, not physical pixels or
// CSS pixels inside the guest. Round inward and never pass an empty rectangle
// (Electron would capture the entire visible page).
export function captureBounds(box: Box, frame: Size, zoom: number, pixelRatio: number) {
  const { left, top, width, height } = box;
  if (![left, top, width, height, frame.width, frame.height, zoom, pixelRatio].every(Number.isFinite) ||
      zoom <= 0 || pixelRatio <= 0 || left < 0 || top < 0 || left + width > frame.width || top + height > frame.height) {
    throw new Error("网页尺寸已变化，请重新框选。");
  }
  const x = Math.ceil(left * zoom), y = Math.ceil(top * zoom);
  const w = Math.floor((left + width) * zoom) - x, h = Math.floor((top + height) * zoom) - y;
  if (width < 12 || height < 12 || w < 1 || h < 1) throw new Error("选区太小，请拖动选择更大的区域。");
  if (Math.max(width, height) * pixelRatio > 8192 || width * height * pixelRatio ** 2 > 16_000_000) {
    throw new Error("选区过大，请缩小截图范围。");
  }
  return { x, y, width: w, height: h };
}

function arrow(ctx: CanvasRenderingContext2D, { from, to, color }: Extract<Mark, { kind: "arrow" }>, scale: number) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const head = Math.min(14 * scale, Math.hypot(to.x - from.x, to.y - from.y) * 0.5);
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(to.x, to.y);
  for (const offset of [-0.5, 0.5]) {
    ctx.moveTo(to.x, to.y);
    ctx.lineTo(to.x - head * Math.cos(angle + offset), to.y - head * Math.sin(angle + offset));
  }
  ctx.lineCap = "round";
  ctx.lineWidth = 5 * scale;
  ctx.strokeStyle = "#fff";
  ctx.stroke();
  ctx.lineWidth = 3 * scale;
  ctx.strokeStyle = color;
  ctx.stroke();
}

// Fit labels near the edges without silently truncating the user's text.
function label(ctx: CanvasRenderingContext2D, { at, text, color }: Extract<Mark, { kind: "text" }>, scale: number) {
  const { width, height } = ctx.canvas;
  const font = Math.min(17 * scale, width / 2, height / 2);
  const pad = font * 0.3, lineHeight = font * 1.3;
  ctx.font = '600 ' + font + 'px "Segoe UI", "Microsoft YaHei UI", sans-serif';
  const lines = [""];
  for (const char of text) {
    const line = lines.at(-1)! + char;
    if (ctx.measureText(line).width + 2 * pad > width) lines.push(char);
    else lines[lines.length - 1] = line;
  }
  const w = Math.max(...lines.map(line => ctx.measureText(line).width)) + 2 * pad;
  const h = lineHeight * lines.length + 2 * pad;
  if (w > width || h > height) return false;
  const x = clamp(at.x, width - w), y = clamp(at.y, height - h);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, pad);
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.textBaseline = "middle";
  lines.forEach((line, i) => ctx.fillText(line, x + pad, y + pad + lineHeight * (i + 0.5)));
  return true;
}

export function renderScreenshot(ctx: CanvasRenderingContext2D, image: HTMLImageElement, scale: number, marks: Mark[]) {
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.drawImage(image, 0, 0);
  for (const mark of marks) {
    if (mark.kind === "arrow") arrow(ctx, mark, scale);
    else if (!label(ctx, mark, scale)) return false;
  }
  return true;
}
