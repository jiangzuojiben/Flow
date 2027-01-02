import { userInfo } from "node:os";
import { WebSocket } from "ws";
import {
  evaluateTeamHubVersionWarning,
  EXPECTED_HUB_SCHEMA_VERSION,
  type FlowCommand,
  type TeamHubStatus,
  type TeamMemberRecord,
} from "@flow/shared";
import type { FlowSqliteStore, HubConfig } from "../db/sqliteStore.js";
import { runGit } from "../git/runGit.js";
import type { TicketService } from "../tickets/ticketService.js";
import { HttpTicketRepository, requestHub } from "./httpTicketRepository.js";

type PairCommand = Extract<FlowCommand, { type: "team.hub.pair" }>;

interface RemoteHubMeta {
  hubName?: string;
  hubVersion?: string;
  hubSchemaVersion?: number;
}

function parseRemoteHubMeta(raw: unknown): RemoteHubMeta {
  if (!raw || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  const hubName = typeof obj.hubName === "string" && obj.hubName.trim() ? obj.hubName.trim() : undefined;
  const hubVersion = typeof obj.version === "string" && obj.version.trim() ? obj.version.trim() : undefined;
  const hubSchemaVersion =
    typeof obj.schemaVersion === "number" && Number.isInteger(obj.schemaVersion) && obj.schemaVersion > 0
      ? obj.schemaVersion
      : undefined;
  return { hubName, hubVersion, hubSchemaVersion };
}

function pairing(cmd: PairCommand) {
  const input = cmd.pairInput?.trim() ?? "";
  const link = /^(flow|orca):\/\/pair\b/i.test(input) ? URL.parse(input) : undefined;
  const server = cmd.serverUrl?.trim() || link?.searchParams.get("server") || input;
  const code = cmd.code?.trim() || link?.searchParams.get("code")?.trim() || (cmd.serverUrl && !link ? input : "");
  const url = URL.parse(server);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || url.pathname !== "/") throw new Error("请填写有效的 HTTP 或 HTTPS 团队服务器地址");
  if (!code) throw new Error("请填写配对码");
  return { serverUrl: url.origin, code };
}

export class HubClient {
  private socket?: WebSocket;
  private reconnect?: NodeJS.Timeout;
  private watchdog?: NodeJS.Timeout;
  private repo?: HttpTicketRepository;
  private local!: TeamMemberRecord;
  private changing = false;
  private stopped = false;
  private startupTask?: Promise<void>;

  constructor(private store: FlowSqliteStore, private tickets: TicketService, private notify: () => void) {}

  private status(hub: TeamHubStatus) {
    this.store.teamHub = hub;
    this.notify();
  }

  private async probeHubMeta(config: HubConfig): Promise<RemoteHubMeta> {
    const health = await requestHub<Record<string, unknown>>(config.serverUrl, "/health")
      .then(parseRemoteHubMeta)
      .catch(() => ({} as RemoteHubMeta));
    if (health.hubSchemaVersion !== undefined && health.hubVersion !== undefined) {
      return health;
    }
    const roster = await requestHub<Record<string, unknown>>(config.serverUrl, "/roster", config.token)
      .then(parseRemoteHubMeta)
      .catch(() => ({} as RemoteHubMeta));
    return {
      hubName: roster.hubName ?? health.hubName,
      hubVersion: roster.hubVersion ?? health.hubVersion,
      hubSchemaVersion: roster.hubSchemaVersion ?? health.hubSchemaVersion,
    };
  }

  private async refresh(key?: string, revision?: string) {
    const projects = this.store.getSnapshot().projects.filter(p => !key || this.repo?.keys.get(p.id) === key);
    await Promise.all(projects.map(p => {
      if (revision && this.repo?.peekCached(p.id)?.revision === revision) return;
      this.repo?.invalidate(p.id);
      return this.tickets.reload(p.id, revision);
    }));
  }

  async start() {
    const config = this.store.getHubConfig();
    const git = await runGit(process.cwd(), ["config", "--global", "user.name"]).catch(() => undefined);
    const name = git?.stdout.trim() || userInfo().username;
    this.local = { name, id: "local", handle: name, lastSeenAt: new Date().toISOString() };
    await this.activate(config, [], false);
  }

  async pair(cmd: PairCommand) {
    return this.change(async () => {
      const { serverUrl, code } = pairing(cmd);
      const memberName = cmd.memberName?.trim() || this.local.name;
      const result = await requestHub<HubConfig & {
        members: TeamMemberRecord[];
        version?: string;
        schemaVersion?: number;
      }>(
        serverUrl, "/pair", undefined,
        { code, memberName, memberKey: this.store.hubMemberKey(serverUrl, memberName), avatarIndex: cmd.avatarIndex },
      );
      if (!result.token || !result.self?.id || !Array.isArray(result.members)) throw new Error("服务器返回的配对信息无效");
      const { token, hubName, self } = result;
      const pairMeta = parseRemoteHubMeta(result);
      await this.activate({ serverUrl, token, hubName, self }, result.members, true, pairMeta);
    });
  }

  disconnect() {
    return this.change(() => this.activate(undefined, [], true));
  }

  private async change(run: () => Promise<void>) {
    if (this.changing) throw new Error("正在切换团队服务器");
    this.changing = true;
    try {
      await run();
      return { hub: this.store.teamHub };
    } finally { this.changing = false; }
  }

