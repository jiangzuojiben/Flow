import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import type {
  FlowCommand,
  FlowCommandResultMap,
  ProjectRecord,
  WorktreeRecord,
  WsClientMessage,
  WsServerMessage,
} from "@flow/shared";
import { FlowSqliteStore } from "./db/sqliteStore.js";
import { GitWorktreeManager } from "./git/worktreeManager.js";
import { PtySessionManager } from "./pty/ptyManager.js";
import { detectInstalledAgentClis } from "./adapters/cliHealth.js";
import { AgentAdapterRegistry } from "./adapters/cliAdapters.js";
import { AgentSessionService } from "./sessions/agentSessionService.js";
import { PlanService } from "./plans/planService.js";
import { WorkflowEngine } from "./workflow/workflowEngine.js";
import { TeamWorkEngine } from "./teamwork/teamworkEngine.js";

export interface FlowServerOptions {
  dataDir: string;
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
  executeCommand: <C extends FlowCommand>(cmd: C) => Promise<FlowCommandResultMap[C["type"]]>;
  close: () => Promise<void>;
}

function setCors(res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  setCors(res);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return (raw ? JSON.parse(raw) : {}) as T;
}

export async function createFlowServer(options: FlowServerOptions): Promise<FlowServerHandle> {
  const dataDir = resolve(options.dataDir);
  const dbPath = join(dataDir, "state.sqlite");
  const worktreesDir = join(dataDir, "worktrees");

  const store = new FlowSqliteStore(dbPath);
  const worktrees = new GitWorktreeManager(worktreesDir);

  const clients = new Set<WebSocket>();
  const terminalSubscribers = new Map<string, Set<WebSocket>>();

  const sendWs = (ws: WebSocket, msg: WsServerMessage): void => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  };

  const broadcastWs = (msg: WsServerMessage): void => {
    const encoded = JSON.stringify(msg);
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(encoded);
      }
    }
  };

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
      broadcastWs({ kind: "state.snapshot", snapshot: store.getSnapshot() });
    },
  });

  store.setLiveTerminalsProvider(() => ptys.listSessions());
  const installedAgents = await detectInstalledAgentClis();
  store.setInstalledAgents(installedAgents);

  const adapters = new AgentAdapterRegistry(dataDir);
  const plans = new PlanService(store, worktrees, adapters);
  const workflows = new WorkflowEngine(store, worktrees, adapters);
  const teamwork = new TeamWorkEngine(store, worktrees, adapters, {
    onRoomMessagesUpdated: (roomId, messages) => {
      broadcastWs({ kind: "team.room.messages", roomId, messages });
    },
  });
  const sessions = new AgentSessionService(store, ptys, adapters, dataDir, {
    onStreamEvent: (sessionId, messageId, event) => {
      broadcastWs({ kind: "session.stream", sessionId, messageId, event });
    },
    onMessagesUpdated: (sessionId, messages) => {
      broadcastWs({ kind: "session.messages", sessionId, messages });
    },
    onWorktreeMayHaveChanged: (worktreeId) => {
      const wt = store.getWorktree(worktreeId);
      if (wt) {
        void worktrees.getDiffSnapshot(wt).then((diff) => {
          broadcastWs({ kind: "worktree.diff", diff });
        });
      }
    },
  });

  store.subscribe((event, snapshot) => {
    broadcastWs({ kind: "domain.event", event, snapshot });
  });

  async function executeCommand<C extends FlowCommand>(
    cmd: C
  ): Promise<FlowCommandResultMap[C["type"]]> {
    switch (cmd.type) {
      case "project.import": {
        const info = await worktrees.inspectWorkspace(cmd.repoPath);
        const existing = store.getProjectByPath(info.normalizedPath);
        const now = new Date().toISOString();
        const projectId = existing?.id ?? randomUUID();

        const project: ProjectRecord = {
          id: projectId,
          name: cmd.name?.trim() || existing?.name || worktrees.defaultProjectName(info.normalizedPath),
          repoPath: info.normalizedPath,
          defaultBranch: info.defaultBranch,
          isGitRepo: info.isGitRepo,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };

        const existingWts = store.listWorktreesForProject(projectId);
        const existingMain = existingWts.find((w) => w.isMainCheckout);

        const mainWorktree: WorktreeRecord = {
          id: existingMain?.id ?? randomUUID(),
          projectId,
          name: `${project.name} (main)`,
          branch: info.defaultBranch,
          path: info.normalizedPath,
          baseRef: info.defaultBranch,
          baseCommit: info.headCommit,
          isMainCheckout: true,
          status: "ready",
          createdAt: existingMain?.createdAt ?? now,
          updatedAt: now,
        };

        store.upsertProjectWithMainWorktree(project, mainWorktree);
        return { project, mainWorktree } as FlowCommandResultMap[C["type"]];
      }

      case "project.remove": {
        const wts = store.listWorktreesForProject(cmd.projectId);
        for (const wt of wts) {
          ptys.closeForWorktree(wt.id);
        }
        store.removeProject(cmd.projectId);
        return { removedId: cmd.projectId } as FlowCommandResultMap[C["type"]];
      }

      case "worktree.create": {
        const project = store.getProject(cmd.projectId);
        if (!project) {
          throw new Error(`Project not found: ${cmd.projectId}`);
        }
        const wt = await worktrees.createIsolatedWorktree({
          project,
          name: cmd.name,
          baseRef: cmd.baseRef,
          parentWorktreeId: cmd.parentWorktreeId,
          comment: cmd.comment,
        });
        store.insertWorktree(wt);
        return { worktree: wt } as FlowCommandResultMap[C["type"]];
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
        ptys.closeForWorktree(wt.id);
        await worktrees.removeIsolatedWorktree(project, wt, cmd.force ?? false);
        store.deleteWorktree(wt.id);
        return { removedId: wt.id } as FlowCommandResultMap[C["type"]];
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

      case "terminal.create": {
        const wt = store.getWorktree(cmd.worktreeId);
        if (!wt) {
          throw new Error(`Worktree not found: ${cmd.worktreeId}`);
        }
        const terminal = ptys.createSession({
          worktreeId: wt.id,
          cwd: wt.path,
          title: cmd.title,
          command: cmd.command,
          cols: cmd.cols,
          rows: cmd.rows,
          linkedAgentSessionId: cmd.linkedAgentSessionId,
        });
        return { terminal } as FlowCommandResultMap[C["type"]];
      }

      case "terminal.close": {
        ptys.closeSession(cmd.terminalId);
        return { closedId: cmd.terminalId } as FlowCommandResultMap[C["type"]];
      }

      case "session.create": {
        return sessions.createSession(cmd) as FlowCommandResultMap[C["type"]];
      }

      case "session.send": {
        return (await sessions.sendMessage(cmd.sessionId, cmd.prompt)) as FlowCommandResultMap[C["type"]];
      }

      case "session.abort": {
        return { aborted: sessions.abortTurn(cmd.sessionId) } as FlowCommandResultMap[C["type"]];
      }

      case "session.switchSurface": {
        return (await sessions.switchSurface(
          cmd.sessionId,
          cmd.targetSurface
        )) as FlowCommandResultMap[C["type"]];
      }

      case "session.syncTranscript": {
        return sessions.syncTranscriptFromDisk(cmd.sessionId) as FlowCommandResultMap[C["type"]];
      }

      case "session.delete": {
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
        return { run: workflows.cancelRun(cmd.runId) } as FlowCommandResultMap[C["type"]];
      }

      case "bot.save": {
        return { bot: teamwork.saveBot(cmd) } as FlowCommandResultMap[C["type"]];
      }

      case "bot.delete": {
        teamwork.deleteBot(cmd.botId);
        return { deletedId: cmd.botId } as FlowCommandResultMap[C["type"]];
      }

      case "team.pipeline.start": {
        return {
          pipeline: await teamwork.startReviewPipeline(cmd),
        } as FlowCommandResultMap[C["type"]];
      }

      case "team.room.create": {
        return { room: teamwork.createRoom(cmd) } as FlowCommandResultMap[C["type"]];
      }

      case "team.room.send": {
        return (await teamwork.sendRoomMessage(cmd)) as FlowCommandResultMap[C["type"]];
      }

      case "team.room.delete": {
        teamwork.deleteRoom(cmd.roomId);
        return { deletedId: cmd.roomId } as FlowCommandResultMap[C["type"]];
      }

      case "gate.resolve": {
        const gate = store.resolveDecisionGate(cmd.gateId, cmd.optionId, cmd.note);
        workflows.onGateResolved(gate);
        return { gate } as FlowCommandResultMap[C["type"]];
      }
    }
  }

  const httpServer = createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") {
        setCors(res);
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || "/", "http://127.0.0.1");

      if (req.method === "GET" && url.pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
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
        const diff = await worktrees.getDiffSnapshot(wt);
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

      if (req.method === "POST" && url.pathname === "/api/command") {
        const cmd = await readJsonBody<FlowCommand>(req);
        const result = await executeCommand(cmd);
        sendJson(res, 200, { ok: true, result });
        return;
      }

      sendJson(res, 404, { ok: false, error: `Route not found: ${url.pathname}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { ok: false, error: message });
    }
  });

  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

  wss.on("connection", (ws) => {
    clients.add(ws);
    sendWs(ws, { kind: "state.snapshot", snapshot: store.getSnapshot() });

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as WsClientMessage;
        switch (msg.kind) {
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
            if (scrollback) {
              sendWs(ws, { kind: "pty.scrollback", terminalId: msg.terminalId, data: scrollback });
            }
            break;
          }
          case "pty.input":
            ptys.write(msg.terminalId, msg.data);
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
      clients.delete(ws);
      for (const subs of terminalSubscribers.values()) {
        subs.delete(ws);
      }
    });
  });

  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 4317;

  await new Promise<void>((resolveListen, rejectListen) => {
    httpServer.once("error", rejectListen);
    httpServer.listen(requestedPort, host, () => resolveListen());
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;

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
    executeCommand,
    close: async () => {
      workflows.disposeAll();
      sessions.disposeAll();
      ptys.disposeAll();
      for (const ws of clients) {
        ws.close();
      }
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => httpServer.close(() => res()));
      store.close();
    },
  };
}
