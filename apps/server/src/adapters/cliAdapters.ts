import { killProcessTree } from "./processTree.js";
import { spawn } from "cross-spawn";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentProviderId, AgentStreamEvent, SessionToolEvent } from "@flow/shared";
import type { AgentAdapter, AgentTurnRequest, AgentTurnResult, ForkRequest, InteractiveCliLaunchSpec, InteractiveParams } from "./types.js";
import { buildInteractive, quoteArg, resolveProgram } from "./agentLaunch.js";
import type { AgentSettingsService } from "./agentSettings.js";
import type { AgentApprovals } from "./agentApprovals.js";
import { askQuestions } from "./agentQuestions.js";
import { CatalogAdapter } from "./acpAdapter.js";
import { cliPrompt, reportedCatalog } from "./composerCatalog.js";
import { PiAdapter } from "./piAdapter.js";
import { runCodexChat } from "./codexChat.js";
import { claudeMcp, codexMcp } from "../plugins/agentBridge.js";
import { forkCodex } from "./codexFork.js";
import { forkClaude } from "./claudeFork.js";
import { ClaudeContext } from "./contextUsage.js";
import { withClaudePrompt } from "./claudePrompt.js";
import { record, stringValue, type ObjectValue } from "./agentRpc.js";
import { AGENT_IDS } from "@flow/shared";
import { CodexReplyImages, ReplyImages, withImagePaths } from "../sessions/chatImages.js";
import { nativePrompt } from "../sessions/nativePrompt.js";
import { createFile, readOrSaveFile } from "../git/workspaceFiles.js";
import { exampleProposal } from "../tickets/ticketData.js";

function toolFiles(name: string, parameters: unknown): SessionToolEvent["files"] {
  if (!parameters || typeof parameters !== "object") return;
  const input = parameters as Record<string, unknown>;
  const path = input.file_path ?? input.path ?? input.filePath;
  if (typeof path !== "string" || !path) return;
  if (/^(read|read_file|notebookread)$/i.test(name)) return [{ path, action: "read" }];
  if (/^(edit|write|multiedit|replace|write_file|notebookedit)$/i.test(name)) return [{ path, action: "update" }];
}

function fileChanges(item: Record<string, unknown>): NonNullable<SessionToolEvent["files"]> {
  const files: NonNullable<SessionToolEvent["files"]> = [];
  for (const change of Array.isArray(item.changes) ? item.changes : [item]) {
    if (typeof change?.path !== "string" || !change.path || files.length >= 200) continue;
    const kind = change.kind?.type ?? change.kind;
    files.push({ path: change.path, action: kind === "add" || kind === "delete" ? kind : "update" });
  }
  return files;
}

interface SpawnJsonlOptions {
  command: string;
  args: string[];
  cwd: string;
  stdinText: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  onInput?: AgentTurnRequest["onInput"];
  onJsonLine: (obj: Record<string, unknown>) => void;
  onRawLine?: (line: string) => void;
  onControl?: (request: ObjectValue, signal: AbortSignal) => Promise<ObjectValue>;
}

function runJsonlProcess(opts: SpawnJsonlOptions): Promise<{ exitCode: number; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (opts.signal.aborted) {
      rejectPromise(new Error("Turn aborted before start"));
      return;
    }

    const child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let stderrAcc = "";
    let settled = false;
    const controls = new Map<string, AbortController>();
    const release = () => {
      for (const controller of controls.values()) controller.abort();
      controls.clear();
    };
    const receive = (line: string) => {
      let frame: ObjectValue;
      try { frame = record(JSON.parse(line)); } catch { opts.onRawLine?.(line); return; }
      if (frame.type === "result" || frame.type === "turn.completed" || frame.type === "turn.failed") opts.onInput?.();
      if (opts.onControl) {
        const id = stringValue(frame.request_id);
        if (frame.type === "control_cancel_request") {
          controls.get(id)?.abort();
          controls.delete(id);
          return;
        }
        if (frame.type === "control_request") {
          if (!id || controls.has(id)) return;
          const controller = new AbortController();
          controls.set(id, controller);
          const reply = (response: ObjectValue) => {
            if (controller.signal.aborted || settled || !child.stdin.writable) return;
            controls.delete(id);
            child.stdin.write(JSON.stringify({ type: "control_response", response: { request_id: id, ...response } }) + "\n");
          };
          void opts.onControl(record(frame.request), controller.signal).then(
            response => reply({ subtype: "success", response }),
            () => reply({ subtype: "error", error: "Unsupported request" }),
          );
          return;
        }
        if (frame.type === "result") {
          release();
          child.stdin.end();
        }
      }
      opts.onJsonLine(frame);
    };

    let forceStop: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      release();
      // The replacement must not start until this writer has actually exited.
      if (child.exitCode !== null || child.signalCode !== null) return;
      killProcessTree(child.pid);
      if (process.platform !== "win32") forceStop = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) killProcessTree(child.pid, "SIGKILL");
      }, 1500);
    };
    opts.signal.addEventListener("abort", onAbort, { once: true });
    child.once("spawn", () => { if (!opts.signal.aborted) opts.onInput?.("interrupt"); });
    child.once("exit", () => opts.onInput?.());

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled || opts.signal.aborted) return;
      stdoutBuf += chunk;
      let idx = stdoutBuf.indexOf("\n");
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (line) receive(line);
        idx = stdoutBuf.indexOf("\n");
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrAcc += chunk;
      if (stderrAcc.length > 16_000) {
        stderrAcc = stderrAcc.slice(-16_000);
      }
    });

    child.on("error", (err) => {
      release();
      opts.signal.removeEventListener("abort", onAbort);
      if (!settled) {
        settled = true;
        rejectPromise(err);
      }
    });

    child.on("close", (code) => {
      clearTimeout(forceStop);
      opts.signal.removeEventListener("abort", onAbort);
      if (settled) return;
      if (opts.signal.aborted) {
        settled = true;
        rejectPromise(new Error("Turn aborted by user"));
        return;
      }
      if (stdoutBuf.trim()) receive(stdoutBuf.trim());
      release();
      if (!settled) {
        settled = true;
        resolvePromise({ exitCode: code ?? 1, stderr: stderrAcc.trim() });
      }
    });

    if (child.stdin) {
      // A CLI may reject its flags and exit before consuming the prompt.
      child.stdin.on("error", () => {});
      child.stdin.write(opts.stdinText);
      if (!opts.onControl) child.stdin.end();
    }
  });
}

