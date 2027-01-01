import { createHmac, randomBytes } from "node:crypto";
import { basename, join } from "node:path";
import type {
  FlowCommand, FlowCommandResultMap, FlowConfigFile, FlowConfigFileRecord,
  ProjectFlowPreview, ProjectRecord,
} from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { cleanProjectGitDeliveryPolicy } from "../git/ticketPush.js";
import type { TeamWorkEngine } from "../teamwork/teamworkEngine.js";
import type { WorkflowEngine } from "../workflow/workflowEngine.js";
import {
  deleteFlowFile, FlowFileConflict, flowFileStem, MAX_FLOW_FILES, writeFlowFile, type FlowDocument,
} from "./files.js";
import { scanFlowFiles, type ScannedFlowFile } from "./scan.js";

type Command<T extends FlowCommand["type"]> = Extract<FlowCommand, { type: T }>;
const projectPath = ".flow/project.json";
const stale = "项目配置已变更或预览已失效，请重新扫描并确认。";

export class ProjectSpaceService {
  private readonly previewKey = randomBytes(32);

  constructor(
    private readonly store: FlowSqliteStore,
    private readonly workflows: WorkflowEngine,
    private readonly teamwork: TeamWorkEngine,
  ) {}

  private project(id: string) {
    const project = typeof id === "string" && this.store.getProject(id);
    if (!project) throw new Error("找不到该项目");
    return project;
  }

  // Bind the server-issued preview to this project and the exact bytes, without
  // retaining source files or letting a client substitute a new hash on apply.
  private scanId(projectId: string, files: ScannedFlowFile[]) {
    return createHmac("sha256", this.previewKey)
      .update(JSON.stringify([projectId, files.map(f => [f.relativePath, f.contentHash])])).digest("hex");
  }

  scan(projectId: string) {
    return this.preview(this.project(projectId));
  }

  preview(project: ProjectRecord): ProjectFlowPreview {
    const projectId = project.id;
    try {
      const { files, skipped, truncated } = scanFlowFiles(project.repoPath);
      return {
        projectId, scanId: this.scanId(projectId, files), skipped, truncated,
        files: files.map(file => {
          const prior = this.store.getFlowConfigFile(projectId, file.relativePath);
          const same = prior?.contentHash === file.contentHash;
          return {
            ...file, status: !prior ? "new" : same ? "unchanged" : "changed",
            trusted: same && prior.trustedHash === file.contentHash,
            writeBackAllowed: same && prior.writeBackAllowed,
          };
        }),
      };
    } catch {
      // A failed optional scan must never undo a successful project import.
      return { projectId, scanId: "", files: [], skipped: [".flow"], truncated: false };
    }
  }

  apply(cmd: Command<"project.flow.apply">): FlowCommandResultMap["project.flow.apply"] {
    const project = this.project(cmd.projectId);
    const files = scanFlowFiles(project.repoPath).files;
    if (cmd.scanId !== this.scanId(project.id, files)) throw new Error(stale);
    if (!Array.isArray(cmd.selections) || !cmd.selections.length || cmd.selections.length > files.length)
      throw new Error("请选择预览中的配置文件。");
    const available = new Map(files.map(file => [file.relativePath, file]));
    const selected = cmd.selections.map(item => {
      const file = available.get(item?.relativePath);
      if (!file || item.contentHash !== file.contentHash) throw new Error(stale);
      if (item.allowExecution !== undefined && typeof item.allowExecution !== "boolean")
        throw new Error("执行授权无效");
      available.delete(file.relativePath);
      return { file, trusted: file.executable && item.allowExecution === true };
    });

    return this.store.runInTx(() => {
      const applied: string[] = [];
      const skippedExecution: string[] = [];
      // Local workflows can predate the file index. Match their exact checkout
      // paths once per batch, never by display name.
      const mirrors = new Map<string, string>();
      if (selected.some(({ file }) => file.kind === "workflow")) {
        for (const wf of this.store.listWorkflowDefsForProject(project.id)) {
          if (wf.filePath) mirrors.set(wf.filePath, wf.id);
        }
      }
      for (const { file, trusted } of selected) {
        if (file.executable && !trusted) {
          skippedExecution.push(file.relativePath);
          if (file.kind !== "project" || !file.config.memoryRules) continue;
        }
        this.importFile(project, file, trusted, mirrors);
        applied.push(file.relativePath);
      }
      return { project: this.project(project.id), applied, skippedExecution };
    });
  }

