import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeClaudeCwd, TranscriptResolver } from "./transcriptResolver.js";

let root: string;
let cwd: string;
let resolver: TranscriptResolver;
function lines(file: string, ...rows: unknown[]) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
}

describe("CLI history for locally installed agents", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "flow-cli-history-"));
    cwd = join(root, "my project");
    resolver = new TranscriptResolver(root);
  });

  it("restores Gemini text parts and tool state, skipping empty messages and subagents", () => {
    const path = join(root, ".gemini", "tmp", "repo", "chats", "session-one.json");
    const query = { providerId: "gemini" as const, cwd, providerSessionId: "one", env: { GEMINI_CLI_HOME: root } };
    const messages = [
      { type: "user", content: [{ text: "问题" }, { inlineData: { data: "not text" } }, "一"] },
      { type: "gemini", content: "" },
      { type: "gemini", content: [{ text: "分析", thought: true }, { text: "答复" }] },
      { type: "user", content: "expanded prompt", displayContent: [{ text: "问题二" }] },
      { type: "gemini", toolCalls: [{ id: "call", name: "write_file", status: "cancelled" }] },
    ];
    lines(path, { sessionId: "one", messages });
    const turns = resolver.resolveAndParse(query)?.turns;
    expect(turns?.map(t => t.content)).toEqual(["问题一", "答复", "问题二", ""]);
    expect(turns?.at(-1)?.toolEvents).toMatchObject([{ name: "write_file", status: "error" }]);
    lines(path, { sessionId: "one", kind: "subagent", messages });
    expect(resolver.resolveAndParse(query)).toBeNull();
  });

  it("imports only the plan body from Codex without rewriting quoted user input", () => {
    const path = join(root, "sessions", "rollout-local.jsonl");
    const text = "<proposed_plan>\n## Plan\n</proposed_plan>";
    lines(path, { type: "session_meta", payload: { id: "local", cwd } },
      ...["user", "assistant"].map(role => ({ type: "response_item", payload: { role, type: "message", content: [{ text }] } })));
    const record = resolver.resolveAndParse({ providerId: "codex", cwd, providerSessionId: "local", env: { CODEX_HOME: root } });
    expect(record?.turns.map(t => t.content)).toEqual([text, "## Plan"]);
    const cached = { providerId: "codex" as const, cwd, providerSessionId: "local", knownTranscriptPath: path };
    expect(resolver.resolveAndParse({ ...cached, env: { CODEX_HOME: join(root, "someone-else") } })).toBeNull();
    expect(resolver.resolveAndParse({ ...cached, cwd: root, env: { CODEX_HOME: root } })).toBeNull();
    expect(resolver.resolveAndParse({ ...cached, env: { CODEX_HOME: root } })?.turns).toHaveLength(2);
  });

  it("retains Claude tool status without importing subagent records or tool output as user messages", () => {
    const path = join(root, "projects", encodeClaudeCwd(cwd), "local.jsonl");
    lines(path,
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Write", id: "write" }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "write", is_error: true }] } },
      { type: "assistant", isSidechain: true, message: { content: "子任务" } });
    const record = resolver.resolveAndParse({ providerId: "claude", cwd, providerSessionId: "local", env: { CLAUDE_CONFIG_DIR: root } });
    expect(record?.turns).toMatchObject([{ role: "assistant", content: "", toolEvents: [{ id: "write", status: "error" }] }]);
    const search = { providerId: "claude" as const, cwd, env: { CLAUDE_CONFIG_DIR: root }, knownTranscriptPath: path };
    expect(resolver.resolveAndParse({ ...search, providerSessionId: "different" })).toBeNull();
    expect(resolver.resolveAndParse({ ...search, providerSessionId: "../local" })).toBeNull();
    lines(path, { type: "user", cwd: root, message: { content: "其他工作区" } });
    expect(resolver.resolveAndParse({ ...search, providerSessionId: "local" })).toBeNull();
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

  it("prefers the full Antigravity transcript, refusing an ambiguous or unrelated terminal", () => {
    const base = join(root, "antigravity-cli");
    const recent = new Date().toISOString();
    const search = { providerId: "antigravity" as const, cwd, cliStartedAt: recent, env: { GEMINI_HOME: root } };
    const logs = join(base, "brain", "thread-1", ".system_generated", "logs");
    lines(join(logs, "transcript.jsonl"), { source: "MODEL", type: "PLANNER_RESPONSE", content: "compacted" });
    lines(join(logs, "transcript_full.jsonl"),
      { source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>question</USER_REQUEST><system>private</system>", created_at: recent },
      { source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "private" },
      { source: "MODEL", type: "PLANNER_RESPONSE", content: "answer" });
    expect(resolver.resolveAndParse(search)).toBeNull();
    lines(join(base, "cache", "conversation_metadata.json"),
      { conversations: { "thread-1": { summary: { WorkspaceURIs: [pathToFileURL(cwd).href] } } } });
    const resolved = resolver.resolveAndParse(search);
    expect(resolved?.turns.map(t => t.content)).toEqual(["question", "answer"]);
    expect(resolved?.providerSessionId).toBe("thread-1");
    expect(resolver.resolveAndParse({ ...search, cwd: root, providerSessionId: "thread-1" })).toBeNull();
    lines(join(base, "brain", "thread-2", ".system_generated", "logs", "transcript.jsonl"),
      { source: "MODEL", type: "PLANNER_RESPONSE", content: "second" });
    lines(join(base, "conversations", "thread-2.meta"), { cwd });
    expect(resolver.resolveAndParse(search)).toBeNull();
    const again = resolver.resolveAndParse({ ...search, providerSessionId: "thread-1" });
    expect(again?.turns).toEqual(resolved?.turns);
    expect(resolver.resolveAndParse({ ...search, providerSessionId: "../thread-2" })).toBeNull();
  });

  it("uses DSH's latest canonical log, respects workspace escaping and omits generated messages", () => {
    const search = { providerId: "dsh" as const, cwd, cliStartedAt: new Date().toISOString(), env: { DSH_HOME: root } };
    const slug = cwd.replace(/[\\/:]+/g, "-").replace(/[^A-Za-z0-9._-]/g, char =>
      "~" + char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")).replace(/^-+/, "") || "root";
    const bucket = "--" + slug.slice(0, 251) + "--";
    const dir = join(root, "sessions", bucket, "main-1");
    const header = { type: "session", version: 4, cwd, id: "main-1" };
    const question = { type: "user/message", data: { content: [{ type: "input_text", text: "你好" }] } };
    const answer = { type: "assistant/message", data: { message: {
      content: [{ type: "thinking", text: "hidden" }, { type: "text", text: "已检查" }],
    } } };
    lines(join(dir, "session.v1.jsonl"), header, { type: "user/message", data: { content: "old" } });
    lines(join(dir, "..", "other", "session.jsonl"), { ...header, id: "other", origin: "subagent" }, question);
    const content = [header, question, { type: "user/message", data: { source: { kind: "skill" }, content: "private" } }, answer];
    writeFileSync(join(dir, "session.v4.jsonl.zstd"), zstdCompressSync(Buffer.from(content.map(row => JSON.stringify(row)).join("\n"))));
    expect(resolver.resolveAndParse(search)?.turns.map(m => m.content)).toEqual(["你好", "已检查"]);
    expect(resolver.resolveAndParse({ ...search, providerSessionId: "other" })).toBeNull();
    expect(resolver.resolveAndParse({ ...search, cwd: root, providerSessionId: "main-1" })).toBeNull();
    lines(join(dir, "session.v5.jsonl"), { ...header, version: 5 }, answer);
    expect(resolver.resolveAndParse(search)).toBeNull();
  });

  it.each(["pi", "omp"] as const)("resolves %s native messages only from its own sessions directory", providerId => {
    const search = { providerId, cwd, cliStartedAt: new Date().toISOString(), env: { PI_CODING_AGENT_DIR: root } };
    const path = join(root, "sessions", "--bucket--", "date_abc.jsonl");
    const rows = [
      { type: "session", id: "abc", cwd },
      { type: "message", message: { role: "user", content: "task" } },
      { type: "message", message: { role: "toolResult", content: "hidden" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
    ];
    lines(path, ...rows);
    const providerSessionId = providerId === "pi" ? path : "abc";
    expect(resolver.resolveAndParse(search)?.providerSessionId).toBe(providerSessionId);
    expect(resolver.resolveAndParse({ ...search, providerSessionId })?.turns.map(m => m.content)).toEqual(["task", "done"]);
    expect(resolver.resolveAndParse({ ...search, providerSessionId, cwd: root })).toBeNull();
    const external = join(root, "outside.jsonl");
    lines(external, ...rows);
    expect(resolver.resolveAndParse({ ...search, providerSessionId: external })).toBeNull();
    lines(join(root, "sessions", "--bucket--", "date_other.jsonl"), ...rows);
    expect(resolver.resolveAndParse(search)).toBeNull();
  });

  it("uses an exact Copilot session header and omits generated context", () => {
    const search = { providerId: "copilot" as const, cwd, cliStartedAt: new Date().toISOString(), env: { COPILOT_HOME: root } };
    lines(join(root, "session-state", "thread-1", "events.jsonl"),
      { type: "session.start", data: { context: { cwd }, sessionId: "thread-1" } },
      { type: "user.message", data: { source: "agent", content: "not user input" } },
      { type: "user.message", data: { content: "What?", transformedContent: "with hidden context" } },
      { type: "assistant.message", data: { content: "Here." } });
    expect(resolver.resolveAndParse(search)?.turns.map(t => t.content)).toEqual(["What?", "Here."]);
    expect(resolver.resolveAndParse({ ...search, providerSessionId: "thread-2" })).toBeNull();
    expect(resolver.resolveAndParse({ ...search, cwd: root })).toBeNull();
  });

  it("selects the main Kimi agent, reassembles streamed parts, and preserves duplicate questions", () => {
    const search = { providerId: "kimi" as const, cwd, cliStartedAt: new Date().toISOString(), env: { KIMI_CODE_HOME: root } };
    const sessionDir = join(root, "sessions", "wd_flow", "session_123");
    lines(join(root, "session_index.jsonl"), { sessionId: "session_123", workDir: cwd, sessionDir });
    lines(join(sessionDir, "state.json"), { agents: { bg: { type: "sub" }, primary: { type: "main" } } });
    const question = { type: "context.append_message", message: { origin: { kind: "user" }, role: "user", content: [{ text: "继续" }] } };
    const chunk = (text: string) => ({ type: "context.append_loop_event", event: { type: "content.part", part: { type: "text", text } } });
    lines(join(sessionDir, "agents", "primary", "wire.jsonl"),
      { type: "context.append_message", message: { role: "user", content: "reminder" } },
      question, chunk("step "), chunk("one"), { type: "context.append_loop_event", event: { type: "step.end" } },
      question, chunk("step two"));
    const res = resolver.resolveAndParse(search);
    expect(res?.turns.map(t => t.content)).toEqual(["继续", "step one", "继续", "step two"]);
    expect(new Set(res?.turns.map(t => t.externalId))).toHaveLength(4);
    expect(resolver.resolveAndParse({ ...search, cwd: root })).toBeNull();
  });
});
