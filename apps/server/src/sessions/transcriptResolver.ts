import { closeSync, existsSync, lstatSync, openSync, readSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { contextUsage, type AgentContextUsage, type AgentProviderId, type ReplyPart, type SessionToolEvent } from "@flow/shared";
import { resolveCatalogTranscript } from "./catalogTranscripts.js";
import { nativeUserText } from "./nativePrompt.js";

export interface ParsedTranscriptTurn {
  externalId: string;
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  replyParts?: ReplyPart[];
  toolEvents: SessionToolEvent[];
  timestamp: string;
}

export interface ResolvedTranscript {
  providerSessionId: string;
  transcriptPath: string;
  turns: ParsedTranscriptTurn[];
  contextUsage?: AgentContextUsage;
  createdAt?: number;
}

type CurrentTurn = { model?: string; prompt: string; startedAt: number };

interface TranscriptSearch {
  providerId: AgentProviderId;
  cwd: string;
  providerSessionId?: string;
  knownTranscriptPath?: string;
  cliStartedAt?: string;
  currentTurn?: CurrentTurn;
  env?: NodeJS.ProcessEnv;
  ownsCandidate?: (id: string, createdAt: number) => boolean;
}

/**
 * Mirrors Claude Code's Windows/POSIX project folder encoding observed in ~/.claude/projects:
 * e.g. `D:\Dev\FlowSandbox` -> `D--Dev-FlowSandbox`
 */
export function encodeClaudeCwd(cwd: string): string {
  return resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-");
}

function listFilesRecursive(dir: string, predicate: (file: string) => boolean, maxDepth = 5): string[] {
  if (!existsSync(dir) || maxDepth < 0) return [];
  const results: string[] = [];
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full, predicate, maxDepth - 1));
    } else if (entry.isFile() && predicate(full)) {
      results.push(full);
    }
  }
  return results;
}

function uniqueNewFile(files: string[], sinceMs: number) {
  const fresh = files.filter(file => {
    try { return statSync(file).birthtimeMs >= sinceMs; } catch { return false; }
  });
  return fresh.length === 1 ? fresh[0] : undefined;
}

// The cached path can outlive a profile change. Re-check it against the
// current history root, including redirects through directory junctions.
function nativeLog(root: string, path: string | undefined, suffix: string): path is string {
  if (!path?.endsWith(suffix) || !isAbsolute(root)) return false;
  try {
    if (!lstatSync(path).isFile()) return false;
    const rel = relative(realpathSync(root), realpathSync(path));
    return !!rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
  } catch { return false; }
}

function sameDirectory(path: string, cwd: string) {
  if (!isAbsolute(path)) return false;
  if (!relative(path, cwd)) return true;
  try { return relative(realpathSync(path), realpathSync(cwd)) === ""; }
  catch { return false; }
}

