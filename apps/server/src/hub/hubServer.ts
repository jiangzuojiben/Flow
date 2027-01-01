import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { HubError, HubStore } from "./hubStore.js";

/**
 * Current Team Hub ticket schema protocol version.
 * - 1 (or omitted): legacy ticket payload without E-14 fields
 * - 2: supports kind, reporter, reviewer, tags, comments, description, branchSlug, gitDelivery, and extended linkedTempRef
 */
export const HUB_SCHEMA_VERSION = 2;

declare const __FLOW_HUB_VERSION__: string | undefined;
declare const __FLOW_HUB_SCHEMA_VERSION__: number | undefined;

let cachedPackageVersion: string | undefined;

export function resolveHubVersion(): string {
  if (typeof __FLOW_HUB_VERSION__ === "string" && __FLOW_HUB_VERSION__.trim()) {
    return __FLOW_HUB_VERSION__.trim();
  }
  if (cachedPackageVersion) return cachedPackageVersion;
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version.trim()) {
      cachedPackageVersion = pkg.version.trim();
      return cachedPackageVersion;
    }
  } catch {
    // Standalone bundle or packaged runtime without adjacent package.json
  }
  return "0.0.0";
}

export function resolveHubSchemaVersion(): number {
  if (
    typeof __FLOW_HUB_SCHEMA_VERSION__ === "number" &&
    Number.isInteger(__FLOW_HUB_SCHEMA_VERSION__) &&
    __FLOW_HUB_SCHEMA_VERSION__ > 0
  ) {
    return __FLOW_HUB_SCHEMA_VERSION__;
  }
  return HUB_SCHEMA_VERSION;
}

export interface FlowHubOptions {
  dataDir: string;
  port?: number;
  host?: string;
  hubName?: string;
  pairCode?: string;
  version?: string;
  schemaVersion?: number;
}

export interface ParsedHubCliOptions extends FlowHubOptions {
  rotateCode: boolean;
  showHelp: boolean;
  showVersion: boolean;
}

