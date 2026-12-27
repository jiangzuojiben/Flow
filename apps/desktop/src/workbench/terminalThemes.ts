import type { ITheme } from "@xterm/xterm";
import { palettes, type ColorScheme } from "./appearance";

function base(scheme: ColorScheme) {
  const colors = palettes[scheme];
  return {
    background: colors.canvas, foreground: colors.text, cursor: colors.text, cursorAccent: colors.canvas,
    selectionBackground: colors.selection, selectionForeground: colors.selectionText,
  };
}

export const terminalThemes: Record<ColorScheme, ITheme> = {
  dark: {
    ...base("dark"), selectionInactiveBackground: "#384b63",
    black: "#242424", red: "#fe777b", green: "#75d69c", yellow: "#e9c46a",
    blue: "#78adf3", magenta: "#c3a2fc", cyan: "#6dd9d4", white: "#e7e7e7",
    brightBlack: "#999999", brightRed: "#ff9d9f", brightGreen: "#94e8b4", brightYellow: "#f7d987",
    brightBlue: "#a0c8ff", brightMagenta: "#d7baff", brightCyan: "#95ece7", brightWhite: "#ffffff",
  },
  light: {
    ...base("light"), selectionInactiveBackground: "#d2e1f2",
    black: "#20242b", red: "#a92130", green: "#176236", yellow: "#815100",
    blue: "#134f9f", magenta: "#773299", cyan: "#00616a", white: "#e6e9ef",
    brightBlack: "#606773", brightRed: "#c42c41", brightGreen: "#167444", brightYellow: "#925d00",
    brightBlue: "#1865bf", brightMagenta: "#9343b3", brightCyan: "#007580", brightWhite: "#ffffff",
  },
};