// Native CLI logs are shared by all windows on this machine. A new terminal
// with no thread ID must never import another project's newest conversation.
function uniqueWorkspaceLog(files: string[], sinceMs: number, cwd: string, codex: boolean) {
  const candidates = files.filter((file) => {
    try {
      if (statSync(file).birthtimeMs < sinceMs) return false;
      if (!codex) {
        const root = readFileSync(join(dirname(dirname(file)), ".project_root"), "utf8").trim();
        return sameDirectory(root, cwd);
      }
      const fd = openSync(file, "r");
      try {
        const buffer = Buffer.alloc(64 * 1024);
        const length = readSync(fd, buffer, 0, buffer.length, 0);
        const header = buffer.toString("utf8", 0, length).split("\n", 1)[0];
        const raw = header.match(/"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/)?.[1];
        return Boolean(raw && header.includes('"session_meta"') && sameDirectory(JSON.parse(raw), cwd));
      } finally {
        closeSync(fd);
      }
    } catch {
      return false;
    }
  });
  return candidates.length === 1 ? candidates[0] : undefined;
}

function parseClaudeJsonl(filePath: string) {
  const turns: ParsedTranscriptTurn[] = [];
  const tools = new Map<string, SessionToolEvent>();
  let cwd: string | undefined;
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean);
  lines.forEach((line, idx) => {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const type = String(obj.type || "");
      if (type !== "user" && type !== "assistant") return;
      if (obj.isMeta || obj.isSidechain) return;
      if (!cwd && typeof obj.cwd === "string") cwd = obj.cwd;

      const msg = (obj.message ?? {}) as Record<string, unknown>;
      const contentRaw = msg.content;
      let text = "";
      let thinking = "";
      const toolEvents: SessionToolEvent[] = [];

      if (typeof contentRaw === "string") {
        text = contentRaw;
      } else if (Array.isArray(contentRaw)) {
        for (const rawBlock of contentRaw) {
          const b = rawBlock as Record<string, unknown>;
          if (b.type === "text" && typeof b.text === "string") {
            text += (text ? "\n" : "") + b.text;
          } else if (b.type === "thinking" && typeof b.thinking === "string") {
            thinking += (thinking ? "\n" : "") + b.thinking;
          } else if (b.type === "tool_use") {
            const tool: SessionToolEvent = {
              id: String(b.id || `tool-${idx}`),
              name: String(b.name || "tool"),
              summary: JSON.stringify(b.input ?? {}).slice(0, 140),
              status: "done",
            };
            tools.set(tool.id, tool);
            toolEvents.push(tool);
          } else if (b.type === "tool_result" && b.is_error) {
            const tool = tools.get(String(b.tool_use_id));
            if (tool) tool.status = "error";
          }
        }
      }

      if (!text.trim() && toolEvents.length === 0) return;

      turns.push({
        externalId: String(obj.uuid || `claude-${idx}`),
        role: type === "user" ? "user" : "assistant",
        content: text.trim(),
        thinking: thinking || undefined,
        toolEvents,
        timestamp: String(obj.timestamp || new Date().toISOString()),
      });
    } catch {
      // Ignore malformed JSONL line
    }
  });
  return { turns, cwd };
}

// Join only complete native commentary → answer runs. A CLI session can be
// adopted mid-turn, so never re-import rows already adopted individually.
export function groupCodexReplies(rows: ParsedTranscriptTurn[], imported = new Set<string>()) {
  const result: ParsedTranscriptTurn[] = [];
  for (let i = 0; i < rows.length; i++) {
    const first = rows[i];
    if (first.replyParts?.[0].phase !== "commentary") { result.push(first); continue; }
    let end = i + 1;
    while (rows[end]?.replyParts?.[0].phase === "commentary") end++;
    const group = rows.slice(i, end + 1);
    if (rows[end]?.replyParts?.[0].phase !== "final_answer" || group.slice(0, -1).some(row => imported.has(row.externalId))) {
      result.push(...rows.slice(i, end));
      i = end - 1;
      continue;
    }
    let content = "";
    const replyParts = group.map(row => {
      const offset = content.length;
      content += (offset ? "\n" : "") + row.content;
      return { ...row.replyParts![0], offset };
    });
    result.push({ ...rows[end], content, replyParts });
    i = end;
  }
  return result;
}

