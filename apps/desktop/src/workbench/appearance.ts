export type ColorScheme = "dark" | "light";
export type Theme = ColorScheme | "system";

// Shared by the window controls, workbench and terminal. Persist the user's
// choice, never the current result of prefers-color-scheme.
export const palettes = {
  dark: { frame: "#2a2a2a", canvas: "#151515", text: "#f0f0f0", selection: "#385b83", selectionText: "#ffffff" },
  light: { frame: "#eff1f4", canvas: "#ffffff", text: "#20242b", selection: "#b8d8fb", selectionText: "#102740" },
};

export const defaultFonts = {
  uiFontFamily: "", chatFontFamily: "", codeFontFamily: "", terminalFontFamily: "",
  chatFont: 14, editorFont: 13, terminalFont: 13,
};
export const fontSizes = {
  chatFont: { min: 12, max: 20 },
  editorFont: { min: 10, max: 22 },
  terminalFont: { min: 10, max: 22 },
};
export type Appearance = typeof defaultFonts & { theme: Theme };

export function resolveTheme(theme: Theme, systemDark: boolean): ColorScheme {
  return theme === "system" ? (systemDark ? "dark" : "light") : theme;
}

// xterm inserts the family into a stylesheet. Accept a single local family
// name, never a CSS expression, URL or user-supplied fallback list.
export function fontName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  return /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+-]{0,79}$/u.test(name) ? name : "";
}

export function fontStack(name: string, mono = false) {
  const fallback = mono ? '"Cascadia Mono", Consolas, monospace'
    : '"Geist Variable", "Segoe UI", "Microsoft YaHei UI", sans-serif';
  const family = fontName(name);
  return family ? '"' + family + '", ' + fallback : fallback;
}

// Normalize only the appearance fields so that other versions' preferences
// and layouts survive a round trip through the existing v1 store.
export function restoreAppearance(saved?: Partial<Appearance>): Appearance {
  const size = (key: keyof typeof fontSizes) => {
    const { min, max } = fontSizes[key];
    const value = saved?.[key];
    return typeof value === "number" && Number.isFinite(value)
      ? Math.min(max, Math.max(min, Math.round(value))) : defaultFonts[key];
  };
  return {
    theme: saved?.theme === "light" || saved?.theme === "system" ? saved.theme : "dark",
    uiFontFamily: fontName(saved?.uiFontFamily),
    chatFontFamily: fontName(saved?.chatFontFamily),
    codeFontFamily: fontName(saved?.codeFontFamily),
    terminalFontFamily: fontName(saved?.terminalFontFamily),
    chatFont: size("chatFont"),
    editorFont: size("editorFont"),
    terminalFont: size("terminalFont"),
  };
}