function parsePort(raw: string, source: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid port from ${source}: "${raw}"`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0 || value > 65535) {
    throw new Error(`Port out of range (0-65535) from ${source}: "${raw}"`);
  }
  return value;
}

export function parseHubCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedHubCliOptions {
  let host = env.FLOW_HUB_HOST?.trim() || "0.0.0.0";
  let port = env.FLOW_HUB_PORT?.trim() ? parsePort(env.FLOW_HUB_PORT, "FLOW_HUB_PORT") : 4318;
  let dataDir = env.FLOW_HUB_DATA_DIR?.trim() || join(homedir(), ".flow-hub");
  let hubName = env.FLOW_HUB_NAME?.trim() || undefined;
  let pairCode = env.FLOW_HUB_PAIR_CODE?.trim() || undefined;
  let rotateCode = false;
  let showHelp = false;
  let showVersion = false;

  const readValue = (index: number, flag: string, inline?: string): [string, number] => {
    if (inline !== undefined) {
      if (!inline.trim()) throw new Error(`Missing value for ${flag}`);
      return [inline, index];
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return [next, index + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      showHelp = true;
      continue;
    }
    if (token === "--version" || token === "-v") {
      showVersion = true;
      continue;
    }
    if (token === "--rotate-code") {
      rotateCode = true;
      pairCode = undefined;
      continue;
    }
    const eqIndex = token.indexOf("=");
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    const inline = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined;
    switch (flag) {
      case "--host": {
        const [val, nextIdx] = readValue(i, flag, inline);
        host = val.trim();
        if (!host) throw new Error("Missing value for --host");
        i = nextIdx;
        break;
      }
      case "--port": {
        const [val, nextIdx] = readValue(i, flag, inline);
        port = parsePort(val, "--port");
        i = nextIdx;
        break;
      }
      case "--data-dir": {
        const [val, nextIdx] = readValue(i, flag, inline);
        dataDir = val.trim();
        if (!dataDir) throw new Error("Missing value for --data-dir");
        i = nextIdx;
        break;
      }
      case "--name": {
        const [val, nextIdx] = readValue(i, flag, inline);
        hubName = val.trim() || undefined;
        i = nextIdx;
        break;
      }
      case "--pair-code": {
        const [val, nextIdx] = readValue(i, flag, inline);
        pairCode = val.trim();
        if (!pairCode) throw new Error("Missing value for --pair-code");
        rotateCode = false;
        i = nextIdx;
        break;
      }
      default:
        throw new Error(`Unknown option: ${token}`);
    }
  }

  if (rotateCode) {
    pairCode = randomBytes(6).toString("hex").toUpperCase();
  }

  return { host, port, dataDir, hubName, pairCode, rotateCode, showHelp, showVersion };
}

export async function runFlowHubCli(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
) {
  const options = parseHubCliArgs(argv, env);
  const version = resolveHubVersion();
  const schemaVersion = resolveHubSchemaVersion();

  if (options.showHelp) {
    console.log(`Flow Team Hub v${version} (schema v${schemaVersion})

Usage:
  node flow-hub-standalone.mjs [options]

Options:
  --host <host>           Bind address (env: FLOW_HUB_HOST, default: 0.0.0.0)
  --port <port>           Listen port (env: FLOW_HUB_PORT, default: 4318)
  --data-dir <dir>        SQLite data directory (env: FLOW_HUB_DATA_DIR, default: ~/.flow-hub)
  --name <name>           Team Hub display name (env: FLOW_HUB_NAME)
  --pair-code <code>      Set explicit pairing code (env: FLOW_HUB_PAIR_CODE)
  --rotate-code           Generate and persist a new random pairing code
  -v, --version           Print version and schema version
  -h, --help              Show this help message`);
    return undefined;
  }

  if (options.showVersion) {
    console.log(`flow-hub ${version} (schema v${schemaVersion})`);
    return undefined;
  }

  const hub = await createFlowHubServer({
    host: options.host,
    port: options.port,
    dataDir: options.dataDir,
    hubName: options.hubName,
    pairCode: options.pairCode,
    version,
    schemaVersion,
  });

  console.log(`\n${hub.hubName} v${hub.version} (schema v${hub.schemaVersion}) · ${hub.host}:${hub.port}`);
  console.log(`数据目录：${options.dataDir}`);
  console.log("请选择团队可访问的网卡，仅向团队成员分享配对链接：");
  const addresses = new Set(
    Object.values(networkInterfaces())
      .flat()
      .filter((n): n is NonNullable<typeof n> => Boolean(n && n.family === "IPv4" && !n.internal))
      .map(n => n.address),
  );
  if (!["0.0.0.0", "::"].includes(hub.host)) {
    addresses.clear();
    addresses.add(hub.host);
  }
  if (!addresses.size) addresses.add("localhost");
  for (const address of addresses) {
    const formattedHost = address.includes(":") ? `[${address}]` : address;
    console.log(`flow://pair?server=http://${formattedHost}:${hub.port}&code=${encodeURIComponent(hub.pairCode)}`);
  }
  console.log("\n刷新配对码可追加参数 --rotate-code");

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void hub.close().finally(() => process.exit(0));
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, shutdown);
  }
  return hub;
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

export async function createFlowHubServer({
  dataDir,
  port = 4318,
  host = "0.0.0.0",
  hubName,
  pairCode,
  version,
  schemaVersion,
}: FlowHubOptions) {
  const hubVersion = version?.trim() || resolveHubVersion();
  const hubSchemaVersion = schemaVersion ?? resolveHubSchemaVersion();
  const store = new HubStore(dataDir, hubName, pairCode);
  const sockets = new Map<WebSocket, string>();
  const members = () => store.members(new Set(sockets.values()));
  const roster = (id: string) => {
    const list = members();
    return {
      hubName: store.hubName,
      version: hubVersion,
      schemaVersion: hubSchemaVersion,
      self: list.find(m => m.id === id),
      members: list,
    };
  };
  function broadcast(message: object) {
    const data = JSON.stringify(message);
    for (const ws of sockets.keys()) if (ws.readyState === WebSocket.OPEN) ws.send(data);
  }
  const announce = () =>
    broadcast({ kind: "hub.roster", version: hubVersion, schemaVersion: hubSchemaVersion, members: members() });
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
      if (get && path === "/api/hub/health") {
        return send(200, {
          ok: true,
          hubName: store.hubName,
          version: hubVersion,
          schemaVersion: hubSchemaVersion,
        });
      }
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
    version: hubVersion, schemaVersion: hubSchemaVersion,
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
