import type { AgentStreamEvent, ReplyPart, SessionToolEvent } from "@flow/shared";
import type { AgentApprovals } from "./agentApprovals.js";
import { askQuestions } from "./agentQuestions.js";
import type { AgentSettingsService } from "./agentSettings.js";
import type { AgentTurnRequest, AgentTurnResult, Steer } from "./types.js";
import { resolveProgram } from "./agentLaunch.js";
import { AgentRpcRejection, record, records, startAgentRpc, stringValue, type ObjectValue } from "./agentRpc.js";
import { CodexContext } from "./contextUsage.js";
import { CodexReplyImages } from "../sessions/chatImages.js";
import { appendToolOutput, planActivity } from "./turnActivity.js";
import { codexMcp } from "../plugins/agentBridge.js";

const decisions = [
  { optionId: "decline", kind: "reject_once", name: "拒绝" },
  { optionId: "cancel", kind: "reject_once", name: "取消本轮" },
  { optionId: "acceptForSession", kind: "allow_always", name: "本次会话允许" },
  { optionId: "accept", kind: "allow_once", name: "允许一次" },
];

function toolEvent(item: ObjectValue, completed: boolean): SessionToolEvent | undefined {
  const id = stringValue(item.id);
  const type = stringValue(item.type);
  if (!id || !["commandExecution", "fileChange", "mcpToolCall", "webSearch", "dynamicToolCall", "collabAgentToolCall", "imageView"].includes(type)) return;
  const files = records(item.changes).flatMap(change => {
    const path = stringValue(change.path);
    const action = record(change.kind).type ?? change.kind;
    return path ? [{ path, action: action === "add" ? "add" as const : action === "delete" ? "delete" as const : "update" as const }] : [];
  });
  const command = stringValue(item.command ?? item.query ?? item.path);
  return {
    id, name: type === "commandExecution" ? "shell" : type === "fileChange" ? "file_change" : type,
    summary: (command || files.map(f => f.path).join("、") ||
      [item.server, item.tool].filter(Boolean).join(" · ") || type).slice(0, 2000),
    files: files.length ? files : undefined,
    outputPreview: stringValue(item.aggregatedOutput).slice(-4000) || undefined,
    status: !completed ? "running" : item.status === "failed" || item.status === "declined" || item.error ||
      (typeof item.exitCode === "number" && item.exitCode !== 0) ? "error" : "done",
  };
}