  private importFile(project: ProjectRecord, file: ScannedFlowFile, trusted: boolean, mirrors: Map<string, string>) {
    const projectId = project.id;
    const { relativePath, contentHash, kind } = file;
    const prior = this.store.getFlowConfigFile(projectId, relativePath);
    if (prior && prior.kind !== kind) throw new Error(stale);
    const same = prior?.contentHash === contentHash;
    let entityId: string;
    if (file.kind === "project") {
      if (same && (!trusted || prior.trustedHash === contentHash)) return;
      if (same && (prior.source === "local" || prior.writeBackAllowed)) {
        // Confirming an existing mirror must not transfer ownership or turn off sync.
        this.store.setFlowConfigFilePermissions(prior, { trusted });
        return;
      }
      const { memoryRules, defaultVerifyCommand, visualVerifyCommand, worktreeSetup } = file.config;
      this.store.updateProject(projectId, {
        memoryRules, configSync: "private",
        defaultVerifyCommand: trusted ? defaultVerifyCommand : undefined,
        visualVerifyCommand: trusted ? visualVerifyCommand : undefined,
        worktreeSetup: trusted ? worktreeSetup : undefined,
      });
      entityId = projectId;
    } else if (file.kind === "bot") {
      const bot = prior?.entityId ? this.store.getRoleBot(prior.entityId) : undefined;
      if (same && bot) return;
      if (bot && (bot.isBuiltin || bot.projectIds?.length !== 1 || bot.projectIds[0] !== projectId))
        throw new Error("不能从单个项目覆盖内置或其他范围的 Bot。");
      entityId = this.teamwork.saveBot({
        ...file.bot, id: bot?.id, projectIds: [projectId], shareState: "private",
        model: file.bot.model ?? "", effort: file.bot.effort ?? "",
      }).id;
    } else {
      const wf = file.workflow;
      const id = prior?.entityId ?? mirrors.get(join(project.repoPath, relativePath));
      const existing = id ? this.store.getWorkflowDef(id) : undefined;
      if (same && existing) return;
      entityId = this.workflows.saveWorkflow({
        projectId, id: existing?.id, kind: wf.kind,
        ...(wf.kind === "ts_code" ? { name: basename(relativePath), tsSource: wf.tsSource }
          : wf.kind === "graph_v2" ? { name: wf.name, description: wf.description, graph: wf.graph }
          : { name: wf.name, description: wf.description, nodes: wf.nodes }),
      }, "repository").id;
    }
    const record: FlowConfigFile = { projectId, relativePath, contentHash, kind, entityId, source: "repository" };
    this.store.upsertFlowConfigFile(record);
    this.store.setFlowConfigFilePermissions(record, { trusted, writeBackAllowed: false });
  }

  updateProject(cmd: Command<"project.update">): FlowCommandResultMap["project.update"] {
    const { projectId, memoryRules, defaultVerifyCommand, visualVerifyCommand, worktreeSetup, shareConfig } = cmd;
    if (memoryRules !== undefined && (!Array.isArray(memoryRules) || memoryRules.some(r => typeof r !== "string")))
      throw new Error("项目记忆规则必须是文本数组");
    if (defaultVerifyCommand != null && typeof defaultVerifyCommand !== "string")
      throw new Error("校验命令必须是文本");
    if (visualVerifyCommand != null && typeof visualVerifyCommand !== "string")
      throw new Error("视觉采集命令必须是文本");
    if (worktreeSetup != null && (!Array.isArray(worktreeSetup.commands) ||
        worktreeSetup.commands.some(c => typeof c !== "string")))
      throw new Error("工作区初始化命令必须是文本数组");
    if (shareConfig !== undefined && typeof shareConfig !== "boolean") throw new Error("项目共享状态无效");
    const gitDeliveryPolicy =
      cmd.gitDeliveryPolicy === undefined
        ? undefined
        : cmd.gitDeliveryPolicy === null
          ? null
          : cleanProjectGitDeliveryPolicy(cmd.gitDeliveryPolicy);

    return this.store.runInTx(() => {
      const prior = this.store.getFlowConfigFile(projectId, projectPath);
      const changed = memoryRules !== undefined || defaultVerifyCommand !== undefined ||
        visualVerifyCommand !== undefined || worktreeSetup !== undefined;
      const write = shareConfig ?? (changed && prior?.writeBackAllowed === true);
      let project = this.store.updateProject(projectId, {
        name: cmd.name, memoryRules, defaultVerifyCommand, visualVerifyCommand,
        worktreeSetup: worktreeSetup ? { commands: worktreeSetup.commands } : worktreeSetup,
        gitDeliveryPolicy,
        configSync: write ? "synced" : shareConfig === false ? "private" : undefined,
      });
      if (shareConfig === false) {
        const warning = this.disableMirror(project, prior, "project", projectId, cmd.confirmDeleteMirror === true);
        return { project, warning };
      }
      if (!write) return { project };
      const issue = this.writeMirror(project, prior, projectId, { kind: "project", config: project });
      if (issue) project = this.store.updateProject(projectId, { configSync: issue.state });
      return { project, warning: issue?.warning };
    });
  }

