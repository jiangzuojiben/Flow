// Native conversation layouts adapted from Orca v1.4.322's transcript
// importers. MIT, see apps/desktop/public/licenses/Orca.txt.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import type { AgentProviderId } from "@flow/shared";
import type { ParsedTranscriptTurn, ResolvedTranscript } from "./transcriptResolver.js";
import { nativeUserText } from "./nativePrompt.js";

type Entry = Record<string, unknown>;
function obj(value: unknown): Entry {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Entry : {};
}
const str = (v: unknown) => typeof v === "string" ? v : "";
const safeId = (v: string) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/.test(v);
function samePath(a: string, b: string) { return isAbsolute(a) && isAbsolute(b) && relative(a, b) === ""; }
function folders(dir: string) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() && safeId(e.name) ? [e.name] : []);
}
function contained(root: string, path: string) {
  const rel = relative(realpathSync(root), realpathSync(path));
  return rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}
function file(root: string, path: string, maxBytes = 16 * 1024 * 1024) {
  try {
    const stat = lstatSync(path);
    if (stat.isFile() && stat.size <= maxBytes && contained(root, path)) {
      if (/\.zstd$/i.test(path)) return zstdDecompressSync(readFileSync(path), { maxOutputLength: maxBytes }).toString("utf8");
      return readFileSync(path, "utf8");
    }
  } catch { /* A provider may still be writing, moving, or rotating the log. */ }
  return "";
}
function parse(text: string) {
  try { return obj(JSON.parse(text)); } catch { return {}; }
}
function* events(raw: string) {
  for (const line of raw.split(/\r?\n/)) if (line) yield parse(line);
}

interface Search {
  providerId: AgentProviderId;
  cwd: string;
  providerSessionId?: string;
  sinceMs: number;
  env?: NodeJS.ProcessEnv;
}

function home(search: Search, key: string, fallback: string) {
  const dir = search.env?.[key] || process.env[key];
  return dir && isAbsolute(dir) ? dir : join(homedir(), fallback);
}

function history(search: Search, id: string, path: string) {
  const turns: ParsedTranscriptTurn[] = [];
  const timestamp = statSync(path).mtimeMs;
  const add = (role: "user" | "assistant", text: string, time?: unknown) => {
    if (!text.trim()) return;
    const when = typeof time === "number" ? new Date(time).getTime() : Date.parse(str(time));
    const externalId = [search.providerId, id, turns.length, role].join(":");
    turns.push({
      externalId, role, content: role === "user" ? nativeUserText(text.trim()) : text.trim(), toolEvents: [],
      timestamp: new Date(Number.isFinite(when) ? when : timestamp).toISOString(),
    });
  };
  return { add, result: { providerSessionId: id, transcriptPath: path, turns } };
}

// A bare CLI launch has no provider-assigned id yet. Require a unique new
// transcript and an exact cwd match from the provider's own metadata.
function fresh(search: Search, path: string) {
  try { return !!search.providerSessionId || !!search.sinceMs && statSync(path).birthtimeMs >= search.sinceMs; }
  catch { return false; }
}
function antigravity(search: Search): ResolvedTranscript | null {
  const root = join(home(search, "GEMINI_HOME", ".gemini"), "antigravity-cli");
  const brain = join(root, "brain");
  const ids = search.providerSessionId ? [search.providerSessionId] : folders(brain);
  const matches: { id: string; path: string }[] = [];
  let conversations: Entry | undefined;
  for (const id of ids) {
    const logs = join(brain, id, ".system_generated", "logs");
    const full = join(logs, "transcript_full.jsonl");
    const path = existsSync(full) ? full : join(logs, "transcript.jsonl");
    if (!fresh(search, path)) continue;
    const meta = parse(file(root, join(root, "conversations", id + ".meta"), 512 * 1024));
    let cwd = str(meta.cwd);
    if (!cwd) {
      conversations ??= obj(parse(file(root, join(root, "cache", "conversation_metadata.json"))).conversations);
      const uris = obj(obj(conversations[id]).summary).WorkspaceURIs;
      if (Array.isArray(uris) && uris.length) {
        try { cwd = fileURLToPath(str(uris[0])); } catch { continue; }
      }
    }
    if (cwd ? !samePath(cwd, search.cwd) : !search.providerSessionId) continue;
    matches.push({ id, path });
  }
  if (matches.length !== 1) return null;
  const { id, path } = matches[0];
  const raw = file(root, path);
  if (!raw) return null;
  const { add, result } = history(search, id, path);
  for (const row of events(raw)) {
    const content = str(row.content);
    if ((row.source === "USER_EXPLICIT" || row.source === "USER") && (row.type === "USER_INPUT" || row.type === "REQUEST")) {
      add("user", content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i)?.[1] ?? content, row.created_at);
    } else if (row.source === "MODEL" && row.type === "PLANNER_RESPONSE") {
      add("assistant", content, row.created_at);
    }
  }
  return result;
}

