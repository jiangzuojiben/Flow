// Markdown links in an agent reply are rooted at the checkout. In a Markdown
// document they are relative to that document. All reads still go through the
// workspace file service (which also checks real paths and symlinks).
export function fileLink(href: string, root: string, document?: string) {
  if (!href || !root || /^[#?]/.test(href) || href.includes("?")) return;
  // A literal '#' separates a fragment, but %23 is part of the filename.
  const [raw, fragment] = href.split("#", 2);
  let value: string;
  try { value = decodeURIComponent(raw).replaceAll("\\", "/"); } catch { return; }
  if (/[\0-\x1f\x7f]/.test(value)) return;
  if (/^file:\/\/\/(?!\/)/i.test(value)) value = value.slice(7);
  if (value.startsWith("//")) return;
  if (/^\/[a-z]:\//i.test(value)) value = value.slice(1);
  const suffix = value.match(/:(\d{1,8})(?::\d+)?$/);
  if (suffix) value = value.slice(0, suffix.index);
  const line = fragment?.match(/^L?(\d{1,8})(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i)?.[1] ?? suffix?.[1];

  const base = root.replaceAll("\\", "/").replace(/\/+$/, "");
  const windows = /^[a-z]:/i.test(base);
  const absolute = value.startsWith("/") || /^[a-z]:\//i.test(value);
  if (absolute) {
    const prefix = base + "/";
    if (windows ? !value.toLowerCase().startsWith(prefix.toLowerCase()) : !value.startsWith(prefix)) return;
    value = value.slice(prefix.length);
  }
  if (!value || value.includes(":") || value.endsWith("/")) return;
  const parts = !absolute && document ? document.split("/").slice(0, -1) : [];
  for (const segment of value.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) return;
      parts.pop();
    } else {
      if (/^\.git$/i.test(segment) || /[. ]$/.test(segment)) return;
      parts.push(segment);
    }
  }
  if (parts.length) return { path: parts.join("/"), line: line ? Math.max(1, Number(line)) : undefined };
}
