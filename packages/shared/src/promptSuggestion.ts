// Suggestions are never instructions. Keep a single short, visible line so
// accepting a truncated placeholder cannot insert hidden commands or controls.
export function promptSuggestion(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const text = value.trim();
  if (!text || text.length > 240 || /[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/.test(text) ||
      /^(?:NO_PREDICTION|null|undefined|none)$/i.test(text) || /^(?:[\[{/@]|~~~|\x60{3})/.test(text)) return;
  return text;
}
