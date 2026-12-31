import {
  AGENT_CATALOG, HistoryForkRequired, contextUsage, type AgentPermission, type AgentProviderId, type AgentStreamEvent, type SessionToolEvent,
} from "@flow/shared";
import type { AgentAdapter, AgentTurnRequest, ForkRequest, InteractiveParams } from "./types.js";
import { buildInteractive, resolveProgram } from "./agentLaunch.js";
import type { AgentSettingsService } from "./agentSettings.js";
import type { AgentApprovals } from "./agentApprovals.js";
import { record, records, startAgentRpc, stringValue, type AgentRpc, type ObjectValue } from "./agentRpc.js";
import { geminiAcpFlag } from "./cliProbe.js";
import { ReplyImages } from "../sessions/chatImages.js";
import { askQuestions } from "./agentQuestions.js";
import { cliPrompt, reportedCatalog } from "./composerCatalog.js";
import { acpInitialize, agyVariant, effortOption, readCatalog, valuesOf } from "./acpCatalog.js";
import { setTimeout as pause } from "node:timers/promises";
import { planActivity } from "./turnActivity.js";
import { acpMcp } from "../plugins/agentBridge.js";

type ConfigValues = Partial<Record<AgentPermission, string>>;
const permissionValues: Partial<Record<AgentProviderId, ConfigValues>> = {
  gemini: { ask: "default", "accept-edits": "auto_edit", plan_readonly: "plan", worktree_write: "auto_edit", "full-access": "yolo" },
  antigravity: { ask: "default", auto: "auto", "accept-edits": "accept-edits", "full-access": "default" },
  copilot: { ask: "off", auto: "auto", "full-access": "on" },
  // Kimi Code's ACP mode names differ from the terminal flags. Keep the
  // Ask When Needed mode inside ACP and don't pass --yolo to older CLIs.
  kimi: { ask: "default", auto: "yolo", "full-access": "auto" },
  goose: { ask: "approve", auto: "smart_approve", "full-access": "auto" },
  hermes: { ask: "ask", "accept-edits": "workspace_session", "full-access": "session" },
  muse: { ask: "promptUnmatched", "full-access": "allowAll" },
  droid: { ask: "normal", auto: "auto-medium", "full-access": "auto-high" },
  "qwen-code": { ask: "default", "accept-edits": "auto-edit", auto: "auto", "full-access": "yolo" },
  devin: { ask: "ask", "accept-edits": "accept-edits", auto: "smart", "full-access": "bypass" },
  codebuddy: { ask: "default", "accept-edits": "acceptEdits", auto: "auto", "full-access": "fullAccess" },
};

