import { create } from "zustand";
import type { AppStateSnapshot, LocalService, LocalServiceScan } from "@flow/shared";
import { serviceAddress } from "../previewAddress";

// URLs (including potential query tokens) stay out of saved workbench layouts.
export type Preview = { title?: string; url?: string; service?: LocalService };
export const usePreviews = create<Record<string, Preview>>(() => ({}));
/** Ready Electron guests only. Removed on unmount or renderer loss. */
export const previewGuests = new Map<string, import("electron").WebviewTag>();

export function sameListener(a: LocalService, b: LocalService) {
  return a.worktreeId === b.worktreeId && a.terminalId === b.terminalId &&
    a.pid === b.pid && a.host === b.host && a.port === b.port;
}

type ServiceSnapshot = {
  worktrees: Pick<AppStateSnapshot["worktrees"][number], "id">[];
  terminals: Pick<AppStateSnapshot["terminals"][number], "id" | "worktreeId" | "status">[];
};

export function tracked(service: LocalService, snapshot: ServiceSnapshot) {
  return snapshot.worktrees.some(w => w.id === service.worktreeId) &&
    snapshot.terminals.some(t => t.id === service.terminalId && t.worktreeId === service.worktreeId && t.status === "running");
}

export function verifiedAddress(
  service: LocalService, scan: LocalServiceScan, runtime: { serverUrl: string; snapshot: ServiceSnapshot },
  rendererUrl: string, previous?: string,
) {
  if (!tracked(service, runtime.snapshot) || !scan.services.some(s => sameListener(s, service))) return;
  const root = serviceAddress(service, runtime.serverUrl, rendererUrl);
  if (!root || !previous) return root;
  const url = URL.parse(previous);
  if (url && /^https?:$/.test(url.protocol) && url.origin === new URL(root).origin && !url.username && !url.password) {
    return url.href;
  }
}
