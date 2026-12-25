import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentProviderId, AgentStreamEvent, SessionToolEvent } from "@flow/shared";
import type { AgentAdapter, AgentTurnRequest, AgentTurnResult, InteractiveCliLaunchSpec } from "./types.js";

function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      process.kill(-pid, "SIGTERM");
    }
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited
    }
  }
}

interface SpawnJsonlOptions {
  command: string;
  args: string[];
  cwd: string;
  stdinText: string;
  signal: AbortSignal;
  onJsonLine: (obj: Record<string, unknown>) => void;
  onRawLine?: (line: string) => void;
}

function runJsonlProcess(opts: SpawnJsonlOptions): Promise<{ exitCode: number; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (opts.signal.aborted) {
      rejectPromise(new Error("Turn aborted before start"));
      return;
    }

    const child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      shell: process.platform === "win32",
      windowsHide: true,
      env: { ...process.env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let stderrAcc = "";
    let settled = false;

    const onAbort = () => {
      killProcessTree(child.pid);
      if (!settled) {
        settled = true;
        rejectPromise(new Error("Turn aborted by user"));
      }
    };
    opts.signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      let idx = stdoutBuf.indexOf("\n");
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (line) {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            opts.onJsonLine(parsed);
          } catch {
            opts.onRawLine?.(line);
          }
        }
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
      opts.signal.removeEventListener("abort", onAbort);
      if (!settled) {
        settled = true;
        rejectPromise(err);
      }
    });

    child.on("close", (code) => {
      opts.signal.removeEventListener("abort", onAbort);
      if (stdoutBuf.trim()) {
        try {
          opts.onJsonLine(JSON.parse(stdoutBuf.trim()) as Record<string, unknown>);
        } catch {
          opts.onRawLine?.(stdoutBuf.trim());
        }
      }
      if (!settled) {
        settled = true;
        resolvePromise({ exitCode: code ?? 0, stderr: stderrAcc.trim() });
      }
    });

    if (child.stdin) {
      child.stdin.write(opts.stdinText);
      child.stdin.end();
    }
  });
}

function quoteArg(val: string): string {
  return /\s/.test(val) ? `"${val.replace(/"/g, '\\"')}"` : val;
}

/**
 * Claude Code CLI Adapter (T3 Code ProviderAdapter + Orca native-chat resume parity)
 */
export class ClaudeCliAdapter implements AgentAdapter {
  readonly providerId: AgentProviderId = "claude";

  async runTurn(
    req: AgentTurnRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal: AbortSignal
  ): Promise<AgentTurnResult> {
    const start = Date.now();
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-mode",
      req.policy === "plan_readonly" ? "plan" : "acceptEdits",
    ];
    if (req.providerSessionId) {
      args.push("--resume", req.providerSessionId);
    }
    if (req.model) {
      args.push("--model", req.model);
    }
    if (req.systemPrompt) {
      args.push("--append-system-prompt", req.systemPrompt);
    }

    let capturedSessionId = req.providerSessionId;
    let outputText = "";
    let thinkingText = "";
    let sawPartialText = false;

    const { exitCode, stderr } = await runJsonlProcess({
      command: "claude",
      args,
      cwd: req.cwd,
      stdinText: req.prompt,
      signal,
      onJsonLine: (obj) => {
        const sid = typeof obj.session_id === "string" ? obj.session_id : undefined;
        if (sid && sid !== capturedSessionId) {
          capturedSessionId = sid;
          onEvent({ type: "session_init", providerSessionId: sid });
        }

        const type = String(obj.type || "");
        if (type === "stream_event") {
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
            if (block.type === "tool_use") {
              const tool: SessionToolEvent = {
                id: String(block.id || randomUUID()),
                name: String(block.name || "tool"),
                summary: JSON.stringify(block.input ?? {}).slice(0, 140),
                status: "running",
              };
              onEvent({ type: "tool_activity", tool });
            } else if (block.type === "text" && typeof block.text === "string" && !sawPartialText) {
              outputText += block.text;
              onEvent({ type: "text_delta", text: block.text });
            }
          }
        } else if (type === "result") {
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
    });

    const durationMs = Date.now() - start;
    if (exitCode !== 0 && !outputText) {
      throw new Error(stderr || `claude exited with code ${exitCode}`);
    }
    onEvent({ type: "turn_done", outputText, exitCode, durationMs });
    return {
      outputText,
      thinkingText: thinkingText || undefined,
      providerSessionId: capturedSessionId,
      exitCode,
      durationMs,
    };
  }

  buildInteractiveCliCommand(params: {
    providerSessionId?: string;
    model?: string;
    policy: "plan_readonly" | "worktree_write";
  }): InteractiveCliLaunchSpec {
    const parts = ["claude"];
    if (params.providerSessionId) {
      parts.push("--resume", quoteArg(params.providerSessionId));
    }
    if (params.model) {
      parts.push("--model", quoteArg(params.model));
    }
    if (params.policy === "plan_readonly") {
      parts.push("--permission-mode", "plan");
    }
    return {
      command: parts.join(" "),
      description: params.providerSessionId
        ? `Resuming Claude Code session ${params.providerSessionId.slice(0, 8)}`
        : "Starting interactive Claude Code CLI",
    };
  }
}