/**
 * Claude Code CLI Adapter (T3 Code ProviderAdapter + Orca native-chat resume parity)
 */
export class ClaudeCliAdapter implements AgentAdapter {
  readonly providerId: AgentProviderId = "claude";
  constructor(private settings?: AgentSettingsService, private approvals?: AgentApprovals) {}

  async forkSession(req: ForkRequest) {
    return forkClaude(req, this.settings?.getEnv("claude"));
  }

  async runTurn(
    req: AgentTurnRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal: AbortSignal
  ): Promise<AgentTurnResult> {
    const start = Date.now();
    const program = resolveProgram(this.providerId, req.policy, "chat", this.settings, req.ephemeral ? undefined : req.sessionId);
    // Claude's AskUserQuestion requires a bidirectional input stream even
    // when a read-only plan or a preset eliminates ordinary tool prompts.
    const interactive = this.approvals && (req.interactiveChat || req.images?.length || ["ask", "accept-edits", "auto"].includes(req.policy));
    const args = [
      ...program.base, ...program.custom,
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      ...(req.ephemeral ? ["--no-session-persistence"] : []),
      ...(interactive ? ["--input-format", "stream-json", "--permission-prompt-tool", "stdio"] : []),
      ...program.permissions,
    ];
    if (req.providerSessionId) {
      args.push("--resume", req.providerSessionId);
    }
    if (req.model) {
      args.push("--model", req.model);
    }
    if (req.effort) args.push("--effort", req.effort);
    let capturedSessionId = req.providerSessionId;
    let outputText = "";
    let thinkingText = "";
    let sawPartialText = false;
    const context = new ClaudeContext();
    const output = new ReplyImages();
    let suggestion: string | undefined;
    let failure = "";

    const { exitCode, stderr } = await withClaudePrompt(req.systemPrompt, promptArgs => runJsonlProcess({
      command: program.file, env: program.env,
      args: [...args, ...promptArgs],
      cwd: req.cwd,
      stdinText: interactive ? JSON.stringify({
        type: "user", session_id: req.providerSessionId ?? "", parent_tool_use_id: null,
        message: { role: "user", content: [
          { type: "text", text: req.prompt },
          ...(req.images ?? []).map(i => ({ type: "image", source: { type: "base64", media_type: i.mime, data: i.base64 } })),
        ] },
      }) + "\n" : req.prompt,
      onControl: interactive ? async (request, lifetime) => {
        if (request.subtype !== "can_use_tool") throw new Error("Unsupported control request");
        const input = record(request.input);
        if (request.tool_name === "AskUserQuestion") {
          const answers = await askQuestions("claude", req.sessionId, input.questions, this.approvals!, lifetime);
          return answers ? { behavior: "allow", updatedInput: { ...input, answers } }
            : { behavior: "deny", message: "本轮未提供回答" };
        }
        const detail = JSON.stringify(input, null, 2);
        if (req.policy === "plan_readonly" || detail.length > 12000) {
          return { behavior: "deny", message: "请在当前权限范围内操作，或缩短工具参数后重试。" };
        }
        const choice = await this.approvals!.request({
          sessionId: req.sessionId, title: "允许使用 " + (stringValue(request.tool_name) || "工具") + "？",
          detail, options: [
            { optionId: "deny", kind: "reject_once", name: "拒绝" },
            { optionId: "allow", kind: "allow_once", name: "允许一次" },
          ],
        }, lifetime);
        return choice === "allow" ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "用户拒绝了此次操作" };
      } : undefined,
      signal, onInput: req.onInput,
      onJsonLine: (obj) => {
        const sid = typeof obj.session_id === "string" ? obj.session_id : undefined;
        if (obj.type === "prompt_suggestion") {
          if (sid && sid === capturedSessionId && obj.parent_tool_use_id == null && !obj.isSidechain && !obj.isReplay)
            suggestion = stringValue(obj.suggestion);
          return;
        }
        if (sid && capturedSessionId && sid !== capturedSessionId) return;
        if (sid && !capturedSessionId && obj.parent_tool_use_id == null && !obj.isSidechain && !obj.isReplay) {
          capturedSessionId = sid;
          onEvent({ type: "session_init", providerSessionId: sid });
        }
        if (sid && sid === capturedSessionId) {
          const usage = context.observe(obj);
          if (usage) onEvent({ type: "context_usage", providerSessionId: sid, usage });
        }

        const type = String(obj.type || "");
        if (type === "system" && obj.subtype === "status" && obj.status === "compacting")
          onEvent({ type: "turn_progress", progress: "compacting" });
        if (type === "system" && (obj.subtype === "compact_boundary" || obj.subtype === "init" && req.providerSessionId))
          onEvent({ type: "turn_progress", progress: "waiting" });
        if (type === "system" && obj.subtype === "api_retry")
          onEvent({ type: "turn_progress", progress: "retrying" });
        if (type === "system" && (obj.subtype === "init" || obj.subtype === "commands_changed") &&
            sid && (!req.providerSessionId || req.providerSessionId === sid) && Array.isArray(obj.slash_commands)) {
          req.onCatalog?.(sid, reportedCatalog(this.providerId, obj.slash_commands, obj.skills));
        } else if (type === "stream_event") {
          const ev = (obj.event ?? {}) as Record<string, unknown>;
          const evType = String(ev.type || "");
          if (evType === "content_block_delta") {
            const delta = (ev.delta ?? {}) as Record<string, unknown>;
            if (delta.type === "text_delta" && typeof delta.text === "string") {
              sawPartialText = true;
              outputText += delta.text;
              onEvent({ type: "text_delta", text: delta.text });
            } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
              thinkingText += delta.thinking;
              onEvent({ type: "thinking_delta", text: delta.thinking });
            }
          }
        } else if (type === "assistant") {
          const msg = (obj.message ?? {}) as Record<string, unknown>;
          const blocks = Array.isArray(msg.content) ? msg.content : [];
          for (const rawBlock of blocks) {
            const block = rawBlock as Record<string, unknown>;
            if (block.type === "image" && obj.parent_tool_use_id == null && !obj.isReplay && !obj.isSidechain) {
              const source = record(block.source);
              if (source.type === "base64") output.add(source.data, source.media_type);
            } else if (block.type === "tool_use") {
              const files = toolFiles(String(block.name), block.input);
              const tool: SessionToolEvent = {
                id: String(block.id || randomUUID()),
                name: String(block.name || "tool"),
                summary: files?.[0]?.path ?? JSON.stringify(block.input ?? {}).slice(0, 140),
                files,
                status: "running",
              };
              onEvent({ type: "tool_activity", tool });
            } else if (block.type === "text" && typeof block.text === "string" && !sawPartialText) {
              outputText += block.text;
              onEvent({ type: "text_delta", text: block.text });
            }
          }
        } else if (type === "user") {
          const blocks = (obj.message as { content?: unknown } | undefined)?.content;
          if (!Array.isArray(blocks)) return;
          for (const block of blocks) {
            if (block?.type !== "tool_result" || !block.tool_use_id) continue;
            const preview = typeof block.content === "string" ? block.content.slice(0, 240) : undefined;
            onEvent({ type: "tool_activity", tool: {
              id: String(block.tool_use_id), name: "tool", summary: block.is_error ? "执行失败" : "已完成",
              status: block.is_error ? "error" : "done", outputPreview: preview,
            } });
          }
        } else if (type === "result") {
          if (obj.is_error) {
            failure = String(obj.result || "Claude 未能完成本轮请求");
            return;
          }
          if (typeof obj.result === "string" && !outputText) {
            outputText = obj.result;
            onEvent({ type: "text_delta", text: obj.result });
          }
        }
      },
      onRawLine: (line) => {
        outputText += (outputText ? "\n" : "") + line;
        onEvent({ type: "text_delta", text: line + "\n" });
      },
    }), process.platform, claudeMcp(req.pluginMcp, program.env));

    const durationMs = Date.now() - start;
    if (exitCode !== 0 || failure) {
      throw new Error(failure || stderr || `claude exited with code ${exitCode}`);
    }
    onEvent({ type: "turn_done", outputText, exitCode, durationMs });
    return {
      outputText,
      outputImages: output.items,
      suggestion,
      thinkingText: thinkingText || undefined,
      providerSessionId: capturedSessionId,
      exitCode,
      durationMs,
    };
  }

  buildInteractiveCliCommand(params: InteractiveParams) {
    return buildInteractive(this.providerId, params, this.settings);
  }
}

