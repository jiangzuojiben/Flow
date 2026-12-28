export function normalizeSessionText(value: string) {
  return value.normalize("NFKC").toLowerCase().replaceAll("\\", "/");
}

// Short words and issue numbers collide frequently with random IDs. Keep
// complete IDs searchable and allow deliberate short fragments with id:.
export function matchesSessionPart(part: string, index: string, identifiers: string[], path?: string) {
  if (part.startsWith("id:")) return part.length > 3 && identifiers.some(id => id.includes(part.slice(3)));
  if (index.includes(part) || identifiers.includes(part)) return true;
  if (part.length >= 6 && identifiers.some(id => id.includes(part))) return true;
  return !!path && (part.includes("/") || part.length >= 6) && normalizeSessionText(path).includes(part);
}