/**
 * OpenAI Codex CLI Adapter (`codex exec --json` + `codex resume <thread_id>`)
 */
export class CodexCliAdapter implements AgentAdapter {
  readonly providerId: AgentProviderId = "codex";

  async runTurn(
    req: AgentTurnRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal: AbortSignal
  ): Promise<AgentTurnResult> {
    const start = Date.now();
    const sandbox = req.policy === "plan_readonly" ? "read-only" : "workspace-write";
    const args: string[] = req.providerSessionId
      ? ["exec", "resume", "--json", "--skip-git-repo-check", req.providerSessionId, "-"]
      : ["exec", "--json", "--skip-git-repo-check", "-s", sandbox, "-"];

    if (req.model) {
      args.splice(req.providerSessionId ? 2 : 1, 0, "-m", req.model);
    }

    const fullPrompt = req.systemPrompt
      ? `[System Instructions]\n${req.systemPrompt}\n\n[User Request]\n${req.prompt}`
      : req.prompt;

    let capturedSessionId = req.providerSessionId;
    let outputText = "";
    let thinkingText = "";

    const { exitCode, stderr } = await runJsonlProcess({
      command: "codex",
      args,
      cwd: req.cwd,
      stdinText: fullPrompt,
      signal,
      onJsonLine: (obj) => {
        const type = String(obj.type || "");
        if (type === "thread.started" && typeof obj.thread_id === "string") {
          capturedSessionId = obj.thread_id;
          onEvent({ type: "session_init", providerSessionId: obj.thread_id });
        } else if (type === "item.started" || type === "item.completed") {
          const item = (obj.item ?? {}) as Record<string, unknown>;
          const itemType = String(item.type || "");
          if (itemType === "agent_message" && typeof item.text === "string" && type === "item.completed") {
            const delta = outputText ? `\n${item.text}` : item.text;
            outputText += delta;
            onEvent({ type: "text_delta", text: delta });
          } else if (itemType === "reasoning" && typeof item.text === "string") {
            thinkingText += (thinkingText ? "\n" : "") + item.text;
            onEvent({ type: "thinking_delta", text: item.text + "\n" });
          } else if (itemType === "command_execution" || itemType === "file_change") {
            const tool: SessionToolEvent = {
              id: String(item.id || randomUUID()),
              name: itemType === "command_execution" ? "shell" : "file_change",
              summary: String(item.command || item.path || itemType).slice(0, 140),
              status: type === "item.completed" ? "done" : "running",
              outputPreview:
                typeof item.aggregated_output === "string"
                  ? item.aggregated_output.slice(0, 240)
                  : undefined,
            };
            onEvent({ type: "tool_activity", tool });
          }
        } else if (type === "error" && typeof obj.message === "string") {
          onEvent({ type: "turn_error", message: obj.message });
        }
      },
      onRawLine: (line) => {
        outputText += (outputText ? "\n" : "") + line;
        onEvent({ type: "text_delta", text: line + "\n" });
      },
    });

    const durationMs = Date.now() - start;
    if (exitCode !== 0 && !outputText) {
      throw new Error(stderr || `codex exited with code ${exitCode}`);
    }
    onEvent({ type: "turn_done", outputText, exitCode, durationMs });
    return {
      outputText,
      thinkingText: thinkingText || undefined,
      providerSessionId: capturedSessionId,
      exitCode,
      durationMs,
    };
  }

  buildInteractiveCliCommand(params: {
    providerSessionId?: string;
    model?: string;
    policy: "plan_readonly" | "worktree_write";
  }): InteractiveCliLaunchSpec {
    const parts = ["codex"];
    if (params.providerSessionId) {
      parts.push("resume", quoteArg(params.providerSessionId));
    } else {
      if (params.model) parts.push("-m", quoteArg(params.model));
      if (params.policy === "plan_readonly") parts.push("-s", "read-only");
    }
    return {
      command: parts.join(" "),
      description: params.providerSessionId
        ? `Resuming Codex thread ${params.providerSessionId.slice(0, 8)}`
        : "Starting interactive Codex CLI",
    };
  }
}

/**
 * Gemini CLI Adapter (`gemini -p "" -o stream-json` + `gemini --resume <id>`)
 */
export class GeminiCliAdapter implements AgentAdapter {
  readonly providerId: AgentProviderId = "gemini";