const codexConfigEffortBins = new Set<string>();

/**
 * OpenAI Codex CLI Adapter (`codex exec --json` + `codex resume <thread_id>`)
 */
export class CodexCliAdapter implements AgentAdapter {
  readonly providerId: AgentProviderId = "codex";
  constructor(private settings?: AgentSettingsService, private approvals?: AgentApprovals) {}

  async forkSession(req: ForkRequest) {
    if (!this.settings) throw new Error("无法读取 Codex 设置。");
    return forkCodex(req, this.settings);
  }

  async runTurn(
    req: AgentTurnRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal: AbortSignal
  ): Promise<AgentTurnResult> {
    if (req.providerSessionId && this.settings) {
      // Both exec resume and app-server may retain the previous turn's overrides.
      req = { ...req, ...this.settings.resumeModel("codex", req.model, req.effort) };
    }
    return withImagePaths(req.images, async paths => {
      const plan = req.policy === "plan_readonly" && req.interactiveChat;
      const interactiveWrite = req.interactiveChat && (
        (req.policy === "worktree_write" && req.nativeQuestions) ||
        ((req.policy === "worktree_write" || req.policy === "full-access") && req.shouldSampleSuggestion)
      );
      if (this.settings && this.approvals && (req.policy === "ask" || req.policy === "auto" || plan || interactiveWrite)) {
        const reply = await runCodexChat(req, onEvent, signal, paths, this.settings, this.approvals);
        if (reply) return reply;
        signal.throwIfAborted();
      }
      return this.exec(req, onEvent, signal, paths);
    });
  }

