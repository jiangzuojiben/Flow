import { spawn as nodeSpawn, type SpawnOptionsWithoutStdio } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentStreamEvent, ChatImage } from "@flow/shared";
import type { AgentTurnRequest } from "./types.js";
import { ClaudeCliAdapter, CodexCliAdapter, GeminiCliAdapter } from "./cliAdapters.js";

const launch = vi.hoisted(() => vi.fn());
vi.mock("cross-spawn", () => ({ spawn: launch }));

// Exercise the actual pipes, line decoder and shutdown handling with a
// deterministic child process. These tests never contact a model provider.
const request: AgentTurnRequest = {
  sessionId: "local", cwd: process.cwd(), providerId: "codex", policy: "plan_readonly",
  prompt: "看一下这个文件\n不需要改动。", model: "local-test",
};
const png: ChatImage = {
  mime: "image/png", name: "preview.png",
  base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=",
};
const events: AgentStreamEvent[] = [];
const emit = (event: AgentStreamEvent) => { events.push(event); };

function fixture(rows: unknown[], exit = 0, expected = request.prompt) {
  launch.mockImplementationOnce((_binary: string, args: string[], options: SpawnOptionsWithoutStdio) => {
    for (const [i, arg] of args.entries()) {
      if (arg === "--image") expect(readFileSync(args[i + 1]).toString("base64")).toBe(png.base64);
    }
    const output = rows.map(row => JSON.stringify(row)).join("\r\n");
    return nodeSpawn(process.execPath, ["-e", `
      let text = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", s => text += s);
      process.stdin.on("end", () => {
        if (text !== ${JSON.stringify(expected)}) { console.error("wrong stdin"); process.exit(5); }
        const out = ${JSON.stringify(output)};
        process.stdout.write(out.slice(0, 8));
        process.stdout.write(out.slice(8));
        process.exitCode = ${exit};
      });
    `], options);
  });
}

afterEach(() => { launch.mockReset(); events.length = 0; });

