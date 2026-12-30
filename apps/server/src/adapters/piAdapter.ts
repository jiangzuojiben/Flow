import { isAbsolute, relative } from "node:path";
import type { AgentStreamEvent, SessionToolEvent } from "@flow/shared";
import { buildInteractive, resolveProgram } from "./agentLaunch.js";
import { record, records, startAgentRpc, stringValue, type ObjectValue } from "./agentRpc.js";
import type { AgentSettingsService } from "./agentSettings.js";
import { requirePiLimitedTools } from "./cliProbe.js";
import { piContext } from "./contextUsage.js";
import { cliPrompt } from "./composerCatalog.js";
import type { AgentAdapter, AgentTurnRequest, InteractiveParams } from "./types.js";

function modelKey(m: ObjectValue) {
  const provider = stringValue(m.provider);
  const id = stringValue(m.id);
  return provider && id && !provider.includes("/") ? provider + "/" + id : "";
}

function piModels(result: ObjectValue) {
  return records(result.models).slice(0, 256).flatMap(m => {
    const id = modelKey(m);
    if (!id || id.length > 256 || /^-|[\x00-\x1f]/.test(id)) return [];
    const levels = record(m.thinkingLevelMap);
    const efforts = m.reasoning === true
      ? ["off", "minimal", "low", "medium", "high", "xhigh", "max"].filter(level =>
          levels[level] !== null && (!["xhigh", "max"].includes(level) || levels[level] !== undefined))
      : [];
    return [{ id, label: stringValue(m.name).trim().slice(0, 120) || id, efforts }];
  });
}

function plainText(content: unknown) {
  return stringValue(content) || records(content).filter(c => c.type === "text").map(c => stringValue(c.text)).join("\n");
}

export class PiAdapter implements AgentAdapter {
  readonly providerId = "pi";
  constructor(private settings: AgentSettingsService) {}

  buildInteractiveCliCommand(params: InteractiveParams) {
    return buildInteractive(this.providerId, params, this.settings);
  }

  async runTurn(req: AgentTurnRequest, emit: (event: AgentStreamEvent) => void, signal: AbortSignal) {
    const started = Date.now();
    const revision = this.settings.settings.revision;
    const { file, base, env, custom, permissions } = resolveProgram("pi", req.policy, "chat", this.settings, req.ephemeral ? undefined : req.sessionId);
    if (req.policy === "plan_readonly") await requirePiLimitedTools({ file, env, cwd: req.cwd }, signal);
    const args = [...base, "--mode", "rpc", ...custom, ...permissions];
    if (req.ephemeral) args.push("--no-session");
    if (req.providerSessionId) {
      if (!isAbsolute(req.providerSessionId)) throw new Error("无法确认 Pi 会话文件");
      args.push("--session", req.providerSessionId);
    }
    let outputText = "", thinkingText = "", failure = "", messageText = "";
    let accepting = false;
    let sessionFile = "", compacting = false;
    let activeModel: ObjectValue = {};
    const tools = new Map<string, SessionToolEvent>();
    let finish!: () => void;
    const complete = new Promise<void>(resolve => { finish = resolve; });
    const append = (text: string) => {
      if (!text) return;
      if (!messageText && outputText) outputText += "\n";
      const delta = !messageText && outputText ? "\n" + text : text;
      outputText += text;
      messageText += text;
      emit({ type: "text_delta", text: delta });
    };
    const rpc = startAgentRpc({ file, args, cwd: req.cwd, env }, {
      notify(type, frame) {
        if (type === "extension_ui_request" && frame.id != null) {
          rpc.notify("extension_ui_response", { id: frame.id, cancelled: true });
          return;
        }
        if (!accepting) return;
        if (["auto_compaction_start", "auto_compaction_end", "compaction_start", "compaction_end"].includes(type)) {
          compacting = type.endsWith("_start");
          emit({ type: "context_usage", providerSessionId: sessionFile });
        } else if (type === "message_update") {
          const event = record(frame.assistantMessageEvent);
          const text = stringValue(event.delta);
          if (event.type === "text_delta") append(text);
          if (event.type === "thinking_delta" && text) {
            thinkingText += text;
            emit({ type: "thinking_delta", text });
          }
        } else if (type === "message_end") {
          const msg = record(frame.message);
          if (msg.role !== "assistant") return;
          if (!compacting) emit({ type: "context_usage", providerSessionId: sessionFile, usage: piContext(msg, activeModel) });
          if (msg.stopReason === "error" || msg.stopReason === "aborted") failure = stringValue(msg.errorMessage) || "Pi 回合已中断";
          const full = plainText(msg.content);
          if (full.startsWith(messageText)) append(full.slice(messageText.length));
          messageText = "";
        } else if (type === "tool_execution_start" || type === "tool_execution_end") {
          const id = stringValue(frame.toolCallId);
          if (!id) return;
          const prior = tools.get(id);
          const name = stringValue(frame.toolName) || prior?.name || "工具";
          const input = record(frame.args);
          const tool: SessionToolEvent = {
            id, name, summary: stringValue(input.path || input.command).slice(0, 2000) || prior?.summary || name,
            status: type === "tool_execution_start" ? "running" : frame.isError ? "error" : "done",
            outputPreview: plainText(record(frame.result).content).slice(0, 4000) || undefined,
          };
          tools.set(id, tool);
          emit({ type: "tool_activity", tool });
        } else if (type === "agent_end" || type === "agent_settled") finish();
      },
      async request() { throw new Error("Unsupported Pi method"); },
    }, signal, "pi");
    try {
      const state = await rpc.call("get_state", {});
      sessionFile = stringValue(state.sessionFile);
      if (req.ephemeral ? !!sessionFile : !isAbsolute(sessionFile) || req.providerSessionId && relative(req.providerSessionId, sessionFile))
        throw new Error("Pi 未返回匹配的会话文件，未发送消息");
      if (!req.providerSessionId && !req.ephemeral) emit({ type: "session_init", providerSessionId: sessionFile });
      const models = piModels(await rpc.call("get_available_models", {}));
      activeModel = record(state.model);
      const current = modelKey(activeModel);
      this.settings.observeModels("pi", revision, {
        models, defaultModel: models.find(m => m.id === current)?.id, defaultEffort: stringValue(state.thinkingLevel) || undefined,
      });
      if (req.model && req.model !== current) {
        const slash = req.model.indexOf("/");
        if (slash <= 0 || slash === req.model.length - 1) throw new Error("Pi 的模型格式为 provider/model");
        const model = await rpc.call("set_model", { provider: req.model.slice(0, slash), modelId: req.model.slice(slash + 1) });
        if (modelKey(model) !== req.model) throw new Error("Pi 未切换到指定的模型");
        activeModel = model;
      }
      if (req.effort) await rpc.call("set_thinking_level", { level: req.effort });
      accepting = true;
      await rpc.call("prompt", {
        message: await cliPrompt(req),
        images: req.images?.map(image => ({ type: "image", mimeType: image.mime, data: image.base64 })),
      }, 0);
      await Promise.race([complete, rpc.exited.then(err => { throw err; })]);
      if (failure) throw new Error(failure);
      if (!outputText && !tools.size && !thinkingText) throw new Error("Pi 没有返回内容，请检查模型和登录状态");
      const durationMs = Date.now() - started;
      emit({ type: "turn_done", outputText, exitCode: 0, durationMs });
      return { outputText, thinkingText, providerSessionId: sessionFile, durationMs, exitCode: 0 };
    } finally {
      accepting = false;
      await rpc.close();
    }
  }
}
