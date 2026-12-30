import type { DatabaseSync } from "node:sqlite";
import type {
  PluginCommand, PluginConsent, PluginLog, PluginReply, PluginResults, PluginTool, WorktreeRecord,
} from "@flow/shared";
import { PluginConnections } from "./connections.js";
import { check, object, renderPrompt } from "@flow/shared/plugin-node";
import { creditDetail, requestId, sanitizeResult, taskId } from "./meshy.js";
import type { PluginNetwork } from "./network.js";
import { PluginRegistry, type InstalledPlugin } from "./registry.js";
import { RemoteMcp, validateArguments } from "./remote.js";
import { prepareDownload, prepareUpload } from "./transfers.js";

interface PluginHost {
  changed(): void;
  worktree(id: string): WorktreeRecord | undefined;
  assertWritable(id: string): void;
  filesChanged(id: string): void;
  confirm(request: Omit<PluginConsent, "id">, signal: AbortSignal): Promise<boolean>;
}

type Call = Extract<PluginCommand, { type: "plugin.call" }>;
export interface PluginActor {
  sessionId: string;
  provider: string;
  worktreeId: string;
  readOnly: boolean;
}

export class PluginService {
  readonly registry: PluginRegistry;
  readonly connections: PluginConnections;
  private readonly shutdown = new AbortController();
  private activeCalls = 0;

  constructor(db: DatabaseSync, private host: PluginHost, network: PluginNetwork) {
    this.registry = new PluginRegistry(db, host.changed, network);
    this.connections = new PluginConnections(this.registry, network);
  }

  close() {
    this.shutdown.abort();
    this.registry.stop();
  }

  async preview(body: unknown, signal: AbortSignal) {
    const plugin = this.registry.active("meshy");
    return plugin.previews.read(body, this.connections.network, AbortSignal.any([signal, plugin.lifetime.signal]));
  }

  async execute(command: PluginCommand, signal: AbortSignal): Promise<PluginResults[keyof PluginResults]> {
    const registry = this.registry;
    switch (command.type) {
      case "plugin.list": return registry.catalog();
      case "plugin.system": return registry.system(command.enabled);
      case "plugin.catalog.list": return { sources: registry.sources.list() };
      case "plugin.catalog.inspect": return registry.sources.inspect(command.source, signal);
      case "plugin.catalog.add": return registry.sources.add(command.source, command.approve, signal);
      case "plugin.catalog.remove": return registry.sources.remove(command.id);
      case "plugin.inspect": return registry.sources.preview(command.path);
      case "plugin.install": return registry.install(command.path, command.approve);
      case "plugin.uninstall": return registry.uninstall(command.id);
      case "plugin.settings": return registry.configure(command.id, command);
      case "plugin.enable":
      case "plugin.disable": {
        const plugin = registry.get(command.id);
        plugin.state.enabled = command.type === "plugin.enable";
        if (!plugin.state.enabled) plugin.stop();
        return registry.save(plugin);
      }
      case "plugin.disconnect": {
        const plugin = registry.get(command.id);
        registry.forget(plugin);
        return registry.save(plugin);
      }
      case "plugin.login": return this.connections.login(registry.active(command.id), this.shutdown.signal);
      case "plugin.cancelLogin": {
        const plugin = registry.get(command.id);
        plugin.login?.abort();
        plugin.error = undefined;
        return registry.info(plugin);
      }
      case "plugin.refresh": {
        const plugin = registry.active(command.id);
        check(!plugin.login, "请先完成插件登录。");
        return this.connections.refresh(plugin, signal);
      }
      case "plugin.tools": {
        const plugin = registry.active(command.id);
        return { tools: plugin.tools.filter(t => !plugin.state.blockedTools.includes(t.name)) };
      }
      case "plugin.logs": return { logs: registry.logs(command.id) };
      case "plugin.call": return this.call(command, signal);
    }
  }

  async call(command: Call, parent: AbortSignal, actor?: PluginActor): Promise<PluginReply> {
    const plugin = this.registry.active(command.id);
    const tool = plugin.tools.find(t => t.name === command.tool);
    check(tool && !plugin.state.blockedTools.includes(tool.name), "该工具未连接、已停用或不在插件清单中。");
    if (actor) {
      check(plugin.state.allowAgents, "此插件未向智能体开放。");
      check(!actor.readOnly || tool.risk === "read", "只读会话不能调用此工具。");
    }
    const worktreeId = actor?.worktreeId ?? command.worktreeId;
    const wt = worktreeId ? this.host.worktree(worktreeId) : undefined;
    check(worktreeId === undefined || wt, "找不到指定工作区。");
    const args = command.args === undefined ? {} : structuredClone(command.args);
    check(object(args), "工具参数须为 JSON 对象。");
    const raw = JSON.stringify(args);
    check(raw.length <= 12_000 && !/"(?:__proto__|prototype|constructor|authorization|api_?key|password|access_?token|refresh_?token)"\s*:/i.test(raw)
      && !/\b(?:Bearer\s+\S+|msy_[a-z0-9_-]{8,})/i.test(raw), "请缩短参数或移除密钥、凭据及保留字段。");
    check(this.activeCalls < 12, "插件调用过多，请稍后重试。");
    const signal = AbortSignal.any([parent, this.shutdown.signal, plugin.lifetime.signal]);
    signal.throwIfAborted();
    const start = Date.now();
    const log: PluginLog = { pluginId: plugin.id, tool: tool.name, status: "failed", worktreeId,
      provider: actor?.provider, region: plugin.auth === "meshy" ? plugin.state.region : undefined,
      sessionId: actor?.sessionId, createdAt: new Date(start).toISOString(), durationMs: 0 };
    this.activeCalls++;
    try {
      validateArguments(tool.inputSchema, args);
      const template = plugin.contributions?.prompts?.find(t => t.name === tool.name);
      const result = template ? { data: { text: renderPrompt(template, args) } } :
        await this.remote(plugin, tool, args, signal, log, wt, actor);
      log.status = "ok";
      log.taskId = result.taskId;
      if (result.saved && wt) this.host.filesChanged(wt.id);
      return result;
    } catch (error) {
      const message = signal.aborted ? "插件调用已取消。" : error instanceof Error ? error.message : "插件调用失败。";
      if (log.requestId && log.status !== "denied")
        throw new Error(`${message} 请求 ID ${log.requestId}。请先检查 list_tasks，重试原请求时复用该 ID。`);
      throw new Error(message);
    } finally {
      this.activeCalls--;
      log.durationMs = Date.now() - start;
      this.registry.record(plugin, log);
    }
  }