  private async exec(
    req: AgentTurnRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal: AbortSignal,
    paths: string[]
  ): Promise<AgentTurnResult> {
    const start = Date.now();
    const program = resolveProgram(this.providerId, req.policy, "chat", this.settings, req.ephemeral ? undefined : req.sessionId);
    // Sandbox and approval flags belong to exec, before the optional resume subcommand.
    const args = [...program.base, "exec", ...program.custom, ...codexMcp(req.pluginMcp, program.env), ...program.permissions];
    if (req.ephemeral) args.push("--ephemeral");
    if (req.providerSessionId) args.push("resume");
    for (const image of paths) args.push("--image", image);
    args.push("--json", "--skip-git-repo-check");
    if (req.model) args.push("-m", req.model);
    const useConfigEffort =
      codexConfigEffortBins.has(program.file) ||
      this.settings?.agents.find((a) => a.providerId === "codex")?.npmPackage === "@openai/codex";
    let effortFlagIdx = -1;
    if (req.effort) {
      if (useConfigEffort) {
        args.push("-c", "model_reasoning_effort=" + req.effort);
      } else {
        effortFlagIdx = args.length;
        args.push("--effort", req.effort);
      }
    }
    if (req.fast !== undefined) args.push("-c", req.fast ? "service_tier=fast" : "service_tier=default");
    if (req.providerSessionId) args.push(req.providerSessionId);
    args.push("-");

    const fullPrompt = nativePrompt(req);

    let capturedSessionId = req.providerSessionId;
    let outputText = "";
    let thinkingText = "";

    let wrongThread = false;
    const partialItems = new Map<string, { text: string; id: string; phase?: "commentary" | "final_answer" }>();
    const output = new CodexReplyImages();
    let failure = "";
    const runOnce = (currentArgs: string[]) => runJsonlProcess({
      command: program.file, env: program.env,
      args: currentArgs,
      cwd: req.cwd,
      stdinText: fullPrompt,
      signal, onInput: req.onInput,
      onJsonLine: (obj) => {
        if (wrongThread) return;
        const type = String(obj.type || "");
        if (type === "thread.started" && typeof obj.thread_id === "string") {
          if (!obj.thread_id) return;
          // A resumed fork must never rebind itself to the parent or a new thread.
          if (req.providerSessionId && obj.thread_id !== req.providerSessionId) {
            wrongThread = true;
            return;
          }
          if (capturedSessionId && obj.thread_id !== capturedSessionId) return;
          capturedSessionId = obj.thread_id;
          onEvent({ type: "session_init", providerSessionId: obj.thread_id });
        } else if (type === "turn.started") {
          onEvent({ type: "turn_progress", progress: "waiting" });
        } else if (type === "item.started" || type === "item.updated" || type === "item.completed") {
          const item = (obj.item ?? {}) as Record<string, unknown>;
          const itemType = String(item.type || "");
          if (itemType === "image_generation" && type === "item.completed") output.generated(item);
          if (itemType === "image_generation" && type === "item.started")
            onEvent({ type: "turn_progress", progress: "generating_image" });
          if (itemType === "agent_message" || itemType === "reasoning") {
            const thinking = itemType === "reasoning";
            if (thinking && type === "item.started") onEvent({ type: "turn_progress", progress: "thinking" });
            // exec sends whole item snapshots. Append only the newly observed suffix.
            const key = itemType + ":" + stringValue(item.id);
            const partial = partialItems.get(key);
            const prior = partial?.text ?? "";
            const id = stringValue(item.id) || partial?.id || randomUUID();
            const phase = item.phase === "commentary" || item.phase === "final_answer" ? item.phase : partial?.phase;
            const text = stringValue(item.text);
            if (type === "item.completed") partialItems.delete(key);
            if (type !== "item.completed" && text.startsWith(prior)) partialItems.set(key, { text, id, phase });
            if (!text || !text.startsWith(prior) || text.length === prior.length) {
              if (!thinking && prior && phase && phase !== partial?.phase)
                onEvent({ type: "text_delta", text: "", item: { id, phase } });
              return;
            }
            const delta = (!prior && (thinking ? thinkingText : outputText) ? "\n" : "") + text.slice(prior.length);
            if (thinking) {
              thinkingText += delta;
              onEvent({ type: "thinking_delta", text: delta });
            } else {
              outputText += delta;
              onEvent({ type: "text_delta", text: delta, item: { id, phase } });
            }
          } else if (itemType === "command_execution" || itemType === "file_change") {
            const files = itemType === "file_change" ? fileChanges(item) : undefined;
            const tool: SessionToolEvent = {
              id: String(item.id || randomUUID()),
              name: itemType === "command_execution" ? "shell" : "file_change",
              summary: String(item.command || files?.map(f => f.path).join("、") || item.path || itemType).slice(0, 200),
              files: files?.length ? files : undefined,
              status: type !== "item.completed" ? "running" :
                item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0) ? "error" : "done",
              outputPreview:
                typeof item.aggregated_output === "string"
                  ? item.aggregated_output.slice(-2400)
                  : undefined,
            };
            onEvent({ type: "tool_activity", tool });
          } else if (["mcp_tool_call", "web_search", "todo_list"].includes(itemType)) {
            const tasks = itemType === "todo_list" && Array.isArray(item.items) ? item.items : [];
            const summary = itemType === "mcp_tool_call" ? [item.server, item.tool].filter(Boolean).join(" · ") :
              itemType === "web_search" ? String(item.query || "搜索") :
                `${tasks.filter(t => t?.completed).length} / ${tasks.length}`;
            onEvent({ type: "tool_activity", tool: {
              id: String(item.id || randomUUID()), name: itemType, summary: summary.slice(0, 200),
              status: type !== "item.completed" ? "running" : item.status === "failed" || item.error ? "error" : "done",
              outputPreview: tasks.length ? tasks.map(t => (t?.completed ? "✓ " : "○ ") + String(t?.text ?? "")).join("\n").slice(0, 2400) : undefined,
            } });
          }
        } else if (type === "turn.failed" || type === "error") {
          const error = obj.error as { message?: string } | undefined;
          failure = String(error?.message || obj.message || "Codex 执行失败");
          if (type === "error" && /reconnecting|retrying/i.test(failure))
            onEvent({ type: "turn_progress", progress: "retrying" });
          if (type === "turn.failed") onEvent({ type: "turn_error", message: failure });
        }
      },
      onRawLine: (line) => {
        if (wrongThread) return;
        outputText += (outputText ? "\n" : "") + line;
        onEvent({ type: "text_delta", text: line + "\n" });
      },
    });

    let { exitCode, stderr } = await runOnce(args);
    if (
      effortFlagIdx !== -1 &&
      req.effort &&
      exitCode !== 0 &&
      !outputText &&
      /unexpected argument '--effort'/i.test(stderr)
    ) {
      codexConfigEffortBins.add(program.file);
      const retryArgs = [...args];
      retryArgs.splice(effortFlagIdx, 2, "-c", "model_reasoning_effort=" + req.effort);
      failure = "";
      thinkingText = "";
      ({ exitCode, stderr } = await runOnce(retryArgs));
    }

    const durationMs = Date.now() - start;
    if (wrongThread) throw new Error("Codex 未返回对应的会话，请检查本地聊天记录。");
    await output.collect(req.cwd, capturedSessionId, program.env.CODEX_HOME);
    if (exitCode !== 0 || (!outputText && failure)) {
      throw new Error(failure || stderr || `codex exited with code ${exitCode}`);
    }
    onEvent({ type: "turn_done", outputText, exitCode, durationMs });
    return {
      outputText,
      outputImages: output.items,
      thinkingText: thinkingText || undefined,
      providerSessionId: capturedSessionId,
      exitCode,
      durationMs,
    };
  }

  buildInteractiveCliCommand(params: InteractiveParams) {
    return buildInteractive(this.providerId, params, this.settings);
  }
}

/**
 * Gemini CLI Adapter (`gemini -p "" -o stream-json` + `gemini --resume <id>`)
 */
export class GeminiCliAdapter implements AgentAdapter {
  readonly providerId: AgentProviderId = "gemini";
  constructor(private settings?: AgentSettingsService, private approvals?: AgentApprovals) {}