async function configureSession(rpc: AgentRpc, opened: ObjectValue, sessionId: string, req: AgentTurnRequest,
  notifications: ObjectValue[]) {
  let options = records(opened.configOptions);
  const mergeOptions = (updated: ObjectValue) => {
    const returned = [...notifications.splice(0), ...records(updated.configOptions)];
    for (const option of returned) {
      const prior = options.find(o => o.id === option.id);
      // A model change may replace the effort selector with a different ID.
      const previousEffort = effortOption([option]) && effortOption(options);
      options = options.filter(o => o !== prior && o !== previousEffort);
      options.push({ ...prior, ...option });
    }
    return returned;
  };
  const setConfig = async (configId: string, value: string) => {
    const updated = await rpc.call("session/set_config_option", { sessionId, configId, value });
    const returned = mergeOptions(updated);
    const applied = returned.findLast(o => o.id === configId);
    if (applied && applied.currentValue !== value) throw new Error("智能体未能应用所选设置，请检查 CLI 版本");
    return returned;
  };
  mergeOptions({});
  const mode = permissionValues[req.providerId]?.[req.policy];
  if (mode) {
    const copilot = req.providerId === "copilot";
    const config = options.find(o => copilot ? o.id === "allow_all" || o.category === "permissions" :
      o.id === "mode" || o.category === "mode" || o.category === "permissions");
    const modes = record(opened.modes);
    if (req.providerId === "gemini" && req.policy === "plan_readonly" &&
        (config?.currentValue ?? modes.currentModeId) !== "plan") {
      throw new Error("Gemini 未确认只读规划模式，本轮消息未发送。请启用 Gemini 的计划模式或升级 CLI");
    }
    if (config) {
      const offered = valuesOf(config).map(o => o.value);
      const choice = mode === "accept-edits" && !offered.includes(mode) && offered.includes("auto_edit") ? "auto_edit"
        : mode === "auto_edit" && offered.includes("autoEdit") ? "autoEdit" : mode;
      if (config.currentValue !== choice) await setConfig(String(config.id), choice);
    } else if (!copilot && modes.currentModeId && modes.currentModeId !== mode) {
      const choice = mode === "auto_edit" && records(modes.availableModes).some(m => m.id === "autoEdit") ? "autoEdit" : mode;
      if (modes.currentModeId !== choice) await rpc.call("session/set_mode", { sessionId, modeId: choice });
    } else if ((!modes.currentModeId || copilot) && (req.policy === "auto" || req.policy === "accept-edits")) {
      throw new Error("当前 CLI 没有提供此审批模式，请切换到请求批准或升级 CLI");
    }
  }
  const model = options.find(o => o.category === "model" || o.id === "model");
  const agy = req.providerId === "antigravity";
  const variant = agy && req.model && !valuesOf(model).some(o => o.value === req.model) ? agyVariant(req.model) : undefined;
  const current = stringValue(record(opened.models).currentModelId);
  const target = variant?.id ?? req.model ?? (agy && !model && req.effort ? agyVariant(current)?.id : undefined);
  let level = req.effort ?? variant?.effort;
  let switched = false;
  let learnedEfforts = false;
  if (target && req.providerId !== "omp" && req.providerId !== "gemini") {
    if (model) {
      if (model.currentValue !== target) {
        const returned = await setConfig(String(model.id), target);
        learnedEfforts = !!valuesOf(effortOption(returned)).length;
        switched = true;
      }
    } else {
      const legacy = records(record(opened.models).availableModels);
      const expanded = agy && !effortOption(options) && legacy.find(o => {
        const v = agyVariant(stringValue(o.modelId));
        return v?.id === target && (!level || level === v.effort);
      });
      const modelId = expanded ? expanded.modelId : target;
      const returned = mergeOptions(await rpc.call("session/set_model", { sessionId, modelId }));
      learnedEfforts = !!valuesOf(effortOption(returned)).length;
      if (expanded) level = undefined;
      switched = true;
    }
  }
  // Capture a model-specific default before any explicit effort overrides it.
  const switchedEffort = learnedEfforts ? stringValue(effortOption(options)?.currentValue) : undefined;
  if (level) {
    const effort = effortOption(options);
    if (!effort) throw new Error("当前模型未提供推理强度选项，请清除该设置后重试");
    // Some CLIs only echo the new model ID. Its default may have changed
    // even when the previous model's thought_level already matched.
    if (switched || effort.currentValue !== level) {
      const returned = await setConfig(String(effort.id), level);
      learnedEfforts ||= !!valuesOf(effortOption(returned)).length;
    }
  }
  const catalog = readCatalog({ ...opened, configOptions: options }, req.providerId);
  return { ...catalog, learnedEfforts, switchedEffort };
}

function describeTool(update: ObjectValue) {
  const input = record(update.rawInput);
  return stringValue(input.command || input.CommandLine || input.command_line || input.file_path || input.path || input.description).slice(0, 2000);
}

// An activity preview may be shortened. An approval must show the entire
// request, including extra arguments, working directory and any patch.
function approvalDetail(tool: ObjectValue) {
  const input = record(tool.rawInput);
  const entries = Object.entries(input);
  if (entries.length === 1 && ["command", "CommandLine", "command_line", "file_path", "path"].includes(entries[0][0]) &&
      typeof entries[0][1] === "string") return entries[0][1];
  if (entries.length) return JSON.stringify(input, null, 2);
  const content = records(tool.content);
  if (content.length) return JSON.stringify(content, null, 2);
  return records(tool.locations).map(l => stringValue(l.path)).filter(Boolean).join("\n") || stringValue(tool.title);
}

