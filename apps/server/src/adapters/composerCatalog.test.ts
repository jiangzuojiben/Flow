import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { cliPrompt, discoverComposerCatalog, reportedCatalog } from "./composerCatalog.js";
import { nativePrompt } from "../sessions/nativePrompt.js";

let temp: string, root: string, server: FlowServerHandle | undefined;
beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), "flow-catalog-"));
  vi.stubEnv("USERPROFILE", temp);
  vi.stubEnv("HOME", temp);
  root = join(temp, "work");
  mkdirSync(root);
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.unstubAllEnvs();
  rmSync(temp, { force: true, recursive: true, maxRetries: 6, retryDelay: 100 });
});
function put(path: string, body = "private body") {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  return file;
}

describe("workspace composer discovery", () => {
  it("uses only the current agent's project roots and handles missing folders and same-name origins", async () => {
    expect(await discoverComposerCatalog(root, "claude")).toEqual({ entries: [], partial: false });
    put(".claude/commands/write.md", "---\ndescription: 写入内容\n---\n!invalid-command");
    put(".claude/skills/write/SKILL.md");
    put(".claude/skills/private/SKILL.md", "---\nuser-invocable: false # internal\n---\n");
    put(".claude/skills/invalid/SKILL.md", "---\nname: write --option\n---");
    put(".claude/commands/run.cmd");
    put(".agents/skills/shared/SKILL.md", "\uFEFF---\r\nname: '检查-2' # name\r\n---\r\n");
    put(".codex/skills/codex/SKILL.md", "---\nname: 检查-2\n---");
    put(".gemini/commands/release.toml", 'prompt = "hidden"');
    put(".pi/prompts/custom.md");
    const claude = await discoverComposerCatalog(root, "claude", reportedCatalog("claude", ["write"]));
    expect(claude).toEqual({ partial: false, entries: [
      { kind: "command", token: "/write", description: "写入内容", source: "当前会话 · .claude/commands" },
      { kind: "skill", token: "/write", source: ".claude/skills" },
    ] });
    expect((await discoverComposerCatalog(root, "codex")).entries).toEqual([
      { kind: "skill", token: "$检查-2", source: ".codex/skills · .agents/skills" },
    ]);
    expect((await discoverComposerCatalog(root, "pi")).entries.map(e => e.token)).toEqual(["/custom", "/skill:检查-2"]);
    expect((await discoverComposerCatalog(root, "gemini")).entries.map(e => e.token)).toEqual(["/release", "/检查-2"]);
    expect((await discoverComposerCatalog(root, "mock")).entries).toEqual([]);
  });

  it("skips linked directories, hard links, oversized or invalid headers and keeps good siblings", async () => {
    const outside = join(temp, "outside");
    mkdirSync(join(outside, "external"), { recursive: true });
    const privateFile = join(outside, "external", "SKILL.md");
    writeFileSync(privateFile, "---\nname: external\n---");
    put(".claude/commands/good.md");
    symlinkSync(outside, join(root, ".claude", "skills"), "junction");
    linkSync(privateFile, join(root, ".claude", "commands", "link.md"));
    put(".claude/commands/large.md", "x".repeat(1_048_577));
    put(".claude/commands/unfinished.md", "---\n" + "x".repeat(4096) + "\n---");
    put(".claude/commands/binary.md", "content\0");
    expect(await discoverComposerCatalog(root, "claude")).toEqual({
      entries: [{ kind: "command", token: "/good", source: ".claude/commands" }], partial: true,
    });
    expect(readFileSync(privateFile, "utf8")).toBe("---\nname: external\n---");
  });

  it("isolates provider-specific roots and uses the matching skill invocation syntax", async () => {
    const providers = [
      ["claude", ".claude", "/"], ["codex", ".codex", "$"], ["kiro", ".kiro", "/"],
      ["opencode", ".opencode", "/"], ["opencode2", ".opencode", "/"], ["cursor", ".cursor", "/"],
      ["pi", "", "/skill:"], ["omp", ".omp", "/skill:"], ["aug", ".augment", "/skill:"],
      ["antigravity", "", "/"], ["grok", ".grok", "/"], ["copilot", ".github", "/"],
      ["dsh", ".dsh", "/"], ["droid", ".factory", "/"], ["qwen-code", ".qwen", "/"],
      ["codebuddy", ".codebuddy", "/"], ["devin", "", "/"],
    ] as const;
    put(".agents/skills/common/SKILL.md");
    for (const [, folder] of providers) if (folder) put(folder + "/skills/local/SKILL.md");
    for (const [id, folder, prefix] of providers) {
      const catalog = await discoverComposerCatalog(root, id);
      const expected = [];
      if (id !== "claude" && id !== "kiro") {
        expected.push({ kind: "skill", token: prefix + "common", source: ".agents/skills" });
      }
      if (folder) expected.push({ kind: "skill", token: prefix + "local", source: folder + "/skills" });
      expect(catalog.entries, id).toEqual(expected);
    }
    expect((await discoverComposerCatalog(root, "kimi")).entries.map(e => e.token)).toEqual(["/common"]);
  });

  it("bounds the file walk and reports truncation", async () => {
    for (let i = 0; i < 100; i++) put(".cursor/commands/check-" + i + ".md");
    const catalog = await discoverComposerCatalog(root, "cursor");
    expect(catalog.partial).toBe(true);
    expect(catalog.entries).toHaveLength(96);
  });

  it("combines project and global metadata without exposing prompts, unrelated providers or links", async () => {
    put(".agents/workflows/plan.md", "---\ndescription: 制定计划\n---\nprivate body");
    put("../.gemini/antigravity/global_workflows/plan.md", "---\ndescription: 全局计划\n---");
    put("../.gemini/antigravity/skills/check/SKILL.md", "---\nname: check\ndescription: >-\n  检查代码\n  并报告\n---\nprivate");
    put("../.gemini/commands/release.toml", 'description = "发布流程"\nprompt = "private"');
    put("../.codex/skills/lint/SKILL.md");
    put("../.claude/commands/review.md");
    mkdirSync(join(temp, ".antigravity"));
    symlinkSync(join(temp, ".claude", "commands"), join(temp, ".antigravity", "commands"), "junction");
    const catalog = await discoverComposerCatalog(root, "antigravity", [], temp);
    expect(catalog).toEqual({ partial: true, entries: [
      { kind: "command", token: "/plan", source: ".agents/workflows · ~/.gemini/antigravity/global_workflows", description: "制定计划" },
      { kind: "skill", token: "/check", source: "~/.gemini/antigravity/skills", description: "检查代码 并报告" },
    ] });
    expect((await discoverComposerCatalog(root, "gemini", [], temp)).entries).toEqual([
      { kind: "command", token: "/release", description: "发布流程", source: "~/.gemini/commands" },
    ]);
    expect((await discoverComposerCatalog(root, "codex", [], temp)).entries.map(e => e.token)).toEqual(["$lint"]);
    const req = { sessionId: "chat", providerId: "antigravity", policy: "ask", cwd: root,
      interactiveChat: true, systemPrompt: "project context", prompt: "/plan 对比两个方案" } as const;
    expect(await cliPrompt(req)).toBe(req.prompt);
    expect(await cliPrompt({ ...req, prompt: "/unknown" })).toBe(nativePrompt({ ...req, prompt: "/unknown" }));
    expect(await cliPrompt({ ...req, interactiveChat: false })).toBe(nativePrompt(req));
    expect(await cliPrompt({ ...req, prompt: "/split x" }, reportedCatalog("antigravity", ["split"]))).toBe("/split x");
    expect(await cliPrompt({ ...req, prompt: "/split x", cachedCommands: reportedCatalog("antigravity", ["split"]) })).toBe("/split x");
  });

  it("only returns bounded, single-line descriptions", () => {
    const commands = reportedCatalog("antigravity", [
      { name: "plan", description: "Make\n\u202ea plan", _meta: { path: "private" } },
      { name: "secret", description: "token=hidden" },
      { name: "verbose", description: "a".repeat(500) },
    ]);
    expect(commands.map(e => e.description)).toEqual(["Make a plan", undefined, "a".repeat(240)]);
  });

  it("keeps only bounded, invocable names from provider messages", () => {
    const entries = reportedCatalog("claude", ["write", "write", { name: "skill:valid", description: "hidden", kind: "builtin" },
      "bad\nname", "bad arg", "/help", "..", "bad\u202ename", "A".repeat(97), null, {}], ["not-in-menu"]);
    expect(entries).toEqual([
      { token: "/write", source: "当前会话", kind: "command" },
      { token: "/skill:valid", source: "当前会话", kind: "skill", description: "hidden" },
    ]);
    expect(reportedCatalog("claude", Array.from({ length: 300 }, (_, i) => "cmd" + i))).toHaveLength(128);
  });

  it("recognizes provider-specific skill markers without exposing paths or offering permission shortcuts", async () => {
    const markers = {
      codebuddy: { _meta: { type: "skill" } }, kiro: { _meta: { kiro: { type: "skill" } } },
      copilot: { input: { hint: "instructions for the skill" } }, cursor: { description: "hidden (user skill)" },
      grok: { _meta: { scope: "repo", path: "private" } }, droid: {},
    };
    for (const provider of Object.keys(markers) as (keyof typeof markers)[]) {
      expect(reportedCatalog(provider, [{ name: "review", ...markers[provider] }])).toEqual([
        { kind: "skill", token: "/review", source: "当前会话", ...(provider === "cursor" && { description: "hidden (user skill)" }) },
      ]);
    }
    const reported = reportedCatalog("copilot", ["permissions", "allow-all", "AutoPilot", "normal"]);
    expect((await discoverComposerCatalog(root, "copilot", reported)).entries.map(e => e.token)).toEqual(["/normal"]);
  });
});

