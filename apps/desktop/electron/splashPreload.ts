import { contextBridge, ipcRenderer } from "electron";
import type { StartupState } from "./startup.js";

export interface FlowSplashBridge {
  getState: () => Promise<StartupState>;
  onState: (callback: (state: StartupState) => void) => () => void;
  retry: () => Promise<void>;
  copyDiagnostics: () => Promise<boolean>;
  openDownloadUrl: (url: string) => Promise<boolean>;
  quit: () => void;
}

const bridge: FlowSplashBridge = {
  getState: () => ipcRenderer.invoke("flow:splash-state"),
  onState: (callback) => {
    const handle = (_event: unknown, state: StartupState) => callback(state);
    ipcRenderer.on("flow:splash-state", handle);
    return () => {
      ipcRenderer.off("flow:splash-state", handle);
    };
  },
  retry: () => ipcRenderer.invoke("flow:splash-retry"),
  copyDiagnostics: () => ipcRenderer.invoke("flow:splash-copy-diagnostics"),
  openDownloadUrl: (url) => ipcRenderer.invoke("flow:splash-open-url", url),
  quit: () => ipcRenderer.send("flow:splash-quit"),
};

contextBridge.exposeInMainWorld("flowSplash", bridge);
