import { contextBridge, ipcRenderer, webFrame, webUtils } from "electron";
import type { AppUpdateState, ConversationNotice, FlowDesktopBridge, PreviewShortcut } from "../src/types/desktop.js";

const bridge: FlowDesktopBridge = {
  openReviewWindow: snapshot => ipcRenderer.invoke("flow:review-window", snapshot),
  setupProject: request => ipcRenderer.invoke("flow:setup-project", request),
  onSetupProgress: callback => {
    const handle = (_event: unknown, id: string, status: string) => callback(id, status);
    ipcRenderer.on("flow:setup-progress", handle);
    return () => { ipcRenderer.off("flow:setup-progress", handle); };
  },
  cancelSetup: id => ipcRenderer.invoke("flow:cancel-setup", id),
  openEditor: (target, editor) => ipcRenderer.invoke("flow:open-editor", target, editor),
  isElectron: true,
  platform: process.platform,
  electronVersion: process.versions.electron,
  getHostname: () => ipcRenderer.invoke("flow:hostname"),
  getFilePath: file => webUtils.getPathForFile(file),
  keepAwake: (enabled, display) => ipcRenderer.invoke("flow:keep-awake", enabled, display),
  setCloseGuardState: state => ipcRenderer.send("flow:close-guard-state", state),
  notify: (target, muteFocused) => ipcRenderer.invoke("flow:notify", target, muteFocused),
  onNotificationClick: callback => {
    const handle = (_event: unknown, target: ConversationNotice) => callback(target);
    ipcRenderer.on("flow:notification-click", handle);
    return () => { ipcRenderer.off("flow:notification-click", handle); };
  },
  onNotificationFailed: callback => {
    const handle = () => callback();
    ipcRenderer.on("flow:notification-failed", handle);
    return () => { ipcRenderer.off("flow:notification-failed", handle); };
  },
  setZoom: (factor) => ipcRenderer.invoke("flow:zoom", factor),
  getWindowZoom: () => webFrame.getZoomFactor(),
  getServerUrl: () => ipcRenderer.invoke("flow:get-server-url"),
  getStartupContext: () => ipcRenderer.invoke("flow:get-startup-context"),
  cliPath: action => ipcRenderer.invoke("flow:cli-path", action),
  onOpenProjectPath: callback => {
    const handle = (_event: unknown, dirPath: string) => callback(dirPath);
    ipcRenderer.on("flow:open-project-path", handle);
    return () => { ipcRenderer.off("flow:open-project-path", handle); };
  },
  getAppVersion: () => ipcRenderer.invoke("flow:get-app-version"),
  getUpdateState: () => ipcRenderer.invoke("flow:updater-state"),
  setUpdatePreferences: patch => ipcRenderer.invoke("flow:updater-preferences", patch),
  openUpdateRelease: () => ipcRenderer.invoke("flow:updater-release"),
  checkForUpdates: () => ipcRenderer.invoke("flow:updater-check"),
  downloadUpdate: () => ipcRenderer.invoke("flow:updater-download"),
  cancelUpdateDownload: () => ipcRenderer.invoke("flow:updater-cancel"),
  installUpdate: runningTasks => ipcRenderer.invoke("flow:updater-install", runningTasks),
  onUpdateState: callback => {
    const handle = (_event: unknown, state: AppUpdateState) => callback(state);
    ipcRenderer.on("flow:updater-event", handle);
    return () => { ipcRenderer.off("flow:updater-event", handle); };
  },
  pickDirectory: () => ipcRenderer.invoke("flow:pick-directory"),
  pickAgentExecutable: () => ipcRenderer.invoke("flow:pick-agent-executable"),
  setSettingsChrome: (frame, scheme) => ipcRenderer.invoke("flow:settings-chrome", frame, scheme),
  applyProxy: settings => ipcRenderer.invoke("flow:apply-proxy", settings),
  listOrcaProjects: () => ipcRenderer.invoke("flow:list-orca-projects"),
  pickPreviewElement: (id, x, y, detail) => ipcRenderer.invoke("flow:pick-preview-element", id, x, y, detail),
  openInExplorer: (targetPath: string) => ipcRenderer.invoke("flow:open-in-explorer", targetPath),
  setPreviewShortcuts: shortcuts => ipcRenderer.send("flow:preview-shortcuts", shortcuts),
  setSwitchTabHeld: held => ipcRenderer.send("flow:switch-tab-held", held),
  onSwitchTabEnd: callback => {
    const handle = () => callback();
    ipcRenderer.on("flow:switch-tab-end", handle);
    return () => { ipcRenderer.off("flow:switch-tab-end", handle); };
  },
  onPreviewShortcut: callback => {
    const handle = (_event: unknown, key: PreviewShortcut) => callback(key);
    ipcRenderer.on("flow:preview-shortcut", handle);
    return () => { ipcRenderer.off("flow:preview-shortcut", handle); };
  },
};

contextBridge.exposeInMainWorld("flowDesktop", bridge);
