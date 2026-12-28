import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withClaudePrompt } from "../adapters/claudePrompt.js";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { userInput } from "./followUp.js";
import { legacyChatText, nativePrompt, nativeUserText } from "./nativePrompt.js";

let root: string | undefined;
let server: FlowServerHandle | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 6 });
  root = undefined;
});

it("keeps the full user prompt and exact project instructions even when quoting a previous handoff", () => {
  const prompt = "请复核\n\n[Flow User Request]\n继续";
  const systemPrompt = "工程规则\n\n[Flow User Request]\n例子\n\n[Flow User Request #1]\n例子二";
  const input = nativePrompt({ systemPrompt, prompt });
  expect(input).toContain(systemPrompt);
  expect(nativeUserText(input)).toBe(prompt);
  expect(nativeUserText(input.replaceAll("\n", "\r\n"))).toBe(prompt.replaceAll("\n", "\r\n"));
  expect(nativePrompt({ prompt })).toBe(prompt);
  for (const content of [prompt, "引用\n" + input, "[Flow System Instructions]\n保留未完成的文本",
    "[Flow System Instructions #3]\n说明\n\n[Flow User Request]\n普通文本"]) {
    expect(nativeUserText(content)).toBe(content);
  }
});

it("matches legacy Bot and ticket prefixes only against an existing local message", () => {
  const local = new Map([["user::继续\n\n请检查", 1]]);
  const system = "检查文档\n保持简洁";
  const legacy = system + "\n\n[项目共享记忆规则 · 说明]\n- 规则\n\n[Flow 单子执行上下文]\n标题\n\n继续\n\n请检查";
  expect(legacyChatText(legacy, local, system)).toBe("继续\n\n请检查");
  expect(legacyChatText(legacy, new Map(), system)).toBe(legacy);
  expect(legacyChatText("参考备注\n\n继续\n\n请检查", local, system)).toBe("参考备注\n\n继续\n\n请检查");
});

it.each(["gemini", "codex"] as const)("syncs new and legacy %s conversations without duplicating local turns", async providerId => {
  root = mkdtempSync(join(tmpdir(), "flow-native-prompt-"));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  vi.stubEnv("CODEX_HOME", root);
  vi.stubEnv("GEMINI_CLI_HOME", root);
  server = await createFlowServer({ dataDir: root, port: 0 });
  const { mainWorktree } = await server.executeCommand({ type: "project.import", repoPath: cwd });
  const now = new Date().toISOString();
  const id = "same-thread";
  server.store.insertAgentSession({
    id, projectId: mainWorktree.projectId, worktreeId: mainWorktree.id, title: "test", providerId, providerSessionId: id,
    status: "idle", surface: "chat", policy: "ask", createdAt: now, updatedAt: now,
  });
  for (const message of ["旧问题", "继续"]) server.store.insertSessionMessage(userInput(id, message, []));
  const legacy = providerId === "gemini" ? "[Flow 当前状态提示]\n旧规则\n\n旧问题" :
    "[System Instructions]\n旧规则\n\n[User Request]\n旧问题";
  const wrapped = nativePrompt({ systemPrompt: "旧项目规则", prompt: "继续" });
  const rows = [["user", legacy], ["user", wrapped], ["user", "继续"], ["assistant", wrapped],
    ["user", nativePrompt({ prompt: "在终端中的新问题", systemPrompt: "新项目规则" })]];
  if (providerId === "codex") {
    mkdirSync(join(root, "sessions"));
    writeFileSync(join(root, "sessions", id + ".jsonl"), [
      { type: "session_meta", payload: { id, cwd } },
      ...rows.map(([role, text]) => ({ type: "response_item", payload: { role, type: "message", content: [{ text }] } })),
    ].map(r => JSON.stringify(r)).join("\n"));
  } else {
    const dir = join(root, ".gemini", "tmp", "project", "chats");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "session-test.json"), JSON.stringify({
      sessionId: id, messages: rows.map(([role, text]) => ({ type: role === "assistant" ? "gemini" : "user", content: [{ text }] })),
    }));
  }
  expect(server.sessions.syncTranscriptFromDisk(id).importedCount).toBe(3);
  expect(server.sessions.syncTranscriptFromDisk(id).importedCount).toBe(0);
  expect(server.sessions.listMessages(id).map(m => m.content)).toEqual(["旧问题", "继续", "继续", wrapped, "在终端中的新问题"]);
});

it.each([false, true])("keeps Windows Claude multiline instructions out of cmd.exe and cleans up (failure=%s)", async fail => {
  const instructions = "请检查说明\n含引号 \"样本\"、&、%PATH% 和多行\r\n" + "长文本".repeat(5000);
  let path = "";
  const run = withClaudePrompt(instructions, async args => {
    expect(args[0]).toBe("--append-system-prompt-file");
    path = args[1];
    expect(readFileSync(path, "utf8")).toBe(instructions);
    if (fail) throw new Error("launch interrupted");
    return "ok";
  }, "win32");
  if (fail) await expect(run).rejects.toThrow("launch interrupted");
  else await expect(run).resolves.toBe("ok");
  expect(path).not.toBe("");
  expect(existsSync(path)).toBe(false);
});