  async runTurn(
    req: AgentTurnRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal: AbortSignal
  ): Promise<AgentTurnResult> {
    if (this.settings && this.approvals && (req.policy === "ask" || req.policy === "accept-edits" ||
        req.policy === "plan_readonly" || req.images?.length || req.effort))
      return new CatalogAdapter("gemini", this.settings, this.approvals).runTurn(req, onEvent, signal);
    const start = Date.now();
    const program = resolveProgram(this.providerId, req.policy, "chat", this.settings, req.ephemeral ? undefined : req.sessionId);
    const args = [...program.base, ...program.custom, "-p", "", "-o", "stream-json", ...program.permissions];
    if (req.providerSessionId) {
      args.push("--resume", req.providerSessionId);
    }
    if (req.model) {
      args.push("-m", req.model);
    }

    const fullPrompt = await cliPrompt(req);

    let capturedSessionId = req.providerSessionId;
    let outputText = "";

    const { exitCode, stderr } = await runJsonlProcess({
      command: program.file, env: program.env,
      args,
      cwd: req.cwd,
      stdinText: fullPrompt,
      signal, onInput: req.onInput,
      onJsonLine: (obj) => {
        const sid =
          typeof obj.session_id === "string"
            ? obj.session_id
            : typeof obj.sessionId === "string"
              ? obj.sessionId
              : undefined;
        if (sid && sid !== capturedSessionId) {
          capturedSessionId = sid;
          onEvent({ type: "session_init", providerSessionId: sid });
        }

        const type = String(obj.type || "");
        if (type === "message" && obj.role === "assistant" && typeof obj.content === "string") {
          outputText += obj.content;
          onEvent({ type: "text_delta", text: obj.content });
        } else if (type === "tool_use") {
          const files = toolFiles(String(obj.tool_name), obj.parameters);
          onEvent({
            type: "tool_activity",
            tool: {
              id: String(obj.tool_id || randomUUID()),
              name: String(obj.tool_name || "tool"),
              summary: files?.[0]?.path ?? JSON.stringify(obj.parameters ?? {}).slice(0, 140),
              files,
              status: "running",
            },
          });
        } else if (type === "tool_result") {
          onEvent({
            type: "tool_activity",
            tool: {
              id: String(obj.tool_id || randomUUID()),
              name: String(obj.tool_name || "tool"),
              summary: "completed",
              status: obj.status === "error" ? "error" : "done",
              outputPreview: typeof obj.output === "string" ? obj.output.slice(0, 200) : undefined,
            },
          });
        } else if (type === "result" && typeof obj.response === "string" && !outputText) {
          outputText = obj.response;
          onEvent({ type: "text_delta", text: obj.response });
        }
      },
      onRawLine: (line) => {
        outputText += (outputText ? "\n" : "") + line;
        onEvent({ type: "text_delta", text: line + "\n" });
      },
    });

    const durationMs = Date.now() - start;
    if (exitCode !== 0) {
      throw new Error(stderr || `gemini exited with code ${exitCode}`);
    }
    onEvent({ type: "turn_done", outputText, exitCode, durationMs });
    return {
      outputText,
      providerSessionId: capturedSessionId,
      exitCode,
      durationMs,
    };
  }

  buildInteractiveCliCommand(params: InteractiveParams) {
    return buildInteractive(this.providerId, params, this.settings);
  }
}

/**
 * Built-in Deterministic Mock Agent with real JSONL transcript file & interactive PTY CLI script!
 * Enables zero-token end-to-end testing of Chat <-> CLI seamless handoff, tool streaming,
 * read-only vs write policy enforcement, and real transcript adoption.
 */
export class MockAgentAdapter implements AgentAdapter {
  readonly providerId: AgentProviderId = "mock";
  readonly transcriptsDir: string;
  private readonly cliScriptPath: string;

  constructor(dataDir: string) {
    this.transcriptsDir = join(dataDir, "mock-transcripts");
    mkdirSync(this.transcriptsDir, { recursive: true });
    this.cliScriptPath = join(this.transcriptsDir, "mock-cli-repl.mjs");
    this.ensureMockCliReplScript();
  }