function copilot(search: Search): ResolvedTranscript | null {
  const root = join(home(search, "COPILOT_HOME", ".copilot"), "session-state");
  const ids = search.providerSessionId ? [search.providerSessionId] : folders(root);
  let match: ResolvedTranscript | undefined;
  for (const id of ids) {
    const path = join(root, id, "events.jsonl");
    if (!fresh(search, path)) continue;
    const raw = file(root, path);
    if (!raw) continue;
    const rows = events(raw);
    const start = rows.next().value;
    if (start?.type !== "session.start") continue;
    const meta = obj(start.data);
    const context = obj(meta.context);
    const cwd = str(context.cwd || context.gitRoot);
    if ((meta.sessionId && meta.sessionId !== id) || !samePath(cwd, search.cwd)) continue;
    if (match) return null;
    const { add, result } = history(search, id, path);
    for (const row of rows) {
      const data = obj(row.data);
      if (row.type === "user.message" && !str(data.source).toLowerCase().includes("agent"))
        add("user", str(data.content) || (!data.source ? str(data.transformedContent) : ""), row.timestamp);
      if (row.type === "assistant.message") add("assistant", str(data.content), row.timestamp);
    }
    match = result;
  }
  return match ?? null;
}

function kimiFolder(dir: string) {
  const normalized = dir.replaceAll("\\", "/").replace(/\/+$/, "");
  const slug = basename(normalized).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  const key = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  return `wd_${!slug || slug === "." || slug === ".." ? "workspace" : slug}_${key}`;
}

function kimi(search: Search): ResolvedTranscript | null {
  const root = home(search, "KIMI_CODE_HOME", ".kimi-code");
  const index = new Map<string, Entry>();
  for (const entry of events(file(root, join(root, "session_index.jsonl")))) {
    const id = str(entry.sessionId);
    if (safeId(id) && (!search.providerSessionId || id === search.providerSessionId)) index.set(id, entry);
  }
  let match: ResolvedTranscript | undefined;
  for (const [id, entry] of index) {
    const cwd = str(entry.workDir);
    if (!samePath(cwd, search.cwd)) continue;
    const parts = str(entry.sessionDir).replaceAll("\\", "/").split("/").filter(Boolean);
    const bucket = parts.at(-1) === id ? parts.at(-2) : undefined;
    const dir = join(root, "sessions", bucket && safeId(bucket) ? bucket : kimiFolder(cwd), id);
    const state = parse(file(root, join(dir, "state.json"), 1024 * 1024));
    const main = Object.entries(obj(state.agents)).find(([, agent]) => obj(agent).type === "main" && obj(agent).parentAgentId == null);
    const agent = main?.[0] ?? "main";
    if (!safeId(agent)) continue;
    const path = join(dir, "agents", agent, "wire.jsonl");
    if (!fresh(search, path)) continue;
    const raw = file(root, path);
    if (!raw) continue;
    if (match) return null;
    const { add, result } = history(search, id, path);
    let answer = "";
    const flush = () => { add("assistant", answer); answer = ""; };
    for (const row of events(raw)) {
      if (row.type === "context.append_message") {
        const msg = obj(row.message);
        if (msg.role !== "user" || obj(msg.origin).kind !== "user") continue;
        flush();
        add("user", Array.isArray(msg.content) ? msg.content.map(p => str(obj(p).text)).join("") : str(msg.content));
      } else if (row.type === "context.append_loop_event") {
        const event = obj(row.event);
        const part = obj(event.part);
        if (event.type === "content.part" && part.type === "text") answer += str(part.text);
        if (event.type === "step.end") flush();
      }
    }
    flush();
    match = result;
  }
  return match ?? null;
}

function visibleText(content: unknown, user: boolean) {
  if (!Array.isArray(content)) return str(content);
  return content.flatMap(item => {
    if (user && typeof item === "string") return [item];
    const part = obj(item);
    return part.type === "text" || part.type === "output_text" || user && part.type === "input_text" ? [str(part.text)] : [];
  }).join("\n");
}

