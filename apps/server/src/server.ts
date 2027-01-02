import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { defaultWorkspaceStage, ForkReviewRequired, HistoryForkRequired, isWorkspaceStage, mediaType, TerminalShellError, terminalShellNames } from "@flow/shared";
import type {
  EpicAutoRunRecord,
  FlowCommand,
  FlowCommandResultMap,
  ProjectRecord,
  SideQuestionFrame,
  WorktreeRecord,
  WsClientMessage,
  WsServerMessage,
} from "@flow/shared";
import { FlowSqliteStore } from "./db/sqliteStore.js";
import { usageHistory } from "./db/usageHistory.js";
import { renameReviewNotes, reviewNotes } from "./db/reviewNotes.js";
import { formatMainPreviewGuardMessage, GitWorktreeManager } from "./git/worktreeManager.js";
import { WorktreeIntegration } from "./git/integration.js";
import { DeliveryService } from "./delivery/delivery.js";
import type { GithubApi } from "./delivery/githubApi.js";
import { inspectTree, staleIntegration } from "./git/integrationStatus.js";
import { readHistory, readHistoryDiff, readHistoryPatch } from "./git/history.js";
import { changeStage, commitIndex, readIndex } from "./git/indexActions.js";
import {
  inspectTicketGitStatus,
  pushTicketChanges,
} from "./git/ticketPush.js";
import { searchSymbols } from "./git/workspaceSymbols.js";
import { WorkspaceIndexes } from "./git/workspaceIndex.js";
import { createFile, listFiles, readOrSaveFile, searchFiles } from "./git/workspaceFiles.js";
import { checkWorkspaceMedia, serveSessionScratchMedia, serveWorkspaceMedia } from "./git/workspaceMedia.js";
import { createDirectory, renameEntry } from "./git/workspaceTree.js";
import { PtySessionManager } from "./pty/ptyManager.js";
import { terminalDirectory } from "./pty/terminalDirectory.js";
import { detectTerminalShells, resolveTerminalShell } from "./pty/terminalShells.js";
import { CliWriters } from "./pty/cliWriters.js";
import { createServiceScanner } from "./services/localServices.js";
import { runSystemPreflight } from "./system/preflight.js";
import { CliRuntime, runtimeVersion } from "./system/cliRuntime.js";
import { DesktopBridge } from "./system/desktopBridge.js";
import { PluginAgentBridge } from "./plugins/agentBridge.js";
import { PluginNetwork } from "./plugins/network.js";
import { PluginService } from "./plugins/pluginService.js";
import { ProxySettingsService } from "./system/proxySettings.js";
import { TurnFeed } from "./system/turnFeed.js";
import { AgentSettingsService } from "./adapters/agentSettings.js";
import { QuotaService } from "./adapters/quotaService.js";
import { AgentApprovals } from "./adapters/agentApprovals.js";
import { AgentAdapterRegistry } from "./adapters/cliAdapters.js";
import { AgentSessionService } from "./sessions/agentSessionService.js";
import { readSessionVisualHtml, sessionScratchDir, stageSessionAttachment } from "./sessions/chatImages.js";
import { SessionForks } from "./sessions/sessionFork.js";
import { SessionRewinds } from "./sessions/sessionRewind.js";
import { PlanService } from "./plans/planService.js";
import { WorkflowEngine } from "./workflow/workflowEngine.js";
import { WorkflowGraphService } from "./workflow/graph/service.js";
import { WorkflowAgentTools } from "./workflow/graph/agentTools.js";
import { workflowExamples } from "@flow/shared";
import { ProjectSpaceService } from "./projectSpace/projectSpaceService.js";
import { TeamWorkEngine } from "./teamwork/teamworkEngine.js";
import { TaskDispatcher } from "./teamwork/taskDispatcher.js";
import { GitTicketRepository } from "./tickets/ticketRepository.js";
import { TicketService } from "./tickets/ticketService.js";
import { EpicAutoRunner } from "./tickets/epicAutoRunner.js";
import { EpicDeliveryService } from "./tickets/epicDeliveryService.js";
import { TicketVerifyService } from "./tickets/ticketVerifyService.js";
import { HubClient } from "./hub/hubClient.js";
import { captureUiReviewArtifacts, readUiReviewArtifact, scanUiReviewArtifacts } from "./uiReview/artifacts.js";
import { runProjectVisualVerify } from "./uiReview/visualVerify.js";

export interface FlowServerOptions {
  dataDir: string;
  /** Only supplied in-process by the offline integration fixtures. */
  githubApi?: GithubApi;
  /** In-process transport for offline plugin integration tests. */
  pluginFetch?: typeof fetch;
  port?: number;
  host?: string;
}

export interface FlowServerHandle {
  port: number;
  host: string;
  store: FlowSqliteStore;
  worktrees: GitWorktreeManager;
  ptys: PtySessionManager;
  sessions: AgentSessionService;
  plans: PlanService;
  workflows: WorkflowEngine;
  teamwork: TeamWorkEngine;
  tickets: TicketService;
  ticketVerify: TicketVerifyService;
  executeCommand: <C extends FlowCommand>(cmd: C, signal?: AbortSignal) => Promise<FlowCommandResultMap[C["type"]]>;
  close: () => Promise<void>;
}

function localOrigin(origin?: string): boolean {
  if (!origin || origin === "file://") return true;
  const loopback = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/.exec(origin);
  return Boolean(loopback && loopback[1] === (process.env.FLOW_RENDERER_PORT || "5173"));
}

function setCors(res: ServerResponse): void {
  const origin = res.req.headers.origin;
  if (origin && localOrigin(origin)) res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  setCors(res);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 36 * 1024 * 1024) throw new Error("请求内容超过 36 MB");
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return (raw ? JSON.parse(raw) : {}) as T;
}

export async function createFlowServer(options: FlowServerOptions): Promise<FlowServerHandle> {
  const dataDir = resolve(options.dataDir);
  const runtime = new CliRuntime(dataDir);
  try {
    return await startFlowServer(options, runtime);
  } catch (error) {
    runtime.close();
    throw error;
  }
}