function parseCodexJsonl(filePath: string, currentTurn?: CurrentTurn) {
  const turns: ParsedTranscriptTurn[] = [];
  let sessionId: string | undefined;
  let cwd: string | undefined;
  let matchesPrompt = false, matchesModel = false;
  let usage: AgentContextUsage | undefined;
  const fresh = (timestamp: unknown) => currentTurn && typeof timestamp === "string" && Date.parse(timestamp) >= currentTurn.startedAt;
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean);

  lines.forEach((line, idx) => {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const type = String(obj.type || "");
      const payload = (obj.payload ?? {}) as Record<string, unknown>;

      if (type === "session_meta" && typeof payload.id === "string") {
        sessionId = payload.id;
        if (!cwd && typeof payload.cwd === "string") cwd = payload.cwd;
        matchesModel = matchesPrompt = false;
        usage = undefined;
        return;
      }
      if (currentTurn) {
        if (type === "turn_context") {
          matchesModel = !!fresh(obj.timestamp) && typeof payload.model === "string" && !!payload.model.trim() &&
            (payload.cwd === undefined || typeof payload.cwd === "string" && !!cwd && isAbsolute(payload.cwd) && !relative(cwd, payload.cwd)) &&
            (!currentTurn.model || currentTurn.model === payload.model);
          usage = undefined;
        } else if (type === "compacted" || type === "event_msg" &&
            ["task_started", "turn_started", "turn_aborted", "context_compacted"].includes(String(payload.type))) {
          matchesModel = matchesPrompt = false;
          usage = undefined;
        } else if (type === "event_msg" && payload.type === "token_count" && matchesPrompt && matchesModel) {
          const info = payload.info as { last_token_usage?: { total_tokens?: unknown }; model_context_window?: unknown } | null;
          const last = info?.last_token_usage?.total_tokens;
          usage = fresh(obj.timestamp) && last !== 0 ? contextUsage(last, info?.model_context_window, false) : undefined;
        }
      }
      if (type === "response_item" && payload.type === "message") {
        const role = payload.role === "user" ? "user" : payload.role === "assistant" ? "assistant" : null;
        if (!role) return;
        const blocks = Array.isArray(payload.content) ? payload.content : [];
        let text = "";
        for (const rawBlock of blocks) {
          const b = rawBlock as Record<string, unknown>;
          if (typeof b.text === "string") {
            // These are context records emitted by the CLI, not prompts typed in the terminal.
            if (role === "user" && /^(?:# AGENTS\.md instructions for [^\n]+\s+<INSTRUCTIONS>|<environment_context>|<permissions instructions>|<turn_aborted>)/i.test(b.text.trim())) continue;
            text += (text ? "\n" : "") + b.text;
          }
        }
        if (role === "user") text = nativeUserText(text.trim());
        if (role === "assistant") {
          // app-server emits just the plan body. Its rollout stores the
          // enclosing tags too, including when this was already shown in Chat.
          text = text.trim().replace(/^<proposed_plan>\s*([\s\S]*?)\s*<\/proposed_plan>$/, "$1");
        }
        if (!text.trim()) return;
        if (role === "user" && currentTurn) {
          matchesPrompt = text.trim() === currentTurn.prompt.trim() && !!fresh(obj.timestamp);
          usage = undefined;
        }
        const externalId = String(payload.id || `codex-${idx}`);
        const phase = payload.phase;
        turns.push({
          externalId,
          replyParts: role === "assistant" && (phase === "commentary" || phase === "final_answer")
            ? [{ id: externalId, phase, offset: 0 }] : undefined,
          role,
          content: text.trim(),
          toolEvents: [],
          timestamp: String(obj.timestamp || new Date().toISOString()),
        });
      }
    } catch {
      // Ignore malformed line
    }
  });
  return { sessionId, turns, cwd, usage };
}

function parseMockJsonl(filePath: string): ParsedTranscriptTurn[] {
  const turns: ParsedTranscriptTurn[] = [];
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean);
  lines.forEach((line, idx) => {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const role = obj.role === "user" ? "user" : obj.role === "assistant" ? "assistant" : null;
      if (!role || typeof obj.content !== "string") return;
      turns.push({
        externalId: String(obj.id || `mock-${idx}`),
        role,
        content: obj.content,
        toolEvents: [],
        timestamp: String(obj.timestamp || new Date().toISOString()),
      });
    } catch {
      // ignore
    }
  });
  return turns;
}

function geminiText(value: unknown): string {
  const parts = Array.isArray(value) ? value : [value];
  return parts.flatMap(part => {
    if (typeof part === "string") return [part];
    if (part && typeof part === "object" && typeof part.text === "string" && !part.thought) return [part.text];
    return [];
  }).join("").trim();
}