function dsh(search: Search): ResolvedTranscript | null {
  const root = join(home(search, "DSH_HOME", ".dsh"), "sessions");
  const slug = search.cwd.replace(/[\\/:]+/g, "-").replace(/[^A-Za-z0-9._-]/g, char =>
    "~" + char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")).replace(/^-+/, "") || "root";
  const bucket = join(root, "--" + slug.slice(0, 251) + "--");
  if (!contained(root, bucket)) return null;
  const ids = search.providerSessionId ? [search.providerSessionId] : folders(bucket);
  let match: ResolvedTranscript | undefined;
  for (const id of ids) {
    const dir = join(bucket, id);
    if (!fresh(search, dir) || !contained(root, dir)) continue;
    const files = readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const name = entry.isFile() && /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/i.exec(entry.name);
      if (!name) return [];
      const path = join(dir, entry.name);
      return [{ path, version: Number(name[1] || 0), modified: statSync(path).mtimeMs, compressed: Number(!!name[2]) }];
    });
    // Never fall back to a stale generation if the latest format is newer
    // than our reader or the newest compressed file hasn't finished writing.
    const newest = files.sort((a, b) => b.version - a.version || b.modified - a.modified || b.compressed - a.compressed)[0];
    if (!newest || newest.version > 4) continue;
    const lines = events(file(root, newest.path));
    const header = obj(lines.next().value);
    if (header.type !== "session" || header.id !== id || !samePath(str(header.cwd), search.cwd) ||
        header.origin === "subagent" || Number(header.delegationDepth) > 0 ||
        !Number.isInteger(header.version ?? 0) || Number(header.version) > 4 || Number(header.version) < 0) continue;
    if (match) return null;
    const { result, add } = history(search, id, newest.path);
    for (const row of lines) {
      const data = obj(row.data);
      if (row.type === "user/message" && (!obj(data.source).kind || obj(data.source).kind === "user"))
        add("user", visibleText(data.content, true), row.time);
      if (row.type === "assistant/message") add("assistant", visibleText(obj(data.message).content, false), row.time);
    }
    match = result;
  }
  return match ?? null;
}

// Pi passes an absolute session file to --session, OMP uses its native ID.
// Limit discovery to the selected account and verify the header even when a
// file was supplied explicitly by the child.
function piHistory(search: Search): ResolvedTranscript | null {
  const pi = search.providerId === "pi";
  const account = home(search, "PI_CODING_AGENT_DIR", pi ? ".pi/agent" : ".omp/agent");
  const root = join(account, "sessions");
  const known = search.providerSessionId;
  const candidates: string[] = [];
  if (pi && known) {
    if (!isAbsolute(known) || !known.endsWith(".jsonl")) return null;
    candidates.push(known);
  } else {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const dir = join(root, entry.name);
      const files = entry.isDirectory() ? readdirSync(dir, { withFileTypes: true }) : [entry];
      for (const item of files) {
        if (!item.isFile() || !item.name.endsWith(".jsonl") || known && !item.name.includes(known)) continue;
        const path = join(entry.isDirectory() ? dir : root, item.name);
        if (fresh(search, path)) candidates.push(path);
        if (candidates.length > 16) return null;
      }
    }
  }
  let match: ResolvedTranscript | undefined;
  for (const path of candidates) {
    const lines = events(file(root, path));
    const header = obj(lines.next().value);
    const id = str(header.id);
    if (header.type !== "session" || !safeId(id) || !samePath(str(header.cwd), search.cwd) ||
        !pi && known && known !== id || header.origin === "subagent" || Number(header.delegationDepth) > 0) continue;
    if (match) return null;
    const { result, add } = history(search, pi ? path : id, path);
    for (const row of lines) {
      if (row.type !== "message") continue;
      const msg = obj(row.message);
      if (msg.role === "assistant" || msg.role === "user") {
        add(msg.role, visibleText(msg.content, msg.role === "user"), row.timestamp ?? msg.timestamp);
      }
    }
    match = result;
  }
  return match ?? null;
}

export function resolveCatalogTranscript(search: Search): ResolvedTranscript | null {
  if (search.providerId !== "pi" && search.providerSessionId && !safeId(search.providerSessionId)) return null;
  try {
    switch (search.providerId) {
      case "antigravity": return antigravity(search);
      case "copilot": return copilot(search);
      case "kimi": return kimi(search);
      case "dsh": return dsh(search);
      case "pi": case "omp": return piHistory(search);
    }
  } catch { /* Missing native history is not a reason to guess another conversation. */ }
  return null;
}