describe("local CLI handoff", () => {
  it("projects incremental Codex exec snapshots once, including the last suffix", async () => {
    fixture([
      { type: "turn.started" },
      { type: "item.started", item: { type: "reasoning", id: "r" } },
      { type: "item.updated", item: { type: "reasoning", id: "r", text: "读取" } },
      { type: "item.completed", item: { type: "reasoning", id: "r", text: "读取入口" } },
      { type: "item.updated", item: { type: "agent_message", id: "a", text: "找到", phase: "commentary" } },
      { type: "item.completed", item: { type: "agent_message", id: "a", text: "找到了" } },
      { type: "item.updated", item: { type: "agent_message", id: "b", text: "已核对" } },
      { type: "item.completed", item: { type: "agent_message", id: "b", text: "已核对", phase: "final_answer" } },
    ]);
    const result = await new CodexCliAdapter().runTurn(request, emit, new AbortController().signal);
    expect(result).toMatchObject({ outputText: "找到了\n已核对", thinkingText: "读取入口" });
    expect(events.filter(e => e.type === "text_delta").map(e => e.text).join("")).toBe(result.outputText);
    expect(events.filter(e => e.type === "text_delta").map(e => e.item?.phase))
      .toEqual(["commentary", "commentary", undefined, "final_answer"]);
    expect(events.filter(e => e.type === "thinking_delta").map(e => e.text).join("")).toBe(result.thinkingText);
    expect(events).toContainEqual({ type: "turn_progress", progress: "thinking" });
  });

  it("passes Codex sandbox, effort and attachments on resume and consumes a partial final line", async () => {
    fixture([
      { type: "thread.started", thread_id: "thread-1" },
      { type: "item.started", item: { type: "command_execution", id: "cmd", command: "git status" } },
      { type: "item.completed", item: { type: "command_execution", id: "cmd", exit_code: 1, aggregated_output: "failed" } },
      { type: "item.completed", item: { type: "agent_message", text: "操作完成" } },
    ], 0, "[Flow System Instructions]\n本地评审\n\n[Flow User Request]\n" + request.prompt);
    const adapter = new CodexCliAdapter();
    const result = await adapter.runTurn({
      ...request, images: [png], providerSessionId: "thread-1", effort: "high", systemPrompt: "本地评审",
    }, emit, new AbortController().signal);
    const [command, args, options] = launch.mock.calls[0];
    expect(command).toBe("codex");
    expect(args).toEqual(["exec", "-s", "read-only", "resume", "--image", expect.stringMatching(/0\.png$/),
      "--json", "--skip-git-repo-check", "-m", "local-test", "--effort", "high", "thread-1", "-"]);
    expect(options).toMatchObject({ cwd: request.cwd, shell: false });
    expect(existsSync(args[5])).toBe(false);
    expect(result).toMatchObject({ outputText: "操作完成", providerSessionId: "thread-1", exitCode: 0 });
    expect(events[1]).toMatchObject({ tool: { id: "cmd", status: "running" } });
    expect(events[2]).toMatchObject({ tool: { id: "cmd", status: "error", outputPreview: "failed" } });
    expect(adapter.buildInteractiveCliCommand({ ...request, providerSessionId: "thread-1", effort: "high" }).command)
      .toMatch(/model_reasoning_effort=high.*-s read-only -a never resume thread-1/);
  });

  it("projects file changes, checklist updates and MCP status without copying tool inputs", async () => {
    fixture([
      { type: "item.completed", item: { type: "file_change", id: "file", changes: [
        { path: "src/新文件.ts", kind: "add" }, { path: "a.md", kind: { type: "delete" } },
      ] } },
      { type: "item.updated", item: { type: "todo_list", id: "plan", items: [
        { text: "检查", completed: true }, { text: "测试", completed: false },
      ] } },
      { type: "item.completed", item: { type: "mcp_tool_call", id: "tool", server: "docs", tool: "read",
        arguments: { key: "private-value" }, status: "failed" } },
      { type: "item.completed", item: { type: "agent_message", text: "已完成" } },
    ]);
    await new CodexCliAdapter().runTurn(request, emit, new AbortController().signal);
    expect(events[0]).toMatchObject({ tool: { files: [
      { path: "src/新文件.ts", action: "add" }, { path: "a.md", action: "delete" },
    ] } });
    expect(events[1]).toMatchObject({ tool: { status: "running", summary: "1 / 2" } });
    expect(events[2]).toMatchObject({ tool: { summary: "docs · read", status: "error" } });
    expect(JSON.stringify(events)).not.toContain("private-value");
  });

  it("reports failed turns even after output and cleans temporary inputs", async () => {
    fixture([{ type: "item.completed", item: { type: "agent_message", text: "部分结果" } },
      { type: "turn.failed", error: { message: "测试异常" } }], 1);
    await expect(new CodexCliAdapter().runTurn({ ...request, images: [png] }, emit, new AbortController().signal))
      .rejects.toThrow("测试异常");
    expect(existsSync(launch.mock.calls[0][1][4])).toBe(false);
    expect(events.some(e => e.type === "turn_done")).toBe(false);
  });

  it("can stop an in-progress child, and ignores output after cancellation", async () => {
    const controller = new AbortController();
    launch.mockImplementationOnce((_binary, _args, options) => nodeSpawn(process.execPath, ["-e",
      'console.log(JSON.stringify({type:"thread.started",thread_id:"test"})); setInterval(() => {}, 5000);'], options));
    const pending = new CodexCliAdapter().runTurn(request, event => {
      emit(event);
      if (event.type === "session_init") controller.abort();
    }, controller.signal);
    await expect(pending).rejects.toThrow(/aborted/);
    expect(events).toEqual([{ type: "session_init", providerSessionId: "test" }]);
    await expect(new CodexCliAdapter().runTurn(request, emit, controller.signal)).rejects.toThrow(/before start/);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("keeps Claude partial text once and links its tool result", async () => {
    fixture([
      { type: "stream_event", session_id: "cc", event: { type: "content_block_delta", delta: { type: "text_delta", text: "OK" } } },
      { type: "assistant", message: { content: [{ type: "text", text: "OK" }, { type: "tool_use", id: "call", name: "Read", input: {file_path: "README.md"} }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call", content: "contents" }] } },
      { type: "result", result: "OK" },
    ]);
    const result = await new ClaudeCliAdapter().runTurn({ ...request, providerId: "claude" }, emit, new AbortController().signal);
    expect(result).toMatchObject({ outputText: "OK", providerSessionId: "cc" });
    expect(events.find(e => e.type === "tool_activity")).toMatchObject({ tool: { files: [{path: "README.md", action: "read"}] } });
    expect(events.filter(e => e.type === "tool_activity").at(-1)).toMatchObject({ tool: { id: "call", status: "done" } });
  });

  it("tracks Gemini session IDs and streamed response fragments", async () => {
    fixture([
      { type: "init", session_id: "gemini-1" },
      { type: "message", role: "assistant", content: "已" },
      { type: "message", role: "assistant", content: "检查" },
    ]);
    const result = await new GeminiCliAdapter().runTurn({ ...request, providerId: "gemini" }, emit, new AbortController().signal);
    expect(result).toMatchObject({ outputText: "已检查", providerSessionId: "gemini-1" });
    expect(launch.mock.calls[0][1]).toContain("plan");
  });
});
