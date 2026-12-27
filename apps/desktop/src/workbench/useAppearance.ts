import { useLayoutEffect, useSyncExternalStore } from "react";
import { fontStack, palettes, resolveTheme } from "./appearance";
import { useDesk } from "./desk";

const system = window.matchMedia("(prefers-color-scheme: dark)");
const systemDark = () => system.matches;
function subscribe(listener: () => void) {
  system.addEventListener("change", listener);
  return () => system.removeEventListener("change", listener);
}
const fixed = () => () => {};

export function useColorScheme() {
  const theme = useDesk(s => s.prefs.theme);
  return resolveTheme(theme, useSyncExternalStore(theme === "system" ? subscribe : fixed, systemDark));
}

export function useWorkbenchAppearance(frame: boolean) {
  const scheme = useColorScheme();
  const { uiFontFamily, chatFontFamily, codeFontFamily, editorFont } = useDesk(s => s.prefs);
  useLayoutEffect(() => {
    const root = document.documentElement;
    const colors = palettes[scheme];
    root.dataset.theme = scheme;
    root.classList.toggle("dark", scheme === "dark");
    root.style.setProperty("--frame", colors.frame);
    root.style.setProperty("--canvas", colors.canvas);
    root.style.setProperty("--text", colors.text);
    root.style.setProperty("--selection", colors.selection);
    root.style.setProperty("--selection-text", colors.selectionText);
  }, [scheme]);
  useLayoutEffect(() => {
    const { style } = document.documentElement;
    style.setProperty("--font-sans", fontStack(uiFontFamily));
    style.setProperty("--font-chat", chatFontFamily ? fontStack(chatFontFamily) : "var(--font-sans)");
    style.setProperty("--font-mono", fontStack(codeFontFamily, true));
    style.setProperty("--editor-font-size", editorFont + "px");
  }, [uiFontFamily, chatFontFamily, codeFontFamily, editorFont]);
  useLayoutEffect(() => {
    void window.flowDesktop?.setSettingsChrome?.(frame, scheme);
  }, [frame, scheme]);
}
