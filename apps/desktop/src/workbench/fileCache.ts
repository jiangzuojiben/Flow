import type { FlowCommandResultMap } from "@flow/shared";

type Listing = FlowCommandResultMap["files.list"];
type Load = (refresh: boolean, signal: AbortSignal) => Promise<Listing>;
const empty = { paths: [] as string[], directories: [] as string[], truncated: false, error: "", loading: true };
const entries = new Map<string, FileCache>();
const lifetime = 30_000;

class FileCache {
  state = empty;
  private listeners = new Set<() => void>();
  private pending?: AbortController;
  private expires = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private focusTimer?: ReturnType<typeof setTimeout>;

  constructor(readonly id: string, private key: string, private load: Load) {}

  snapshot = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) {
      window.addEventListener("focus", this.focus);
      if (this.expires <= Date.now()) this.fetch(false);
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size) return;
      window.removeEventListener("focus", this.focus);
      clearTimeout(this.focusTimer);
      if (!this.pending) this.schedule();
    };
  };

  private schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.listeners.size) this.fetch(false);
      else if (entries.get(this.key) === this) entries.delete(this.key);
    }, Math.max(0, this.expires - Date.now()));
  }

  private focus = () => {
    clearTimeout(this.focusTimer);
    this.focusTimer = setTimeout(this.refresh, 150);
  };

  private publish(state: typeof empty) {
    this.state = state;
    this.listeners.forEach(listener => listener());
  }

  refresh = () => {
    this.pending?.abort();
    this.pending = undefined;
    this.expires = 0;
    if (this.listeners.size) this.fetch(true);
    else {
      this.publish(empty);
      this.schedule();
    }
  };

  private fetch(refresh: boolean) {
    if (this.pending) return;
    clearTimeout(this.timer);
    const request = this.pending = new AbortController();
    // Keep the expanded explorer mounted while replacing its data. Pickers
    // never accept these stale paths while the refresh is in flight.
    if (!this.state.loading) this.publish({ ...this.state, loading: true });
    this.load(refresh, request.signal).then(result => {
      if (request.signal.aborted) return;
      this.publish({ ...result, directories: result.directories ?? [], error: "", loading: false });
    }).catch(error => {
      if (!request.signal.aborted) this.publish({ ...empty, loading: false, error: String(error) });
    }).finally(() => {
      if (request.signal.aborted) return;
      this.pending = undefined;
      this.expires = Date.now() + (this.state.error ? 3000 : lifetime);
      this.schedule();
    });
  }
}

export function fileCache(id: string, key: string, load: Load) {
  let cache = entries.get(key);
  if (!cache) {
    cache = new FileCache(id, key, load);
    entries.set(key, cache);
  }
  return cache;
}

export function invalidateFiles(id?: string) {
  for (const entry of entries.values()) if (!id || entry.id === id) entry.refresh();
}
