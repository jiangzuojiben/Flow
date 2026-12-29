import type { ReviewSnapshot } from "../src/types/desktop.js";
import { sectionFor } from "../../../packages/shared/src/gitPatch.js";

function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function reviewDocument(value: ReviewSnapshot) {
  if (!value || ![value.worktreeId, value.branch, value.path, value.head, value.capturedAt]
    .every(s => typeof s === "string" && s.length && s.length <= 4096 && !/[\0\r\n]/.test(s)) ||
    typeof value.patch !== "string" || !value.patch || value.patch.length > 2_000_000 ||
    sectionFor(value.patch, value.path) !== value.patch || typeof value.dark !== "boolean" ||
    typeof value.truncated !== "boolean") throw new Error("请选择有效的单文件差异（最多 200 万字符）。");
  const { path, branch, head, capturedAt, patch, dark, truncated } = value;
  const lines = patch.split("\n");
  if (lines.length > 50000) throw new Error("差异超过 5 万行，请在原窗格查看。");
  const code = lines.map(line => {
    const kind = line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
    return kind ? '<span class="' + kind + '">' + escape(line) + '</span>' : escape(line);
  }).join("\n");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <title>只读评审 · ${escape(path)}</title><style>
    body{margin:0;color-scheme:${dark ? "dark" : "light"};background:Canvas;color:CanvasText;font:14px/1.6 system-ui}
    header{position:sticky;top:0;background:Canvas;border-bottom:1px solid GrayText;padding:12px 18px;overflow-wrap:anywhere}
    small{display:block;opacity:.8}pre{margin:16px 18px;white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.65 Consolas,monospace;tab-size:4}
    .add{background:#16a34a30}.del{background:#ef444430}.hunk{background:#3584ed38;font-weight:bold}
    </style></head><body><header><strong>只读评审 · <bdi>${escape(path)}</bdi></strong>
    <small>${escape(branch)} · ${escape(head.slice(0, 12))} → 工作区 · ${escape(capturedAt)}</small>
    <small>固定快照${truncated ? "（差异可能已截断）" : ""} · 按 Esc 关闭并返回原窗格</small></header>
    <pre tabindex="0" aria-label="文件差异">${code}</pre></body></html>`;
}
