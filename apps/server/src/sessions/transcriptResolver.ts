import { closeSync, existsSync, openSync, readSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { AgentProviderId, SessionToolEvent } from "@flow/shared";

export interface ParsedTranscriptTurn {
  externalId: string;
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  toolEvents: SessionToolEvent[];
  timestamp: string;
}

export interface ResolvedTranscript {
  providerSessionId: string;
  transcriptPath: string;
  turns: ParsedTranscriptTurn[];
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

// Native CLI logs are shared by all windows on this machine. A new terminal
// with no thread ID must never import another project's newest conversation.
function uniqueWorkspaceLog(files: string[], sinceMs: number, cwd: string, codex: boolean) {
  const candidates = files.filter((file) => {
    try {
      if (statSync(file).birthtimeMs < sinceMs) return false;
      if (!codex) {
        const root = readFileSync(join(dirname(dirname(file)), ".project_root"), "utf8").trim();
        return Boolean(root) && resolve(root) === resolve(cwd);
      }
      const fd = openSync(file, "r");
      try {
        const buffer = Buffer.alloc(64 * 1024);
        const length = readSync(fd, buffer, 0, buffer.length, 0);
        const header = buffer.toString("utf8", 0, length).split("\n", 1)[0];
        const raw = header.match(/"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/)?.[1];
        return Boolean(raw && header.includes('"session_meta"') && resolve(JSON.parse(raw)) === resolve(cwd));
      } finally {
        closeSync(fd);
      }
    } catch {
      return false;
    }
  });
  return candidates.length === 1 ? candidates[0] : undefined;
}

function parseClaudeJsonl(filePath: string): ParsedTranscriptTurn[] {
  const turns: ParsedTranscriptTurn[] = [];
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean);
  lines.forEach((line, idx) => {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const type = String(obj.type || "");
      if (type !== "user" && type !== "assistant") return;
      if (obj.isMeta) return;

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
            toolEvents.push({
              id: String(b.id || `tool-${idx}`),
              name: String(b.name || "tool"),
              summary: JSON.stringify(b.input ?? {}).slice(0, 140),
              status: "done",
            });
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
  return turns;
}

function parseCodexJsonl(filePath: string): { sessionId?: string; turns: ParsedTranscriptTurn[] } {
  const turns: ParsedTranscriptTurn[] = [];
  let sessionId: string | undefined;
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean);

  lines.forEach((line, idx) => {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const type = String(obj.type || "");
      const payload = (obj.payload ?? {}) as Record<string, unknown>;

      if (type === "session_meta" && typeof payload.id === "string") {
        sessionId = payload.id;
        return;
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
        if (!text.trim()) return;
        turns.push({
          externalId: String(payload.id || `codex-${idx}`),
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
  return { sessionId, turns };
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

function parseGeminiSessionJson(filePath: string): { sessionId?: string; turns: ParsedTranscriptTurn[] } {
  try {
    const data = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    const sessionId = typeof data.sessionId === "string" ? data.sessionId : undefined;
    const messages = Array.isArray(data.messages) ? data.messages : [];
    const turns: ParsedTranscriptTurn[] = [];
    messages.forEach((raw, idx) => {
      const m = raw as Record<string, unknown>;
      const role = m.type === "user" ? "user" : m.type === "gemini" ? "assistant" : null;
      if (!role || typeof m.content !== "string") return;
      turns.push({
        externalId: String(m.id || `gemini-${idx}`),
        role,
        content: m.content,
        toolEvents: [],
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

  resolveAndParse(params: {
    providerId: AgentProviderId;
    cwd: string;
    providerSessionId?: string;
    knownTranscriptPath?: string;
    cliStartedAt?: string;
  }): ResolvedTranscript | null {
    if (!params.providerSessionId && !params.knownTranscriptPath && !params.cliStartedAt) return null;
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
      if (!filePath || !existsSync(filePath)) return null;
      const sid = params.providerSessionId || basename(filePath, ".jsonl");
      return {
        providerSessionId: sid,
        transcriptPath: filePath,
        turns: parseMockJsonl(filePath),
      };
    }

    if (params.providerId === "claude") {
      const projectsRoot = join(homedir(), ".claude", "projects");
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
          const files = listFilesRecursive(searchRoot, (f) => f.endsWith(".jsonl"), 1);
          filePath = uniqueNewFile(files, sinceMs);
        }
      }

      if (!filePath || !existsSync(filePath)) return null;
      const sid = params.providerSessionId || basename(filePath, ".jsonl");
      return {
        providerSessionId: sid,
        transcriptPath: filePath,
        turns: parseClaudeJsonl(filePath),
      };
    }

    if (params.providerId === "codex") {
      const sessionsRoot = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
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
      if (!filePath || !existsSync(filePath)) return null;
      const parsed = parseCodexJsonl(filePath);
      if (params.providerSessionId && parsed.sessionId && params.providerSessionId !== parsed.sessionId) return null;
      const fallbackUuid = basename(filePath, ".jsonl").match(
        /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
      )?.[1];
      const sid = params.providerSessionId || parsed.sessionId || fallbackUuid || basename(filePath, ".jsonl");
      return {
        providerSessionId: sid,
        transcriptPath: filePath,
        turns: parsed.turns,
      };
    }

    if (params.providerId === "gemini") {
      const geminiRoot = join(homedir(), ".gemini", "tmp");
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
      if (!filePath || !existsSync(filePath)) return null;
      const parsed = parseGeminiSessionJson(filePath);
      if (params.providerSessionId && parsed.sessionId !== params.providerSessionId) return null;
      const sid = params.providerSessionId || parsed.sessionId || basename(filePath, ".json");
      return {
        providerSessionId: sid,
        transcriptPath: filePath,
        turns: parsed.turns,
      };
    }

    return null;
  }
}
