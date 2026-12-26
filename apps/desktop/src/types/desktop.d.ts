import type { ShortcutOverrides } from "../workbench/keybindings.js";

export type PreviewShortcut = {
  id: number; code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean;
};

export type OrcaProject = { name: string; path: string; available: boolean };

export type PreviewElement = {
  tag: string; left: number; top: number; width: number; height: number;
  size: string; detail?: { selector: string; html: string; styles: string; origin: string };
};

export interface FlowDesktopBridge {
  readonly isElectron: true;
  readonly platform: string;
  readonly electronVersion: string;
  getHostname: () => Promise<string>;
  keepAwake: (enabled: boolean, display?: boolean) => Promise<boolean>;
  setZoom: (factor: number) => Promise<void>;
  getServerUrl: () => Promise<string>;
  pickDirectory: () => Promise<string | null>;
  pickAgentExecutable: () => Promise<string | null>;
  setSettingsChrome: (open: boolean) => Promise<void>;
  listOrcaProjects: () => Promise<OrcaProject[]>;
  pickPreviewElement: (id: number, x: number, y: number, detail: boolean) => Promise<PreviewElement | null>;
  openInExplorer: (targetPath: string) => Promise<void>;
  setPreviewShortcuts: (shortcuts: ShortcutOverrides) => void;
  onPreviewShortcut: (callback: (key: PreviewShortcut) => void) => () => void;
}

declare global {
  interface Window {
    flowDesktop?: FlowDesktopBridge;
  }
}