function parseGeminiSessionJson(filePath: string): { sessionId?: string; turns: ParsedTranscriptTurn[] } {
  try {
    const data = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (data.kind === "subagent") return { turns: [] };
    const sessionId = typeof data.sessionId === "string" ? data.sessionId : undefined;
    const messages = Array.isArray(data.messages) ? data.messages : [];
    const turns: ParsedTranscriptTurn[] = [];
    messages.forEach((raw, idx) => {
      const m = raw as Record<string, unknown>;
      const role = m.type === "user" ? "user" : m.type === "gemini" ? "assistant" : null;
      if (!role) return;
      const content = role === "user"
        ? nativeUserText(geminiText(m.displayContent) || geminiText(m.content)) : geminiText(m.content);
      const toolEvents: SessionToolEvent[] = [];
      if (role === "assistant" && Array.isArray(m.toolCalls)) {
        for (const tool of m.toolCalls) {
          if (!tool?.id || typeof tool.name !== "string") continue;
          toolEvents.push({
            id: String(tool.id), name: tool.name, summary: String(tool.description || tool.displayName || tool.name).slice(0, 500),
            status: ["error", "cancelled", "canceled"].includes(tool.status) ? "error" : "done",
          });
        }
      }
      if (!content && !toolEvents.length) return;
      turns.push({
        externalId: String(m.id || `gemini-${idx}`),
        role,
        content,
        toolEvents,
        timestamp: String(m.timestamp || new Date().toISOString()),
      });
    });
    return { sessionId, turns };
  } catch {
    return { turns: [] };
  }
}

/**
 * Orca-inspired local CLI session transcript resolver & decoder.
 * Enables seamless CLI -> Chat adoption by locating the native CLI JSONL/JSON transcript
 * on disk and decoding new turns back into Flow's structured Chat timeline.
 */
export class TranscriptResolver {
  constructor(private readonly dataDir: string) {}

  resolveAndParse(params: TranscriptSearch): ResolvedTranscript | null {
    const candidate = this.findCandidate(params);
    if (!candidate || params.providerSessionId || !params.ownsCandidate) return candidate;
    // Provider-specific searches establish a candidate, not its owner. All
    // formats, including cached paths without an ID, pass the same check.
    let createdAt: number;
    try { createdAt = statSync(candidate.transcriptPath).birthtimeMs; }
    catch { return null; }
    return params.ownsCandidate(candidate.providerSessionId, createdAt) ? { ...candidate, createdAt } : null;
  }