  private async remote(plugin: InstalledPlugin, tool: PluginTool, args: Record<string, unknown>, signal: AbortSignal,
    log: PluginLog, wt?: WorktreeRecord, actor?: PluginActor): Promise<PluginReply> {
    const remote = plugin.state.remote.find(t => t.name === tool.name);
    check(remote && plugin.endpoint, "请重新连接插件。");
    const network = this.connections.network;
    const token = await this.connections.token(plugin);
    signal.throwIfAborted();
    const client = new RemoteMcp(network, plugin.endpoint, token, signal);
    const checkWorkspace = () => {
      signal.throwIfAborted();
      const current = wt && this.host.worktree(wt.id);
      check(current && current.path === wt.path && current.branch === wt.branch && current.status === "ready",
        "请先选择可用的工作区。工作区发生变化时请重新确认。");
      if (tool.risk === "download") this.host.assertWritable(current.id);
    };
    try {
      const transfer = tool.risk === "upload" || tool.risk === "download";
      if (transfer) checkWorkspace();
      const file = tool.risk === "upload" ? await prepareUpload(wt!.path, args, remote) :
        tool.risk === "download" ? await prepareDownload(wt!.path, args, remote) : undefined;
      const image = plugin.id === "meshy" && tool.name === "image_to_3d" &&
        typeof args.image_url === "string" && args.image_url.startsWith("flow-meshy:")
        ? plugin.previews.resolve(args.image_url).info : undefined;
      check(image?.kind !== "thumbnail", "缩略图不能用作建模输入，请选择生成的参考图。");
      let cost: string | undefined;
      if (tool.risk === "credits") {
        check(plugin.state.remote.some(t => t.name === "get_balance") && !plugin.state.blockedTools.includes("get_balance"),
          "付费操作需要先启用余额查询。");
        args.request_id = requestId(args);
        validateArguments(remote.inputSchema, args);
        cost = creditDetail(tool.name, args, await client.call("get_balance", {}));
      } else if (tool.risk === "download") cost = "不消耗积分，可能计入套餐下载次数。文件已存在时不会覆盖。";
      else if (tool.risk === "upload") cost = "将把所列工作区文件上传到 Meshy 存储，占用上传额度。";
      else if (tool.risk === "external") cost = "第三方工具可能写入数据或计费，请核对服务地址与全部参数。";
      if (tool.risk !== "read") {
        const detail = JSON.stringify(file?.detail ?? args, null, 2);
        check(detail.length <= 20_000, "参数过长，无法完整展示。");
        const allowed = await this.host.confirm({
          pluginId: plugin.id, name: plugin.state.local?.manifest.name ?? "Meshy 3D",
          endpoint: plugin.endpoint, tool: tool.name, risk: tool.risk, worktree: wt?.path,
          agent: actor?.provider, detail, cost, image,
        }, signal);
        if (!allowed) {
          log.status = "denied";
          throw new Error("插件操作未获确认，已取消。");
        }
      }
      signal.throwIfAborted();
      if (file) {
        checkWorkspace();
        return await file.run(client, network, signal, checkWorkspace);
      }
      // Resolve again after consent in case the preview expired while waiting.
      const input = image ? { ...args, image_url: plugin.previews.resolve(image.reference).url } : args;
      if (tool.risk === "credits") log.requestId = args.request_id as string;
      const raw = await client.call(tool.name, input);
      signal.throwIfAborted();
      const data = sanitizeResult(raw, token);
      check(JSON.stringify(data).length <= 512_000, "工具输出过大，请缩小查询范围。");
      const id = tool.risk === "credits" ? taskId(data) : plugin.id === "meshy" && tool.name === "get_task"
        ? taskId(data) ?? taskId(args) : undefined;
      const images = plugin.id === "meshy" && tool.name === "get_task" && id ? plugin.previews.collect(raw, id) : undefined;
      return { data, requestId: log.requestId, taskId: id, images };
    } finally { await client.close(); }
  }
}
