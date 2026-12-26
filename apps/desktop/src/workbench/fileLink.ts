// Markdown links in an agent reply are rooted at the checkout. In a Markdown
// document they are relative to that document. All reads still go through the
// workspace file service (which also checks real paths and symlinks).
export function fileLink(href: string, root: string, document?: string) {
  if (!href || !root || /^[#?]/.test(href) || href.includes("?")) return;
  let value: string;
  try { value = decodeURIComponent(href).replaceAll("\\", "/"); } catch { return; }
  if (/[\0-\x1f\x7f]/.test(value)) return;
  if (/^file:\/\/\/(?!\/)/i.test(value)) value = value.slice(7);
  if (value.startsWith("//")) return;
  if (/^\/[a-z]:\//i.test(value)) value = value.slice(1);
  const line = value.match(/(?:#L?(\d{1,8})(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:(\d{1,8})(?::\d+)?)$/i);
  if (line) value = value.slice(0, line.index);
  else if (value.includes("#")) value = value.slice(0, value.indexOf("#"));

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
  if (parts.length) return { path: parts.join("/"), line: line ? Math.max(1, Number(line[1] ?? line[2])) : undefined };
}
