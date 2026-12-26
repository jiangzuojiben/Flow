/// <reference lib="dom" />
import type { PreviewElement } from "../src/types/desktop.js";

// Serialized for Electron's isolated world. Keep self-contained and bounded.
// Do not return outerHTML, URLs with query strings, data attributes, form values,
// descendants' contents or any editable text to the host.
function measure(x: number, y: number, detail: boolean): PreviewElement | null {
  const el = document.elementFromPoint(innerWidth * x, innerHeight * y);
  if (!el) return null;
  const box = el.getBoundingClientRect();
  const tag = el.localName.slice(0, 50);
  const result: PreviewElement = {
    tag, left: box.left / innerWidth, top: box.top / innerHeight,
    width: box.width / innerWidth, height: box.height / innerHeight,
    size: Math.round(box.width) + " × " + Math.round(box.height),
  };
  if (!detail) return result;
  const short = (value: string) => /^[a-zA-Z_][\w-]{0,47}$/.test(value);
  const parts: string[] = [];
  for (let node: Element | null = el; node && parts.length < 12; node = node.parentElement) {
    if (short(node.id) && document.querySelectorAll("#" + node.id).length === 1) {
      parts.unshift("#" + node.id);
      break;
    }
    let selector = CSS.escape(node.localName.slice(0, 50));
    if (node.parentElement) {
      const siblings: HTMLCollection = node.parentElement.children;
      let same = 0, ordinal = 0;
      for (let i = 0; i < siblings.length; i++) {
        const sibling = siblings[i];
        if (sibling.localName === node.localName) same++;
        if (sibling === node) ordinal = same;
      }
      if (same > 1) selector += ":nth-of-type(" + ordinal + ")";
    }
    parts.unshift(selector);
  }
  const safe = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const attr = (key: string, value: string) => value ? ' ' + key + '="' + value + '"' : "";
  const classes = Array.from(el.classList).slice(0, 10).filter(short).join(" ");
  const open = "<" + tag + attr("id", short(el.id) ? el.id : "") + attr("class", classes) + ">";
  const protectedNode = el.closest("input, textarea, select, option, script, style, [contenteditable], [aria-hidden=true], [role=textbox]");
  const text = !protectedNode && !el.childElementCount && el instanceof HTMLElement
    ? safe(el.innerText.slice(0, 250).trim()) : "…";
  const html = /^(input|img|br|area|hr|embed|source|video-source|wbr|track)$/.test(tag) ? open : open + text + "</" + tag + ">";
  const computed = getComputedStyle(el);
  const keys = ["display", "position", "width", "height", "padding", "margin", "gap", "align-items",
    "justify-content", "border", "border-radius", "background-color", "color", "font-family", "font-size",
    "font-weight", "line-height", "text-align"];
  const styles = keys.map(key => key + ": " + computed.getPropertyValue(key).slice(0, 150) + ";").join("\n");
  result.detail = { selector: parts.join(" > "), origin: location.origin.slice(0, 256), html, styles };
  return result;
}

export function previewPickScript(x: unknown, y: unknown, detail: unknown) {
  const valid = (n: unknown): n is number => typeof n === "number" && n >= 0 && n < 1;
  if (!valid(x) || !valid(y) || typeof detail !== "boolean") return;
  return "(" + measure.toString() + ")(" + [x, y, detail].join(",") + ")";
}