  private findCandidate(params: TranscriptSearch): ResolvedTranscript | null {
    if (!params.providerSessionId && !params.knownTranscriptPath && !params.cliStartedAt) return null;
    if (["mock", "claude", "codex", "gemini"].includes(params.providerId) && params.providerSessionId &&
        !/^[a-zA-Z0-9][\w.-]{0,200}$/.test(params.providerSessionId)) return null;
    const sinceMs = params.cliStartedAt ? Math.max(0, Date.parse(params.cliStartedAt) - 1_000) : 0;

    if (params.providerId === "mock") {
      const dir = join(this.dataDir, "mock-transcripts");
      let filePath = params.knownTranscriptPath;
      if (!filePath && params.providerSessionId) {
        const candidate = join(dir, `${params.providerSessionId}.jsonl`);
        if (existsSync(candidate)) filePath = candidate;
      }
      if (!filePath && !params.providerSessionId) {
        const files = listFilesRecursive(dir, (f) => f.endsWith(".jsonl"), 1);
        filePath = uniqueNewFile(files, sinceMs);
      }
      if (!nativeLog(dir, filePath, ".jsonl")) return null;
      const sid = params.providerSessionId || basename(filePath, ".jsonl");
      if (basename(filePath, ".jsonl") !== sid) return null;
      return {
        providerSessionId: sid,
        transcriptPath: filePath,
        turns: parseMockJsonl(filePath),
      };
    }

    if (params.providerId === "claude") {
      const projectsRoot = join(params.env?.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
      let filePath = params.knownTranscriptPath;
      const encoded = encodeClaudeCwd(params.cwd).toLowerCase();

      if (!filePath && existsSync(projectsRoot)) {
        const dirs = readdirSync(projectsRoot, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name);
        const bucket = dirs.find((d) => d.toLowerCase() === encoded);
        const searchRoot = bucket ? join(projectsRoot, bucket) : projectsRoot;

        if (params.providerSessionId) {
          const direct = join(searchRoot, `${params.providerSessionId}.jsonl`);
          if (existsSync(direct)) {
            filePath = direct;
          } else {
            const matches = listFilesRecursive(
              projectsRoot,
              (f) => basename(f).toLowerCase() === `${params.providerSessionId!.toLowerCase()}.jsonl`,
              3
            );
            filePath = matches[0];
          }
        } else if (bucket) {
          const files = listFilesRecursive(searchRoot, (f) => f.endsWith(".jsonl"), 0);
          filePath = uniqueNewFile(files, sinceMs);
        }
      }

      if (!nativeLog(projectsRoot, filePath, ".jsonl")) return null;
      const sid = params.providerSessionId || basename(filePath, ".jsonl");
      if (basename(filePath, ".jsonl").toLowerCase() !== sid.toLowerCase()) return null;
      const parsed = parseClaudeJsonl(filePath);
      if (parsed.cwd && !sameDirectory(parsed.cwd, params.cwd)) return null;
      return {
        providerSessionId: sid,
        transcriptPath: filePath,
        turns: parsed.turns,
      };
    }

    if (params.providerId === "codex") {
      const sessionsRoot = join(params.env?.CODEX_HOME || process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
      let filePath = params.knownTranscriptPath;
      if (!filePath && existsSync(sessionsRoot)) {
        const files = listFilesRecursive(sessionsRoot, (f) => f.endsWith(".jsonl"), 4);
        if (params.providerSessionId) {
          const id = params.providerSessionId.toLowerCase();
          filePath = files.find(f => {
            const name = basename(f, ".jsonl").toLowerCase();
            return name === id || name.endsWith("-" + id);
          });
        } else {
          filePath = uniqueWorkspaceLog(files, sinceMs, params.cwd, true);
        }
      }
      if (!nativeLog(sessionsRoot, filePath, ".jsonl")) return null;
      const parsed = parseCodexJsonl(filePath, params.currentTurn);
      if (parsed.cwd && !sameDirectory(parsed.cwd, params.cwd)) return null;
      if (params.providerSessionId && parsed.sessionId && params.providerSessionId !== parsed.sessionId) return null;
      const fallbackUuid = basename(filePath, ".jsonl").match(
        /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
      )?.[1];
      const sid = params.providerSessionId || parsed.sessionId || fallbackUuid || basename(filePath, ".jsonl");
      return {
        providerSessionId: sid,
        transcriptPath: filePath,
        turns: parsed.turns,
        contextUsage: parsed.cwd && parsed.sessionId && parsed.sessionId === params.providerSessionId ? parsed.usage : undefined,
      };
    }

    if (params.providerId === "gemini") {
      const geminiRoot = join(params.env?.GEMINI_CLI_HOME || process.env.GEMINI_CLI_HOME || homedir(), ".gemini", "tmp");
      let filePath = params.knownTranscriptPath;
      if (!filePath && existsSync(geminiRoot)) {
        const files = listFilesRecursive(
          geminiRoot,
          (f) => basename(f).startsWith("session-") && f.endsWith(".json"),
          4
        );
        if (params.providerSessionId) {
          filePath = files.find((f) => {
            try {
              const raw = readFileSync(f, "utf8");
              return JSON.parse(raw)?.sessionId === params.providerSessionId;
            } catch {
              return false;
            }
          });
        } else {
          filePath = uniqueWorkspaceLog(files, sinceMs, params.cwd, false);
        }
      }
      if (!nativeLog(geminiRoot, filePath, ".json")) return null;
      const projectRoot = join(dirname(dirname(filePath)), ".project_root");
      if (existsSync(projectRoot) && !sameDirectory(readFileSync(projectRoot, "utf8").trim(), params.cwd)) return null;
      const parsed = parseGeminiSessionJson(filePath);
      if (!parsed.sessionId || (params.providerSessionId && parsed.sessionId !== params.providerSessionId)) return null;
      const sid = parsed.sessionId;
      return {
        providerSessionId: sid,
        transcriptPath: filePath,
        turns: parsed.turns,
      };
    }

    return resolveCatalogTranscript({ ...params, sinceMs });
  }
}
