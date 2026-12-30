import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import type { DesktopNavigation, DesktopResult, PluginConsent, WsClientMessage, WsServerMessage } from "@flow/shared";

type Response = Extract<WsClientMessage, { kind: "desktop.response" }>;

/** A request goes to one registered desktop. Unknown delivery is never retried. */
export class DesktopBridge {
  private clients = new Map<WebSocket, string | undefined>();
  private confirmations = new Map<string, { client: WebSocket; finish: (allow: boolean) => void }>();
  private pending = new Map<string, { client: WebSocket; finish: (result?: DesktopResult, error?: string) => void }>();
  constructor(private send: (client: WebSocket, frame: WsServerMessage) => void) {}

  get connected() { return this.clients.size > 0; }
  get activeWorktreeId() { return this.clients.values().next().value; }
  connect(client: WebSocket, active?: string) { this.clients.set(client, active); }
  disconnect(client: WebSocket) {
    this.clients.delete(client);
    for (const entry of this.confirmations.values()) if (entry.client === client) entry.finish(false);
    for (const entry of this.pending.values()) {
      if (entry.client === client) entry.finish(undefined, "桌面端连接已中断，操作结果未确认。");
    }
  }

  // An agent cannot approve its own charge through agents.respond or replay
  // an old action. Only the specific desktop that got this request can reply.
  confirmPlugin(input: Omit<PluginConsent, "id">, signal: AbortSignal): Promise<boolean> {
    const client = this.clients.keys().next().value;
    if (!client) throw new Error("请先打开 Flow 桌面端，确认插件操作。");
    if (this.confirmations.size >= 8) throw new Error("待确认的插件请求过多。");
    if (signal.aborted) return Promise.resolve(false);
    const id = randomUUID();
    return new Promise(resolve => {
      const cancel = () => finish(false);
      const timeout = setTimeout(cancel, 120_000);
      const finish = (allow: boolean) => {
        this.confirmations.delete(id);
        signal.removeEventListener("abort", cancel);
        clearTimeout(timeout);
        this.send(client, { kind: "plugin.dismiss", id });
        resolve(allow);
      };
      this.confirmations.set(id, { client, finish });
      signal.addEventListener("abort", cancel, { once: true });
      this.send(client, { kind: "plugin.confirm", request: { ...input, id } });
    });
  }

  answerPlugin(client: WebSocket, id: string, allow: boolean) {
    const pending = this.confirmations.get(id);
    if (pending?.client === client) pending.finish(allow === true);
  }

  respond(client: WebSocket, message: Response) {
    const entry = this.pending.get(message.id);
    if (entry && entry.client === client) entry.finish(message.result, message.error);
  }

  async request(worktreeId: string, request: DesktopNavigation) {
    const client = this.clients.keys().next().value;
    if (!client) throw new Error("请打开连接到该服务的 Flow 桌面端。");
    if (this.pending.size >= 32) throw new Error("桌面端请求过多，请稍后再试。");
    const id = randomUUID();
    return new Promise<DesktopResult>((resolve, reject) => {
      const timeout = setTimeout(() => finish(undefined, "桌面端未确认操作，请检查当前标签页。"), 10000);
      const finish = (result?: DesktopResult, error?: string) => {
        clearTimeout(timeout);
        this.pending.delete(id);
        if (result?.worktreeId === worktreeId) resolve(result);
        else reject(new Error(error || "桌面端未返回有效结果。"));
      };
      this.pending.set(id, { client, finish });
      this.send(client, { kind: "desktop.request", id, worktreeId, request });
    });
  }
}
