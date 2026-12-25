export interface FlowDesktopBridge {
  readonly isElectron: true;
  readonly platform: string;
  readonly electronVersion: string;
  getServerUrl: () => Promise<string>;
  pickDirectory: () => Promise<string | null>;
  openInExplorer: (targetPath: string) => Promise<void>;
}

declare global {
  interface Window {
    flowDesktop?: FlowDesktopBridge;
  }
}