  saveBot(cmd: Command<"bot.save">): FlowCommandResultMap["bot.save"] {
    return this.store.runInTx(() => {
      const previous = cmd.id ? this.store.getRoleBot(cmd.id) : undefined;
      const bot = this.teamwork.saveBot(cmd);
      const warnings: string[] = [];
      const ids = new Set([...(previous?.projectIds ?? []), ...(bot.projectIds ?? [])]);
      for (const id of ids) {
        const project = this.store.getProject(id);
        if (!project) continue;
        const prior = this.store.listFlowConfigFiles(id).find(f => f.kind === "bot" && f.entityId === bot.id);
        let warning: string | undefined;
        if (bot.shareState === "shared" && bot.projectIds?.includes(id)) {
          // Scope alone cannot grant write-back in an additional checkout.
          if (cmd.shareState !== "shared" && !prior?.writeBackAllowed) continue;
          warning = this.writeMirror(project, prior, bot.id, { kind: "bot", bot })?.warning;
        } else {
          // A newly selected private project may still have a previously retained mirror.
          const cleanup = cmd.confirmDeleteMirror === true && !!previous?.projectIds?.includes(id);
          warning = this.disableMirror(project, prior, "bot", bot.id, cleanup);
        }
        if (warning) warnings.push(project.name + " · " + warning);
      }
      return { bot, warning: warnings.join("\n") || undefined };
    });
  }

  private disableMirror(project: ProjectRecord, prior: FlowConfigFileRecord | undefined,
    kind: "project" | "bot", entityId: string, cleanup: boolean) {
    if (!prior || prior.projectId !== project.id || prior.kind !== kind || prior.entityId !== entityId) return;
    this.store.setFlowConfigFilePermissions(prior, { writeBackAllowed: false });
    if (!cleanup) return;
    const matchesPath = kind === "project" ? prior.relativePath === projectPath : prior.relativePath.startsWith(".flow/bots/");
    if (prior.source !== "local" || !matchesPath) return "无法确认本机镜像归属，已保留配置文件。";
    try {
      deleteFlowFile(project.repoPath, prior.relativePath, prior.contentHash);
    } catch {
      return "镜像已变更或不可安全删除，已保留文件。";
    }
    this.store.deleteFlowConfigFile(project.id, prior.relativePath);
  }

  private writeMirror(project: ProjectRecord, prior: FlowConfigFileRecord | undefined,
    entityId: string, document: Exclude<FlowDocument, { kind: "workflow" }>) {
    let written;
    try {
      if (prior && (prior.entityId !== entityId || prior.kind !== document.kind)) throw new FlowFileConflict();
      written = document.kind === "bot" && !prior
        ? this.createBotMirror(project, document)
        : writeFlowFile(project.repoPath, prior?.relativePath ?? projectPath, document, prior?.contentHash);
    } catch (error) {
      if (prior?.writeBackAllowed) this.store.setFlowConfigFilePermissions(prior, { writeBackAllowed: false });
      return error instanceof FlowFileConflict
        ? { state: "conflict" as const, warning: "已保存至本机。镜像已存在或已变更，请重新扫描后确认。" }
        : { state: "error" as const, warning: "已保存至本机。请检查配置内容和目录权限后重新开启共享。" };
    }
    const record: FlowConfigFile = {
      ...written, projectId: project.id, entityId, kind: document.kind, source: prior?.source ?? "local",
    };
    this.store.upsertFlowConfigFile(record);
    this.store.setFlowConfigFilePermissions(record, { writeBackAllowed: true });
  }

  private createBotMirror(project: ProjectRecord, document: Extract<FlowDocument, { kind: "bot" }>) {
    const stem = flowFileStem(document.bot.name, ".json", "bot");
    for (let n = 1; n <= MAX_FLOW_FILES; n++) {
      const path = ".flow/bots/" + stem + (n === 1 ? "" : "-" + n) + ".json";
      if (this.store.getFlowConfigFile(project.id, path)) continue;
      try {
        return writeFlowFile(project.repoPath, path, document);
      } catch (error) {
        if (!(error instanceof FlowFileConflict)) throw error;
      }
    }
    throw new FlowFileConflict();
  }
}