  private ensureMockCliReplScript(): void {
    const script = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

const filePath = process.argv[2];
const sessionId = process.argv[3];
console.log("\\x1b[36m[Flow Mock CLI]\\x1b[0m Attached session: " + sessionId);
if (filePath && existsSync(filePath)) {
  const lines = readFileSync(filePath, "utf8").split(/\\r?\\n/).filter(Boolean);
  console.log("\\x1b[90mLoaded " + lines.length + " prior transcript entries from JSONL.\\x1b[0m");
  for (const line of lines.slice(-4)) {
    try {
      const rec = JSON.parse(line);
      console.log("  [" + rec.role + "] " + String(rec.content || "").split("\\n")[0].slice(0, 90));
    } catch {}
  }
}
console.log("Type a message and press Enter (or 'exit' to quit). Every turn writes to JSONL for seamless CLI -> Chat sync.");
const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "mock-cli> " });
rl.prompt();
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) { rl.prompt(); return; }
  if (text === "exit" || text === "quit") { rl.close(); return; }
  const now = new Date().toISOString();
  const reply = "[Mock CLI Reply] Handled in interactive PTY: " + text;
  if (filePath) {
    appendFileSync(filePath, JSON.stringify({ id: randomUUID(), role: "user", content: text, timestamp: now }) + "\\n");
    appendFileSync(filePath, JSON.stringify({ id: randomUUID(), role: "assistant", content: reply, timestamp: new Date().toISOString() }) + "\\n");
  }
  console.log("\\x1b[32m" + reply + "\\x1b[0m");
  rl.prompt();
});
`;
    writeFileSync(this.cliScriptPath, script, "utf8");
  }

  getTranscriptPath(providerSessionId: string): string {
    return join(this.transcriptsDir, `${providerSessionId}.jsonl`);
  }

  async forkSession({ history }: ForkRequest) {
    const providerSessionId = `mock-${randomUUID()}`;
    const transcriptPath = this.getTranscriptPath(providerSessionId);
    const lines = history.map(m => JSON.stringify({
      id: m.source === "cli_imported" ? m.externalId : randomUUID(), role: m.role, content: m.content, timestamp: m.createdAt,
    }));
    writeFileSync(transcriptPath, lines.join("\n") + "\n", { flag: "wx" });
    return { providerSessionId, transcriptPath, discard: () => unlinkSync(transcriptPath) };
  }

  async runTurn(
    req: AgentTurnRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal: AbortSignal
  ): Promise<AgentTurnResult> {
    const start = Date.now();
    const providerSessionId = req.providerSessionId || `mock-${randomUUID().slice(0, 12)}`;
    const transcriptPath = this.getTranscriptPath(providerSessionId);

    const wait = (ms: number) =>
      new Promise<void>((res, rej) => {
        if (signal.aborted) {
          rej(new Error("Turn aborted by user"));
          return;
        }
        const t = setTimeout(res, ms);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            rej(new Error("Turn aborted by user"));
          },
          { once: true }
        );
      });

    // Side questions must not write a Mock JSONL file or interpret selected
    // fixture markers as instructions to run a task.
    if (req.ephemeral) {
      const outputText = "Flow Mock · 只读追问\n\n" + req.prompt;
      for (const text of outputText.match(/.{1,80}/gs) ?? []) {
        await wait(15);
        onEvent({ type: "text_delta", text });
      }
      const durationMs = Date.now() - start;
      onEvent({ type: "turn_done", outputText, exitCode: 0, durationMs });
      return { outputText, exitCode: 0, durationMs };
    }

    req.onInput?.("interrupt");
    onEvent({ type: "session_init", providerSessionId, transcriptPath });
    // Load prior turns from JSONL so Chat truly remembers CLI turns!
    let priorTurns = 0;
    let lastCliSummary = "";
    if (existsSync(transcriptPath)) {
      const lines = readFileSync(transcriptPath, "utf8").split(/\r?\n/).filter(Boolean);
      priorTurns = lines.length;
      const last = lines[lines.length - 1];
      if (last) {
        try {
          const parsed = JSON.parse(last) as { content?: string };
          lastCliSummary = String(parsed.content || "").slice(0, 100);
        } catch {
          // ignore
        }
      }
    }

    const thinking = `Flow Mock 正在读取工作区目录，已加载 ${priorTurns} 条历史消息。`;
    onEvent({ type: "thinking_delta", text: thinking });
    await wait(60);

    const inspectToolId = randomUUID();
    const workspaceFiles = existsSync(req.cwd)
      ? readdirSync(req.cwd)
          .filter((f) => f !== ".git" && f !== "node_modules")
          .slice(0, 8)
      : [];

    onEvent({
      type: "tool_activity",
      tool: {
        id: inspectToolId,
        name: "list_workspace",
        summary: `读取了 ${workspaceFiles.length} 个文件或目录`,
        status: "done",
        outputPreview: workspaceFiles.join(", "),
      },
    });

    await wait(45);

    // Upstream excerpts, ticket briefs and handoffs can contain fixture
    // markers. A Mock dispatch is observational, including on write branches.
    const assignment = req.mockAssignment;
    if (assignment) {
      const outputText = [
        "Flow Mock 模拟" + (assignment.summary ? "汇总" : "执行") + " · " + assignment.title,
        assignment.dependencies.length ? "已接收 " + assignment.dependencies.length + " 项前置结果 · " + assignment.dependencies.join("、") : "",
        "当前工作区可见条目（抽样） · " + (workspaceFiles.join("、") || "空目录"),
        "本轮仅演示调度和结果传递，未修改文件或运行验证。请使用真实智能体执行分析或实现。",
      ].filter(Boolean).join("\n\n");
      for (const text of outputText.match(/.{1,22}/gs) ?? [outputText]) {
        await wait(55);
        onEvent({ type: "text_delta", text });
      }
      const timestamp = new Date().toISOString();
      for (const [role, content] of [["user", req.prompt], ["assistant", outputText]]) {
        appendFileSync(transcriptPath, JSON.stringify({ id: randomUUID(), role, content, timestamp }) + "\n");
      }
      const durationMs = Date.now() - start;
      onEvent({ type: "turn_done", outputText, exitCode: 0, durationMs });
      return { outputText, providerSessionId, transcriptPath, exitCode: 0, durationMs };
    }
    if (req.prompt.includes("[FLOW_TICKET_SPLIT_JSON]")) {
      const topic = req.prompt.match(/需求：([^\r\n]+)/)?.[1] ?? req.prompt.replace("[FLOW_TICKET_SPLIT_JSON]", "");
      const proposal = exampleProposal(topic);
      const extra = req.prompt.split("\n补充：").at(-1)?.trim();
      if (req.prompt.includes("\n补充：") && extra && extra !== topic) proposal.epicSummary = extra.split(/\r?\n/)[0].slice(0, 100);
      const outputText = JSON.stringify(proposal);
      const durationMs = Date.now() - start;
      onEvent({ type: "text_delta", text: outputText });
      onEvent({ type: "turn_done", outputText, exitCode: 0, durationMs });
      return { outputText, providerSessionId, transcriptPath, exitCode: 0, durationMs };
    }

    // Structured JSON Plan Generation / Revision mode (used by Multi-Plan Arena & PlanService)
    if (req.prompt.includes("[FLOW_PLAN_JSON]")) {
      const hasSrc = existsSync(join(req.cwd, "src"));
      const srcFiles = hasSrc
        ? readdirSync(join(req.cwd, "src"))
            .filter((f) => f.endsWith(".ts") || f.endsWith(".js"))
            .map((f) => `src/${f}`)
        : workspaceFiles.slice(0, 3);
      const hasPkg = existsSync(join(req.cwd, "package.json"));
      const verifyCmd = hasPkg ? "npm test" : "git status --short";
      const isRefactor =
        /refactor|comprehensive|strategy b|重构|架构/i.test(req.prompt) ||
        /refactor|comprehensive|strategy b|重构|架构/i.test(req.systemPrompt ?? "");
      const isRevision = req.prompt.includes("[FLOW_PLAN_REVISION]");
      const primaryFile = srcFiles.find((f) => f.includes("csv")) ?? srcFiles[0] ?? "src/index.ts";
      const testFile = srcFiles.find((f) => f.includes("test")) ?? "src/sandbox.test.ts";

      const planObj = isRefactor
        ? {
            title: isRevision
              ? "重构加固方案 (Revised v+1)"
              : "策略 B：模块化重构与边界加固方案",
            summary:
              "抽离独立 RFC-4180 转义与校验工具，统一空集合策略并补充边界回归测试，长期维护成本更低。",
            steps: [
              {
                title: "抽离字段转义与空输入策略配置",
                description:
                  "新增独立格式化 helper 处理逗号、双引号与换行转义，允许通过选项控制空列表仅输出表头。",
                targetFiles: [primaryFile],
                verificationCommand: verifyCmd,
              },
              {
                title: "统一错误语义与类型契约校验",
                description:
                  "规范输入校验边界，确保导出函数为纯函数、无隐式副作用且向后兼容现有调用方。",
                targetFiles: srcFiles.slice(0, 2),
                verificationCommand: verifyCmd,
              },
              {
                title: "补充空数组、特殊字符与大批量回归单测",
                description:
                  "在测试套件中覆盖空数组、含引号/逗号文本以及取消导出路径，保证测试可稳定抓回原缺陷。",
                targetFiles: [testFile],
                verificationCommand: verifyCmd,
              },
            ],
            risks: [
              "改动面略大，需确认外部调用方是否依赖原先空数组抛异常行为",
              "需由只读评审者独立核对 Diff 是否引入多余抽象",
            ],
          }
        : {
            title: isRevision
              ? "最小安全修复方案 (Revised v+1)"
              : "策略 A：最小改动安全修复方案",
            summary:
              "仅在核心函数内做最小定点修正，避免扩散改动面，优先保证现有接口与测试零破坏。",
            steps: [
              {
                title: "定点修复空输入分支（返回仅含表头 CSV）",
                description:
                  "移除空数组直接 throw Error 的崩溃路径，当输入为空数组时返回标准 CSV 表头行。",
                targetFiles: [primaryFile],
                verificationCommand: verifyCmd,
              },
              {
                title: "补充最小 RFC-4180 双引号转义",
                description:
                  "对包含逗号、双引号或换行符的单元格包裹双引号并将内部引号转义为双写。",
                targetFiles: [primaryFile],
                verificationCommand: verifyCmd,
              },
              {
                title: "新增定点回归用例并运行验证命令",
                description: "新增空数组与逗号转义两条单元测试，运行完整测试套件确认零回归。",
                targetFiles: [testFile],
                verificationCommand: verifyCmd,
              },
            ],
            risks: [
              "若后续还需支持自定义分隔符或流式导出，需要二次迭代",
              "仍需确认产品对空数据是“只导出表头”还是“提示无数据”",
            ],
          };

      const fullReply = JSON.stringify(planObj, null, 2);
      onEvent({ type: "text_delta", text: fullReply });
      const durationMs = Date.now() - start;
      onEvent({ type: "turn_done", outputText: fullReply, exitCode: 0, durationMs });
      return {
        outputText: fullReply,
        thinkingText: thinking,
        providerSessionId,
        transcriptPath,
        exitCode: 0,
        durationMs,
      };
    }

    // TeamWork Writer / Read-Only Reviewer / Moderated Group Room deterministic hooks
    if (req.prompt.includes("[FLOW_TEAM_WRITER]") && req.policy === "worktree_write") {
      const roundMatch = req.prompt.match(/\[ROUND:(\d+)\]/);
      const roundNum = Number(roundMatch?.[1] ?? 1);
      const fileName = `team-impl-delivery.ts`;
      writeFileSync(
        resolve(req.cwd, fileName),
        [
          `// TeamWork Isolated Writer Delivery (Round ${roundNum})`,
          `export const deliveryRound = ${roundNum};`,
          `export const emptyCsvPolicy = "header-only";`,
          `export const rfc4180Escaped = ${roundNum >= 2 ? "true" : "false"};`,
        ].join("\n") + "\n",
        "utf8"
      );
      const fullReply = `Completed Writer Round ${roundNum}: updated ${fileName} inside isolated worktree and prepared for independent read-only review.`;
      onEvent({ type: "text_delta", text: fullReply });
      const durationMs = Date.now() - start;
      onEvent({ type: "turn_done", outputText: fullReply, exitCode: 0, durationMs });
      return { outputText: fullReply, thinkingText: thinking, providerSessionId, transcriptPath, exitCode: 0, durationMs };
    }

    if (req.prompt.includes("[FLOW_TEAM_REVIEWER]")) {
      const roundMatch = req.prompt.match(/\[ROUND:(\d+)\]/);
      const roundNum = Number(roundMatch?.[1] ?? 1);
      // Intentional tamper simulation for verifying the server's real Git-fingerprint read-only guard
      if (req.prompt.includes("[SIMULATE_RO_VIOLATION]")) {
        writeFileSync(resolve(req.cwd, "unauthorized-reviewer-edit.txt"), "tampered\n", "utf8");
      }
      const forceBlocker = req.prompt.includes("[FORCE_BLOCKER]");
      const requestOneRework = req.prompt.includes("[REQUEST_ONE_REWORK]") && roundNum === 1;
      const verdictObj =
        forceBlocker || requestOneRework
          ? {
              verdict: "changes_requested",
              blockers: [
                `[Round ${roundNum}] Missing RFC-4180 double-quote escaping & CRLF boundary test coverage.`,
              ],
              summary: `Independent read-only diff review found 1 blocking gap in Round ${roundNum}. Returning to Writer in same isolated worktree.`,
            }
          : {
              verdict: "approved",
              blockers: [],
              summary: `Independent read-only audit verified unified Git diff and test evidence on Round ${roundNum}. Zero blocking regressions detected.`,
            };
      const fullReply = JSON.stringify(verdictObj, null, 2);
      onEvent({ type: "text_delta", text: fullReply });
      const durationMs = Date.now() - start;
      onEvent({ type: "turn_done", outputText: fullReply, exitCode: 0, durationMs });
      return { outputText: fullReply, thinkingText: thinking, providerSessionId, transcriptPath, exitCode: 0, durationMs };
    }

    if (req.prompt.includes("[FLOW_TEAM_GROUP]")) {
      const roundMatch = req.prompt.match(/\[ROUND:(\d+)\]/);
      const roundNum = Number(roundMatch?.[1] ?? 1);

      const isModeratorSynthesis = req.prompt.includes("[MODERATOR_SYNTHESIS]");
      const fullReply = isModeratorSynthesis
        ? JSON.stringify(
            {
              title: "讨论总结 · 本地模拟",
              summary:
                "建议先在独立工作区验证最小改动，补上边界测试，再请另一位成员检查差异和测试结果。",
              steps: [
                {
                  title: "隔离分支最小实现",
                  description: "在独立 Worktree 内完成目标模块改动并保持向后兼容。",
                  targetFiles: ["src/csvExporter.ts"],
                  verificationCommand: "npm test",
                },
                {
                  title: "补充空输入与转义边界单测",
                  description: "覆盖空集合、逗号引号转义与异常回退路径。",
                  targetFiles: ["src/sandbox.test.ts"],
                  verificationCommand: "npm test",
                },
              ],
              risks: ["需由人类确认空数组是否仅导出表头"],
            },
            null,
            2
          )
        : `第 ${roundNum} 轮 · 本地模拟\n\n建议先确认涉及哪些文件，用 \`npm test\` 检查改动。多人协作时可按文件分工，避免同时覆盖同一处修改。`;

      onEvent({ type: "text_delta", text: fullReply });
      const durationMs = Date.now() - start;
      onEvent({ type: "turn_done", outputText: fullReply, exitCode: 0, durationMs });
      return { outputText: fullReply, thinkingText: thinking, providerSessionId, transcriptPath, exitCode: 0, durationMs };
    }

    // Plan Race execution mode: apply deterministic isolated change in competing worktree
    if (req.prompt.includes("[FLOW_PLAN_EXEC]") && req.policy === "worktree_write") {
      const slugMatch = req.prompt.match(/\[PLAN_ID:([^\]]+)\]/);
      const tag = (slugMatch?.[1] ?? providerSessionId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12);
      const outFile = `flow-plan-candidate-${tag}.md`;
      writeFileSync(
        resolve(req.cwd, outFile),
        [
          `# Plan Execution Artifact (${tag})`,
          `- Executed by: Flow Mock Agent (${providerSessionId})`,
          `- Worktree: ${req.cwd}`,
          `- Timestamp: ${new Date().toISOString()}`,
          "",
          "## Executed Plan Prompt Excerpt",
          req.prompt.slice(0, 500),
        ].join("\n") + "\n",
        "utf8"
      );
      onEvent({
        type: "tool_activity",
        tool: {
          id: randomUUID(),
          name: "write_file",
          summary: `Created candidate implementation artifact ${outFile}`,
          status: "done",
        },
      });
      const fullReply = `Executed Plan steps inside isolated worktree and wrote ${outFile}. Ready for automated verification.`;
      onEvent({ type: "text_delta", text: fullReply });
      const durationMs = Date.now() - start;
      onEvent({ type: "turn_done", outputText: fullReply, exitCode: 0, durationMs });
      return {
        outputText: fullReply,
        thinkingText: thinking,
        providerSessionId,
        transcriptPath,
        exitCode: 0,
        durationMs,
      };
    }

    // Optional deterministic file edit trigger for testing worktree_write vs plan_readonly
    let editNote = "";
    const editMatch = req.prompt.split("\n", 1)[0].match(/\[MOCK_EDIT:([^\]]+)\]/);
    if (editMatch) {
      const relPath = editMatch[1].trim();
      if (req.policy === "plan_readonly") {
        editNote = `\n- 只读模式下未写入 \`${relPath}\`。`;
      } else {
        const file = await createFile(req.cwd, relPath);
        await readOrSaveFile(req.cwd, file.path, {
          ...file, text: `// Modified by Flow Mock Agent (${providerSessionId})\nexport const mockUpdatedAt = "${new Date().toISOString()}";\n`,
        });
        onEvent({
          type: "tool_activity",
          tool: {
            id: randomUUID(),
            name: "write_file",
            summary: relPath, files: [{ path: file.path, action: "add" }],
            status: "done",
          },
        });
        editNote = `\n- 已写入测试文件 \`${relPath}\`。`;
      }
    }

    const replyParts = [
      `Flow Mock 已收到消息。本轮使用${req.policy === "plan_readonly" ? "只读规划" : "工作区可写"}模式。`,
      "",
      ...req.prompt.split(/\r?\n/).map(line => "> " + line),
      "",
      `- 工作区内容　${workspaceFiles.join("、") || "空文件夹"}`,
      `- 已加载 ${priorTurns} 条历史消息`,
    ];
    if (lastCliSummary.startsWith("[Mock CLI Reply]")) replyParts.push("- 上一次终端回复　" + lastCliSummary);
    if (editNote) replyParts.push(editNote);
    const fullReply = replyParts.join("\n");

    const chunks = fullReply.match(/.{1,36}/gs) ?? [fullReply];
    for (const chunk of chunks) {
      await wait(15);
      onEvent({ type: "text_delta", text: chunk });
    }

    const now = new Date().toISOString();
    appendFileSync(
      transcriptPath,
      JSON.stringify({ id: randomUUID(), role: "user", content: req.prompt, timestamp: now }) + "\n"
    );
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        id: randomUUID(),
        role: "assistant",
        content: fullReply,
        timestamp: new Date().toISOString(),
      }) + "\n"
    );

    const durationMs = Date.now() - start;
    onEvent({ type: "turn_done", outputText: fullReply, exitCode: 0, durationMs });
    return {
      outputText: fullReply,
      thinkingText: thinking,
      providerSessionId,
      transcriptPath,
      exitCode: 0,
      durationMs,
    };
  }

  buildInteractiveCliCommand(params: {
    providerSessionId?: string;
  }): InteractiveCliLaunchSpec {
    const sid = params.providerSessionId || `mock-${randomUUID().slice(0, 12)}`;
    const filePath = this.getTranscriptPath(sid);
    return {
      command: `node ${quoteArg(this.cliScriptPath)} ${quoteArg(filePath)} ${quoteArg(sid)}`,
      description: `Interactive Flow Mock CLI attached to ${sid}`,
    };
  }
}

export class AgentAdapterRegistry {
  private readonly adapters: Map<AgentProviderId, AgentAdapter>;

  constructor(dataDir: string, readonly settings: AgentSettingsService, readonly approvals: AgentApprovals) {
    const list: AgentAdapter[] = [
      new ClaudeCliAdapter(settings, approvals),
      new CodexCliAdapter(settings, approvals),
      new GeminiCliAdapter(settings, approvals),
      new PiAdapter(settings),
      new MockAgentAdapter(dataDir),
    ];
    this.adapters = new Map(list.map((a) => [a.providerId, a]));
    for (const id of AGENT_IDS) {
      if (!this.adapters.has(id)) this.adapters.set(id, new CatalogAdapter(id, settings, approvals));
    }
  }

  get(providerId: AgentProviderId): AgentAdapter {
    const adapter = this.adapters.get(providerId);
    if (!adapter) {
      throw new Error(`Unsupported agent provider: ${providerId}`);
    }
    return adapter;
  }
}
