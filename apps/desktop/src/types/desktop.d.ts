import type { ShortcutOverrides } from "../workbench/keybindings.js";

export type DesktopProxyMode = "system" | "manual" | "direct";

export interface DesktopProxySettings {
  mode: DesktopProxyMode;
  httpProxy: string;
  httpsProxy: string;
  allProxy: string;
  noProxy: string;
  applyToAgents: boolean;
  applyToTerminals: boolean;
  applyToServerRequests: boolean;
  applyToBrowser: boolean;
}

export type PreviewShortcut = {
  id: number; type: "keydown" | "keyup"; code: string; ctrlKey: boolean; metaKey: boolean;
  altKey: boolean; shiftKey: boolean; repeat: boolean;
};

export type OrcaProject = { name: string; path: string; available: boolean };

export type StartupContext = {
  skipAutoOnboarding: boolean;
  forceOnboarding: boolean;
  pendingProjectPath?: string;
};

export type AppUpdateStatus =
  | "idle"
  | "unsupported"
  | "checking"
  | "available"
  | "not-available"
  | "downloading"
  | "downloaded"
  | "installing"
  | "error";

export type AppUpdatePreferences = {
  autoCheck: boolean;
  channel: "stable" | "prerelease";
  skippedVersion: string | null;
};

export type AppUpdateState = {
  status: AppUpdateStatus;
  preferences: AppUpdatePreferences;
  checkOnly: boolean;
  currentVersion: string;
  availableVersion?: string;
  releaseNotes?: string;
  progress?: number;
  detail?: string;
  error?: string;
};

// Only opaque routing keys cross the bridge. The main process owns the system copy.
export type ConversationNotice = { worktreeId: string; id: string } & (
  | { kind: "session" | "room" | "dispatch"; failed: boolean }
  | { kind: "approval" | "question"; sessionId: string }
  | { kind: "gate" }
);

export type PreviewElement = {
  tag: string; left: number; top: number; width: number; height: number;
  size: string; detail?: { selector: string; html: string; styles: string; origin: string };
};

export interface ReviewSnapshot {
  worktreeId: string;
  branch: string;
  path: string;
  head: string;
  capturedAt: string;
  patch: string;
  dark: boolean;
  truncated: boolean;
}

export type ProjectSetup = {
  id: string; kind: "folder" | "git" | "clone"; parent: string; name: string; source?: string;
};
export type EditorTarget = { projectId: string; worktreeId?: string; path: string };
export type EditorId = "code" | "cursor" | "zed";

export type CloseGuardState = {
  activeAiTasks: number;
  hasUnsavedChanges?: boolean;
};

export interface FlowDesktopBridge {
  setupProject?: (request: ProjectSetup) => Promise<string | null>;
  onSetupProgress?: (callback: (id: string, status: string) => void) => () => void;
  cancelSetup?: (id: string) => Promise<void>;
  openEditor?: (target: EditorTarget, editor: EditorId) => Promise<void>;
  openReviewWindow?: (snapshot: ReviewSnapshot) => Promise<void>;
  readonly isElectron: true;
  readonly platform: string;
  readonly electronVersion: string;
  getHostname: () => Promise<string>;
  getFilePath: (file: File) => string;
  keepAwake: (enabled: boolean, display?: boolean) => Promise<boolean>;
  setCloseGuardState: (state: CloseGuardState) => void;
  notify: (target: ConversationNotice, muteFocused: boolean) => Promise<boolean>;
  onNotificationClick: (callback: (target: ConversationNotice) => void) => () => void;
  onNotificationFailed: (callback: () => void) => () => void;
  setZoom: (factor: number) => Promise<void>;
  getWindowZoom: () => number;
  getServerUrl: () => Promise<string>;
  getStartupContext: () => Promise<StartupContext>;
  cliPath?: (action: "status" | "install" | "uninstall") => Promise<{
    installed: boolean; available: boolean; directory: string; changed: boolean;
  }>;
  onOpenProjectPath: (callback: (dirPath: string) => void) => () => void;
  getAppVersion: () => Promise<string>;
  getUpdateState: () => Promise<AppUpdateState>;
  setUpdatePreferences: (patch: Partial<AppUpdatePreferences>) => Promise<AppUpdateState>;
  openUpdateRelease: () => Promise<void>;
  checkForUpdates: () => Promise<AppUpdateState>;
  downloadUpdate: () => Promise<AppUpdateState>;
  cancelUpdateDownload?: () => Promise<AppUpdateState>;
  installUpdate: (runningTasks: number) => Promise<boolean>;
  onUpdateState: (callback: (state: AppUpdateState) => void) => () => void;
  pickDirectory: () => Promise<string | null>;
  pickAgentExecutable: () => Promise<string | null>;
  setSettingsChrome: (frame: boolean, scheme?: "dark" | "light") => Promise<void>;
  applyProxy?: (settings: DesktopProxySettings) => Promise<boolean>;
  listOrcaProjects: () => Promise<OrcaProject[]>;
  pickPreviewElement: (id: number, x: number, y: number, detail: boolean) => Promise<PreviewElement | null>;
  openInExplorer: (targetPath: string) => Promise<void>;
  setPreviewShortcuts: (shortcuts: ShortcutOverrides) => void;
  onPreviewShortcut: (callback: (key: PreviewShortcut) => void) => () => void;
  setSwitchTabHeld: (held: string | boolean) => void;
  onSwitchTabEnd: (callback: () => void) => () => void;
}

declare global {
  interface Window {
    flowDesktop?: FlowDesktopBridge;
  }
}
