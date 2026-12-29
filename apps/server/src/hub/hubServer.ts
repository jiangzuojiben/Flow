import { createServer, type IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { HubError, HubStore } from "./hubStore.js";

export interface FlowHubOptions {
  dataDir: string;
  port?: number;
  host?: string;
  hubName?: string;
  pairCode?: string;
}

async function body(req: IncomingMessage, limit = 12 * 1024 * 1024) {
  const buffers: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw new HubError(413, "请求过大");
    buffers.push(chunk);
  }
  return JSON.parse(Buffer.concat(buffers).toString("utf8"));
}

export async function createFlowHubServer({ dataDir, port = 4318, host = "0.0.0.0", hubName, pairCode }: FlowHubOptions) {
  const store = new HubStore(dataDir, hubName, pairCode);
  const sockets = new Map<WebSocket, string>();
  const members = () => store.members(new Set(sockets.values()));
  const roster = (id: string) => {
    const list = members();
    return { hubName: store.hubName, self: list.find(m => m.id === id), members: list };
  };
  function broadcast(message: object) {
    const data = JSON.stringify(message);
    for (const ws of sockets.keys()) if (ws.readyState === WebSocket.OPEN) ws.send(data);
  }
  const announce = () => broadcast({ kind: "hub.roster", members: members() });
  const auth = (req: IncomingMessage, fallback?: string | null) =>
    store.authenticate(/^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? fallback ?? undefined);

  const server = createServer(async (req, res) => {
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(data));
    };
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;
      const get = req.method === "GET";
      const post = req.method === "POST";
      const del = req.method === "DELETE";
      if (get && path === "/api/hub/health") return send(200, { ok: true, hubName: store.hubName });
      if (post && path === "/api/hub/pair") {
        const { token, id } = store.pair(await body(req, 4096));
        for (const [ws, member] of sockets) if (member === id) ws.terminate();
        send(200, { ok: true, token, ...roster(id) });
        announce();
        return;
      }
      const id = auth(req);
      if (!id) throw new HubError(401, "请重新配对团队服务器");
      if (get && path === "/api/hub/roster") return send(200, roster(id));
      const project = /^\/api\/hub\/projects\/(.+?)\/(tickets|attachments\/([^/]+)\/([^/]+))$/.exec(path);
      if (project) {
        const key = decodeURIComponent(project[1]).toLowerCase();
        if (project[2] === "tickets") {
          if (get) return send(200, store.load(key));
          if (post) {
            const result = store.save(key, await body(req));
            send(200, result);
            broadcast({ kind: "hub.project.updated", projectKey: key, revision: result.revision });
            return;
          }
        } else if (get) {
          return send(200, store.attachment(key, decodeURIComponent(project[3]), decodeURIComponent(project[4])));
        } else if (del) {
          const expectedRevision = url.searchParams.get("revision") ?? undefined;
          const result = store.deleteAttachment(
            key,
            decodeURIComponent(project[3]),
            decodeURIComponent(project[4]),
            expectedRevision,
          );
          send(200, result);
          broadcast({ kind: "hub.project.updated", projectKey: key, revision: result.revision });
          return;
        }
      }
      throw new HubError(404, "未知接口");
    } catch (err) {
      send(err instanceof HubError ? err.status : 400, { ok: false, error: (err as Error).message });
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const waiting = new Set<WebSocket>();
  server.on("upgrade", (req, socket, head) => {
    const url = URL.parse(req.url ?? "/", "http://localhost");
    if (!url) return socket.destroy();
    const id = auth(req, url.searchParams.get("token"));
    if (!id || url.pathname !== "/ws") {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      sockets.set(ws, id);
      store.touch(id);
      ws.on("error", () => ws.terminate());
      ws.on("pong", () => waiting.delete(ws));
      ws.on("close", () => {
        waiting.delete(ws);
        sockets.delete(ws);
        store.touch(id);
        announce();
      });
      announce();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); resolve(); });
  }).catch(err => { store.db.close(); throw err; });
  const heartbeat = setInterval(() => {
    for (const ws of sockets.keys()) {
      if (waiting.has(ws)) ws.terminate();
      else { waiting.add(ws); ws.ping(); }
    }
  }, 20_000);
  const address = server.address();
  return {
    host, port: address && typeof address !== "string" ? address.port : port,
    hubName: store.hubName, pairCode: store.pairCode,
    close: async () => {
      clearInterval(heartbeat);
      const stopped = new Promise<void>(resolve => server.close(() => resolve()));
      for (const ws of sockets.keys()) ws.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await stopped;
      store.db.close();
    },
  };
}
