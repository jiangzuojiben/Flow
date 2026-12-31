import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { ChatImage, WorkflowArtifactRef } from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../../../store/useFlowStore";

interface Request {
  consumers: number;
  controller: AbortController;
  promise: Promise<{ value: unknown }>;
}

/** One pool per mounted graph. Keep full values only while at least one pane
 * needs them. A tile may reuse a small preview but never initiates an image read. */
class ArchiveSession {
  requests = new Map<string, Request>();
  thumbnails = new Map<string, string>();
  subscribers = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.subscribers.add(listener);
    return () => { this.subscribers.delete(listener); };
  };

  acquire(dispatch: FlowUiState["dispatchCommand"], workflowId: string, artifactId: string) {
    let request = this.requests.get(artifactId);
    if (!request) {
      const controller = new AbortController();
      const promise = dispatch({ type: "workflow.artifact.read", workflowId, artifactId }, controller.signal);
      request = { consumers: 0, controller, promise };
      this.requests.set(artifactId, request);
    }
    request.consumers++;
    const active = request;
    return { promise: active.promise, release: () => {
      active.consumers--;
      if (!active.consumers) {
        active.controller.abort();
        this.requests.delete(artifactId);
      }
    } };
  }

  remember(digest: string, img: HTMLImageElement) {
    if (this.thumbnails.has(digest) || !img.naturalWidth || !img.naturalHeight) return;
    const canvas = document.createElement("canvas");
    const ratio = Math.min(1, 144 / Math.max(img.naturalWidth, img.naturalHeight));
    canvas.width = Math.max(1, Math.round(img.naturalWidth * ratio));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * ratio));
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    if (this.thumbnails.size >= 128) this.thumbnails.delete(this.thumbnails.keys().next().value!);
    this.thumbnails.set(digest, canvas.toDataURL("image/webp", 0.85));
    for (const listener of this.subscribers) listener();
  }
}

const Archive = createContext<ArchiveSession | null>(null);

export function ArtifactSession({ children }: { children: ReactNode }) {
  const [session] = useState(() => new ArchiveSession());
  return <Archive.Provider value={session}>{children}</Archive.Provider>;
}

export function Thumbnail({ digest, fallback }: { digest: string; fallback: ReactNode }) {
  const pool = useContext(Archive)!;
  const src = useSyncExternalStore(pool.subscribe, () => pool.thumbnails.get(digest));
  return src ? <img className="fg-thumbnail" src={src} alt="" draggable={false}/> : fallback;
}

export function ImageOutput({ image, digest }: { image: ChatImage; digest: string }) {
  const pool = useContext(Archive)!;
  return <img className="fg-image" alt={image.name} src={"data:" + image.mime + ";base64," + image.base64}
    onLoad={e => pool.remember(digest, e.currentTarget)}/>;
}

export function useArtifact(workflowId: string, artifact: WorkflowArtifactRef) {
  const pool = useContext(Archive)!;
  const dispatch = useFlowStore(s => s.dispatchCommand);
  const [data, setData] = useState<{ id: string; value?: unknown; error?: string }>();
  useEffect(() => {
    let mounted = true;
    const { promise, release } = pool.acquire(dispatch, workflowId, artifact.id);
    void promise.then(({ value }) => { if (mounted) setData({ id: artifact.id, value }); })
      .catch(error => { if (mounted) setData({ id: artifact.id, error: String(error) }); });
    return () => { mounted = false; release(); };
  }, [workflowId, artifact.id, dispatch, pool]);
  return data?.id === artifact.id ? data : undefined;
}