  private async activate(
    config: HubConfig | undefined,
    members: TeamMemberRecord[],
    save: boolean,
    initialMeta?: RemoteHubMeta,
  ) {
    if (this.stopped) throw new Error("Flow 服务已关闭");
    this.stopSocket();
    await this.startupTask?.catch(() => {});
    this.startupTask = undefined;
    const repo = config && new HttpTicketRepository(config);
    await this.tickets.switchRepository(repo, () => {
      if (save) this.store.setHubConfig(config);
      this.repo = repo;
      if (!config) {
        this.status({
          paired: false,
          connected: false,
          members: [],
          self: this.local,
        });
        return;
      }
      const expectedSchemaVersion = EXPECTED_HUB_SCHEMA_VERSION;
      const versionWarning = initialMeta
        ? evaluateTeamHubVersionWarning(initialMeta.hubVersion, initialMeta.hubSchemaVersion, expectedSchemaVersion)
        : undefined;
      this.status({
        paired: true,
        connected: false,
        members,
        self: config.self,
        hubName: initialMeta?.hubName ?? config.hubName,
        serverUrl: config.serverUrl,
        hubVersion: initialMeta?.hubVersion,
        hubSchemaVersion: initialMeta?.hubSchemaVersion,
        expectedSchemaVersion,
        versionWarning,
      });
    });
    if (this.stopped) return;
    if (!save && config) {
      const bg = this.connect(config).then(async () => {
        if (!this.stopped && this.repo === repo && this.store.teamHub.connected) await this.refresh();
      }).catch(() => {});
      this.startupTask = bg;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([bg, new Promise<void>(r => { timer = setTimeout(r, 1200); })]);
      } finally {
        clearTimeout(timer);
      }
      return;
    }
    if (config) {
      await this.connect(config);
      if (this.stopped || !save && !this.store.teamHub.connected) return;
    }
    await this.refresh();
  }

  private connect(config: HubConfig, retry = 0) {
    return new Promise<void>(resolve => {
      const ws = new WebSocket(config.serverUrl.replace(/^http/, "ws") + "/ws", {
        headers: { Authorization: "Bearer " + config.token }, handshakeTimeout: 12_000,
      });
      this.socket = ws;
      let error = "团队服务器连接中断，正在重连";
      let probeTask: Promise<RemoteHubMeta> | undefined;
      const heartbeat = () => {
        if (ws !== this.socket) return;
        clearTimeout(this.watchdog);
        this.watchdog = setTimeout(() => ws.terminate(), 50_000);
      };
      ws.on("ping", heartbeat);
      ws.on("open", () => {
        if (ws === this.socket) this.watchdog = setTimeout(() => ws.terminate(), 15_000);
      });
      ws.on("message", raw => {
        if (ws !== this.socket) return;
        try {
          const msg = JSON.parse(String(raw));
          if (msg.kind === "hub.roster" && Array.isArray(msg.members)) {
            heartbeat();
            const members: TeamMemberRecord[] = msg.members;
            const fromWs = parseRemoteHubMeta(msg);
            const applyRoster = (meta: RemoteHubMeta) => {
              if (ws !== this.socket || this.stopped || ws.readyState !== WebSocket.OPEN) {
                resolve();
                return;
              }
              const self = members.find(m => m.id === config.self.id) ?? config.self;
              const expectedSchemaVersion = EXPECTED_HUB_SCHEMA_VERSION;
              const versionWarning = evaluateTeamHubVersionWarning(
                meta.hubVersion,
                meta.hubSchemaVersion,
                expectedSchemaVersion,
              );
              this.status({
                ...this.store.teamHub,
                connected: true,
                hubName: meta.hubName ?? this.store.teamHub.hubName ?? config.hubName,
                hubVersion: meta.hubVersion,
                hubSchemaVersion: meta.hubSchemaVersion,
                expectedSchemaVersion,
                versionWarning,
                lastError: undefined,
                members,
                self,
              });
              const flushed = this.tickets.flushDirtyProjects();
              if (retry) {
                void flushed.finally(() => {
                  if (!this.stopped && ws === this.socket) void this.refresh();
                });
              }
              retry = 0;
              resolve();
            };
            if (fromWs.hubSchemaVersion !== undefined && fromWs.hubVersion !== undefined) {
              applyRoster(fromWs);
            } else {
              probeTask ??= this.probeHubMeta(config);
              void probeTask.then(probed =>
                applyRoster({
                  hubName: fromWs.hubName ?? probed.hubName,
                  hubVersion: fromWs.hubVersion ?? probed.hubVersion,
                  hubSchemaVersion: fromWs.hubSchemaVersion ?? probed.hubSchemaVersion,
                }),
              );
            }
          } else if (msg.kind === "hub.project.updated" && typeof msg.projectKey === "string") {
            const rev = typeof msg.revision === "string" ? msg.revision : undefined;
            void this.refresh(msg.projectKey, rev);
          }
        } catch { ws.terminate(); }
      });
      ws.on("error", err => { error = err.message; });
      ws.on("close", () => {
        resolve();
        if (ws !== this.socket || this.stopped) return;
        clearTimeout(this.watchdog);
        const members = this.store.teamHub.members.map(m => ({ ...m, online: false }));
        this.status({ ...this.store.teamHub, connected: false, members,
          self: { ...config.self, online: false }, lastError: error });
        this.reconnect = setTimeout(() => void this.connect(config, retry + 1), Math.min(1000 * 2 ** retry, 15_000));
      });
    });
  }

  private stopSocket() {
    clearTimeout(this.reconnect);
    clearTimeout(this.watchdog);
    const socket = this.socket;
    this.socket = undefined;
    socket?.terminate();
  }

  async close() {
    this.stopped = true;
    this.stopSocket();
    await this.startupTask?.catch(() => {});
    await this.tickets.drain();
  }
}