async function startFlowServer(options: FlowServerOptions, runtime: CliRuntime): Promise<FlowServerHandle> {
  const { dataDir } = runtime;
  const dbPath = join(dataDir, "state.sqlite");
  const worktreesDir = join(dataDir, "worktrees");

  const store = new FlowSqliteStore(dbPath);
  // On Windows the detached CLI observer can be committing an exit on
  // its own connection. Let SQLite serialize a short overlap with the UI.
  // A longer conflict still fails before we can start another writer.
  if (process.platform === "win32") store.db.exec("PRAGMA busy_timeout = 250");
  const worktrees = new GitWorktreeManager(worktreesDir);

  const clients = new Map<string, WebSocket>();
  const eventWatchers = new Set<WebSocket>();
  const terminalSubscribers = new Map<string, Set<WebSocket>>();

  const sendWs = (ws: WebSocket, msg: WsServerMessage): void => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  };

  const broadcastWs = (msg: WsServerMessage): void => {
    const encoded = JSON.stringify(msg);
    for (const client of clients.values()) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(encoded);
      }
    }
  };
  const indexes = new WorkspaceIndexes(worktreeId => broadcastWs({ kind: "files.changed", worktreeId }));
  const desktop = new DesktopBridge(sendWs);

  // Serialize background refreshes per checkout. A late result from a
  // preceding save must not replace the latest diff, or hold the directory
  // open after shutdown on Windows.
  const pendingDiffs = new Map<string, Promise<void>>();
  const refreshAgain = new Set<string>();
  const shutdown = new AbortController();
  let closing = false;
  const refreshWorktree = (id: string) => {
    if (closing || !clients.size) return;
    if (pendingDiffs.has(id)) { refreshAgain.add(id); return; }
    const refresh = async () => {
      do {
        refreshAgain.delete(id);
        const wt = store.getWorktree(id);
        if (!wt || !store.getProject(wt.projectId)?.isGitRepo) break;
        const diff = await worktrees.getDiffSnapshot(wt, "uncommitted");
        if (!closing && !refreshAgain.has(id) && store.getWorktree(id)?.branch === wt.branch)
          broadcastWs({ kind: "worktree.diff", diff });
      } while (!closing && refreshAgain.has(id));
    };
    pendingDiffs.set(id, refresh().catch(error => console.warn("无法刷新工作区变更", error))
      .finally(() => { pendingDiffs.delete(id); refreshAgain.delete(id); }));
  };

  const broadcastState = () => {
    if (!closing && clients.size) broadcastWs({ kind: "state.snapshot", snapshot: store.getSnapshot() });
  };
  let syncQuotas: (() => void) | undefined;
  const proxySettings = new ProxySettingsService(store, () => {
    syncQuotas?.();
    broadcastState();
  });
  store.setNetworkProxyProvider(() => proxySettings.getSummary());
  const plugins = new PluginService(store.db, {
    changed: () => broadcastWs({ kind: "plugin.changed" }),
    worktree: id => store.getWorktree(id),
    assertWritable: id => { ensureGitIdle(id); integrations.assertWritable(id); },
    filesChanged: id => {
      indexes.invalidate(id);
      broadcastWs({ kind: "files.changed", worktreeId: id });
      refreshWorktree(id);
    },
    confirm: (request, signal) => desktop.confirmPlugin(request, signal),
  }, new PluginNetwork(proxySettings, options.pluginFetch));

  const ptys = new PtySessionManager({
    onOutput: (terminalId, data) => {
      const subs = terminalSubscribers.get(terminalId);
      if (!subs) return;
      for (const ws of subs) {
        sendWs(ws, { kind: "pty.output", terminalId, data });
      }
    },
    onExit: (terminalId, exitCode) => {
      const subs = terminalSubscribers.get(terminalId);
      if (!subs) return;
      for (const ws of subs) {
        sendWs(ws, { kind: "pty.exit", terminalId, exitCode });
      }
    },
    onLifecycleChange: () => {
      broadcastState();
    },
  }, new CliWriters(store), runtime, baseEnv => proxySettings.buildEnvForTerminal(baseEnv));

  store.setLiveTerminalsProvider(() => ptys.listSessions());
  const publishAgents = broadcastState;
  const agents = new AgentSettingsService(store.db, () => {
    syncQuotas?.();
    publishAgents();
  }, proxySettings);
  agents.cliEnvironment = (env, sessionId) => {
    const session = store.getAgentSession(sessionId);
    return runtime.environment(env, session?.id, session?.worktreeId);
  };
  const quotas = new QuotaService(agents, publishAgents, undefined, proxySettings);
  syncQuotas = () => quotas.sync();
  const turnFeed: TurnFeed = new TurnFeed(id => sessions.readTurn(id));
  const approvals = new AgentApprovals(() => {
    sessions.invalidateQueueEditsForApprovals();
    publishAgents();
    turnFeed.refresh();
  });
  store.setAgentStateProvider(() => ({
    installedAgents: agents.agents, agentSettings: agents.settings, agentApprovals: approvals.list(), agentQuotas: quotas.list(),
  }));
  await agents.refresh();
  const adapters = new AgentAdapterRegistry(dataDir, agents, approvals);
  const forks = new SessionForks(store, adapters);
  const plans = new PlanService(store, worktrees, adapters);
  const workflows = new WorkflowEngine(store, worktrees, adapters);
  const workflowGraphs = new WorkflowGraphService(store, workflows, adapters);
  const graphTools = new WorkflowAgentTools(store, workflows, workflowGraphs, () => plugins.registry.enabled);
  const pluginBridge = new PluginAgentBridge(plugins, session => graphTools.open(session));
  const teamwork = new TeamWorkEngine(store, worktrees, adapters, {
    onRoomMessagesUpdated: (roomId, messages) => {
      broadcastWs({ kind: "team.room.messages", roomId, messages });
    },
  });
  const projectSpace = new ProjectSpaceService(store, workflows, teamwork);
  const sessions = new AgentSessionService(store, ptys, adapters, dataDir, {
    isConnected: id => clients.get(id)?.readyState === WebSocket.OPEN,
    openPlugins: (session, signal, saved) => pluginBridge.open(session, actualPort, signal, saved),
    assertAgentStart: (id, policy) => {
      ensureGitIdle(id);
      if (policy !== "plan_readonly") integrations.assertWritable(id);
    },
    onTurnChanged: publishAgents,
    onStreamEvent: (sessionId, messageId, event, revision) => {
      const frame = { kind: "session.stream", sessionId, messageId, event, revision } as const;
      broadcastWs(frame);
      turnFeed.publish(frame);
    },
    onMessagesUpdated: (sessionId, messages) => {
      broadcastWs({ kind: "session.messages", sessionId, messages });
      turnFeed.refresh(sessionId);
    },
    onWorktreeMayHaveChanged: refreshWorktree,
  });

  const tickets = new TicketService(store, new GitTicketRepository(dataDir), worktrees, sessions, adapters);
  const ticketVerify = new TicketVerifyService(store, {
    onWorktreeChanged: refreshWorktree,
  });
  const epicRunner = new EpicAutoRunner(store, tickets, worktrees, sessions, adapters, {
    onStateChanged: () => {
      if (!closing && clients.size) {
        broadcastWs({ kind: "state.snapshot", snapshot: store.getSnapshot() });
      }
    },
    onWorktreeChanged: refreshWorktree,
  }, {
    delivery: {
      getPolicy: target => delivery.getPolicy(target),
      finishAutoRun: auto => trackLanding(auto.run.projectId, delivery.finishAutoRun(auto)),
      getTrainEntry: target => delivery.getTrainEntry(target),
    },
    ticketVerify,
  });
  store.setEpicAutoRunsProvider(() => epicRunner.list());
  const hub = new HubClient(store, tickets, () => broadcastWs({ kind: "state.snapshot", snapshot: store.getSnapshot() }));

  store.subscribe((event, snapshot) => {
    broadcastWs({ kind: "domain.event", event, snapshot });
    if (event.seq > 0) for (const ws of eventWatchers) {
      if (ws.bufferedAmount > 1_000_000) ws.terminate();
      else sendWs(ws, { kind: "events.updated" });
    }
  });

  const gitOperations = new Set<string>();
  const dispatcher = new TaskDispatcher(store, worktrees, sessions, agents, ensureGitIdle);
  store.setDispatchesProvider(() => dispatcher.records.summaries());
  const rewinds = new SessionRewinds(store, adapters, (id, restoreFiles) => {
    if (restoreFiles) ensureIdle(id);
    else ensureGitIdle(id);
  }, (session, restored) => {
    broadcastWs({ kind: "session.messages", sessionId: session.id, messages: store.listSessionMessages(session.id) });
    if (restored) refreshWorktree(session.worktreeId);
  });
  // Child worktrees and pipelines don't have rows while Git prepares them.
  const preparingCheckouts = new Map<Promise<unknown>, string>();
  function ensureIdle(id: string, owner?: EpicAutoRunRecord) {
    if (deliveryDesk.busy(id)) throw new Error("工作树正在测试或提交 GitHub 操作，请稍后再试。");
    if (
      gitOperations.has(id) ||
      rewinds.inProgress(id) ||
      forks.inProgress(id) ||
      [...preparingCheckouts.values()].includes(id) ||
      epicRunner.isWorktreeBusy(id, owner) ||
      ticketVerify.isWorktreeBusy(id) ||
      dispatcher.isBusy(id) ||
      store.hasRunningTasks(id)
    ) {
      throw new Error("这个工作区有正在进行的任务，请先等待完成或停止任务。");
    }
  }

  function ensureGitIdle(id?: string) {
    if (id && deliveryDesk.busy(id)) throw new Error("工作树正在测试或提交 GitHub 操作，请稍后再试。");
    if (id && rewinds.inProgress(id)) throw new Error("正在回退聊天，请稍后再试。");
    if (id && gitOperations.has(id)) throw new Error("正在更新 Git 状态，请稍后再试。");
  }

  function integrationBusy(id: string) {
    if (deliveryDesk.busy(id)) return "正在测试或提交 GitHub 操作";
    try { ensureIdle(id); } catch { return "有任务正在运行"; }
    if (ptys.listSessions().some(t => t.worktreeId === id && t.status === "running" && t.linkedAgentSessionId))
      return "有智能体正在使用 CLI，请先切回聊天";
  }
  const integrationJobs = new Set<Promise<unknown>>();
  const deliveryDesk = new DeliveryService(store, { busy: integrationBusy, refresh: refreshWorktree }, options.githubApi);
  const integrations = new WorktreeIntegration(store, worktrees, {
    busy: integrationBusy,
    terminalOpen: id => ptys.listSessions().some(t => t.worktreeId === id && t.status === "running"),
    drain: id => pendingDiffs.get(id),
    acquire(ids) {
      for (const id of ids) {
        const reason = integrationBusy(id);
        if (reason) throw new Error("工作树" + reason + "。");
      }
      for (const id of ids) gitOperations.add(id);
      return () => {
        for (const id of ids) {
          gitOperations.delete(id);
          refreshWorktree(id);
        }
      };
    },
  });

  const landings = new Map<Promise<unknown>, string>();
  async function trackLanding<T>(projectId: string, pending: Promise<T>) {
    landings.set(pending, projectId);
    try {
      return await pending;
    } finally {
      landings.delete(pending);
    }
  }
  const delivery = new EpicDeliveryService(store, worktrees, gitOperations, {
    ensureIdle,
    beforeCleanup: async id => {
      await pendingDiffs.get(id);
      ptys.closeForWorktree(id);
    },
    refresh: refreshWorktree,
    onTrainChanged: () => {
      if (!closing && clients.size) {
        broadcastWs({ kind: "state.snapshot", snapshot: store.getSnapshot() });
      }
    },
    sessions,
    adapters,
    githubApi: options.githubApi,
  });
  store.setMergeTrainsProvider(() => delivery.listMergeTrain());
  tickets.setEpicHooks({
    isEpicAutoRunning: (projectId, epicId) => {
      const rec = epicRunner.list().find(r => r.projectId === projectId && r.epicId === epicId);
      if (!rec) return false;
      return rec.status === "running" || Boolean(rec.worktreeId && epicRunner.isWorktreeBusy(rec.worktreeId));
    },
    isEpicLanding: (projectId, epicId) => Boolean(delivery.getTrainEntry({ projectId, epicId })),
    isTicketVerifyRunning: (projectId, ticketId) => ticketVerify.isTicketBusy(projectId, ticketId),
    inspectEpicDelivery: target => delivery.inspect(target),
    onEpicDeleted: () => {
      epicRunner.reloadFromStore();
    },
    ensureWorktreeIdle: id => ensureIdle(id),
    beforeWorktreeCleanup: async id => {
      await pendingDiffs.get(id);
      ptys.closeForWorktree(id);
    },
    refreshWorktree,
    acquireWorktreeGitLock: id => {
      gitOperations.add(id);
      return () => {
        gitOperations.delete(id);
      };
    },
  });

  function assertMainNotInPreview(wt: WorktreeRecord, actionLabel: string) {
    if (!wt.isMainCheckout) return;
    const activePreview = store.getMainPreview(wt.projectId);
    if (activePreview) {
      throw new Error(formatMainPreviewGuardMessage(actionLabel, activePreview));
    }
  }

  async function executeCommand<C extends FlowCommand>(
    cmd: C, signal: AbortSignal = shutdown.signal, onSideText?: (delta: string) => void
  ): Promise<FlowCommandResultMap[C["type"]]> {
    if (closing) throw new Error("服务正在关闭，请稍后重试。");
    if (cmd.type === "workflow.graph.decide" && cmd.decision === "apply") {
      const def = workflows.planner.definition(cmd.workflowId, cmd.expectedVersion);
      ensureGitIdle(store.listWorktreesForProject(def.projectId).find(w => w.isMainCheckout)?.id);
    }
    if (cmd.type === "workflow.graph.assist") ensureGitIdle(cmd.worktreeId);
    if (cmd.type === "workflow.save" || cmd.type === "workflow.seedTemplates" || cmd.type === "workflow.fromPlan") {
      // These commands mirror files in the project root, even when their UI
      // was opened in another checkout.
      const projectId = cmd.type === "workflow.fromPlan" ? store.getPlan(cmd.planId)?.projectId : cmd.projectId;
      if (projectId) ensureGitIdle(store.listWorktreesForProject(projectId).find(w => w.isMainCheckout)?.id);
    }
    if ((gitOperations.size || rewinds.busy || /^(files\.(save|create|mkdir|rename)|worktree\.checkpoint|workflow\.run\.(start|resume)|team\.pipeline\.start)$/.test(cmd.type))
      && cmd.type !== "session.rewind" && cmd.type !== "session.abort" && !cmd.type.startsWith("delivery.")) {
      const id = cmd.type === "session.fork" || cmd.type === "session.rewind.preview" ? store.getAgentSession(cmd.sessionId)?.worktreeId :
        cmd.type === "ticket.verify.run"
          ? (cmd.action === "cancel" ? undefined : cmd.worktreeId ?? store.getTeamTicket(cmd.projectId, cmd.ticketId)?.worktreeId) :
        cmd.type === "uiReview.visualVerify.run"
          ? (cmd.worktreeId ?? store.getTeamTicket(cmd.projectId, cmd.ticketId)?.worktreeId) :
        "worktreeId" in cmd ? cmd.worktreeId :
        cmd.type === "worktree.preview.refresh" || cmd.type === "worktree.preview.stop"
          ? store.listWorktreesForProject(cmd.projectId).find((w) => w.isMainCheckout)?.id :
        cmd.type === "workflow.run.resume" ? store.getWorkflowRun(cmd.runId)?.worktreeId :
        cmd.type === "team.room.send" ? store.getTeamRoom(cmd.roomId)?.worktreeId :
        "sessionId" in cmd && cmd.sessionId ? store.getAgentSession(cmd.sessionId)?.worktreeId : undefined;
      ensureGitIdle(id);
      if (((cmd.type === "ticket.epic.autorun" && cmd.action === "start") || cmd.type === "ticket.claim" || cmd.type === "ticket.claim.batch") &&
          [...landings.values()].includes(cmd.projectId)) throw new Error("母单正在合入，请稍后再启动任务。");
    }
    switch (cmd.type) {
      case "plugin.system": {
        const result = await plugins.execute(cmd, signal);
        if (!cmd.enabled) graphTools.revokeAll();
        return result as FlowCommandResultMap[C["type"]];
      }
      case "plugin.list": case "plugin.inspect": case "plugin.install":
      case "plugin.catalog.list": case "plugin.catalog.inspect": case "plugin.catalog.add": case "plugin.catalog.remove":
      case "plugin.uninstall": case "plugin.enable": case "plugin.disable": case "plugin.settings":
      case "plugin.login": case "plugin.cancelLogin": case "plugin.disconnect": case "plugin.refresh":
      case "plugin.tools": case "plugin.logs": case "plugin.call":
        return await plugins.execute(cmd, signal) as FlowCommandResultMap[C["type"]];
      case "desktop.request": {
        const wt = store.getWorktree(cmd.worktreeId);
        if (!wt) throw new Error("找不到这个工作区。");
        const target = cmd.request;
        if (target.action === "file") {
          if ([target.line, target.column].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 1 || n > 10_000_000)) ||
              (target.column !== undefined && target.line === undefined))
            throw new Error("请指定有效的行号和列号。");
          await readOrSaveFile(wt.path, target.path);
        }
        if (target.action === "files.changed") {
          if (!store.getProject(wt.projectId)?.isGitRepo) throw new Error("请选择 Git 工作区。");
          const limit = target.limit ?? 50;
          if (!["edit", "diff", "both"].includes(target.mode) || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
            throw new Error("请指定 edit、diff 或 both 模式，文件数量范围为 1 至 200。");
          const index = await readIndex(wt, wt.isMainCheckout ? store.getMainPreview(wt.projectId) : undefined);
          const changed = index.files.filter(f => target.path === undefined || f.path === target.path);
          if (target.path !== undefined && !changed.length) throw new Error("此文件没有本地 Git 改动。");
          const files = changed.slice(0, limit).map(f => ({ path: f.path, deleted: f.status === "D" }));
          return await desktop.request(wt.id, { ...target, files, total: changed.length }) as FlowCommandResultMap[C["type"]];
        }
        return await desktop.request(wt.id, target) as FlowCommandResultMap[C["type"]];
      }
      case "review.notes": {
        try {
          return reviewNotes(store, cmd.worktreeId, cmd.operation) as FlowCommandResultMap[C["type"]];
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ERR_SQLITE_ERROR") throw error;
          throw new Error(cmd.operation.action === "list" ? "无法读取评审意见，请稍后重试。" :
            "未能保存评审意见，请检查本机存储后重试。");
        }
      }
      case "agents.update":
        return await agents.update(cmd.change, cmd.confirmFullAccess) as FlowCommandResultMap[C["type"]];
      case "agents.refresh":
        return await agents.refresh() as FlowCommandResultMap[C["type"]];
      case "agents.refreshQuotas":
        return await quotas.refresh(cmd.manual === true) as FlowCommandResultMap[C["type"]];
      case "agents.probeModels":
        return await agents.probeModels(cmd.id, cmd.binaryPath) as FlowCommandResultMap[C["type"]];
      case "agents.discover":
        return await sessions.discover(cmd) as FlowCommandResultMap[C["type"]];
      case "agents.checkUpdates":
        return await agents.checkUpdates(cmd.manual === true) as FlowCommandResultMap[C["type"]];
      case "agents.version":
        return await agents.version(cmd.id, cmd.surface, cmd.binaryPath) as FlowCommandResultMap[C["type"]];
      case "agents.respond":
        return approvals.respond(cmd.id, cmd.optionId) as FlowCommandResultMap[C["type"]];
      case "agents.answer":
        return approvals.answer(cmd.id, cmd.answers) as FlowCommandResultMap[C["type"]];
      case "project.composition.save":
        return store.composition.save(cmd.project, ensureGitIdle) as FlowCommandResultMap[C["type"]];
      case "project.composition.remove":
        return store.composition.remove(cmd.id, cmd.revision) as FlowCommandResultMap[C["type"]];
      case "project.import": {
        const info = await worktrees.inspectWorkspace(cmd.repoPath);
        const existing = store.getProjectByPath(info.normalizedPath);
        const now = new Date().toISOString();
        const projectId = existing?.id ?? randomUUID();
        const activePreview = existing ? store.getMainPreview(existing.id) : undefined;
        const existingWts = store.listWorktreesForProject(projectId);
        const existingMain = existingWts.find((w) => w.isMainCheckout);

        const preservedBranch = activePreview
          ? (existingMain?.branch ?? activePreview.originalBranch ?? existing?.defaultBranch ?? info.defaultBranch)
          : info.defaultBranch;
        const preservedCommit = activePreview
          ? (existingMain?.baseCommit ?? activePreview.originalHead)
          : info.headCommit;

        const project: ProjectRecord = {
          id: projectId,
          name: cmd.name?.trim() || existing?.name || worktrees.defaultProjectName(info.normalizedPath),
          repoPath: info.normalizedPath,
          defaultBranch: activePreview ? (existing?.defaultBranch ?? preservedBranch) : info.defaultBranch,
          isGitRepo: info.isGitRepo,
          ...(existing?.memoryRules?.length ? { memoryRules: existing.memoryRules } : {}),
          ...(existing?.gitDeliveryPolicy ? { gitDeliveryPolicy: existing.gitDeliveryPolicy } : {}),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };

        const mainWorktree: WorktreeRecord = {
          id: existingMain?.id ?? randomUUID(),
          projectId,
          name: existingMain?.name ?? `${project.name} (main)`,
          comment: existingMain?.comment,
          stage: existingMain?.stage ?? defaultWorkspaceStage,
          branch: preservedBranch,
          path: info.normalizedPath,
          baseRef: activePreview ? (existingMain?.baseRef ?? preservedBranch) : info.defaultBranch,
          baseCommit: preservedCommit,
          isMainCheckout: true,
          status: "ready",
          createdAt: existingMain?.createdAt ?? now,
          updatedAt: now,
        };

        store.upsertProjectWithMainWorktree(project, mainWorktree);
        await tickets.reload(project.id);
        const saved = store.getProject(project.id) ?? project;
        return { project: saved, mainWorktree, preview: projectSpace.preview(saved) } as FlowCommandResultMap[C["type"]];
      }

      case "project.flow.scan":
        return { preview: projectSpace.scan(cmd.projectId) } as FlowCommandResultMap[C["type"]];
      case "project.flow.apply":
        return projectSpace.apply(cmd) as FlowCommandResultMap[C["type"]];
      case "project.update":
        return projectSpace.updateProject(cmd) as FlowCommandResultMap[C["type"]];

      case "project.remove": {
        store.composition.assertRootFree(cmd.projectId);
        const wts = store.listWorktreesForProject(cmd.projectId);
        for (const wt of wts) ensureIdle(wt.id);
        for (const wt of wts) {
          ptys.closeForWorktree(wt.id);
        }
        store.removeProject(cmd.projectId);
        return { removedId: cmd.projectId } as FlowCommandResultMap[C["type"]];
      }

      case "worktree.create": {
        // Reject invalid input before creating a Git branch or directory.
        if (cmd.stage !== undefined && !isWorkspaceStage(cmd.stage)) throw new Error("无效的工作区进度");
        const project = store.getProject(cmd.projectId);
        if (!project) {
          throw new Error(`Project not found: ${cmd.projectId}`);
        }
        const parent = cmd.parentWorktreeId && store.getWorktree(cmd.parentWorktreeId);
        if (cmd.parentWorktreeId !== undefined || cmd.parentHead !== undefined) {
          if (!parent || parent.projectId !== project.id || parent.status === "archived") throw new Error("请选择同项目中的来源工作树。");
          ensureGitIdle(parent.id);
        }
        const start = (async () => {
          if (cmd.parentHead !== undefined) {
            if (!parent || parent.branch !== cmd.baseRef) throw new Error(staleIntegration);
            const { info } = await inspectTree(parent);
            if (info.error || info.operation || info.head !== cmd.parentHead) throw new Error(staleIntegration);
          }
          const wt = await worktrees.createIsolatedWorktree({
            project, name: cmd.name, baseRef: cmd.parentHead ?? cmd.baseRef,
            parentWorktreeId: cmd.parentWorktreeId, comment: cmd.comment,
          });
          if (cmd.parentHead && cmd.baseRef) wt.baseRef = cmd.baseRef;
          wt.stage = cmd.stage ?? defaultWorkspaceStage;
          store.insertWorktree(wt);
          return { worktree: wt };
        })();
        const root = parent || store.listWorktreesForProject(project.id).find(w => w.isMainCheckout);
        if (root) preparingCheckouts.set(start, root.id);
        try { return await start as FlowCommandResultMap[C["type"]]; }
        finally { preparingCheckouts.delete(start); }
      }

      case "worktree.remove": {
        const wt = store.getWorktree(cmd.worktreeId);
        if (!wt) {
          throw new Error(`Worktree not found: ${cmd.worktreeId}`);
        }
        const project = store.getProject(wt.projectId);
        if (!project) {
          throw new Error(`Parent project not found: ${wt.projectId}`);
        }
        if (wt.isMainCheckout) throw new Error("无法删除主工作区");
        store.composition.assertTreeFree(wt.id);
        ensureIdle(wt.id);
        gitOperations.add(wt.id);
        try {
          if (!cmd.force) await worktrees.assertRemovable(wt);
          await pendingDiffs.get(wt.id);
          // Windows keeps the shell's working directory locked until the PTY exits.
          ptys.closeForWorktree(wt.id);
          await store.composition.whileRemoving(wt.id, () => worktrees.removeIsolatedWorktree(project, wt, cmd.force ?? false));
          store.deleteWorktree(wt.id);
          return { removedId: wt.id } as FlowCommandResultMap[C["type"]];
        } finally {
          gitOperations.delete(wt.id);
        }
      }

      case "worktree.branches": {
        const wt = store.getWorktree(cmd.worktreeId);
        if (!wt) throw new Error("找不到这个工作区");
        const [branches, info] = await Promise.all([
          worktrees.listBranches(wt.path, true), worktrees.inspectWorkspace(wt.path),
        ]);
        if (!info.isGitRepo) throw new Error("此文件夹没有可切换的 Git 分支");
        const current = info.defaultBranch;
        if (wt.isMainCheckout && !store.getMainPreview(wt.projectId) && current !== wt.branch) {
          store.setCheckoutBranch(wt.id, current, info.headCommit);
        }
        return { branches, current } as FlowCommandResultMap[C["type"]];
      }
      case "worktree.switchBranch": {
        const wt = store.getWorktree(cmd.worktreeId);
        if (!wt) throw new Error("找不到这个工作区");
        const activePreview = wt.isMainCheckout ? store.getMainPreview(wt.projectId) : undefined;
        assertMainNotInPreview(wt, "切换分支");
        store.composition.assertSwitchConfirmed(wt.id, cmd.sharedProjectRevisions);
        ensureIdle(wt.id);
        if (ptys.listSessions().some(t => t.worktreeId === wt.id && t.status === "running" && t.linkedAgentSessionId)) {
          throw new Error("请先将此工作区的智能体从 CLI 切回聊天。");
        }
        gitOperations.add(wt.id);
        try {
          const commit = await worktrees.switchBranch(wt, cmd.branch, activePreview);
          const worktree = store.setCheckoutBranch(wt.id, cmd.branch, commit);
          return { worktree } as FlowCommandResultMap[C["type"]];
        } finally {
          gitOperations.delete(wt.id);
        }
      }
      case "worktree.update": {
        const worktree = store.updateWorktree(cmd);
        return { worktree } as FlowCommandResultMap[C["type"]];
      }

      case "files.symbols":
      case "files.find":
      case "files.list":
      case "files.create":
      case "files.mkdir":
      case "files.rename":
      case "files.search":
      case "files.read":
      case "files.checkOpen":
      case "files.check":
      case "files.save": {
        const wt = store.getWorktree(cmd.worktreeId);
        if (!wt) throw new Error("找不到这个工作区");
        if (cmd.type === "files.symbols") return await searchSymbols(indexes, wt, cmd.query, signal) as FlowCommandResultMap[C["type"]];
        if (cmd.type === "files.find") return await indexes.find(wt, cmd, signal) as FlowCommandResultMap[C["type"]];
        if (cmd.type === "files.list" && cmd.indexed) return await indexes.list(wt, cmd.refresh === true) as FlowCommandResultMap[C["type"]];
        if (cmd.type === "files.list") return await listFiles(wt, cmd.includeDirectories === true) as FlowCommandResultMap[C["type"]];
        if (cmd.type === "files.search") return await searchFiles(wt, cmd.query, cmd, signal,
          cmd.includePositions ? () => indexes.indexedPaths(wt, signal, cmd.refresh === true) : undefined) as FlowCommandResultMap[C["type"]];
        if (cmd.type === "files.mkdir") {
          const result = await createDirectory(wt.path, cmd.path);
          indexes.invalidate(wt.id);
          store.appendEvent("directory.created", wt.id, result);
          refreshWorktree(wt.id);
          return result as FlowCommandResultMap[C["type"]];
        }
        if (cmd.type === "files.rename") {
          const result = await renameEntry(wt.path, cmd.path, cmd.name, cmd.directory);
          renameReviewNotes(store, wt.id, wt.path, result);
          indexes.invalidate(wt.id);
          store.appendEvent("file.renamed", wt.id, result);
          refreshWorktree(wt.id);
          return result as FlowCommandResultMap[C["type"]];
        }
        if (cmd.type === "files.checkOpen") {
          // Match Editor: SVG, HTML, OBJ, GLTF and MTL open as editable source (with preview toggle).
          // Large text 3D models (>1 MB) still remain previewable via workspace media.
          const mime = mediaType(cmd.path);
          const textMedia = mime === "image/svg+xml" || mime === "text/html" ||
            mime === "model/obj" || mime === "model/gltf+json" || mime === "model/mtl";
          if (mime && !textMedia) await checkWorkspaceMedia(wt.path, cmd.path);
          else {
            try {
              await readOrSaveFile(wt.path, cmd.path);
            } catch (error) {
              if (mime && mime !== "image/svg+xml" && mime !== "model/mtl") {
                await checkWorkspaceMedia(wt.path, cmd.path);
              } else {
                throw error;
              }
            }
          }
          return { readable: true } as FlowCommandResultMap[C["type"]];
        }
        if (cmd.type === "files.check") {
          // Use the same path and content checks as a full read, but don't send
          // the whole document to a polling editor when nothing changed.
          const file = await readOrSaveFile(wt.path, cmd.path);
          return { file: file.version === cmd.version ? null : file } as FlowCommandResultMap[C["type"]];
        }
        const file = cmd.type === "files.create" ? await createFile(wt.path, cmd.path, cmd.createParents === true) :
          cmd.type === "files.read" ? await readOrSaveFile(wt.path, cmd.path) :
          await readOrSaveFile(wt.path, cmd.file.path, cmd.file);
        if (cmd.type !== "files.read") {
          indexes.invalidate(wt.id);
          store.appendEvent(cmd.type === "files.create" ? "file.created" : "file.saved", wt.id, { path: file.path });
          refreshWorktree(wt.id);
        }
        return { file } as FlowCommandResultMap[C["type"]];
      }

      case "delivery.activity":
      case "delivery.context":
      case "delivery.tests":
      case "delivery.start":
      case "delivery.stop":
      case "delivery.github":
      case "delivery.check":
      case "delivery.publish": {
        const job = deliveryDesk.execute(cmd);
        integrationJobs.add(job);
        try { return await job as FlowCommandResultMap[C["type"]]; }
        finally { integrationJobs.delete(job); }
      }
      case "worktree.catalog":
      case "worktree.compare":
      case "worktree.mergePatch":
      case "worktree.localChanges":
      case "worktree.mergeState":
      case "worktree.stagedPatch":
      case "worktree.conflictFile":
      case "worktree.integrate": {
        const job = integrations.execute(cmd);
        integrationJobs.add(job);
        try { return await job as FlowCommandResultMap[C["type"]]; }
        finally { integrationJobs.delete(job); }
      }
      case "worktree.history":
      case "worktree.historyDiff":
      case "worktree.historyPatch": {
        const wt = store.getWorktree(cmd.worktreeId);
        if (!wt || !store.getProject(wt.projectId)?.isGitRepo) throw new Error("请选择 Git 工作区。");
        const result = cmd.type === "worktree.history" ? await readHistory(wt, cmd) :
          cmd.type === "worktree.historyDiff" ? await readHistoryDiff(wt, cmd.scope) : await readHistoryPatch(wt, cmd);
        return result as FlowCommandResultMap[C["type"]];
      }
      case "worktree.index":
      case "worktree.stage":
      case "worktree.commit": {
        const wt = store.getWorktree(cmd.worktreeId);
        if (!wt || !store.getProject(wt.projectId)?.isGitRepo) throw new Error("请选择 Git 工作区。");
        const activePreview = wt.isMainCheckout ? store.getMainPreview(wt.projectId) : undefined;
        assertMainNotInPreview(
          wt,
          cmd.type === "worktree.stage"
            ? (cmd.staged ? "暂存文件" : "取消暂存文件")
            : cmd.type === "worktree.commit"
              ? "提交改动"
              : "查看暂存区与提交"
        );
        if (cmd.type === "worktree.index") return await readIndex(wt, activePreview) as FlowCommandResultMap[C["type"]];
        ensureIdle(wt.id);
        gitOperations.add(wt.id);
        try {
          if (cmd.type === "worktree.stage") {
            const result = await changeStage(wt, cmd, activePreview);
            return result as FlowCommandResultMap[C["type"]];
          }
          const result = await commitIndex(wt, cmd, activePreview);
          store.appendEvent("worktree.committed", wt.id, result);
          return result as FlowCommandResultMap[C["type"]];
        } finally {
          gitOperations.delete(wt.id);
          refreshWorktree(wt.id);
        }
      }
      case "worktree.checkpoint": {
        const wt = store.getWorktree(cmd.worktreeId);
        if (!wt) {
          throw new Error(`Worktree not found: ${cmd.worktreeId}`);
        }
        const cp = await worktrees.createHiddenCheckpoint(wt, cmd.label);
        store.appendEvent("worktree.checkpointed", wt.id, cp);
        return cp as FlowCommandResultMap[C["type"]];
      }

      case "system.events":
        return store.listEvents(cmd.since, cmd.limit) as FlowCommandResultMap[C["type"]];
      case "system.memory":
        return {
          server: { pid: process.pid, ...process.memoryUsage() },
          terminals: ptys.listSessions().map(({ id, pid, status }) => ({
            id, pid, status, scrollbackBytes: Buffer.byteLength(ptys.getScrollback(id), "utf8"),
          })),
        } as FlowCommandResultMap[C["type"]];
      case "system.preflight":
        return await runSystemPreflight({
          dataDir,
          port: actualPort,
          installedAgents: store.getSnapshot().installedAgents,
        }) as FlowCommandResultMap[C["type"]];
      case "network.proxy.get":
        return { proxy: proxySettings.getSummary() } as FlowCommandResultMap[C["type"]];
      case "network.proxy.update":
        return { proxy: proxySettings.update(cmd.settings) } as FlowCommandResultMap[C["type"]];
      case "network.proxy.test":
        return await proxySettings.testConnection(cmd.settings, cmd.targetUrl) as FlowCommandResultMap[C["type"]];
      case "terminal.shells":
        return { shells: await detectTerminalShells() } as FlowCommandResultMap[C["type"]];

      case "worktree.preview.start": {
        const sourceWorktree = store.getWorktree(cmd.worktreeId);
        if (!sourceWorktree) {
          throw new Error(`Worktree not found: ${cmd.worktreeId}`);
        }
        const project = store.getProject(sourceWorktree.projectId);
        if (!project) {
          throw new Error(`Project not found: ${sourceWorktree.projectId}`);
        }
        if (!project.isGitRepo) {
          throw new Error("当前项目不是 Git 仓库，无法使用主工程临时试玩。");
        }
        if (sourceWorktree.isMainCheckout) {
          throw new Error("不能将主工程自身作为试玩源工作树，请选择一个隔离工作树。");
        }
        const mainWorktree = store.listWorktreesForProject(project.id).find((w) => w.isMainCheckout);
        if (!mainWorktree) {
          throw new Error("找不到该项目的主工程工作区。");
        }
        ensureIdle(mainWorktree.id);
        ensureGitIdle(sourceWorktree.id);
        if (
          ptys
            .listSessions()
            .some((t) => t.worktreeId === mainWorktree.id && t.status === "running" && t.linkedAgentSessionId)
        ) {
          throw new Error("请先将主工程的智能体从 CLI 切回聊天。");
        }
        const existingPreview = store.getMainPreview(project.id);
        gitOperations.add(mainWorktree.id);
        try {
          const outcome = await worktrees.startMainPreview({
            projectId: project.id,
            mainWorktree,
            sourceWorktree,
            existingPreview,
            force: cmd.force,
          });
          if (outcome.status === "dirty") {
            return {
              status: "dirty",
              dirtyFiles: outcome.dirtyFiles,
              message: outcome.message,
              ...(existingPreview ? { preview: existingPreview } : {}),
            } as FlowCommandResultMap[C["type"]];
          }
          const now = new Date().toISOString();
          const preview = store.upsertMainPreview(
            {
              projectId: project.id,
              mainWorktreeId: mainWorktree.id,
              sourceWorktreeId: sourceWorktree.id,
              sourceBranch: sourceWorktree.branch,
              originalBranch: outcome.originalBranch,
              originalHead: outcome.originalHead,
              snapshotCommit: outcome.snapshotCommit,
              startedAt: existingPreview?.startedAt ?? now,
              updatedAt: now,
            },
            "worktree.preview.started"
          );
          return { status: "started", preview } as FlowCommandResultMap[C["type"]];
        } finally {
          gitOperations.delete(mainWorktree.id);
          refreshWorktree(mainWorktree.id);
        }
      }

      case "worktree.preview.refresh": {
        const preview = store.getMainPreview(cmd.projectId);
        if (!preview) {
          throw new Error("当前项目未处于主工程临时试玩状态。");
        }
        const mainWorktree = store.getWorktree(preview.mainWorktreeId);
        if (!mainWorktree) {
          throw new Error("找不到该项目的主工程工作区。");
        }
        const sourceWorktree = store.getWorktree(preview.sourceWorktreeId);
        if (!sourceWorktree) {
          throw new Error("源工作树已不存在，无法刷新快照；请停止试玩以还原主工程。");
        }
        ensureIdle(mainWorktree.id);
        ensureGitIdle(sourceWorktree.id);
        if (
          ptys
            .listSessions()
            .some((t) => t.worktreeId === mainWorktree.id && t.status === "running" && t.linkedAgentSessionId)
        ) {
          throw new Error("请先将主工程的智能体从 CLI 切回聊天。");
        }
        gitOperations.add(mainWorktree.id);
        try {
          const outcome = await worktrees.refreshMainPreview({
            preview,
            mainWorktree,
            sourceWorktree,
            force: cmd.force,
          });
          if (outcome.status === "dirty") {
            return {
              status: "dirty",
              dirtyFiles: outcome.dirtyFiles,
              message: outcome.message,
              preview,
            } as FlowCommandResultMap[C["type"]];
          }
          const updated = store.upsertMainPreview(
            {
              ...preview,
              sourceBranch: sourceWorktree.branch,
              snapshotCommit: outcome.snapshotCommit,
              updatedAt: new Date().toISOString(),
            },
            "worktree.preview.refreshed"
          );
          return { status: "refreshed", preview: updated } as FlowCommandResultMap[C["type"]];
        } finally {
          gitOperations.delete(mainWorktree.id);
          refreshWorktree(mainWorktree.id);
        }
      }

      case "worktree.preview.stop": {
        const preview = store.getMainPreview(cmd.projectId);
        if (!preview) {
          throw new Error("当前项目未处于主工程临时试玩状态。");
        }
        const mainWorktree = store.getWorktree(preview.mainWorktreeId);
        if (!mainWorktree) {
          throw new Error("找不到该项目的主工程工作区。");
        }
        ensureIdle(mainWorktree.id);
        if (
          ptys
            .listSessions()
            .some((t) => t.worktreeId === mainWorktree.id && t.status === "running" && t.linkedAgentSessionId)
        ) {
          throw new Error("请先将主工程的智能体从 CLI 切回聊天。");
        }
        gitOperations.add(mainWorktree.id);
        try {
          const outcome = await worktrees.stopMainPreview({
            preview,
            mainWorktree,
            force: cmd.force,
          });
          if (outcome.status === "dirty") {
            return {
              status: "dirty",
              dirtyFiles: outcome.dirtyFiles,
              message: outcome.message,
              preview,
            } as FlowCommandResultMap[C["type"]];
          }
          store.deleteMainPreview(cmd.projectId, {
            restoredBranch: outcome.restoredBranch ?? null,
            restoredHead: outcome.restoredHead,
          });
          if (
            outcome.restoredBranch &&
            (mainWorktree.branch !== outcome.restoredBranch || mainWorktree.baseCommit !== outcome.restoredHead)
          ) {
            store.setCheckoutBranch(mainWorktree.id, outcome.restoredBranch, outcome.restoredHead);
          }
          return {
            status: "stopped",
            projectId: cmd.projectId,
            restoredBranch: outcome.restoredBranch,
            restoredHead: outcome.restoredHead,
          } as FlowCommandResultMap[C["type"]];
        } finally {
          gitOperations.delete(mainWorktree.id);
          refreshWorktree(mainWorktree.id);
        }
      }

      case "terminal.create": {
        if (cmd.cols !== undefined && (!Number.isSafeInteger(cmd.cols) || cmd.cols < 20 || cmd.cols > 1000) ||
            cmd.rows !== undefined && (!Number.isSafeInteger(cmd.rows) || cmd.rows < 8 || cmd.rows > 1000))
          throw new Error("终端尺寸无效。");
        const shell = await resolveTerminalShell(cmd.shell, cmd.linkedAgentSessionId);
        // A checkout can close or start switching branches during discovery.
        if (closing) throw new Error("服务正在关闭，请稍后重试。");
        ensureGitIdle(cmd.worktreeId);
        const wt = store.getWorktree(cmd.worktreeId);
        if (!wt) {
          throw new Error(`Worktree not found: ${cmd.worktreeId}`);
        }
        const cwd = cmd.cwd === undefined ? wt.path : await terminalDirectory(wt.path, cmd);
        if (cmd.cwd !== undefined) {
          ensureGitIdle(wt.id);
          const current = store.getWorktree(wt.id);
          if (closing || current?.path !== wt.path || current.projectId !== wt.projectId || current.branch !== wt.branch)
            throw new Error("工作区已变更，请重新选择目录。");
        }
        try {
          const terminal = ptys.createSession({
            worktreeId: wt.id,
            cwd, worktreePath: wt.path,
            title: cmd.cwd !== undefined ? "终端 · " + cmd.cwd : cmd.title ?? (shell && "终端 · " + terminalShellNames[shell.id]),
            terminalShell: shell,
            command: cmd.command,
            cols: cmd.cols,
            rows: cmd.rows,
            linkedAgentSessionId: cmd.linkedAgentSessionId,
          });
          return { terminal } as FlowCommandResultMap[C["type"]];
        } catch (error) {
          if (!shell || !/File not found|Cannot create process|ENOENT|EACCES/i.test(String(error))) throw error;
          throw new TerminalShellError("无法启动 " + terminalShellNames[shell.id] + "，请检查程序路径和工作区。");
        }
      }

      case "terminal.read":
        return ptys.read(cmd.terminalId, cmd.cursor, cmd.limit) as FlowCommandResultMap[C["type"]];
      case "terminal.resources":
        return { terminals: ptys.resources() } as FlowCommandResultMap[C["type"]];
      case "usage.history":
        return usageHistory(store.db, cmd) as FlowCommandResultMap[C["type"]];
      case "terminal.prefill": {
        const wt = store.getWorktree(cmd.worktreeId);
        if (!wt || wt.projectId !== cmd.projectId ||
            store.db.prepare("SELECT 1 FROM agent_sessions WHERE active_terminal_id = ?").get(cmd.terminalId))
          throw new Error("快捷命令的目标已变更。");
        ptys.prefill(cmd, wt.path);
        return { accepted: true } as FlowCommandResultMap[C["type"]];
      }
      case "terminal.send": {
        const { terminal, latestCursor } = ptys.read(cmd.terminalId, undefined, 2);
        if (terminal.status !== "running") throw new Error("终端已结束。");
        if (typeof cmd.text !== "string" || (!cmd.text && !cmd.enter) || cmd.text.length > 100_000 ||
            (cmd.enter !== undefined && typeof cmd.enter !== "boolean"))
          throw new Error("请输入终端内容，最多 100000 个字符。");
        ptys.write(cmd.terminalId, cmd.text + (cmd.enter ? "\r" : ""));
        return { accepted: true, terminalId: cmd.terminalId, cursor: latestCursor } as FlowCommandResultMap[C["type"]];
      }
      case "terminal.rename":
        return { terminal: ptys.rename(cmd.terminalId, cmd.title) } as FlowCommandResultMap[C["type"]];
      case "terminal.resize": {
        if (cmd.cols < 20 || ![cmd.cols, cmd.rows].every(n => Number.isSafeInteger(n) && n >= 8 && n <= 1000))
          throw new Error("终端尺寸无效。");
        if (ptys.read(cmd.terminalId, undefined, 2).terminal.status !== "running") throw new Error("终端已结束。");
        ptys.resize(cmd.terminalId, cmd.cols, cmd.rows);
        return { terminal: ptys.read(cmd.terminalId, undefined, 2).terminal } as FlowCommandResultMap[C["type"]];
      }
      case "session.turn":
        return sessions.readTurn(cmd.messageId) as FlowCommandResultMap[C["type"]];
      case "session.receipt":
        return sessions.receipt(cmd) as FlowCommandResultMap[C["type"]];
      case "session.submit":
        return await sessions.submit(cmd) as FlowCommandResultMap[C["type"]];
      case "terminal.close": {
        ptys.closeSession(cmd.terminalId);
        return { closedId: cmd.terminalId } as FlowCommandResultMap[C["type"]];
      }

      case "services.list":
        if (!["127.0.0.1", "::1", "localhost"].includes(host)) throw new Error("仅本地运行时支持查看本机服务。");
        return await listServices(cmd.fresh === true) as FlowCommandResultMap[C["type"]];

      case "session.create": {
        return await sessions.createSession(cmd) as FlowCommandResultMap[C["type"]];
      }

      case "session.fork": {
        return { session: await forks.create(cmd) } as FlowCommandResultMap[C["type"]];
      }
      case "session.rewind.preview":
        return await rewinds.preview(cmd) as FlowCommandResultMap[C["type"]];
      case "session.rewind":
        if (dispatcher.ownsTurn(cmd.sessionId)) throw new Error("任务仍在执行，请先等待结束或停止该任务");
        return await rewinds.rewind(cmd) as FlowCommandResultMap[C["type"]];

      case "session.update": {
        return { session: sessions.updateSession(cmd) } as FlowCommandResultMap[C["type"]];
      }

      case "session.sideQuestion":
        return await sessions.sideQuestion(cmd, signal, onSideText) as FlowCommandResultMap[C["type"]];
      case "session.promoteSideQuestion":
        return sessions.promoteSideQuestion(cmd) as FlowCommandResultMap[C["type"]];
      case "session.send": {
        return (await sessions.sendMessage(cmd.sessionId, cmd.prompt, cmd.images, undefined, cmd.reviewRefs, undefined, {
          nativeQuestions: cmd.nativeQuestions === true, sampleSuggestion: cmd.sampleSuggestion === true,
        })) as FlowCommandResultMap[C["type"]];
      }
      case "session.queue": {
        return (await sessions.manageQueue(cmd.sessionId, cmd.operation)) as FlowCommandResultMap[C["type"]];
      }
      case "messages.search": {
        return store.searchMessagePage(cmd) as FlowCommandResultMap[C["type"]];
      }
      case "session.images": {
        return { images: store.getMessageImages(cmd.messageId) } as FlowCommandResultMap[C["type"]];
      }
      case "session.attachments.stage": {
        const isDraftScope = typeof cmd.sessionId === "string" && /^draft:[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}$/.test(cmd.sessionId);
        if (!isDraftScope && !store.getAgentSession(cmd.sessionId)) {
          throw new Error("找不到这个会话。");
        }
        if (!Array.isArray(cmd.files) || !cmd.files.length || cmd.files.length > 20) {
          throw new Error("请提供 1 至 20 个有效附件。");
        }
        const files = [];
        for (const item of cmd.files) {
          if (!item || typeof item.name !== "string" || typeof item.base64 !== "string") {
            throw new Error("附件参数无效。");
          }
          files.push(await stageSessionAttachment(dataDir, cmd.sessionId, item.name, item.base64, item.mime));
        }
        return { scratchDir: sessionScratchDir(dataDir, cmd.sessionId), files } as FlowCommandResultMap[C["type"]];
      }
      case "session.visual.read": {
        if (!store.getAgentSession(cmd.sessionId)) {
          throw new Error("找不到这个会话。");
        }
        return await readSessionVisualHtml(dataDir, cmd.sessionId, cmd.file) as FlowCommandResultMap[C["type"]];
      }

      case "session.abort": {
        return { aborted: sessions.abortTurn(cmd.sessionId, cmd.turnId) } as FlowCommandResultMap[C["type"]];
      }

      case "session.switchSurface": {
        return (await sessions.switchSurface(
          cmd.sessionId,
          cmd.targetSurface,
          cmd
        )) as FlowCommandResultMap[C["type"]];
      }

      case "session.cancelTerminalClose": {
        return { cancelled: ptys.cancelChatReturn(cmd.sessionId, cmd.terminalId, cmd.token) } as FlowCommandResultMap[C["type"]];
      }

      case "session.syncTranscript": {
        return sessions.syncTranscriptFromDisk(cmd.sessionId) as FlowCommandResultMap[C["type"]];
      }

      case "session.delete": {
        if (dispatcher.ownsTurn(cmd.sessionId)) throw new Error("任务仍在执行，请先等待结束或停止该任务");
        sessions.deleteSession(cmd.sessionId);
        return { deletedId: cmd.sessionId } as FlowCommandResultMap[C["type"]];
      }

      case "plan.arena.generate": {
        return (await plans.generateArenaPlans(cmd)) as FlowCommandResultMap[C["type"]];
      }

      case "plan.step.decide": {
        return { plan: plans.decideStep(cmd) } as FlowCommandResultMap[C["type"]];
      }

      case "plan.revise": {
        return (await plans.revisePlan(cmd)) as FlowCommandResultMap[C["type"]];
      }

      case "plan.synthesize": {
        return { plan: plans.synthesizePlans(cmd) } as FlowCommandResultMap[C["type"]];
      }

      case "plan.approve": {
        return plans.approveAndCompilePlan(cmd.planId) as FlowCommandResultMap[C["type"]];
      }

      case "plan.race.start": {
        return (await plans.runPlanRace(cmd)) as FlowCommandResultMap[C["type"]];
      }

      case "plan.delete": {
        plans.deletePlan(cmd.planId);
        return { deletedId: cmd.planId } as FlowCommandResultMap[C["type"]];
      }

      case "workflow.save": {
        return { workflow: workflows.saveWorkflow(cmd) } as FlowCommandResultMap[C["type"]];
      }
      case "workflow.catalog.list":
        return { nodes: workflows.registry.catalog(), ...workflowExamples() } as FlowCommandResultMap[C["type"]];
      case "workflow.graph.get":
        return { ...workflowGraphs.get(cmd), access: cmd.runId ? [] : graphTools.access(cmd.workflowId) } as FlowCommandResultMap[C["type"]];
      case "workflow.graph.access":
        return graphTools.configure(cmd) as FlowCommandResultMap[C["type"]];
      case "workflow.history.list":
        return store.graphs.history(cmd.workflowId, cmd.nodeId, cmd.beforeId, cmd.limit) as FlowCommandResultMap[C["type"]];
      case "workflow.attempt.get": {
        const attempt = store.graphs.attempt(cmd.workflowId, cmd.attemptId);
        const node = attempt && store.getRunDefinition(attempt.runId)?.graph?.nodes.find(n => n.id === attempt.nodeId);
        if (!attempt || !node) throw new Error("找不到本次节点执行与冻结参数。");
        return { attempt, node } as FlowCommandResultMap[C["type"]];
      }
      case "workflow.artifact.read":
        return store.graphs.read(cmd.workflowId, cmd.artifactId) as FlowCommandResultMap[C["type"]];
      case "workflow.run.plan":
        return { plan: await workflows.planner.preview(cmd, signal) } as FlowCommandResultMap[C["type"]];
      case "workflow.branch.create":
        return { branch: workflows.planner.createBranch(cmd) } as FlowCommandResultMap[C["type"]];
      case "workflow.graph.propose":
        return workflowGraphs.propose(cmd) as FlowCommandResultMap[C["type"]];
      case "workflow.graph.assist":
        return await workflowGraphs.assist(cmd, signal) as FlowCommandResultMap[C["type"]];
      case "workflow.graph.decide":
        return workflowGraphs.decide(cmd) as FlowCommandResultMap[C["type"]];

      case "workflow.fromPlan": {
        return { workflow: workflows.createFromPlan(cmd.planId) } as FlowCommandResultMap[C["type"]];
      }

      case "workflow.seedTemplates": {
        return {
          workflows: workflows.seedStarterTemplates(cmd.projectId),
        } as FlowCommandResultMap[C["type"]];
      }

      case "workflow.delete": {
        workflows.deleteWorkflow(cmd.workflowId);
        return { deletedId: cmd.workflowId } as FlowCommandResultMap[C["type"]];
      }

      case "workflow.run.start": {
        return { run: await workflows.startRun(cmd) } as FlowCommandResultMap[C["type"]];
      }

      case "workflow.run.resume": {
        return { run: await workflows.resumeRun(cmd.runId) } as FlowCommandResultMap[C["type"]];
      }

      case "workflow.run.cancel": {
        return { run: await workflows.cancelRun(cmd.runId) } as FlowCommandResultMap[C["type"]];
      }

      case "bot.save":
        return projectSpace.saveBot(cmd) as FlowCommandResultMap[C["type"]];

      case "bot.delete": {
        teamwork.deleteBot(cmd.botId);
        return { deletedId: cmd.botId } as FlowCommandResultMap[C["type"]];
      }

      case "team.hub.pair":
        return await hub.pair(cmd) as FlowCommandResultMap[C["type"]];
      case "team.hub.disconnect":
        return await hub.disconnect() as FlowCommandResultMap[C["type"]];
      case "uiReview.create":
        return { item: store.createUiReview(cmd) } as FlowCommandResultMap[C["type"]];
      case "uiReview.update":
        return { item: store.updateUiReview(cmd) } as FlowCommandResultMap[C["type"]];
      case "uiReview.delete":
        store.deleteUiReview(cmd.projectId, cmd.itemId);
        return { deletedId: cmd.itemId } as FlowCommandResultMap[C["type"]];
      case "uiReview.decide":
        return { item: store.decideUiReview(cmd) } as FlowCommandResultMap[C["type"]];
      case "uiReview.image.read":
        return store.readUiReviewImage(cmd) as FlowCommandResultMap[C["type"]];
      case "uiReview.artifacts.scan":
        return await scanUiReviewArtifacts(store, cmd) as FlowCommandResultMap[C["type"]];
      case "uiReview.artifact.read":
        return await readUiReviewArtifact(store, cmd) as FlowCommandResultMap[C["type"]];
      case "uiReview.capture":
        return await captureUiReviewArtifacts(store, cmd) as FlowCommandResultMap[C["type"]];
      case "uiReview.visualVerify.run":
        return await runProjectVisualVerify(store, cmd, {
          signal,
          onWorktreeChanged: refreshWorktree,
        }) as FlowCommandResultMap[C["type"]];
      case "uiReview.seedDemo":
        return { items: store.seedUiReviewDemo(cmd.projectId) } as FlowCommandResultMap[C["type"]];
      case "ticket.temp.create":
        return await tickets.createTemp(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.temp.update":
        return await tickets.updateTemp(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.temp.delete":
        return await tickets.deleteTemp(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.temp.pushBranch":
        return await tickets.pushTempBranch(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.temp.cleanup":
        return await tickets.cleanupTemp(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.temp.spawnFormal":
        return await tickets.spawnFormal(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.attachment.read":
        return await tickets.readAttachment(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.attachment.add":
        return await tickets.addAttachments(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.attachment.delete":
        return await tickets.deleteAttachment(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.comment.add":
        return await tickets.addComment(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.split.propose":
        return await tickets.proposeSplit(cmd, signal) as FlowCommandResultMap[C["type"]];
      case "ticket.split.publish":
        return await tickets.publishSplit(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.create":
        return await tickets.createTicket(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.claim":
        return await tickets.claimTicket(cmd, signal) as FlowCommandResultMap[C["type"]];
      case "ticket.claim.batch":
        return await tickets.claimTicketsBatch(cmd, signal) as FlowCommandResultMap[C["type"]];
      case "ticket.epic.update":
        return await tickets.updateEpic(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.epic.delete":
        return await tickets.deleteEpic(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.batch.update":
        return await tickets.batchUpdateTickets(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.batch.delete":
        return await tickets.batchDeleteTickets(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.update":
        return await tickets.updateTicket(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.delete":
        return await tickets.deleteTicket(cmd) as FlowCommandResultMap[C["type"]];
      case "ticket.sync":
        return await tickets.sync(cmd.projectId) as FlowCommandResultMap[C["type"]];
      case "ticket.git.status": {
        const { project, ticket, worktree } = await tickets.resolveTicketForGit(
          cmd.projectId,
          cmd.ticketId,
          cmd.worktreeId
        );
        ensureGitIdle(worktree.id);
        return await inspectTicketGitStatus({
          project,
          ticket,
          worktree,
          remote: cmd.remote,
          targetBranch: cmd.targetBranch,
        }) as FlowCommandResultMap[C["type"]];
      }
      case "ticket.git.push": {
        const { project, ticket, worktree } = await tickets.resolveTicketForGit(
          cmd.projectId,
          cmd.ticketId,
          cmd.worktreeId
        );
        assertMainNotInPreview(worktree, "上传 Git");
        ensureIdle(worktree.id);
        gitOperations.add(worktree.id);
        try {
          const pushResult = await pushTicketChanges({
            project,
            ticket,
            worktree,
            revision: cmd.revision,
            remote: cmd.remote,
            targetBranch: cmd.targetBranch,
            commitMessage: cmd.commitMessage,
            commitUncommitted: cmd.commitUncommitted,
            pushedBy: tickets.currentMemberName,
          });
          const updatedTicket = await tickets.recordGitDelivery(project.id, ticket.id, pushResult.delivery);
          return {
            ticket: updatedTicket,
            delivery: pushResult.delivery,
            committed: pushResult.committed,
          } as FlowCommandResultMap[C["type"]];
        } finally {
          gitOperations.delete(worktree.id);
          refreshWorktree(worktree.id);
        }
      }
      case "ticket.verify.run":
        return await ticketVerify.run(cmd, signal) as FlowCommandResultMap[C["type"]];
      case "ticket.epic.delivery.inspect":
        return { delivery: await delivery.inspect(cmd) } as FlowCommandResultMap[C["type"]];
      case "ticket.epic.policy.set":
        return { policy: delivery.setPolicy(cmd) } as FlowCommandResultMap[C["type"]];
      case "ticket.epic.land": {
        return { delivery: await trackLanding(cmd.projectId, delivery.land(cmd)) } as FlowCommandResultMap[C["type"]];
      }
      case "ticket.epic.train.list": {
        return { entries: delivery.listMergeTrain(cmd.projectId) } as FlowCommandResultMap[C["type"]];
      }
      case "ticket.epic.cleanup": {
        return { delivery: await trackLanding(cmd.projectId, delivery.cleanupEpic(cmd)) } as FlowCommandResultMap[C["type"]];
      }
      case "ticket.epic.git.status": {
        return (await delivery.inspectGitPush({
          projectId: cmd.projectId,
          epicId: cmd.epicId,
          remote: cmd.remote,
          targetBranch: cmd.targetBranch,
        })) as FlowCommandResultMap[C["type"]];
      }
      case "ticket.epic.git.push": {
        return (await trackLanding(
          cmd.projectId,
          delivery.pushGit({
            projectId: cmd.projectId,
            epicId: cmd.epicId,
            revision: cmd.revision,
            remote: cmd.remote,
            targetBranch: cmd.targetBranch,
            createPr: cmd.createPr,
            prTitle: cmd.prTitle,
            prBody: cmd.prBody,
            prDraft: cmd.prDraft,
            pushedBy: tickets.currentMemberName,
          })
        )) as FlowCommandResultMap[C["type"]];
      }
      case "ticket.epic.autorun": {
        const autoRun = cmd.action === "stop"
          ? epicRunner.stop(cmd.projectId, cmd.epicId)
          : epicRunner.start({
              projectId: cmd.projectId,
              epicId: cmd.epicId,
              baseWorktreeId: cmd.baseWorktreeId,
              ...(cmd.checkpointDirty !== undefined ? { checkpointDirty: cmd.checkpointDirty === true } : {}),
            });
        return { autoRun } as FlowCommandResultMap[C["type"]];
      }

      case "team.pipeline.start": {
        const start = teamwork.startReviewPipeline(cmd);
        preparingCheckouts.set(start, cmd.worktreeId);
        try {
          return { pipeline: await start } as FlowCommandResultMap[C["type"]];
        } finally {
          preparingCheckouts.delete(start);
        }
      }

      case "team.tasks.start":
        return { run: await dispatcher.start(cmd.plan) } as FlowCommandResultMap[C["type"]];
      case "team.tasks.control":
        return { run: dispatcher.control(cmd.command) } as FlowCommandResultMap[C["type"]];
      case "team.tasks.get":
        return { run: dispatcher.records.get(cmd.runId) } as FlowCommandResultMap[C["type"]];
      case "team.tasks.history":
        return { runs: dispatcher.records.summaries(cmd.projectId) } as FlowCommandResultMap[C["type"]];
      case "team.room.create": {
        return { room: teamwork.createRoom(cmd) } as FlowCommandResultMap[C["type"]];
      }

      case "team.room.send": {
        return (await teamwork.sendRoomMessage(cmd)) as FlowCommandResultMap[C["type"]];
      }

      case "team.room.stop":
        return { stopped: teamwork.stopRoom(cmd.roomId) } as FlowCommandResultMap[C["type"]];

      case "team.room.delete": {
        teamwork.deleteRoom(cmd.roomId);
        return { deletedId: cmd.roomId } as FlowCommandResultMap[C["type"]];
      }

      case "gate.resolve": {
        const gate = store.runInTx(() => {
          const decision = store.resolveDecisionGate(cmd.gateId, cmd.optionId, cmd.note);
          if (decision.sourceType === "workflow") {
            // A workflow awaiting approval isn't running. An independent
            // verification may have leased its checkout while it waited.
            ensureGitIdle(store.getWorkflowRun(decision.sourceId)?.worktreeId);
          }
          workflows.onGateResolved(decision);
          teamwork.onGateResolved(decision);
          return decision;
        });
        // Never start a command before its approval and step journal are durable.
        if (gate.sourceType === "workflow") workflows.driveRun(gate.sourceId);
        return { gate } as FlowCommandResultMap[C["type"]];
      }
    }
  }

  let ready = false;
  const httpServer = createServer(async (req, res) => {
    try {
      if (!localOrigin(req.headers.origin)) {
        sendJson(res, 403, { ok: false, error: "Flow 仅允许本地应用访问" });
        return;
      }
      if (req.headers["x-flow-runtime"] !== undefined && req.headers["x-flow-runtime"] !== runtime.id) {
        sendJson(res, 409, { ok: false, code: "runtime_mismatch", error: "Flow 服务实例已变化，未执行操作。请重新确认连接。" });
        return;
      }
      if (!ready) {
        sendJson(res, 503, { ok: false, code: "runtime_starting", error: "Flow 正在启动" });
        return;
      }
      if (req.method === "OPTIONS") {
        setCors(res);
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || "/", "http://127.0.0.1");

      if (req.method === "GET" && (url.pathname === "/api/media" || url.pathname === "/api/session-media")) {
        // Electron's file:// renderer omits Origin on CORS media/fetch loads.
        // A plain third-party embed uses no-cors. Cross-origin CORS requests
        // from web pages carry an Origin and are checked by localOrigin above.
        const destination = req.headers["sec-fetch-dest"];
        const allowedDest = destination === "image" || destination === "video" || destination === "audio" || destination === "empty";
        if (!req.headers.origin && (req.headers["sec-fetch-mode"] !== "cors" || !allowedDest)) {
          return sendJson(res, 403, { ok: false });
        }
        const sessionId = url.searchParams.get("sessionId");
        const mediaPath = url.searchParams.get("path") ?? "";
        if (url.pathname === "/api/session-media" || (sessionId && !url.searchParams.get("worktreeId"))) {
          if (!sessionId || !store.getAgentSession(sessionId)) return sendJson(res, 404, { ok: false });
          setCors(res);
          try {
            await serveSessionScratchMedia(sessionScratchDir(dataDir, sessionId), mediaPath, res);
          } catch {
            if (!res.headersSent && !res.destroyed) sendJson(res, 404, { ok: false });
            else if (!res.destroyed) res.destroy();
          }
          return;
        }
        const wt = store.getWorktree(url.searchParams.get("worktreeId") ?? "");
        if (!wt) return sendJson(res, 404, { ok: false });
        setCors(res);
        try {
          await serveWorkspaceMedia(wt.path, mediaPath, res);
        } catch {
          if (!res.headersSent && !res.destroyed) sendJson(res, 404, { ok: false });
          else if (!res.destroyed) res.destroy();
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          service: "flow-server",
          version: runtimeVersion,
          runtimeId: runtime.id,
          cliProtocol: 2,
          desktop: desktop.connected,
          activeWorktreeId: desktop.activeWorktreeId,
          pid: process.pid,
          node: process.version,
          dataDir,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/state") {
        sendJson(res, 200, store.getSnapshot());
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/branches") {
        const projectId = url.searchParams.get("projectId") || "";
        const project = store.getProject(projectId);
        if (!project) {
          sendJson(res, 404, { ok: false, error: "Project not found" });
          return;
        }
        const branches = project.isGitRepo ? await worktrees.listBranches(project.repoPath) : [];
        sendJson(res, 200, { ok: true, branches });
        return;
      }

      const diffMatch = url.pathname.match(/^\/api\/worktrees\/([^/]+)\/diff$/);
      if (req.method === "GET" && diffMatch) {
        const wt = store.getWorktree(decodeURIComponent(diffMatch[1]));
        if (!wt) {
          sendJson(res, 404, { ok: false, error: "Worktree not found" });
          return;
        }
        const diff = await worktrees.getDiffSnapshot(wt, url.searchParams.get("scope") === "uncommitted" ? "uncommitted" : "workspace");
        sendJson(res, 200, { ok: true, diff });
        return;
      }

      const sessionMsgsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/);
      if (req.method === "GET" && sessionMsgsMatch) {
        const sid = decodeURIComponent(sessionMsgsMatch[1]);
        const messages = sessions.listMessages(sid);
        sendJson(res, 200, { ok: true, messages });
        return;
      }

      const planExportMatch = url.pathname.match(/^\/api\/plans\/([^/]+)\/decisions$/);
      if (req.method === "GET" && planExportMatch) {
        const pid = decodeURIComponent(planExportMatch[1]);
        const exportData = plans.exportDecisions(pid);
        sendJson(res, 200, { ok: true, exportData });
        return;
      }

      const roomMsgsMatch = url.pathname.match(/^\/api\/team\/rooms\/([^/]+)\/messages$/);
      if (req.method === "GET" && roomMsgsMatch) {
        const rid = decodeURIComponent(roomMsgsMatch[1]);
        const messages = teamwork.listRoomMessages(rid);
        sendJson(res, 200, { ok: true, messages });
        return;
      }

      if (req.method === "POST" && ["/api/plugins/key", "/api/plugins/agent", "/api/plugins/image"].includes(url.pathname)) {
        if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
          sendJson(res, 415, { ok: false, error: "需要 JSON 请求。" });
          return;
        }
        const controller = new AbortController();
        res.once("close", () => { if (!res.writableEnded) controller.abort(); });
        const signal = AbortSignal.any([shutdown.signal, controller.signal]);
        let body: unknown;
        try { body = await readJsonBody(req); }
        catch { throw new Error("插件请求内容无效。"); }
        if (url.pathname === "/api/plugins/image") {
          const { bytes, type } = await plugins.preview(body, signal);
          setCors(res);
          res.writeHead(200, { "Content-Type": type, "Content-Length": bytes.length,
            "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
          res.end(bytes);
          return;
        }
        // Secrets never enter the CLI schema, snapshots or event journal.
        const result = url.pathname === "/api/plugins/key" ? await plugins.connections.key(body, signal)
          : await pluginBridge.handle(req.headers.authorization, body, signal);
        sendJson(res, 200, { ok: true, result });
        return;
      }

      // This separate route lets a new desktop fail closed on an older server.
      // The original endpoint remains available to existing clients.
      const scoped = url.pathname === "/api/command/scoped";
      if (req.method === "POST" && (url.pathname === "/api/command" || scoped)) {
        const cmd = await readJsonBody<FlowCommand>(req);
        if (scoped) {
          const scope = cmd.type === "ticket.split.propose" ? cmd.context?.scope :
            cmd.type === "session.sideQuestion" || cmd.type === "session.promoteSideQuestion" ? cmd.scope : undefined;
          if (!scope) throw new Error("请选择有效的发送范围。");
        }
        const isClaim = cmd.type === "ticket.claim" || cmd.type === "ticket.claim.batch";
        const controller =
          cmd.type === "files.symbols" ||
          cmd.type === "files.find" ||
          cmd.type === "files.search" ||
          cmd.type === "session.sideQuestion" ||
          cmd.type === "workflow.graph.assist" ||
          cmd.type === "ticket.split.propose" ||
          cmd.type === "plugin.call" || cmd.type === "plugin.refresh" || cmd.type.startsWith("plugin.catalog.") ||
          cmd.type === "ticket.verify.run" ||
          isClaim
            ? new AbortController()
            : undefined;
        if (controller) res.once("close", () => {
          if (!res.writableEnded) controller.abort(isClaim ? new Error("认领请求已取消") : undefined);
        });
        const reqSignal = controller ? AbortSignal.any([shutdown.signal, controller.signal]) : shutdown.signal;
        // Side answers belong only to this request, never the shared WS feed.
        if (cmd.type === "session.sideQuestion" && req.headers.accept === "application/x-ndjson") {
          setCors(res);
          res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
          const emit = (frame: SideQuestionFrame) => {
            if (!res.destroyed) res.write(JSON.stringify(frame) + "\n");
          };
          try {
            const result = await executeCommand(cmd, reqSignal, delta => emit({ delta }));
            emit({ result });
          } catch (error) {
            emit({ error: error instanceof Error ? error.message : "追问失败" });
          }
          res.end();
          return;
        }
        const result = await executeCommand(cmd, reqSignal);
        sendJson(res, 200, { ok: true, result });
        return;
      }

      sendJson(res, 404, { ok: false, error: `Route not found: ${url.pathname}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, {
        ok: false, error: message,
        code: err instanceof TerminalShellError ? TerminalShellError.code : err instanceof HistoryForkRequired ? "history-fork" : undefined,
        forkReview: err instanceof ForkReviewRequired ? err.review : undefined,
      });
    }
  });

  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 4317;
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      httpServer.once("error", rejectListen);
      httpServer.listen(requestedPort, host, () => {
        httpServer.off("error", rejectListen);
        resolveListen();
      });
    });
    await hub.start();
    store.recoverInterruptedWork(gate => teamwork.onGateResolved(gate));
    dispatcher.recover();
    epicRunner.reloadFromStore();
    ready = true;
  } catch (err) {
    await hub.close();
    if (httpServer.listening) await new Promise<void>(resolve => httpServer.close(() => resolve()));
    store.close();
    throw err;
  }

  const wss = new WebSocketServer({
    server: httpServer, path: "/ws",
    verifyClient: ({ origin }: { origin: string }) => localOrigin(origin),
  });

  wss.on("connection", (ws, req) => {
    const query = new URLSearchParams(req.url?.split("?")[1]);
    if (query.has("events")) {
      if (query.get("runtime") !== runtime.id) return ws.close(1008, "invalid target");
      eventWatchers.add(ws);
      ws.on("error", () => ws.terminate());
      ws.once("close", () => eventWatchers.delete(ws));
      sendWs(ws, { kind: "events.updated" });
      return;
    }
    const turn = query.get("turn");
    if (turn !== null) {
      if (query.get("runtime") !== runtime.id || turn.length > 200) return ws.close(1008, "invalid target");
      return turnFeed.subscribe(ws, turn);
    }
    const connectionId = randomUUID();
    clients.set(connectionId, ws);
    const snapshot = store.getSnapshot();
    sendWs(ws, { kind: "state.snapshot", snapshot, connectionId });
    // Establish a baseline before the first delta, even if a tab is hidden
    // or the socket was disconnected when the user sent the prompt.
    for (const session of snapshot.agentSessions) {
      if (session.turn) sendWs(ws, { kind: "session.messages", sessionId: session.id, messages: sessions.listMessages(session.id) });
    }

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as WsClientMessage;
        switch (msg.kind) {
          case "plugin.answer":
            desktop.answerPlugin(ws, msg.id, msg.allow);
            break;
          case "desktop.ready":
            desktop.connect(ws, typeof msg.activeWorktreeId === "string" && store.getWorktree(msg.activeWorktreeId)
              ? msg.activeWorktreeId : undefined);
            break;
          case "desktop.response":
            desktop.respond(ws, msg);
            break;
          case "ping":
            sendWs(ws, { kind: "pong" });
            break;
          case "pty.attach": {
            let set = terminalSubscribers.get(msg.terminalId);
            if (!set) {
              set = new Set();
              terminalSubscribers.set(msg.terminalId, set);
            }
            set.add(ws);
            if (msg.cols && msg.rows) {
              ptys.resize(msg.terminalId, msg.cols, msg.rows);
            }
            const scrollback = ptys.getScrollback(msg.terminalId);
            sendWs(ws, { kind: "pty.scrollback", terminalId: msg.terminalId, data: scrollback });
            break;
          }
          case "pty.detach": {
            const set = terminalSubscribers.get(msg.terminalId);
            set?.delete(ws);
            if (!set?.size) terminalSubscribers.delete(msg.terminalId);
            break;
          }
          case "pty.input":
            ptys.write(msg.terminalId, msg.data);
            break;
          case "pty.focus":
            if (typeof msg.focused === "boolean") ptys.reportFocus(msg.terminalId, msg.focused);
            break;
          case "pty.resize":
            ptys.resize(msg.terminalId, msg.cols, msg.rows);
            break;
        }
      } catch {
        // Ignore malformed client WS frame
      }
    });

    ws.on("close", () => {
      desktop.disconnect(ws);
      clients.delete(connectionId);
      for (const subs of terminalSubscribers.values()) {
        subs.delete(ws);
      }
    });
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  if (host === "127.0.0.1") runtime.publish(actualPort);
  const listServices = createServiceScanner(() => ptys.listSessions(), actualPort);

  return {
    port: actualPort,
    host,
    store,
    worktrees,
    ptys,
    sessions,
    plans,
    workflows,
    teamwork,
    tickets,
    ticketVerify,
    executeCommand,
    close: async () => {
      closing = true;
      shutdown.abort(new Error("服务正在关闭"));
      plugins.close();
      indexes.close();
      await deliveryDesk.close();
      await Promise.allSettled(integrationJobs);
      await Promise.all([epicRunner.close(), ticketVerify.close(), dispatcher.close()]);
      delivery.close();
      await Promise.allSettled(landings.keys());
      await hub.close();
      await Promise.all([workflows.disposeAll(), sessions.disposeAll(), forks.close(), rewinds.close(), teamwork.disposeAll(), agents.flush(), quotas.close()]);
      await Promise.allSettled(preparingCheckouts.keys());
      await Promise.allSettled(pendingDiffs.values());
      await ptys.disposeAll();
      turnFeed.close();
      for (const ws of eventWatchers) ws.terminate();
      for (const ws of clients.values()) {
        ws.close();
      }
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => httpServer.close(() => res()));
      store.close();
      runtime.close();
    },
  };
}