function toolFromUpdate(update: ObjectValue, prior?: SessionToolEvent): SessionToolEvent {
  const name = stringValue(update.title).slice(0, 500) || prior?.name || stringValue(update.kind) || "工具";
  const output = records(update.content).map(c => stringValue(record(c.content).text)).filter(Boolean).join("\n");
  const files = records(update.locations).map(item => stringValue(item.path)).filter(Boolean).slice(0, 100);
  return {
    id: String(update.toolCallId), name,
    summary: describeTool(update) || (prior?.summary !== prior?.name ? prior?.summary : undefined) || files[0] || name,
    status: update.status === "completed" ? "done" : update.status === "failed" || update.status === "cancelled" ? "error" :
      update.status === undefined && prior ? prior.status : "running",
    outputPreview: output ? output.slice(0, 4000) : prior?.outputPreview,
    files: files.length ? files.map(path => ({ path, action: update.kind === "read" ? "read" : "update" })) : prior?.files,
  };
}

export class CatalogAdapter implements AgentAdapter {
  constructor(
    readonly providerId: AgentProviderId,
    private settings: AgentSettingsService,
    private approvals: AgentApprovals,
  ) {}

  buildInteractiveCliCommand(params: InteractiveParams) {
    return buildInteractive(this.providerId, params, this.settings);
  }

  async forkSession({ source, cwd, signal, beforeCreate }: ForkRequest) {
    if (this.providerId !== "antigravity" || !source.providerSessionId) throw new HistoryForkRequired();
    const { file, base, env, custom } = resolveProgram(this.providerId, source.policy, "chat", this.settings);
    env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
    const rpc = startAgentRpc({ file, cwd, env, args: [...base, ...custom] }, {
      notify() {},
      async request() { throw new Error("分叉过程中不允许执行工具"); },
    }, AbortSignal.any([signal, AbortSignal.timeout(60_000)]));
    try {
      const init = await rpc.call("initialize", acpInitialize);
      const capabilities = record(init.agentCapabilities);
      const sessions = record(capabilities.sessionCapabilities);
      if (!sessions.fork || (!sessions.resume && !capabilities.loadSession))
        throw new HistoryForkRequired("当前 Antigravity 版本未提供可续接的原生分叉。");
      beforeCreate();
      const child = await rpc.call("session/fork", { sessionId: source.providerSessionId, cwd, mcpServers: [] });
      const id = stringValue(child.sessionId);
      if (!/^[a-zA-Z0-9][\w.-]{0,200}$/.test(id) || id.toLowerCase() === source.providerSessionId.toLowerCase())
        throw new Error("无效的分叉标识");
      return { providerSessionId: id };
    } catch (error) {
      if (error instanceof HistoryForkRequired) throw error;
      throw new Error("无法确认 Antigravity 分叉结果，请先检查本地会话历史。");
    } finally {
      await rpc.close();
    }
  }

