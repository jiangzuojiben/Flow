import { WebSocket } from "ws";
import type { FlowCommandResultMap, WsServerMessage } from "@flow/shared";

type Turn = FlowCommandResultMap["session.turn"];

/** Read-only subscriptions for CLI waits. A watcher sees just its reply, never
 * another session, a full workspace snapshot or a terminal input channel. */
export class TurnFeed {
  private readonly listeners = new Map<string, { sessionId: string; sockets: Set<WebSocket> }>();
  constructor(private readonly read: (id: string) => Turn) {}

  subscribe(socket: WebSocket, id: string) {
    let turn: Turn;
    try { turn = this.read(id); }
    catch { socket.close(1008, "unknown turn"); return; }
    const entry = this.listeners.get(id) ?? { sessionId: turn.message.sessionId, sockets: new Set<WebSocket>() };
    entry.sockets.add(socket);
    this.listeners.set(id, entry);
    socket.on("error", () => socket.terminate());
    socket.once("close", () => {
      entry.sockets.delete(socket);
      if (!entry.sockets.size) this.listeners.delete(id);
    });
    socket.send(JSON.stringify({ kind: "turn.snapshot", ...turn } satisfies WsServerMessage));
  }

  publish(frame: Extract<WsServerMessage, { kind: "session.stream" }>) {
    // The database commits the final status, abort reason and elapsed time.
    if (["turn_done", "turn_error", "prompt_suggestion"].includes(frame.event.type)) return;
    this.send(frame.messageId, frame);
  }

  refresh(sessionId?: string) {
    for (const [id, entry] of this.listeners) {
      if (sessionId && entry.sessionId !== sessionId) continue;
      try { this.send(id, { kind: "turn.snapshot", ...this.read(id) }); }
      catch { for (const ws of entry.sockets) ws.close(1008, "turn unavailable"); }
    }
  }

  private send(id: string, frame: WsServerMessage) {
    const entry = this.listeners.get(id);
    if (!entry) return;
    const data = JSON.stringify(frame);
    for (const ws of entry.sockets) {
      // Slow readers resume from a fresh snapshot instead of queuing without a bound.
      if (ws.bufferedAmount > 4 * 1024 * 1024) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) ws.send(data);
    }
  }

  close() {
    for (const entry of this.listeners.values()) for (const ws of entry.sockets) ws.terminate();
    this.listeners.clear();
  }
}