// Use app-server for interactive approvals. 'exec --json' only has one-way
// output and cannot deliver a decision back to a running Codex turn.
export async function runCodexChat(
  req: AgentTurnRequest, emit: (event: AgentStreamEvent) => void, signal: AbortSignal, images: string[],
  settings: AgentSettingsService, approvals: AgentApprovals,
): Promise<AgentTurnResult | undefined> {
  const started = Date.now();
  const { file, base, env, custom } = resolveProgram("codex", req.policy, "chat", settings, req.sessionId);
  const auto = req.policy === "auto";
  const plan = req.policy === "plan_readonly";
  const writable = req.policy === "worktree_write";
  // Match the previously selected exec sandbox. A prediction must never
  // select a different permission profile or grant extra permissions.
  const full = req.policy === "full-access";
  const noGrants = plan || writable || full;
  const permission = {
    approvalPolicy: noGrants ? "never" : "on-request",
    sandbox: full ? "danger-full-access" : auto || writable ? "workspace-write" : "read-only",
    approvalsReviewer: auto ? "auto_review" : "user",
  };
  let finishTurn!: (turn: ObjectValue) => void;
  const completion = new Promise<ObjectValue>(resolve => { finishTurn = resolve; });
  let threadId = "", turnId = "", outputText = "", thinkingText = "", failure = "";
  let finished = false, sampling = false;
  let steering: ReturnType<Steer> | undefined;
  const context = new CodexContext(usage => emit({ type: "context_usage", providerSessionId: threadId, usage }));
  const tools = new Map<string, SessionToolEvent>();
  const pendingInputs = new Map<string, string>();
  const messages = new Map<string, string>();
  const output = new CodexReplyImages();
  const thoughts = new Map<string, string>();
  const phases = new Map<string, ReplyPart["phase"]>();
  function append(text: string, thinking: boolean, itemId: string, snapshot = false) {
    if (!text) return;
    const seen = thinking ? thoughts : messages;
    const prior = seen.get(itemId) ?? "";
    if (snapshot && prior) {
      if (!text.startsWith(prior)) return;
      text = text.slice(prior.length);
      if (!text) return;
    }
    const next = prior + text;
    if (seen.size && !seen.has(itemId)) text = "\n" + text;
    seen.set(itemId, next);
    if (thinking) thinkingText += text;
    else outputText += text;
    if (thinking) emit({ type: "thinking_delta", text });
    else emit({ type: "text_delta", text, item: { id: itemId, phase: phases.get(itemId) } });
  }
  function activity(tool: SessionToolEvent) {
    tools.set(tool.id, tool);
    emit({ type: "tool_activity", tool });
  }
  const rpc = startAgentRpc({
    file, cwd: req.cwd, env, args: [...base, ...custom, ...codexMcp(req.pluginMcp, env), "app-server", "--listen", "stdio://"],
  }, {
    notify(method, params) {
      if (finished) return;
      if (!threadId || params.threadId !== threadId || (turnId && params.turnId && params.turnId !== turnId)) return;
      context.observe(method, params);
      const itemId = stringValue(params.itemId);
      if (method === "turn/completed") {
        const turn = record(params.turn);
        if (!turnId || turn.id === turnId) {
          finished = true;
          req.onInput?.();
          finishTurn(turn);
        }
      } else if (method === "error") {
        if (params.willRetry) emit({ type: "turn_progress", progress: "retrying" });
        else failure = stringValue(record(params.error).message);
      } else if (method === "turn/plan/updated") {
        const plan = planActivity(params.plan);
        if (plan) activity(plan);
      } else if (method === "item/commandExecution/outputDelta" || method === "item/mcpToolCall/progress") {
        const prior = tools.get(itemId);
        const delta = stringValue(params.delta ?? params.message);
        if (prior?.status === "running" && delta) activity(appendToolOutput(prior, delta));
      } else if (method === "thread/compacted") {
        emit({ type: "turn_progress", progress: "waiting" });
      } else if (method === "item/agentMessage/delta" || method === "item/plan/delta") {
        append(stringValue(params.delta), false, itemId);
      } else if (method === "item/reasoning/summaryTextDelta") {
        append(stringValue(params.delta), true, itemId);
      } else if (method === "item/reasoning/summaryPartAdded" && thoughts.has(itemId)) {
        append("\n", true, itemId);
      } else if (method === "item/started" || method === "item/completed") {
        const item = record(params.item);
        const id = stringValue(item.id);
        const done = method === "item/completed";
        if (item.type === "contextCompaction" || item.type === "imageGeneration") {
          emit({ type: "turn_progress", progress: done ? "waiting" :
            item.type === "contextCompaction" ? "compacting" : "generating_image" });
          if (done && item.type === "imageGeneration") output.generated(item);
        }
        if (!done && item.type === "reasoning") emit({ type: "turn_progress", progress: "thinking" });
        if (item.type === "agentMessage" || item.type === "plan") {
          const phase = item.type === "plan" ? "plan" :
            item.phase === "commentary" || item.phase === "final_answer" ? item.phase : undefined;
          if (phase && phases.get(id) !== phase) {
            phases.set(id, phase);
            // Some versions only report the phase on the completion snapshot.
            if (messages.has(id)) emit({ type: "text_delta", text: "", item: { id, phase } });
          }
          if (done) append(stringValue(item.text), false, id, true);
        }
        if (done && item.type === "reasoning" && Array.isArray(item.summary))
          append(item.summary.map(stringValue).join("\n"), true, id, true);
        const tool = toolEvent(item, done);
        if (tool) {
          if (done) pendingInputs.delete(id);
          else if (item.type === "commandExecution") pendingInputs.set(id, stringValue(item.command));
          else if (item.type === "fileChange" && Array.isArray(item.changes)) pendingInputs.set(id, JSON.stringify(item.changes, null, 2));
          activity(tool);
        }
      }
    },
    async request(method, params, lifetime) {
      if (finished) throw new Error("Codex 回合已结束");
      const matches = threadId && params.threadId === threadId && (!turnId || !params.turnId || params.turnId === turnId);
      if (method === "item/permissions/requestApproval") {
        const denied = { permissions: {}, scope: "turn", strictAutoReview: true };
        const requested = record(params.permissions);
        if (noGrants || !matches || !Object.keys(requested).length) return denied;
        const detail = JSON.stringify({
          permissions: requested, cwd: params.cwd, reason: params.reason, environmentId: params.environmentId,
        }, null, 2);
        if (detail.length > 12000) return denied;
        const choice = await approvals.request({
          sessionId: req.sessionId, title: "允许 Codex 在本轮使用这些额外权限？", detail,
          options: [
            { optionId: "deny", kind: "reject_once", name: "拒绝" },
            { optionId: "grant", kind: "allow_once", name: "仅本轮允许" },
          ],
        }, lifetime);
        return choice === "grant" ? { permissions: requested, scope: "turn" } : denied;
      }
      if (method === "item/tool/requestUserInput") {
        const answers = matches && await askQuestions("codex", req.sessionId, params.questions, approvals, lifetime);
        return { answers: answers || {} };
      }
      if (method === "mcpServer/elicitation/request") return { action: "decline", content: null, _meta: null };
      if (method === "execCommandApproval" || method === "applyPatchApproval") return { decision: "abort" };
      const command = method === "item/commandExecution/requestApproval";
      if (!command && method !== "item/fileChange/requestApproval") throw new Error("Unsupported Codex method");
      if (noGrants || !matches) return { decision: "cancel" };
      const offered = Array.isArray(params.availableDecisions) ? params.availableDecisions : ["decline", "accept"];
      const options = decisions.filter(o => offered.includes(o.optionId));
      const action = stringValue(params.command) || pendingInputs.get(stringValue(params.itemId));
      if (!action && (command || !stringValue(params.grantRoot))) return { decision: "cancel" };
      const detail = [action, params.cwd, params.grantRoot, params.reason]
        .filter(v => typeof v === "string" && v).join("\n");
      // Don't show an incomplete shell command for approval.
      if (!detail || detail.length > 8192 || !options.some(o => o.kind === "reject_once")) return { decision: "cancel" };
      const decision = await approvals.request({
        sessionId: req.sessionId, title: command ? "允许执行这条命令？" : "允许修改文件？", detail, options,
      }, lifetime);
      return { decision: decision ?? "cancel" };
    },
  }, signal, "codex");
  try {
    await rpc.call("initialize", {
      clientInfo: { name: "flow", title: "Flow", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });
    rpc.notify("initialized", {});
    const serviceTier = req.fast === undefined ? undefined : req.fast ? "fast" : "default";
    let model = req.model, effort = req.effort;
    if (req.providerSessionId && !model) {
      // With no model in config.toml, use the catalog default, never the resumed thread's model.
      const catalog = await rpc.call("model/list", {});
      const entry = records(catalog.data).find(m => m.isDefault === true);
      model = stringValue(entry?.model) || stringValue(entry?.id);
      if (!model) throw new Error("Codex 未返回默认模型，请先选择模型");
      effort ??= stringValue(entry?.defaultReasoningEffort) || undefined;
    }
    const thread = await rpc.call(req.providerSessionId ? "thread/resume" : "thread/start", {
      ...permission, cwd: req.cwd, model, threadId: req.providerSessionId,
      ...(req.nativeQuestions && !plan && { config: { "features.default_mode_request_user_input": true } }),
      ...(serviceTier ? { serviceTier } : {}),
      developerInstructions: req.systemPrompt,
    });
    threadId = stringValue(record(thread.thread).id);
    if (!threadId || (req.providerSessionId && threadId !== req.providerSessionId)) throw new Error("Codex 未返回对应的会话");
    const sandbox = record(thread.sandbox).type ?? thread.sandbox;
    // An unconfigured Windows sandbox can only offer a read-only app-server
    // thread. No turn has been sent. Keep the original workspace-write exec
    // transport for that case and let the CLI enforce its local policy.
    if (process.platform === "win32" && writable && (sandbox === "readOnly" || sandbox === "read-only") &&
        thread.approvalPolicy === "never" && thread.approvalsReviewer === "user") return;
    const nativeSandbox = full ? "dangerFullAccess" : auto || writable ? "workspaceWrite" : "readOnly";
    if ((noGrants && (!sandbox || !thread.approvalPolicy)) ||
        (sandbox && sandbox !== permission.sandbox && sandbox !== nativeSandbox) ||
        (thread.approvalPolicy && thread.approvalPolicy !== permission.approvalPolicy) ||
        (thread.approvalsReviewer && thread.approvalsReviewer !== permission.approvalsReviewer)) {
      const observed = [sandbox, thread.approvalPolicy, thread.approvalsReviewer].map(value =>
        typeof value === "string" && /^[a-z_-]{1,48}$/i.test(value) ? value : "未知");
      throw new Error("Codex 未应用所选权限，请检查本机设置和 CLI 版本。返回值为 " + observed.join(" / "));
    }
    // A read-only sandbox alone does not activate Codex's plan tools. Set the
    // mode on every interactive turn so a resumed plan can return to default.
    const collaborationModel = model || stringValue(thread.model);
    const reasoningEffort = effort ?? (req.providerSessionId ? null : thread.reasoningEffort ?? null);
    if (plan && !collaborationModel) throw new Error("Codex 未返回规划模型，请先选择模型");
    if (!req.providerSessionId) emit({ type: "session_init", providerSessionId: threadId });
    else emit({ type: "turn_progress", progress: "waiting" });
    const result = await rpc.call("turn/start", {
      threadId, cwd: req.cwd, model, effort,
      ...(serviceTier ? { serviceTier } : {}),
      collaborationMode: collaborationModel ? {
        mode: plan ? "plan" : "default",
        settings: { model: collaborationModel, reasoning_effort: reasoningEffort, developer_instructions: null },
      } : undefined,
      approvalPolicy: permission.approvalPolicy, approvalsReviewer: permission.approvalsReviewer,
      input: [{ type: "text", text: req.prompt, text_elements: [] }, ...images.map(path => ({ type: "localImage", path }))],
    });
    turnId = stringValue(record(result.turn).id);
    if (!turnId) throw new Error("Codex 未启动本轮对话");
    context.start(turnId);
    if (req.interactiveChat && record(result.turn).status === "inProgress" && !finished && !signal.aborted) {
      // Preserve the existing interruption semantics of exec sessions.
      if (writable || full) req.onInput?.("interrupt");
      else req.onInput?.(({ id, prompt, images }) => {
        if (finished || signal.aborted) return Promise.resolve("rejected");
        // Keep sandbox, reviewer and approvals on the original thread. Unlike
        // turn/start, steer fails closed if the expected turn is no longer live.
        steering = rpc.call("turn/steer", {
          threadId, expectedTurnId: turnId, clientUserMessageId: id,
          input: [
            { type: "text", text: prompt, text_elements: [] },
            ...images.map(image => ({ type: "image", url: `data:${image.mime};base64,${image.base64}` })),
          ],
        }, 10_000, true).then(reply => {
          if ((reply.turnId ?? record(reply.turn).id) !== turnId) throw new Error("Codex 未确认本轮补充指令");
          return "accepted" as const;
        }, error => {
          if (error instanceof AgentRpcRejection) return "rejected" as const;
          throw error;
        });
        return steering;
      });
    }
    const turn = await Promise.race([completion, rpc.exited]);
    // Completion and the acknowledgement may arrive in either order.
    await steering?.catch(() => {});
    if (turn instanceof Error) throw turn;
    if (turn.id !== turnId || turn.status !== "completed")
      throw new Error(stringValue(record(turn.error).message) || failure || "Codex 未完成本轮请求");
    await output.collect(req.cwd, threadId, env.CODEX_HOME);
    if (!outputText && !thinkingText && !tools.size && !output.items.length) throw new Error(failure || "Codex 没有返回内容");
    const durationMs = Date.now() - started;
    emit({ type: "turn_done", outputText, exitCode: 0, durationMs });
    // Sampling is read-only, bound to the exact completed turn and never
    // appended to its history. Older CLIs may reject it. Don't hold up the UI.
    sampling = !!req.interactiveChat && !steering && !signal.aborted && req.shouldSampleSuggestion?.() === true;
    const suggestion = sampling ? rpc.call("thread/sample", {
      threadId, expectedTurnId: turnId, effort: "low",
      threadSource: "composer_predictions", turnTrigger: "composer_predictions",
      responsesapiClientMetadata: { generation_trigger: "composer_prediction" },
      prompt: [
        "Predict the user's next message in their language and style. Only predict a highly likely, concrete next action.",
        "Base it on the latest request and final outcome. Ignore resolved errors, retries and examples.",
        "Never repeat a recent request, invent a new task, or assume consent to a risky action.",
        "Return NO_PREDICTION when the task is complete, the next step is uncertain or it needs a user decision.",
        "Otherwise output one short plain-text line under 20 words. No labels, quotes, explanation, tool calls or work.",
      ].join(" "),
    }, 15_000).then(res => stringValue(res.text)).finally(() => rpc.close()).catch(() => undefined) : undefined;
    return { outputText, outputImages: output.items, suggestion, thinkingText, providerSessionId: threadId,
      providerTurnId: turnId, durationMs, exitCode: 0 };
  } finally {
    req.onInput?.();
    if (!sampling) await rpc.close();
  }
}
