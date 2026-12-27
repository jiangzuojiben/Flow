import { describe, expect, it, vi } from "vitest";
import { defaultFonts, fontName, fontStack, palettes, resolveTheme, restoreAppearance } from "./appearance";
import { terminalThemes } from "./terminalThemes";

function contrast(first: string, second: string) {
  const luminance = (hex: string) => [1, 3, 5].reduce((sum, start, i) => {
    const c = parseInt(hex.slice(start, start + 2), 16) / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  }, 0);
  const a = luminance(first), b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe("workbench appearance", () => {
  it("follows system changes only in system mode", () => {
    for (const systemDark of [true, false]) {
      expect(resolveTheme("dark", systemDark)).toBe("dark");
      expect(resolveTheme("light", systemDark)).toBe("light");
      expect(resolveTheme("system", systemDark)).toBe(systemDark ? "dark" : "light");
    }
  });

  it("hydrates old v1 preferences and persists changes without replacing unknown fields or layouts", async () => {
    const prefs = { zoom: 1.2, chatFont: 17, terminalFont: 16, policy: "plan_readonly", rememberDrafts: true, future: { flag: true } };
    const layouts = {
      project: { groups: [{ tabs: [{ id: "pty", kind: "terminal" }], active: "pty" }], focused: 0, direction: "right", ratio: 0.5, closed: [] },
    };
    const key = "flow.workbench.v1";
    const data = new Map([[key, JSON.stringify({ version: 0, state: { prefs, layouts } })]]);
    const storage = {
      getItem: (name: string) => data.get(name) ?? null,
      setItem: (name: string, value: string) => data.set(name, value),
      removeItem: (name: string) => data.delete(name),
    };
    vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: storage }));
    vi.stubGlobal("localStorage", storage);
    try {
      const { useDesk } = await import("./desk");
      expect(useDesk.getState().prefs).toMatchObject({ ...defaultFonts, ...prefs, theme: "dark" });
      const changes = { theme: "system", codeFontFamily: "测试字体", terminalFontFamily: "Consolas" } as const;
      useDesk.getState().configure(changes);
      expect(JSON.parse(data.get(key)!)).toMatchObject({ version: 0, state: { prefs: { ...prefs, ...changes }, layouts } });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects malformed settings and keeps sizes within their controls' bounds", () => {
    const input = JSON.parse('{"theme":"sepia","chatFont":83,"terminalFont":-9,"editorFont":"small","uiFontFamily":[],"codeFontFamily":true}');
    expect(restoreAppearance(input)).toEqual({ ...defaultFonts, theme: "dark", chatFont: 20, terminalFont: 10 });
    expect(restoreAppearance({ theme: "light", editorFont: NaN }).editorFont).toBe(13);
    expect(restoreAppearance({ theme: "system" }).theme).toBe("system");
  });

  it("accepts a single Unicode family and keeps fallbacks for missing fonts and glyphs", () => {
    expect(fontName("  霞鹜文楷  ")).toBe("霞鹜文楷");
    expect(fontStack("Local Mono 2", true)).toBe('"Local Mono 2", "Cascadia Mono", Consolas, monospace');
    expect(fontStack("本机字体")).toMatch(/^"本机字体", .*"Microsoft YaHei UI", sans-serif$/);
    for (const value of ['A"; color:red', "url(file:///font)", "A, B", "var(--font)", "<style>", "X\nY", "x".repeat(81)]) {
      expect(fontName(value)).toBe("");
      expect(fontStack(value, true)).toBe(fontStack("", true));
    }
  });

  for (const scheme of ["light", "dark"] as const) {
    it("keeps readable " + scheme + " terminal text, cursor, selection and ANSI colors", () => {
      const theme = terminalThemes[scheme];
      const colors = palettes[scheme];
      expect(theme.background).toBe(colors.canvas);
      expect(theme.selectionBackground).toBe(colors.selection);
      expect(contrast(colors.frame, colors.text)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(theme.cursor!, theme.cursorAccent!)).toBeGreaterThanOrEqual(4.5);
      for (const bg of [theme.selectionBackground, theme.selectionInactiveBackground]) {
        expect(contrast(theme.selectionForeground!, bg!)).toBeGreaterThanOrEqual(4.5);
      }
      for (const key of ["foreground", "red", "green", "yellow", "blue", "magenta", "cyan", "brightBlack",
        "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan"] as const) {
        expect(contrast(theme[key]!, theme.background!), key).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
});