  async runTurn(req: AgentTurnRequest, emit: (event: AgentStreamEvent) => void, signal: AbortSignal) {
    if (!AGENT_CATALOG[this.providerId].acp && this.providerId !== "gemini") throw new Error("此智能体只支持交互式终端");
    const started = Date.now();
    const revision = this.settings.settings.revision;
    const { file, base, env, custom, permissions } = resolveProgram(this.providerId, req.policy, "chat", this.settings, req.ephemeral ? undefined : req.sessionId);
    if (req.providerSessionId) {
      // session/load reports the last turn's settings. Recover the CLI defaults separately after a refresh.
      if (!req.model && !this.settings.getAgent(this.providerId).defaultModel) {
        await this.settings.probeModels(this.providerId, file);
        signal.throwIfAborted();
        if (revision !== this.settings.settings.revision) throw new Error("智能体设置已变更，请重新发送。");
      }
      req = { ...req, ...this.settings.resumeModel(this.providerId, req.model, req.effort) };
    }
    let legacyGemini = false;
    if (this.providerId === "gemini") {
      env.NO_BROWSER = "true";
      const flag = await geminiAcpFlag({ file, env, cwd: req.cwd }, signal);
      legacyGemini = flag === "--experimental-acp";
      base.push(flag);
      if (req.model) base.push("-m", req.model);
    }
    if (this.providerId === "kimi") env.KIMI_CODE_NO_AUTO_UPDATE = "1";
    if (this.providerId === "antigravity") env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
    if (this.providerId === "grok" && req.policy === "full-access") base.splice(1, 0, "--always-approve");
    if (this.providerId === "omp") {
      env.PI_NO_PTY = "1";
      if (req.model) base.push("--model", req.model);
    }
    if (this.providerId === "opencode" || this.providerId === "opencode2") {
      env.OPENCODE_CLIENT = "acp";
      env.OPENCODE_ENABLE_QUESTION_TOOL = "false";
    }
    let outputText = "", thinkingText = "", sessionId = req.providerSessionId;
    let textRun = 0;
    const output = new ReplyImages();
    let provisional: { id: string; entries: ReturnType<typeof reportedCatalog> } | undefined;
    let commands = req.cachedCommands;
    const configUpdates: ObjectValue[] = [];
    let accepting = false, replayedAt = 0;
    let compacting = false, activeModel = req.model;
    const tools = new Map<string, SessionToolEvent>();
    const rpc = startAgentRpc({ file, cwd: req.cwd, env, args: [...base, ...custom, ...permissions] }, {
      notify: (method, params) => {
        // session/load can replay the entire transcript before resolving.
        if (method !== "session/update" || typeof params.sessionId !== "string") return;
        const update = record(params.update);
        // Some agents publish commands before session/new returns the ID.
        // Keep just one bounded list and verify its owner before using it.
        if (update.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
          if (sessionId && params.sessionId !== sessionId) return;
          const entries = reportedCatalog(this.providerId, update.availableCommands);
          if (!sessionId) provisional = { id: params.sessionId, entries };
          else {
            commands = entries;
            req.onCatalog?.(sessionId, entries);
          }
          return;
        }
        if (params.sessionId !== sessionId) return;
        if (!accepting && update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
          configUpdates.splice(0, configUpdates.length, ...records(update.configOptions).slice(0, 64));
          return;
        }
        if (!accepting) { replayedAt = Date.now(); return; }
        const text = stringValue(record(update.content).text);
        switch (update.sessionUpdate) {
          case "usage_update":
            if (!compacting && sessionId) emit({ type: "context_usage", providerSessionId: sessionId,
              usage: contextUsage(update.used, update.size, true) });
            break;
          case "compaction_update":
            // The summary request can report the pre-compaction window.
            compacting = update.status === "in_progress";
            emit({ type: "turn_progress", progress: compacting ? "compacting" : "waiting" });
            if (sessionId) emit({ type: "context_usage", providerSessionId: sessionId });
            break;
          case "config_option_update": {
            const model = records(update.configOptions).find(o => o.category === "model" || o.id === "model");
            if (model && sessionId && activeModel !== model.currentValue) {
              activeModel = stringValue(model.currentValue);
              emit({ type: "context_usage", providerSessionId: sessionId });
            }
            break;
          }
          case "plan": case "plan_update": {
            const plan = planActivity(update.entries ?? record(update.plan).items);
            if (plan) {
              tools.set(plan.id, plan);
              emit({ type: "tool_activity", tool: plan });
            }
            break;
          }
          case "agent_message_chunk": {
            const block = record(update.content);
            if (block.type === "image") output.add(block.data, block.mimeType);
            else if (text) {
              outputText += text;
              if (this.providerId === "antigravity") {
                // ACP may omit a message ID. A new tool call separates text
                // runs, whereas a tool output update never splits prose.
                const id = stringValue(update.messageId) || "run-" + textRun;
                const phase = update.phase === "commentary" || update.phase === "final_answer" ? update.phase : undefined;
                emit({ type: "text_delta", text, item: { id, phase } });
              } else emit({ type: "text_delta", text });
            }
            break;
          }
          case "agent_thought_chunk":
            if (text) { thinkingText += text; emit({ type: "thinking_delta", text }); }
            break;
          case "tool_call": case "tool_call_update": {
            if (typeof update.toolCallId !== "string") return;
            if (!tools.has(update.toolCallId)) textRun++;
            const tool = toolFromUpdate(update, tools.get(update.toolCallId));
            tools.set(tool.id, tool);
            emit({ type: "tool_activity", tool });
            break;
          }
        }
      },
      request: async (method, params, lifetime) => {
        if (method !== "session/request_permission") throw new Error("Unsupported ACP method");
        const cancelled = { outcome: { outcome: "cancelled" } };
        if (!accepting || params.sessionId !== sessionId) return cancelled;
        const tool = record(params.toolCall);
        const options = records(params.options).flatMap(o => {
          const optionId = stringValue(o.optionId);
          return optionId ? [{ optionId, kind: stringValue(o.kind), name: stringValue(o.name) || optionId }] : [];
        });
        // These dialects send questions through the permission transport.
        // A permission preset must never choose an answer for the user.
        const metadata = record(tool._meta);
        if (this.providerId === "qwen-code" && metadata.qwenInteractionKind === "user_question") {
          if (!req.interactiveChat) return cancelled;
          const answers = await askQuestions("qwen-code", req.sessionId, metadata.qwenQuestions, this.approvals, lifetime);
          return answers ? { outcome: { outcome: "selected", optionId: "proceed_once" }, answers } : cancelled;
        }
        if (this.providerId === "antigravity" && stringValue(tool.toolCallId).startsWith("interaction_")) {
          if (!req.interactiveChat || !options.length || new Set(options.map(o => o.optionId)).size !== options.length) return cancelled;
          const answers = await askQuestions("antigravity", req.sessionId, [{
            question: tool.title, options: options.map(o => ({ label: o.name })),
          }], this.approvals, lifetime);
          const choice = options.find(o => o.name === answers?.["0"]);
          return choice ? { outcome: { outcome: "selected", optionId: choice.optionId } } : cancelled;
        }
        if (req.policy === "plan_readonly" || req.readOnly) return cancelled;
        // Never record a permanent grant on behalf of the user.
        const once = req.policy === "full-access" && options.find(o => o.kind === "allow_once");
        const detail = approvalDetail(tool);
        if (!once && (!detail.trim() || detail.length > 12000 || options.length > 20 ||
            new Set(options.map(o => o.optionId)).size !== options.length)) return cancelled;
        const choice = once ? once.optionId : await this.approvals.request({
          sessionId: req.sessionId, title: stringValue(tool.title).slice(0, 200) || "允许使用此工具？",
          detail, options,
        }, lifetime);
        return choice ? { outcome: { outcome: "selected", optionId: choice } } : cancelled;
      },
    }, signal);
    try {
      const init = await rpc.call("initialize", acpInitialize);
      const capabilities = record(init.agentCapabilities);
      if (this.providerId === "grok") {
        const methods = records(init.authMethods).map(m => m.id);
        const methodId = env.XAI_API_KEY?.trim() && methods.includes("xai.api_key") ? "xai.api_key"
          : methods.includes("cached_token") ? "cached_token" : undefined;
        if (methodId) await rpc.call("authenticate", { methodId });
      }
      const imagesAllowed = record(capabilities.promptCapabilities).image === true;
      this.settings.observeImageInput(this.providerId, revision, imagesAllowed);
      if (req.images?.length && !imagesAllowed)
        throw new Error("此 CLI 版本不支持图片，请移除附件");
      const common = { cwd: req.cwd, mcpServers: acpMcp(req.pluginMcp) };
      const resume = record(capabilities.sessionCapabilities).resume != null;
      const preferResume = ["antigravity", "dsh", "droid"].includes(req.providerId);
      if (sessionId && !resume && !capabilities.loadSession)
        throw new Error("此版本的智能体不支持恢复已有会话，请新建聊天或升级 CLI");
      const open = sessionId
        ? await rpc.call(resume && (preferResume || !capabilities.loadSession) ? "session/resume" : "session/load", { ...common, sessionId })
        : await rpc.call("session/new", common);
      if (sessionId && open.sessionId && open.sessionId !== sessionId) throw new Error("智能体返回的会话与请求不符");
      sessionId = stringValue(open.sessionId) || sessionId;
      if (!sessionId) throw new Error("智能体未返回会话 ID，请检查登录状态");
      if (provisional?.id === sessionId) {
        commands = provisional.entries;
        req.onCatalog?.(sessionId, commands);
      }
      const prior = this.settings.getAgent(this.providerId);
      const initial = readCatalog(open, this.providerId, prior.models);
      if (req.providerSessionId && !req.model && initial.defaultModel)
        throw new Error("无法确认智能体的默认模型，请重试或手动选择模型");
      if (req.providerSessionId || (req.model && (this.providerId === "gemini" || this.providerId === "omp"))) {
        // A resumed or command-line-selected model is not the CLI's default.
        initial.defaultModel = prior.defaultModel;
        initial.defaultEffort = prior.defaultEffort;
        for (const m of initial.models) m.defaultEffort = prior.models?.find(p => p.id === m.id)?.defaultEffort;
      }
      this.settings.observeModels(this.providerId, revision, initial);
      const configured = await configureSession(rpc, open, sessionId, req, configUpdates);
      activeModel = req.model ?? configured.defaultModel;
      if (configured.learnedEfforts) {
        // Never present a per-chat model selection as the CLI default.
        this.settings.observeModels(this.providerId, revision, {
          ...initial, models: initial.models.map(m => {
            const learned = configured.models.find(o => o.id === m.id);
            if (!learned || learned.id !== configured.defaultModel || !learned.efforts.length) return m;
            const { switchedEffort } = configured;
            const defaultEffort = switchedEffort && learned.efforts.includes(switchedEffort) ? switchedEffort : undefined;
            return { ...m, efforts: learned.efforts, defaultEffort: m.defaultEffort ?? defaultEffort };
          }),
        });
      }
      if (legacyGemini && req.providerSessionId) {
        // Older Gemini acknowledges load before streaming the stored history.
        // Drain those notifications before accepting output for this turn.
        const deadline = Date.now() + 4000;
        do {
          await pause(120, undefined, { signal });
          if (Date.now() >= deadline) throw new Error("Gemini 恢复历史超时，本轮消息未发送");
        } while (Date.now() - replayedAt < 120);
      }
      // Do not pin the chat to a new, empty session when configuring the
      // requested mode or model failed and the CLI wrote no transcript.
      if (sessionId !== req.providerSessionId) emit({ type: "session_init", providerSessionId: sessionId });
      const text = await cliPrompt(req, commands);
      if (req.providerSessionId) emit({ type: "turn_progress", progress: "waiting" });
      accepting = true;
      const result = await rpc.call("session/prompt", { sessionId, prompt: [
        { type: "text", text }, ...(req.images ?? []).map(img => ({ type: "image", mimeType: img.mime, data: img.base64 })),
      ] }, 0);
      if (result.stopReason === "cancelled") throw new Error("智能体取消了请求");
      if (result.stopReason === "refusal" && !outputText) throw new Error("智能体拒绝了请求");
      if (!outputText && !tools.size && !thinkingText && !output.items.length) throw new Error("智能体没有返回内容，请检查模型和登录状态");
      const durationMs = Date.now() - started;
      emit({ type: "turn_done", outputText, exitCode: 0, durationMs });
      return { outputText, outputImages: output.items, thinkingText, providerSessionId: sessionId, durationMs, exitCode: 0 };
    } finally {
      accepting = false;
      await rpc.close();
    }
  }
}