  async runTurn(
    req: AgentTurnRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal: AbortSignal
  ): Promise<AgentTurnResult> {
    const start = Date.now();
    const approvalMode = req.policy === "plan_readonly" ? "plan" : "auto_edit";
    const args = ["-p", "", "-o", "stream-json", "--approval-mode", approvalMode];
    if (req.providerSessionId) {
      args.push("--resume", req.providerSessionId);
    }
    if (req.model) {
      args.push("-m", req.model);
    }

    const fullPrompt = req.systemPrompt
      ? `${req.systemPrompt}\n\n${req.prompt}`
      : req.prompt;

    let capturedSessionId = req.providerSessionId;
    let outputText = "";

    const { exitCode, stderr } = await runJsonlProcess({
      command: "gemini",
      args,
      cwd: req.cwd,
      stdinText: fullPrompt,
      signal,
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
          onEvent({
            type: "tool_activity",
            tool: {
              id: String(obj.tool_id || randomUUID()),
              name: String(obj.tool_name || "tool"),
              summary: JSON.stringify(obj.parameters ?? {}).slice(0, 140),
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
    if (exitCode !== 0 && !outputText) {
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

  buildInteractiveCliCommand(params: {
    providerSessionId?: string;
    model?: string;
    policy: "plan_readonly" | "worktree_write";
  }): InteractiveCliLaunchSpec {
    const parts = ["gemini"];
    if (params.providerSessionId) {
      parts.push("--resume", quoteArg(params.providerSessionId));
    }
    if (params.model) {
      parts.push("-m", quoteArg(params.model));
    }
    if (params.policy === "plan_readonly") {
      parts.push("--approval-mode", "plan");
    }
    return {
      command: parts.join(" "),
      description: params.providerSessionId
        ? `Resuming Gemini CLI session ${params.providerSessionId.slice(0, 8)}`
        : "Starting interactive Gemini CLI",
    };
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

  async runTurn(
    req: AgentTurnRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal: AbortSignal
  ): Promise<AgentTurnResult> {
    const start = Date.now();
    const providerSessionId = req.providerSessionId || `mock-${randomUUID().slice(0, 12)}`;
    const transcriptPath = this.getTranscriptPath(providerSessionId);

    onEvent({ type: "session_init", providerSessionId, transcriptPath });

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

    const thinking = `Analyzing worktree ${req.cwd} (policy=${req.policy}, prior_entries=${priorTurns})...`;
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
        summary: `Scanned ${workspaceFiles.length} entries in ${req.cwd}`,
        status: "done",
        outputPreview: workspaceFiles.join(", "),
      },
    });

    await wait(45);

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
      const roleMatch = req.prompt.match(/\[BOT_ROLE:([^\]]+)\]/);
      const nameMatch = req.prompt.match(/\[BOT_NAME:([^\]]+)\]/);
      const roundMatch = req.prompt.match(/\[ROUND:(\d+)\]/);
      const botRole = roleMatch?.[1] ?? "specialist";
      const botName = nameMatch?.[1] ?? "Bot";
      const roundNum = Number(roundMatch?.[1] ?? 1);

      const isModeratorSynthesis = req.prompt.includes("[MODERATOR_SYNTHESIS]");
      const fullReply = isModeratorSynthesis
        ? JSON.stringify(
            {
              title: "群组圆桌收敛方案 (Team Consensus Plan)",
              summary:
                "综合架构师、实现工程师与只读评审员意见：优先在隔离 Worktree 内实施最小改动，强制补齐边界单测，并由跨模型只读评审把关。",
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
        : `[${botName} · ${botRole} · Round ${roundNum}] 从 ${botRole} 视角建议：明确改动边界与验收命令 \`npm test\`，避免多人修改同一文件，并保留回退方案。`;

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
    const editMatch = req.prompt.match(/\[MOCK_EDIT:([^\]]+)\]/);
    if (editMatch) {
      const relPath = editMatch[1].trim();
      if (req.policy === "plan_readonly") {
        editNote = `\n- Policy guard: blocked write to \`${relPath}\` because session is in \`plan_readonly\` mode.`;
      } else {
        const target = resolve(req.cwd, relPath);
        writeFileSync(
          target,
          `// Modified by Flow Mock Agent (${providerSessionId})\nexport const mockUpdatedAt = "${new Date().toISOString()}";\n`,
          "utf8"
        );
        onEvent({
          type: "tool_activity",
          tool: {
            id: randomUUID(),
            name: "write_file",
            summary: `Updated ${relPath}`,
            status: "done",
          },
        });
        editNote = `\n- Applied deterministic edit to \`${relPath}\` inside isolated worktree.`;
      }
    }

    const replyParts = [
      `**[Flow Mock Agent · ${req.policy}]**`,
      `Received: "${req.prompt}"`,
      `- Workspace files visible: ${workspaceFiles.join(", ") || "(empty)"}`,
      `- Session continuity: \`${providerSessionId}\` (${priorTurns} prior JSONL entries${lastCliSummary ? `, latest: "${lastCliSummary}"` : ""})`,
    ];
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

  constructor(dataDir: string) {
    const list: AgentAdapter[] = [
      new ClaudeCliAdapter(),
      new CodexCliAdapter(),
      new GeminiCliAdapter(),
      new MockAgentAdapter(dataDir),
    ];
    this.adapters = new Map(list.map((a) => [a.providerId, a]));
  }

  get(providerId: AgentProviderId): AgentAdapter {
    const adapter = this.adapters.get(providerId);
    if (!adapter) {
      throw new Error(`Unsupported agent provider: ${providerId}`);
    }
    return adapter;
  }
}