describe("session composer discovery", () => {
  it.each(["claude", "antigravity"] as const)("scopes %s commands and shares only ACP metadata with drafts", async providerId => {
    const win = process.platform === "win32";
    const file = join(temp, win ? "offline.cmd" : "offline");
    const script = fileURLToPath(new URL("../../../../scripts/fixtures/agent.mjs", import.meta.url));
    writeFileSync(file, win
      ? '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"' + process.execPath + '" "' + script + '" %* --test-catalog\r\n'
      : '#!/bin/sh\nexec "' + process.execPath + '" "' + script + '" "$@" --test-catalog\n', { mode: 0o755 });
    const log = join(temp, "calls.jsonl");
    vi.stubEnv("TEST_INVOCATIONS", log);
    vi.stubEnv("CODEX_HOME", join(temp, "codex"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(temp, ".claude"));
    server = await createFlowServer({ port: 0, dataDir: join(temp, "runtime") });
    const { executeCommand: cmd, store } = server;
    const { mainWorktree: wt } = await cmd({ type: "project.import", repoPath: root });
    const worktreeId = wt.id;
    await cmd({ type: "agents.update", change: { kind: "profile", id: providerId,
      patch: { command: file, args: "--test-catalog", permission: "ask" } } });
    await cmd({ type: "agents.update", change: { kind: "environment", id: providerId,
      name: "AGENT_TEST_COLOR", value: "private-value" } });
    const snap = () => store.getSnapshot();
    expect(snap().installedAgents.find(a => a.providerId === providerId)?.binaryPath).toBe(file);
    const discovery = { type: "agents.discover" as const, worktreeId, providerId };
    const cold = providerId === "antigravity" ? ["/acp-command", "/plan", "/skill:acp-skill"] : [];
    const draft = await cmd(discovery);
    expect(draft.entries.map(e => e.token)).toEqual(cold);
    if (providerId === "antigravity") {
      expect(draft.entries[0]).toMatchObject({ source: "ACP", description: "检查工作区" });
      expect(snap().installedAgents.find(a => a.providerId === providerId)?.models?.[1].efforts).toEqual(["low", "high"]);
    }
    const { session } = await cmd({ type: "session.create", worktreeId, providerId });
    const current = { ...discovery, sessionId: session.id };
    expect(await cmd(current)).toEqual(draft);
    expect(existsSync(log)).toBe(false);
    await cmd({ type: "session.send", sessionId: session.id, prompt: "离线检查" });
    await vi.waitFor(() => expect(snap().agentApprovals?.length).toBe(1), { timeout: 6000 });
    const calls = readFileSync(log, "utf8");
    const result = await cmd(current);
    expect(result.entries.map(e => [e.token, e.kind])).toEqual(providerId === "claude"
      ? [["/compact", "command"], ["/write", "command"], ["/review", "skill"]]
      : [["/acp-command", "command"], ["/plan", "command"], ["/skill:acp-skill", "skill"]]);
    expect(JSON.stringify(result)).not.toMatch(/private|foreign|hidden/);
    const shared = await cmd(discovery);
    expect(shared.entries.map(e => e.token)).toEqual(cold);
    if (providerId === "antigravity") {
      expect(shared.entries[0]).toMatchObject({ source: "工作区 ACP", description: "检查工作区 [已隐藏]" });
      expect(JSON.stringify(store.db.prepare("SELECT metadata FROM agent_catalog").all())).not.toContain("private");
    }
    await expect(cmd({ ...current, providerId: "mock" })).rejects.toThrow("不符");
    await expect(cmd({ ...current, worktreeId: "missing" })).rejects.toThrow("工作区");
    await expect(cmd({ ...current, sessionId: "missing" })).rejects.toThrow("不符");
    const other = join(temp, "other");
    mkdirSync(other);
    const { mainWorktree } = await cmd({ type: "project.import", repoPath: other });
    await expect(cmd({ ...current, worktreeId: mainWorktree.id })).rejects.toThrow("不符");
    expect(await cmd({ ...discovery, worktreeId: mainWorktree.id })).toEqual(draft);
    expect(readFileSync(log, "utf8")).toBe(calls);
    const request = snap().agentApprovals![0];
    await cmd({ type: "agents.respond", id: request.id, optionId: providerId === "claude" ? "deny" : "no" });
    await vi.waitFor(() => expect(store.getAgentSession(session.id)?.status).toBe("idle"), { timeout: 6000 });
    expect(await cmd(current)).toEqual(result);
    const saved = store.getAgentSession(session.id)!.providerSessionId;
    store.updateAgentSession(session.id, { providerSessionId: "different" });
    expect(await cmd(current)).toEqual(shared);
    store.updateAgentSession(session.id, { providerSessionId: saved });
    expect(await cmd(current)).toEqual(result);
    await cmd({ type: "agents.update", change: { kind: "profile", id: providerId, patch: { enabled: false } } });
    await expect(cmd(current)).rejects.toThrow("不可用");
    await cmd({ type: "agents.update", change: { kind: "profile", id: providerId, patch: { enabled: true } } });
    expect(await cmd(current)).toEqual(draft);
  });
});
