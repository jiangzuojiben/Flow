import { contextBridge, ipcRenderer } from "electron";

export interface FlowDesktopBridge {
  readonly isElectron: true;
  readonly platform: string;
  readonly electronVersion: string;
  getServerUrl: () => Promise<string>;
  pickDirectory: () => Promise<string | null>;
  openInExplorer: (targetPath: string) => Promise<void>;
}

const bridge: FlowDesktopBridge = {
  isElectron: true,
  platform: process.platform,
  electronVersion: process.versions.electron,
  getServerUrl: () => ipcRenderer.invoke("flow:get-server-url"),
  pickDirectory: () => ipcRenderer.invoke("flow:pick-directory"),
  openInExplorer: (targetPath: string) => ipcRenderer.invoke("flow:open-in-explorer", targetPath),
};

contextBridge.exposeInMainWorld("flowDesktop", bridge);
