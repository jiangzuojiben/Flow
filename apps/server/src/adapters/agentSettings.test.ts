import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_CATALOG, AGENT_IDS, DEFAULT_AGENTS, agentCommandPreview, agentPolicy, agentSurface,
  chooseAgent, permissionArgs, splitAgentArgs, supportsImages, type AgentSettings,
} from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { detectInstalledAgentClis } from "./cliHealth.js";
import { buildInteractive } from "./agentLaunch.js";
import { geminiAcpFlag } from "./cliProbe.js";
import { CliUpdates, identifyNpm } from "./cliUpdates.js";
import * as acpCatalog from "./acpCatalog.js";

let runtime: FlowServerHandle | undefined;
const roots: string[] = [];
function temporary() {
  const root = mkdtempSync(join(tmpdir(), "flow-agent-settings-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true, maxRetries: 6, retryDelay: 100 });
});

function fakeProgram(dir: string, name: string) {
  const win = process.platform === "win32";
  const file = join(dir, name + (win ? ".cmd" : ""));
  const script = fileURLToPath(new URL("../../../../scripts/fixtures/agent.mjs", import.meta.url));
  writeFileSync(file, win
    ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return file;
}
async function prepare() {
  const root = temporary();
  const project = join(root, "repo");
  const bin = join(root, "scripts with spaces");
  const log = join(root, "invocations.jsonl");
  const dataDir = join(root, "runtime");
  mkdirSync(project);
  mkdirSync(bin);
  const file = fakeProgram(bin, "test-agent");
  vi.stubEnv("TEST_INVOCATIONS", log);
  vi.stubEnv("CODEX_HOME", join(root, "codex-home"));
  runtime = await createFlowServer({ port: 0, dataDir });
  const server = runtime;
  const cmd = server.executeCommand;
  const { mainWorktree } = await cmd({ type: "project.import", repoPath: project });
  return {
    dataDir, root, file, project, bin, server, cmd, worktreeId: mainWorktree.id,
    snap: () => server.store.getSnapshot(),
    log: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [],
  };
}

describe("local agent discovery and defaults", () => {
  it("only checks the fixed public package for a verified npm launcher and caches successful replies", async () => {
    const root = temporary();
    const path = join(root, "codex.cmd");
    const dir = join(root, "node_modules", "@openai", "codex");
    mkdirSync(dir, { recursive: true });
    const manifest = join(dir, "package.json");
    const pkg = { name: "@openai/codex", version: "1.2.3", bin: { codex: "bin/codex.js" } };
    writeFileSync(manifest, JSON.stringify(pkg));
    writeFileSync(path, '"%dp0%\\node_modules\\@openai\\codex\\other.js" %*');
    expect(await identifyNpm("codex", path)).toBeUndefined();
    writeFileSync(path, '"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*');
    const metadata = await identifyNpm("codex", path);
    expect(metadata).toEqual({ npmPackage: pkg.name, version: "1.2.3" });
    writeFileSync(manifest, JSON.stringify({ ...pkg, name: "another-cli" }));
    expect(await identifyNpm("codex", path)).toBeUndefined();
    const agent = { ...(await detectInstalledAgentClis(DEFAULT_AGENTS, [root])).find(a => a.providerId === "codex")!,
      ...metadata, installed: true };
    const fetcher = vi.fn(async () => Response.json({ name: pkg.name, version: "1.12.0" }));
    vi.stubGlobal("fetch", fetcher);
    const service = new CliUpdates();
    expect(await service.check([{ ...agent, enabled: false }, { ...agent, npmPackage: "other" }], true)).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
    const checks = await Promise.all([service.check([agent], true), service.check([agent], false)]);
    expect(checks[0]).toMatchObject([{ status: "available", installed: "1.2.3", latest: "1.12.0" }]);
    expect(await service.check([{ ...agent, version: "1.12.0" }], false)).toMatchObject([{ status: "current" }]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith("https://registry.npmjs.org/@openai%2Fcodex/latest",
      expect.objectContaining({ credentials: "omit", redirect: "error" }));
    fetcher.mockResolvedValueOnce(Response.json({ name: pkg.name, version: "1.99.0; echo ignored" }));
    expect(await service.check([agent], true)).toMatchObject([{ status: "unavailable" }]);
    fetcher.mockRejectedValueOnce(new Error("offline"));
    expect(await service.check([agent], true)).toMatchObject([{ status: "unavailable" }]);
    service.cancel();
  });

  it("does not contact a registry during discovery, refresh or when reminders are off", async () => {
    const fetcher = vi.fn(async () => { throw new Error("unexpected network"); });
    vi.stubGlobal("fetch", fetcher);
    const { cmd } = await prepare();
    await cmd({ type: "agents.refresh" });
    expect(await cmd({ type: "agents.checkUpdates", manual: false })).toEqual({ releases: [] });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("selects the installed Gemini parser flag without starting a second process, even after an upgrade", async () => {
    const cwd = temporary();
    const dist = join(cwd, "node_modules", "@google", "gemini-cli", "dist");
    mkdirSync(join(dist, "config"), { recursive: true });
    const file = join(cwd, "gemini.cmd");
    writeFileSync(file, '"%dp0%\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*');
    writeFileSync(join(dist, "index.js"), "");
    for (const flag of ["experimental-acp", "acp"]) {
      writeFileSync(join(dist, "config", "config.js"), `program.option('${flag}', {})`);
      expect(await geminiAcpFlag({ file, cwd, env: {} }, new AbortController().signal)).toBe("--" + flag);
    }
  });

  it("distinguishes missing, ACP-only, disabled, aliased and terminal-only programs without executing them", async () => {
    const dir = temporary();
    const marker = join(dir, "probe");
    vi.stubEnv("TEST_INVOCATIONS", marker);
    fakeProgram(dir, "agy");
    fakeProgram(dir, "dsh");
    fakeProgram(dir, "kimi-code");
    fakeProgram(dir, "aider");
    const settings: AgentSettings = { ...DEFAULT_AGENTS, profiles: { kimi: { enabled: false } } };
    const agents = await detectInstalledAgentClis(settings, [dir]);
    const found = agents.filter(a => a.installed);
    expect(found.map(a => a.providerId)).toEqual(["antigravity", "dsh", "aider", "kimi", "mock"]);
    expect(found[1]).toMatchObject({ supportsStructuredChat: true, supportsInteractiveCli: false });
    expect(found[2]).toMatchObject({ supportsStructuredChat: false, supportsInteractiveCli: true });
    expect(found[3].enabled).toBe(false);
    expect(chooseAgent(agents, "kimi", "chat")?.providerId).toBe("antigravity");
    expect(agentSurface(settings, found[2])).toBe("cli");
    expect(agentSurface({ ...settings, surface: "cli" }, found[1])).toBe("chat");
    expect(agentCommandPreview(found[1], settings)).toBe("dsh --profile acp");
    expect(existsSync(marker)).toBe(false);
  });

  it("isolates default host CLI discovery in tests while honoring explicit overrides and search dirs", async () => {
    vi.stubEnv("FLOW_TEST_ISOLATE_HOST_CLIS", "1");
    const isolated = await detectInstalledAgentClis(DEFAULT_AGENTS);
    expect(isolated.filter(a => a.installed).map(a => a.providerId)).toEqual(["mock"]);

    const dir = temporary();
    const override = fakeProgram(dir, "codex");
    const withOverride = await detectInstalledAgentClis({
      ...DEFAULT_AGENTS,
      profiles: { codex: { command: override } },
    });
    expect(withOverride.filter(a => a.installed).map(a => a.providerId)).toEqual(["codex", "mock"]);

    const withExplicitDir = await detectInstalledAgentClis(DEFAULT_AGENTS, [dir]);
    expect(withExplicitDir.filter(a => a.installed).map(a => a.providerId)).toEqual(["codex", "mock"]);

    vi.stubEnv("FLOW_TEST_CLI_SEARCH_DIRS", dir);
    const withAllowlistedDir = await detectInstalledAgentClis(DEFAULT_AGENTS);
    expect(withAllowlistedDir.filter(a => a.installed).map(a => a.providerId)).toEqual(["codex", "mock"]);
  });

  it("resolves global permissions and per-surface fallbacks without losing explicit choices", () => {
    const settings: AgentSettings = {
      ...DEFAULT_AGENTS, permission: "auto", withoutAuto: "ask", profiles: { claude: { permission: "accept-edits" } },
    };
    expect(agentPolicy(settings, "gemini", "chat")).toBe("ask");
    expect(agentPolicy(settings, "claude", "cli")).toBe("accept-edits");
    expect(agentPolicy(settings, "codex", "cli")).toBe("auto");
    expect(permissionArgs("codex", "ask", "cli")).toEqual(["-a", "on-request", "-s", "read-only", "-c", "approvals_reviewer=user"]);
    expect(permissionArgs("kimi", "full-access", "cli")).toEqual(["--auto"]);
    expect(agentPolicy(settings, "kimi", "chat")).toBe("auto");
    expect(agentPolicy(settings, "kimi", "cli")).toBe("ask");
    expect(permissionArgs("kimi", "auto", "cli")).toEqual([]);
    expect(permissionArgs("antigravity", "auto", "cli")).toEqual(["--mode", "auto"]);
    expect(permissionArgs("gemini", "own", "cli")).toEqual([]);
    expect(splitAgentArgs('--dir "C:\\My Projects\\one" --tag \'value $var\' ""')).toEqual([
      "--dir", "C:\\My Projects\\one", "--tag", "value $var", "",
    ]);
    expect(() => splitAgentArgs("--unfinished \"")).toThrow("引号");
    for (const id of AGENT_IDS) {
      const spec = AGENT_CATALOG[id];
      if (id !== "mock") expect(spec.url).toMatch(/^https:\/\//);
      expect(spec.command).toBeTruthy();
      if (spec.chat === "acp") expect(spec.acp).toBeTruthy();
    }
  });

  it("preserves the native resume form of each shell and never guesses missing flags", () => {
    const options = { providerSessionId: "session-id", policy: "own" as const };
    expect(buildInteractive("copilot", options).executable?.args).toEqual(["--resume=session-id"]);
    expect(buildInteractive("muse", options).executable?.args).toEqual(["resume", "session-id"]);
    expect(buildInteractive("dsh", options).executable?.args).toEqual([".", "--backend=dsh", "--resume", "session-id"]);
    expect(buildInteractive("antigravity", { ...options, effort: "high", model: "local" }).executable?.args)
      .toEqual(["--model", "local", "--effort", "high", "--conversation", "session-id"]);
    expect(buildInteractive("omp", options).executable?.args).toEqual(["--resume", "session-id"]);
    expect(() => buildInteractive("claude", { ...options, providerSessionId: "--bad" })).toThrow("标识");
    expect(() => buildInteractive("aug", options)).toThrow("续接");
  });

  it("persists field-level changes, preserves overrides on global edits and refreshes stale binaries", async () => {
    const { cmd, server, file, dataDir, snap, log, worktreeId } = await prepare();
    await Promise.all([
      cmd({ type: "agents.update", change: { kind: "profile", id: "codex",
        patch: { command: file, surface: "chat", permission: "plan_readonly", model: "test", effort: "high" } } }),
      cmd({ type: "agents.update", change: { kind: "defaults", patch: { surface: "cli", preferred: "codex", permission: "own" } } }),
      cmd({ type: "agents.refresh" }),
    ]);
    expect(snap().agentSettings?.revision).toBe(2);
    expect(log()).toEqual([]);
    const { session } = await cmd({ type: "session.create", providerId: "codex", worktreeId });
    expect(session).toMatchObject({ surface: "chat", policy: "plan_readonly", model: "test", effort: "high" });
    await server.close();
    runtime = await createFlowServer({ dataDir, port: 0 });
    const state = () => runtime!.store.getSnapshot();
    expect(state().agentSettings?.profiles.codex?.command).toBe(file);
    expect(state().agentSettings?.surface).toBe("cli");
    await runtime.executeCommand({ type: "agents.update", change: { kind: "profile", id: "codex", patch: { enabled: false } } });
    await expect(runtime.executeCommand({ type: "session.send", sessionId: session.id, prompt: "no" })).rejects.toThrow("停用");
    expect(runtime.sessions.listMessages(session.id)).toHaveLength(0);
    expect(chooseAgent(state().installedAgents, "codex")?.providerId).not.toBe("codex");
    rmSync(file);
    await runtime.executeCommand({ type: "agents.refresh" });
    expect(state().installedAgents.find(a => a.providerId === "codex")?.installed).toBe(false);
    await runtime.executeCommand({ type: "agents.update", change: { kind: "reset", id: "codex" } });
    expect(state().agentSettings?.profiles.codex).toBeUndefined();
    expect(state().agentSessions.find(a => a.id === session.id)?.policy).toBe("plan_readonly");
  });

  it("clears just the selected overrides atomically and refuses stale or unconfirmed permission changes", async () => {
    const { cmd, snap, file } = await prepare();
    const state = () => snap().agentSettings!;
    const id = "codex";
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: {
      command: file, surface: "cli", model: "keep", permission: "plan_readonly",
    } } });
    await cmd({ type: "agents.update", change: { kind: "profile", id: "claude", patch: { permission: "ask" } } });
    await cmd({ type: "agents.update", change: { kind: "defaults", patch: { permission: "full-access" } }, confirmFullAccess: true });
    const follow = { kind: "follow", field: "permission", revision: state().revision } as const;
    await expect(cmd({ type: "agents.update", change: follow })).rejects.toThrow("确认");
    await cmd({ type: "agents.update", change: { kind: "environment", id, name: "PRESERVE", value: "secret" } });
    await expect(cmd({ type: "agents.update", change: follow, confirmFullAccess: true })).rejects.toThrow("已更改");
    expect(state().profiles.claude?.permission).toBe("ask");
    await cmd({ type: "agents.update", change: { ...follow, revision: state().revision }, confirmFullAccess: true });
    expect(state().profiles).toEqual({ codex: { command: file, surface: "cli", model: "keep", envNames: ["PRESERVE"] } });
    await cmd({ type: "agents.update", change: { ...follow, field: "surface", revision: state().revision } });
    expect(state().profiles).toEqual({ codex: { command: file, model: "keep", envNames: ["PRESERVE"] } });
  }, 10000);

  it("only checks the explicitly selected binary without forwarding custom arguments or environment", async () => {
    const { cmd, file, log } = await prepare();
    const id = "antigravity";
    vi.stubEnv("TEST_VERSION", "5.6.7");
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: { command: file, args: "--test-credential-error" } } });
    await cmd({ type: "agents.update", change: { kind: "environment", id, name: "TEST_VERSION", value: "8.9.1" } });
    const check = { type: "agents.version", id, surface: "chat", binaryPath: file } as const;
    await expect(cmd({ ...check, binaryPath: process.execPath })).rejects.toThrow("路径");
    expect(await cmd(check)).toEqual({ version: "1.0.4" });
    expect(log()).toEqual([]);
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: { enabled: false } } });
    await expect(cmd(check)).rejects.toThrow("启用");
  }, 10000);

  it("validates permission intent and rejects ambiguous or unsafe overrides atomically", async () => {
    const { cmd, snap } = await prepare();
    for (const patch of [
      { command: "foo ; echo run" }, { args: "--bad \"" }, { args: "--yolo" }, { args: "--sandbox=danger-full-access" },
      { args: "--dangerously-skip-permissions" }, { args: "--api-key my-secret" }, { args: "-c sandbox_mode=danger-full-access" },
      { args: "--json" }, { args: "--experimental-acp" }, { args: "ok\r\nwrong" },
      { args: "--always-approve" }, { args: "--permission-prompt-tool stdio" }, { args: "--approval-policy=never" },
      { args: "-sdanger-full-access" }, { args: "--session=another" }, { args: "--model=other" },
      { args: "-c 'approval_policy = \"never\"'" },
    ]) {
      await expect(cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch } })).rejects.toThrow();
    }
    for (const name of ["bad key", "__proto__", "FLOW_SERVER_PORT", "DSH_PERMISSION_MODE", "NODE_OPTIONS"]) {
      await expect(cmd({ type: "agents.update", change: { kind: "environment", id: "codex", name, value: "test" } })).rejects.toThrow();
    }
    for (const args of ["--tools bash", "-t write", "--no-mcp", "--fork test"]) {
      await expect(cmd({ type: "agents.update", change: { kind: "profile", id: "pi", patch: { args } } })).rejects.toThrow();
    }
    const change = { kind: "defaults", patch: { permission: "full-access" } } as const;
    await expect(cmd({ type: "agents.update", change })).rejects.toThrow("确认");
    expect(snap().agentSettings).toEqual(DEFAULT_AGENTS);
    await cmd({ type: "agents.update", change, confirmFullAccess: true });
    expect(snap().agentSettings?.permission).toBe("full-access");
  });
});

describe("launch settings and isolated CLI processes", () => {
  it("honors a profile-specific Codex home and keeps credentials out of failure events and snapshots", async () => {
    const { cmd, worktreeId, root, file, server, snap } = await prepare();
    const home = join(root, "custom home");
    mkdirSync(home);
    writeFileSync(join(home, "config.toml"), 'model = "custom-model"\nmodel_reasoning_effort = "high"\n');
    const secret = "flow-fixture-injected-value";
    const id = "codex";
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: { command: file, args: "--test-credential-error" } } });
    await cmd({ type: "agents.update", change: { kind: "environment", id, name: process.platform === "win32" ? "codeX_home" : "CODEX_HOME", value: home } });
    await cmd({ type: "agents.update", change: { kind: "environment", id, name: "AGENT_TEST_KEY", value: secret } });
    await cmd({ type: "agents.refresh" });
    expect(snap().installedAgents.find(a => a.providerId === id)).toMatchObject({ defaultModel: "custom-model", defaultEffort: "high" });
    const { session } = await cmd({ type: "session.create", providerId: id, worktreeId });
    await expect(cmd({ type: "session.update", sessionId: session.id, model: "--bad" })).rejects.toThrow("模型");
    await cmd({ type: "session.send", sessionId: session.id, prompt: "test" });
    await vi.waitFor(() => expect(server.store.getAgentSession(session.id)?.lastError).toContain("[已隐藏]"), { timeout: 5000 });
    expect(JSON.stringify(snap())).not.toContain(secret);
    expect(JSON.stringify(server.sessions.listMessages(session.id))).not.toContain(secret);
  }, 10000);

  it("overrides the local Codex Fast tier in both directions on exec and resume", async () => {
    const { cmd, worktreeId, root, file, log, server } = await prepare();
    const home = join(root, "codex-home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.toml"), 'service_tier = "fast"\nmodel = "local"\nmodel_reasoning_effort = "low"\n');
    await cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch: {
      command: file, permission: "worktree_write",
    } } });
    const { session } = await cmd({ type: "session.create", providerId: "codex", worktreeId, effort: "high" });
    expect(session.fast).toBe(true);
    const sessionId = session.id;
    for (const fast of [true, false]) {
      if (!fast) await cmd({ type: "session.update", sessionId, model: "", fast });
      await cmd({ type: "session.send", sessionId, prompt: "测试" });
      await vi.waitFor(() => expect(server.store.getAgentSession(sessionId)?.status).toBe("idle"), { timeout: 5000 });
    }
    const [start, resume] = log().filter(l => l.args);
    expect(start.args.slice(-5)).toEqual(["--effort", "high", "-c", "service_tier=fast", "-"]);
    expect(resume.args.slice(-8)).toEqual(["-m", "local", "--effort", "low", "-c", "service_tier=default", "offline-session", "-"]);
  });

  it("applies actual arguments, environment and model on chat and PTY launches", async () => {
    const { server, cmd, worktreeId, file, log, project, snap } = await prepare();
    const id = "codex";
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: {
      command: file, args: '--tag "two words"', model: "test-model", effort: "high", permission: "worktree_write",
    } } });
    await cmd({ type: "agents.update", change: { kind: "environment", id, name: "AGENT_TEST_COLOR", value: "hidden-value" } });
    expect(JSON.stringify(snap())).not.toContain("hidden-value");
    expect(log()).toEqual([]);
    const { session } = await cmd({ type: "session.create", providerId: id, worktreeId });
    await cmd({ type: "session.send", sessionId: session.id, prompt: "验证" });
    await vi.waitFor(() => expect(server.store.getAgentSession(session.id)?.status).toBe("idle"), { timeout: 6000 });
    expect(log()[0]).toMatchObject({ cwd: project, test: "hidden-value" });
    expect(log()[0].args).toEqual(["exec", "--tag", "two words", "-s", "workspace-write", "--json", "--skip-git-repo-check", "-m", "test-model", "--effort", "high", "-"]);
    expect(server.sessions.listMessages(session.id).at(-1)?.content).toBe("离线回复 · 验证");
    const { terminal, resumeCommand } = await cmd({ type: "session.switchSurface", sessionId: session.id, targetSurface: "cli" });
    await vi.waitFor(() => expect(server.ptys.getScrollback(terminal!.id)).toContain("Flow offline CLI ready"), { timeout: 6000 });
    expect(log()[1]).toMatchObject({ test: "hidden-value", cwd: project });
    expect(log()[1].args).toEqual(["--tag", "two words", "-m", "test-model", "-c", "model_reasoning_effort=high", "-s", "workspace-write", "resume", "offline-session"]);
    expect(terminal?.launchWarning).toContain("--no-daemon");
    expect(resumeCommand).not.toContain("hidden-value");
    expect(server.ptys.getScrollback(terminal!.id)).not.toContain("hidden-value");
    expect(JSON.stringify(snap())).not.toContain("hidden-value");
    await cmd({ type: "agents.update", change: { kind: "environment", id, name: "AGENT_TEST_COLOR", value: null } });
    expect(snap().agentSettings?.profiles.codex?.envNames).toBeUndefined();
  }, 15000);

  it("applies Codex terminal isolation only when supported and enabled, including the first CLI launch", async () => {
    const { server, cmd, worktreeId, file, log } = await prepare();
    const wrapper = readFileSync(file, "utf8");
    writeFileSync(file, wrapper.replace(process.platform === "win32" ? "@echo off" : "#!/bin/sh",
      process.platform === "win32" ? '@echo off\r\nif "%~1"=="--help" (echo --no-daemon & exit /b 0)'
        : '#!/bin/sh\nif [ "$1" = "--help" ]; then echo --no-daemon; exit 0; fi'));
    await cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch: { command: file } } });
    for (const isolated of [true, false]) {
      if (!isolated) await cmd({ type: "agents.update", change: { kind: "defaults", patch: { codexTerminalIsolation: false } } });
      const { terminal } = await cmd({ type: "session.create", worktreeId, providerId: "codex", surface: "cli" });
      await vi.waitFor(() => expect(server.ptys.getScrollback(terminal!.id)).toContain("Flow offline CLI ready"), { timeout: 6000 });
      expect(terminal?.launchWarning).toBeUndefined();
      expect(log().at(-1)?.args.includes("--no-daemon")).toBe(isolated);
      server.ptys.closeSession(terminal!.id);
    }
  }, 18000);

  it("round-trips every advertised ACP launch with an offline executable", async () => {
    const dir = temporary();
    const executables = new Map<string, string>();
    for (const id of AGENT_IDS) {
      const spec = AGENT_CATALOG[id];
      if (spec.chat !== "acp") continue;
      const [name] = splitAgentArgs(spec.chatCommand || spec.command);
      executables.set(id, fakeProgram(dir, name));
    }
    vi.stubEnv("FLOW_TEST_CLI_SEARCH_DIRS", dir);
    vi.stubEnv("PATH", [dir, process.env.PATH].join(delimiter));
    vi.stubEnv("XAI_API_KEY", undefined);
    vi.stubEnv("GEMINI_HOME", dir);
    vi.stubEnv("KIMI_CODE_HOME", dir);
    vi.stubEnv("DSH_HOME", dir);
    vi.stubEnv("COPILOT_HOME", dir);
    vi.stubEnv("PI_CODING_AGENT_DIR", dir);
    const { cmd, worktreeId, server, log, snap } = await prepare();
    const agents = snap().installedAgents.filter(a => executables.has(a.providerId));
    expect(agents).toHaveLength(22);
    for (const a of agents) {
      const providerId = a.providerId;
      // Never fall through to a real agent from the developer's PATH.
      expect(a.chatBinaryPath || a.binaryPath).toBe(executables.get(providerId));
      if (providerId === "dsh") {
        expect(await cmd({ type: "agents.probeModels", id: providerId, binaryPath: a.chatBinaryPath! })).toEqual({ found: true });
      }
      const { session } = await cmd({ type: "session.create", providerId, worktreeId, surface: "chat" });
      await cmd({ type: "session.send", sessionId: session.id, prompt: "local test" });
      await vi.waitFor(() => expect(snap().agentApprovals?.[0]?.sessionId, providerId).toBe(session.id), { timeout: 6000 });
      const prompt = snap().agentApprovals![0];
      await cmd({ type: "agents.respond", id: prompt.id, optionId: "no" });
      await vi.waitFor(() => expect(server.store.getAgentSession(session.id)?.status, providerId).toBe("idle"), { timeout: 5000 });
      expect(server.sessions.listMessages(session.id).at(-1)?.content).toBe("已取消 src/index.ts");
      expect(supportsImages(providerId, snap().installedAgents.find(a => a.providerId === providerId))).toBe(true);
      expect(log().filter(l => l.args).at(-1).args).toEqual(splitAgentArgs(AGENT_CATALOG[providerId].acp!));
    }
  }, 55000);

  it("uses actual image capability for chat and the queue, and forgets it after replacing the program", async () => {
    const { cmd, file, worktreeId, log, snap } = await prepare();
    const id = "antigravity";
    expect(supportsImages("dsh")).toBe(false);
    const agent = () => snap().installedAgents.find(a => a.providerId === id)!;
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: { command: file, args: "--text-only" } } });
    const { session } = await cmd({ type: "session.create", providerId: id, worktreeId });
    const input = { prompt: "图片", images: [{ name: "example.png", mime: "image/png" as const, base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" }] };
    const sessionId = session.id;
    await cmd({ type: "session.send", sessionId, ...input });
    await vi.waitFor(() => expect(snap().agentSessions.find(s => s.id === sessionId)?.status).toBe("error"), { timeout: 5000 });
    expect(supportsImages(id, agent())).toBe(false);
    expect(log().some(item => item.method === "session/prompt")).toBe(false);
    await expect(cmd({ type: "session.queue", sessionId, operation: { action: "add", ...input } })).rejects.toThrow("图片");
    await expect(cmd({ type: "session.send", sessionId, ...input })).rejects.toThrow("图片");
    expect(log().filter(item => item.args)).toHaveLength(1);
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: { args: null } } });
    expect(agent().supportsImageInput).toBeUndefined();
  }, 10000);

  it("shares an ACP probe and allows immediate retries after failure, timeout or an empty catalog", async () => {
    const { cmd, file, snap } = await prepare();
    const id = "kimi";
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: { command: file } } });
    const probe = { type: "agents.probeModels", id, binaryPath: file } as const;
    await expect(cmd({ ...probe, id: "codex" })).rejects.toThrow("ACP");
    const spy = vi.spyOn(acpCatalog, "probeAcpCatalog")
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"))
      .mockResolvedValueOnce({ ...acpCatalog.readCatalog({}, id), commands: [] });
    try {
      expect(await Promise.all([cmd(probe), cmd(probe)])).toEqual([{ found: false }, { found: false }]);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await cmd(probe)).toEqual({ found: false });
      expect(await cmd(probe)).toEqual({ found: false });
      expect(await cmd(probe)).toEqual({ found: true });
      expect(await cmd(probe)).toEqual({ found: true });
      expect(spy).toHaveBeenCalledTimes(4);
      expect(snap().installedAgents.find(a => a.providerId === id)).toMatchObject({
        defaultModel: "offline", defaultEffort: "low",
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("restores a probed Antigravity catalog and re-selects thought_level after changing models", async () => {
    const { cmd, file, snap, worktreeId, server, log, dataDir } = await prepare();
    const id = "antigravity";
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: {
      command: file, args: "--test-dynamic-effort", permission: "ask",
    } } });
    const probe = { type: "agents.probeModels", id, binaryPath: file } as const;
    await expect(cmd({ ...probe, binaryPath: "unknown" })).rejects.toThrow("路径");
    expect(await Promise.all([cmd(probe), cmd(probe)])).toEqual([{ found: true }, { found: true }]);
    const initial = snap().installedAgents.find(a => a.providerId === id)!;
    expect(initial.models?.[1]).toEqual({ id: "test-pro", label: "Test Pro", efforts: ["low", "high"] });
    expect(snap().agentSessions).toHaveLength(0);
    expect(log()).toEqual([]);
    const { session } = await cmd({ type: "session.create", providerId: id, worktreeId, model: "test-pro", effort: "low" });
    await cmd({ type: "session.send", sessionId: session.id, prompt: "测试" });
    await vi.waitFor(() => expect(snap().agentApprovals?.length).toBe(1), { timeout: 6000 });
    expect(log().filter(l => l.method === "session/set_config_option").map(l => [l.params.configId, l.params.value]))
      .toEqual([["model", "test-pro"], ["thought_level", "low"]]);
    await cmd({ type: "agents.respond", id: snap().agentApprovals![0].id, optionId: "no" });
    await vi.waitFor(() => expect(server.store.getAgentSession(session.id)?.status).toBe("idle"), { timeout: 6000 });
    await server.close();
    runtime = await createFlowServer({ port: 0, dataDir });
    const restored = () => runtime!.store.getSnapshot().installedAgents.find(a => a.providerId === id)!;
    expect(restored()).toMatchObject({ defaultModel: "offline", defaultEffort: "low",
      models: [{ id: "offline", efforts: ["low", "high"] }, { id: "test-pro", efforts: ["none", "low", "max"], defaultEffort: "max" }] });
    await runtime.executeCommand({ type: "agents.update", change: { kind: "profile", id, patch: { args: null } } });
    await runtime.executeCommand({ type: "agents.refresh" });
    expect(restored().models).toBeUndefined();
  });

  it("uses an ACP server for Antigravity, enforces the selected mode and mediates tool approvals", async () => {
    const { cmd, file, snap, worktreeId, server, log } = await prepare();
    await cmd({ type: "agents.update", change: { kind: "profile", id: "antigravity", patch: {
      command: file, model: "test-pro", effort: "high", permission: "auto", surface: "chat",
    } } });
    const { session } = await cmd({ type: "session.create", providerId: "antigravity", worktreeId });
    expect(session).toMatchObject({ model: "test-pro", policy: "auto", surface: "chat" });
    const sessionId = session.id;
    const ask = async () => {
      await cmd({ type: "session.send", sessionId, prompt: "读一下" });
      await vi.waitFor(() => expect(snap().agentApprovals?.length).toBe(1), { timeout: 5000 });
      return snap().agentApprovals![0];
    };
    const prompt = await ask();
    expect(prompt).toMatchObject({ sessionId, title: "读取项目文件", detail: "src/index.ts" });
    expect(log()[0].args).toEqual(["acp"]);
    expect(log().filter(l => l.method === "session/set_config_option").map(l => l.params.value)).toEqual(["auto", "test-pro", "high"]);
    expect(snap().installedAgents.find(a => a.providerId === "antigravity")).toMatchObject({
      defaultModel: "offline", defaultEffort: "low",
      models: [{ id: "offline", label: "本地模型" }, { id: "test-pro", label: "Test Pro", efforts: ["low", "high"] }],
    });
    expect(JSON.stringify(snap())).not.toContain("private-metadata");
    await expect(cmd({ type: "agents.respond", id: prompt.id, optionId: "forged" })).rejects.toThrow("审批选项");
    expect(await cmd({ type: "agents.respond", id: prompt.id, optionId: "yes" })).toEqual({ resolved: true });
    expect(await cmd({ type: "agents.respond", id: prompt.id, optionId: "no" })).toEqual({ resolved: false });
    const idle = () => vi.waitFor(() => expect(server.store.getAgentSession(sessionId)?.status).toBe("idle"), { timeout: 5000 });
    await idle();
    expect(snap().agentApprovals).toEqual([]);
    const messages = () => server.sessions.listMessages(sessionId);
    expect(messages().at(-1)).toMatchObject({
      content: "已读取 src/index.ts", thinking: "正在检查…",
      toolEvents: [{ status: "done", files: [{ path: "src/index.ts", action: "read" }] }],
    });
    await cmd({ type: "session.update", sessionId, model: "", effort: "" });
    const second = await ask();
    expect(log().filter(l => l.method === "session/set_config_option").slice(-2)
      .map(l => [l.params.configId, l.params.value])).toEqual([["model", "offline"], ["thinking_level", "low"]]);
    await cmd({ type: "agents.respond", id: second.id, optionId: "no" });
    await idle();
    expect(log().filter(l => l.method === "session/load")[0].params.sessionId).toBe("offline-session");
    expect(messages().at(-1)?.content).toBe("已取消 src/index.ts");
    expect(messages().at(-1)?.toolEvents[0].status).toBe("error");
    const third = await ask();
    await cmd({ type: "session.abort", sessionId });
    await idle();
    expect(snap().agentApprovals).toEqual([]);
    expect(messages().at(-1)?.status).toBe("aborted");
    expect(await cmd({ type: "agents.respond", id: third.id, optionId: "yes" })).toEqual({ resolved: false });
  });

  it("streams Pi events, limits tools, switches models and resumes the same session file", async () => {
    const { cmd, file, log, worktreeId, project, server, snap } = await prepare();
    await cmd({ type: "agents.update", change: { kind: "profile", id: "pi", patch: {
      command: file, model: "local/pro", effort: "high",
    } } });
    const { session } = await cmd({ type: "session.create", providerId: "pi", worktreeId });
    expect(session.policy).toBe("plan_readonly");
    const path = join(project, "pi-session.jsonl");
    for (const prompt of ["hello", "continue"]) {
      await cmd({ type: "session.send", sessionId: session.id, prompt });
      await vi.waitFor(() => expect(server.store.getAgentSession(session.id)).toMatchObject({
        status: "idle", providerSessionId: path,
      }), { timeout: 5000 });
      expect(server.sessions.listMessages(session.id).at(-1)).toMatchObject({
        content: "已检查完毕", thinking: "检查…", toolEvents: [{ status: "done", summary: "demo.ts", outputPreview: "文字" }],
      });
    }
    const args = ["--mode", "rpc", "--tools", "read,grep,find,ls", "--no-mcp"];
    expect(log().filter(l => l.args).map(l => l.args)).toEqual([["--version"], args, ["--version"], [...args, "--session", path]]);
    expect(log().find(l => l.frame?.type === "set_model").frame).toMatchObject({ provider: "local", modelId: "pro" });
    expect(log().find(l => l.frame?.type === "set_thinking_level").frame.level).toBe("high");
    expect(snap().installedAgents.find(a => a.providerId === "pi")?.defaultModel).toBe("local/test");
  }, 15000);

  it("refuses unsafe Pi versions before sending and handles a child exit after prompt acknowledgement", async () => {
    const { cmd, file, log, worktreeId, server } = await prepare();
    await cmd({ type: "agents.update", change: { kind: "profile", id: "pi", patch: { command: file, args: "--test-exit" } } });
    for (const version of ["0.68.0", "1.0.3", "1.0.4"]) {
      vi.stubEnv("TEST_VERSION", version);
      const { session } = await cmd({ type: "session.create", providerId: "pi", worktreeId });
      await cmd({ type: "session.send", sessionId: session.id, prompt: "check" });
      await vi.waitFor(() => expect(server.store.getAgentSession(session.id)?.status).toBe("error"), { timeout: 5000 });
      expect(log().some(l => l.frame?.type === "prompt")).toBe(version === "1.0.4");
    }
  }, 15000);

  it("never turns a chat into an unsupported terminal or a terminal-only program into a chat", async () => {
    const { cmd, file, log, worktreeId } = await prepare();
    await cmd({ type: "agents.update", change: { kind: "profile", id: "aider", patch: { command: file } } });
    await expect(cmd({ type: "session.create", providerId: "aider", worktreeId, surface: "chat" })).rejects.toThrow("不支持");
    await expect(cmd({ type: "session.create", providerId: "aider", worktreeId, surface: "cli", policy: "plan_readonly" })).rejects.toThrow("权限");
    await expect(cmd({ type: "session.create", providerId: "aider", worktreeId, surface: "cli", policy: "full-access" })).rejects.toThrow("确认");
    expect(log()).toEqual([]);
  });

  it.each([true, false])("resets Codex resume and collaboration settings to CLI defaults (configured=%s)", async configured => {
    const { cmd, file, root, worktreeId, log, server } = await prepare();
    if (configured) {
      const home = join(root, "codex-home");
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "config.toml"), 'model = "local"\nmodel_reasoning_effort = "low"\n');
    }
    await cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch: {
      command: file, args: "--test-chat-output", permission: "ask", model: "test-pro", effort: "high",
    } } });
    const { session } = await cmd({ type: "session.create", providerId: "codex", worktreeId, fast: false });
    const sessionId = session.id;
    for (const prompt of ["开始", "恢复默认"]) {
      if (prompt === "恢复默认") await cmd({ type: "session.update", sessionId, model: "", effort: "" });
      await cmd({ type: "session.send", sessionId, prompt });
      await vi.waitFor(() => expect(server.store.getAgentSession(sessionId)?.status).toBe("idle"), { timeout: 5000 });
    }
    const model = configured ? "local" : "offline", effort = configured ? "low" : "medium";
    expect(log().find(l => l.method === "thread/start").params).toMatchObject({ model: "test-pro", serviceTier: "default" });
    expect(log().find(l => l.method === "thread/resume").params).toMatchObject({ model, serviceTier: "default" });
    expect(log().findLast(l => l.method === "turn/start").params).toMatchObject({
      model, effort, serviceTier: "default", collaborationMode: { settings: { model, reasoning_effort: effort } },
    });
    expect(server.store.getAgentSession(sessionId)?.model).toBeUndefined();
    expect(server.store.getAgentSession(sessionId)?.effort).toBeUndefined();
  });

  it("round-trips Codex approvals on app-server, respects the reviewer and deduplicates completed messages", async () => {
    const { cmd, file, snap, worktreeId, server, log } = await prepare();
    await cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch: {
      command: file, model: "offline", effort: "high", permission: "ask",
    } } });
    const { session } = await cmd({ type: "session.create", providerId: "codex", worktreeId });
    const sessionId = session.id;
    for (const choice of ["accept", "decline"]) {
      const first = choice === "accept";
      if (!first) await cmd({ type: "session.update", sessionId, policy: "auto" });
      await cmd({ type: "session.send", sessionId, prompt: "status" });
      await vi.waitFor(() => expect(snap().agentApprovals).toHaveLength(1), { timeout: 5000 });
      const prompt = snap().agentApprovals![0];
      expect(prompt.detail).toBe("git status --short");
      expect(prompt.options.map(o => o.optionId)).toEqual(["decline", "accept"]);
      await cmd({ type: "agents.respond", id: prompt.id, optionId: choice });
      await vi.waitFor(() => expect(server.store.getAgentSession(sessionId)?.status).toBe("idle"), { timeout: 5000 });
      expect(log()[0].args).toEqual(["app-server", "--listen", "stdio://"]);
      expect(log().find(l => l.method === (first ? "thread/start" : "thread/resume")).params).toMatchObject({
        model: "offline", approvalPolicy: "on-request", sandbox: first ? "read-only" : "workspace-write",
        approvalsReviewer: first ? "user" : "auto_review", ...(first ? {} : { threadId: "offline-session" }),
      });
      expect(log().find(l => l.method === "turn/start").params.effort).toBe("high");
      expect(log().at(-1)?.decision).toBe(choice);
      expect(server.sessions.listMessages(sessionId).at(-1)).toMatchObject({
        content: first ? "没有改动" : "已取消", thinking: "检查状态", toolEvents: [{ status: first ? "done" : "error" }],
      });
    }
  }, 15000);

  it.each(["claude", "codex"] as const)("answers and dismisses grouped %s questions without granting tools", async id => {
    const { cmd, file, worktreeId, snap, log, server } = await prepare();
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: {
      command: file, args: "--test-questions", permission: "plan_readonly",
    } } });
    const { session } = await cmd({ type: "session.create", providerId: id, worktreeId });
    const sessionId = session.id;
    const ask = async () => {
      await cmd({ type: "session.send", sessionId, prompt: "提问" });
      await vi.waitFor(() => expect(snap().agentApprovals).toHaveLength(1), { timeout: 5000 });
      return snap().agentApprovals![0];
    };
    const idle = () => vi.waitFor(() => expect(server.store.getAgentSession(sessionId)?.status).toBe("idle"), { timeout: 5000 });
    const request = await ask();
    expect(request.questions?.[0].multiple).toBe(id === "claude");
    const first = id === "claude" ? ["登录页面", "会话管理"] : ["登录页面"];
    const answers = [first, ["允许中文输入"]];
    await expect(cmd({ type: "agents.answer", id: request.id, answers: [["x"]] })).rejects.toThrow("不匹配");
    await expect(cmd({ type: "agents.respond", id: request.id, optionId: "allow" })).rejects.toThrow("选项");
    await expect(cmd({ type: "agents.answer", id: request.id, answers: [first, ["x", "y"]] })).rejects.toThrow("每个问题");
    await cmd({ type: "agents.answer", id: request.id, answers });
    await idle();
    expect(snap().agentApprovals).toEqual([]);
    expect(JSON.stringify(snap())).not.toContain("允许中文输入");
    if (id === "codex") {
      expect(log().find(l => l.method === "thread/start").params).toMatchObject({ approvalPolicy: "never", sandbox: "read-only" });
      expect(log().find(l => l.method === "turn/start").params).toMatchObject({
        collaborationMode: { mode: "plan", settings: { model: "offline", reasoning_effort: null, developer_instructions: null } },
      });
      expect(log().at(-1)?.result).toEqual({ answers: { scope: { answers: first }, notes: { answers: answers[1] } } });
      expect(server.sessions.listMessages(sessionId).at(-1)?.content).toBe("已收到回答\n## 计划");
    } else {
      expect(log().at(-1)?.frame.response.response.updatedInput.answers).toEqual({
        "需要检查哪些部分？": first, "还有哪些验收要求？": "允许中文输入",
      });
    }
    const skip = await ask();
    await cmd({ type: "agents.respond", id: skip.id, optionId: null });
    await idle();
    if (id === "codex") expect(log().at(-1)?.result).toEqual({ answers: {} });
    else expect(log().at(-1)?.frame.response.response.behavior).toBe("deny");
    const stopped = await ask();
    await cmd({ type: "session.abort", sessionId });
    await idle();
    expect(await cmd({ type: "agents.answer", id: stopped.id, answers })).toEqual({ resolved: false });
  }, 18000);

  it("lets an interactive Codex workspace chat ask questions without enabling permission escalation", async () => {
    const { cmd, file, worktreeId, server, snap, log } = await prepare();
    const profile = (args: string) => cmd({ type: "agents.update", change: { kind: "profile", id: "codex",
      patch: { command: file, args, permission: "worktree_write" } } });
    await profile("--test-questions");
    const { session } = await cmd({ type: "session.create", providerId: "codex", worktreeId });
    const send = () => cmd({ type: "session.send", sessionId: session.id, prompt: "选择一个方案", nativeQuestions: true });
    const idle = () => vi.waitFor(() => expect(server.store.getAgentSession(session.id)?.status).toBe("idle"), { timeout: 5000 });
    await send();
    await vi.waitFor(() => expect(snap().agentApprovals?.[0].questions?.length).toBe(2), { timeout: 5000 });
    const id = snap().agentApprovals![0].id;
    await cmd({ type: "agents.answer", id, answers: [["登录页面"], ["测试回传"]] });
    await idle();
    expect(log().find(entry => entry.method === "thread/start").params).toMatchObject({
      sandbox: "workspace-write", approvalPolicy: "never", approvalsReviewer: "user",
      config: { "features.default_mode_request_user_input": true },
    });
    expect(log().at(-1)?.result.answers.notes).toEqual({ answers: ["测试回传"] });
    await profile("--test-permissions");
    await send();
    await idle();
    expect(snap().agentApprovals).toEqual([]);
    expect(log().at(-1)?.result).toMatchObject({ permissions: {}, strictAutoReview: true });
  }, 18000);

  it.each(["codex", "antigravity"] as const)("restores live %s activity before the turn settles", async id => {
    const { cmd, file, worktreeId, server, snap } = await prepare();
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: {
      command: file, args: "--test-live-progress", permission: "ask",
    } } });
    const { session } = await cmd({ type: "session.create", providerId: id, worktreeId });
    const sessionId = session.id;
    const { assistantMessage } = await cmd({ type: "session.send", sessionId, prompt: "查看工作区" });
    await vi.waitFor(() => expect(snap().agentApprovals?.[0]?.sessionId).toBe(sessionId), { timeout: 6000 });
    const { message, approvals } = await cmd({ type: "session.turn", messageId: assistantMessage.id });
    const reply = id === "codex" ? "我会先检查工作区的改动。" : "我会检查入口文件。";
    expect(message).toMatchObject({
      id: assistantMessage.id, status: "streaming", progress: "tool", content: reply,
      thinking: id === "codex" ? "检查当前分支和文件状态" : "正在检查入口文件的依赖关系",
    });
    expect(message.streamRevision).toBeGreaterThan(1);
    expect(message.toolEvents[0]).toMatchObject({
      name: "todo_list", summary: id === "codex" ? "1 / 2 · 核对文件变更" : "1 / 2 · 读取入口文件",
    });
    expect(message.toolEvents[1]).toMatchObject(id === "codex" ?
      { name: "shell", outputPreview: " M src/index.ts" } : { summary: "src/index.ts" });
    const response = await fetch("http://127.0.0.1:" + server.port + "/api/sessions/" + sessionId + "/messages");
    expect((await response.json() as { messages: unknown[] }).messages.at(-1)).toEqual(message);
    expect(approvals).toHaveLength(1);
    await cmd({ type: "agents.respond", id: approvals[0].id, optionId: id === "codex" ? "decline" : "no" });
    await server.sessions.waitForTurnIdle(sessionId);
    const done = (await cmd({ type: "session.turn", messageId: assistantMessage.id })).message;
    expect(done.content.split(reply)).toHaveLength(2);
    if (id === "codex") {
      expect(message.replyParts).toEqual([{ id: "first", phase: "commentary", offset: 0, toolCount: 1 }]);
      expect(done.replyParts).toEqual([...message.replyParts!,
        { id: "m", phase: "final_answer", offset: reply.length, toolCount: 2 }]);
    } else {
      expect(done.replyParts?.map(part => [part.offset, part.toolCount])).toEqual([[0, 1], [reply.length, 2]]);
    }
    expect(done.status).toBe("completed");
    expect(done.durationMs).toBeGreaterThan(0);
    expect(done.progress).toBeUndefined();
    expect(done.toolEvents.some(t => t.status === "running")).toBe(false);
  }, 15000);

  it.each(["claude", "codex", "antigravity"] as const)("stores %s image replies separately from text and predictions", async id => {
    const { cmd, file, worktreeId, server, log } = await prepare();
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: {
      command: file, args: "--test-chat-output", permission: "ask",
    } } });
    const { session } = await cmd({ type: "session.create", providerId: id, worktreeId });
    const sessionId = session.id;
    await cmd({ type: "session.send", sessionId, prompt: "生成一张图片", sampleSuggestion: id === "codex" });
    const last = () => server.sessions.listMessages(sessionId).at(-1)!;
    await vi.waitFor(() => expect(last().status).toBe("completed"), { timeout: 6000 });
    expect(last().imageCount).toBe(1);
    expect(last().content).toBe(id === "claude" ? "图片已生成" : "");
    expect(JSON.stringify(last())).not.toContain("iVBOR");
    const { images } = await cmd({ type: "session.images", messageId: last().id });
    expect(images).toEqual([{ name: "图片 1.png", mime: "image/png", base64: expect.stringMatching(/^iVBOR/) }]);
    if (id !== "antigravity") {
      await vi.waitFor(() => expect(last().promptSuggestion).toBe("请补充图片预览测试"), { timeout: 5000 });
      expect(JSON.stringify(server.store.listSessionMessages(sessionId))).not.toContain("请补充图片预览测试");
    }
    if (id === "codex") {
      const requests = () => log().filter(l => l.method === "thread/sample");
      expect(requests()).toHaveLength(1);
      expect(requests()[0].params).toMatchObject({ threadId: "offline-session", expectedTurnId: last().externalId });
      await cmd({ type: "session.send", sessionId, prompt: "再来一张" });
      await vi.waitFor(() => expect(last().status).toBe("completed"), { timeout: 6000 });
      expect(last().promptSuggestion).toBeUndefined();
      expect(requests()).toHaveLength(1);
    }
  }, 18000);

  it("samples on an explicitly selected full-access chat, preserving native permissions and binding", async () => {
    const { cmd, file, worktreeId, server, log } = await prepare();
    await cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch: {
      command: file, args: "--test-chat-output", permission: "ask",
    } } });
    const create = { type: "session.create", providerId: "codex", worktreeId, policy: "full-access" } as const;
    await expect(cmd(create)).rejects.toThrow("确认");
    const { session } = await cmd({ ...create, confirmFullAccess: true });
    const sessionId = session.id;
    await cmd({ type: "session.send", sessionId, prompt: "生成截图", sampleSuggestion: true });
    const last = () => server.sessions.listMessages(sessionId).at(-1)!;
    await vi.waitFor(() => expect(last().promptSuggestion).toBe("请补充图片预览测试"), { timeout: 6000 });
    expect(log().find(l => l.method === "thread/start").params).toMatchObject({
      sandbox: "danger-full-access", approvalPolicy: "never", approvalsReviewer: "user",
    });
    const samples = log().filter(l => l.method === "thread/sample");
    expect(samples).toHaveLength(1);
    expect(samples[0].params).toMatchObject({ expectedTurnId: last().externalId, effort: "low",
      threadSource: "composer_predictions", prompt: expect.stringContaining("NO_PREDICTION") });
    expect(server.store.listSessionMessages(sessionId).at(-1)?.promptSuggestion).toBeUndefined();
    expect(log().filter(l => l.method === "turn/start")).toHaveLength(1);
  }, 12000);

  it("never replays the prompt when a sampled session receives the wrong sandbox", async () => {
    const { cmd, file, worktreeId, server, log } = await prepare();
    await cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch: {
      command: file, args: "--test-mismatch", permission: "ask",
    } } });
    const { session } = await cmd({ type: "session.create", providerId: "codex", worktreeId,
      policy: "full-access", confirmFullAccess: true });
    await cmd({ type: "session.send", sessionId: session.id, prompt: "检查文件", sampleSuggestion: true });
    await server.sessions.waitForTurnIdle(session.id);
    expect(server.store.getAgentSession(session.id)?.lastError).toContain("未应用所选权限");
    expect(log().filter(l => l.method === "turn/start" || l.method === "thread/sample")).toHaveLength(0);
  }, 10000);

  it("respects NO_PREDICTION and never samples closed or read-only requests even from a direct RPC", async () => {
    const { cmd, file, worktreeId, server, log } = await prepare();
    await cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch: {
      command: file, args: "--test-chat-output --test-abstain", permission: "ask",
    } } });
    const { session } = await cmd({ type: "session.create", providerId: "codex", worktreeId });
    const sessionId = session.id;
    for (const prompt of ["谢谢！", "只分析，不修改", "展示界面"]) {
      await cmd({ type: "session.send", sessionId, prompt, sampleSuggestion: true });
      await server.sessions.waitForTurnIdle(sessionId);
      expect(server.store.getAgentSession(sessionId)?.status).toBe("idle");
      if (prompt !== "展示界面") expect(log().some(l => l.method === "thread/sample")).toBe(false);
    }
    await vi.waitFor(() => expect(log().filter(l => l.method === "thread/sample")).toHaveLength(1));
    expect(server.sessions.listMessages(sessionId).at(-1)?.promptSuggestion).toBeNull();
    expect(server.store.listSessionMessages(sessionId).at(-1)?.promptSuggestion).toBeUndefined();
  }, 15000);

  it("skips the sampling call itself when another message was queued during the turn", async () => {
    const { cmd, file, worktreeId, server, log, snap } = await prepare();
    await cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch: {
      command: file, permission: "ask",
    } } });
    const { session } = await cmd({ type: "session.create", providerId: "codex", worktreeId });
    const sessionId = session.id;
    await cmd({ type: "session.send", sessionId, prompt: "检查工作区", sampleSuggestion: true });
    await vi.waitFor(() => expect(snap().agentApprovals).toHaveLength(1), { timeout: 5000 });
    await cmd({ type: "session.queue", sessionId, operation: { action: "add", prompt: "下一项" } });
    await cmd({ type: "session.queue", sessionId, operation: { action: "pause" } });
    await cmd({ type: "agents.respond", id: snap().agentApprovals![0].id, optionId: "decline" });
    await server.sessions.waitForTurnIdle(sessionId);
    expect(server.store.getAgentSession(sessionId)?.status).toBe("idle");
    expect(log().some(l => l.method === "thread/sample")).toBe(false);
  }, 12000);

  it("does not block a new turn on an unanswered sample or attach predictions to a later reply", async () => {
    const { cmd, file, worktreeId, server, log } = await prepare();
    await cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch: {
      command: file, args: "--test-chat-output --test-slow-sample", permission: "ask",
    } } });
    const { session } = await cmd({ type: "session.create", providerId: "codex", worktreeId });
    const sessionId = session.id;
    await cmd({ type: "session.send", sessionId, prompt: "第一轮", sampleSuggestion: true });
    await vi.waitFor(() => {
      expect(log().some(l => l.method === "thread/sample")).toBe(true);
      expect(server.store.getAgentSession(sessionId)?.status).toBe("idle");
    }, { timeout: 5000 });
    await cmd({ type: "session.send", sessionId, prompt: "第二轮" });
    await vi.waitFor(() => expect(server.store.getAgentSession(sessionId)?.status).toBe("idle"), { timeout: 5000 });
    expect(server.sessions.listMessages(sessionId).map(m => m.promptSuggestion).filter(Boolean)).toEqual([]);
  }, 14000);

  it.each(["qwen-code", "antigravity"] as const)("keeps %s questions distinct from permission decisions", async id => {
    const { cmd, file, worktreeId, server, log, snap } = await prepare();
    const qwen = id === "qwen-code";
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: {
      command: file, args: "--test-questions" + (qwen ? " --qwen" : ""), permission: "ask",
    } } });
    const { session } = await cmd({ type: "session.create", providerId: id, worktreeId });
    const sessionId = session.id;
    await cmd({ type: "session.send", sessionId, prompt: "请提问" });
    await vi.waitFor(() => expect(snap().agentApprovals).toHaveLength(1), { timeout: 5000 });
    const question = snap().agentApprovals![0];
    expect(question.questions?.[0].allowOther).toBe(qwen);
    if (!qwen) await expect(cmd({ type: "agents.answer", id: question.id, answers: [["自定义"]] })).rejects.toThrow("列出的选项");
    await cmd({ type: "agents.answer", id: question.id, answers: qwen ? [["登录页面", "会话管理"], ["边界测试"]] : [["深色"]] });
    await vi.waitFor(() => expect(server.store.getAgentSession(sessionId)?.status).toBe("idle"), { timeout: 5000 });
    expect(log().at(-1).result).toEqual(qwen ? {
      outcome: { outcome: "selected", optionId: "proceed_once" }, answers: { 0: "登录页面, 会话管理", 1: "边界测试" },
    } : { outcome: { outcome: "selected", optionId: "dark" } });
  }, 13000);

  it("grants only the exact additional Codex permissions for this turn after explicit consent", async () => {
    const { cmd, file, worktreeId, snap, log, server } = await prepare();
    const id = "codex";
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: { command: file, args: "--test-permissions", permission: "ask" } } });
    const { session } = await cmd({ type: "session.create", providerId: id, worktreeId });
    await cmd({ type: "session.update", sessionId: session.id, policy: "plan_readonly" });
    await cmd({ type: "session.send", sessionId: session.id, prompt: "设计方案" });
    await vi.waitFor(() => expect(server.store.getAgentSession(session.id)?.status).toBe("idle"), { timeout: 5000 });
    expect(log().at(-1)?.result).toEqual({ scope: "turn", permissions: {}, strictAutoReview: true });
    expect(snap().agentApprovals).toEqual([]);
    await cmd({ type: "session.update", sessionId: session.id, policy: "ask" });
    for (const optionId of ["deny", "grant"]) {
      await cmd({ type: "session.send", sessionId: session.id, prompt: "查询文档" });
      await vi.waitFor(() => expect(snap().agentApprovals).toHaveLength(1), { timeout: 5000 });
      const approval = snap().agentApprovals![0];
      expect(approval.detail).toContain("network");
      await expect(cmd({ type: "agents.answer", id: approval.id, answers: [["grant"]] })).rejects.toThrow("不匹配");
      await cmd({ type: "agents.respond", id: approval.id, optionId });
      await vi.waitFor(() => expect(server.store.getAgentSession(session.id)?.status).toBe("idle"), { timeout: 5000 });
      expect(log().at(-1)?.result).toEqual(optionId === "grant" ? { scope: "turn", permissions: { network: { enabled: true } } }
        : { scope: "turn", permissions: {}, strictAutoReview: true });
      expect(log().filter(l => l.method === "turn/start").at(-1).params.collaborationMode.mode).toBe("default");
    }
  }, 15000);

  it.each(["--test-exit", "--test-mismatch"])("does not hang or submit a prompt with an unexpected sandbox (%s)", async args => {
    const { cmd, file, snap, worktreeId, server, log } = await prepare();
    await cmd({ type: "agents.update", change: { kind: "profile", id: "codex", patch: { command: file, args, permission: "ask" } } });
    const { session } = await cmd({ type: "session.create", providerId: "codex", worktreeId });
    await cmd({ type: "session.send", sessionId: session.id, prompt: "hello" });
    await vi.waitFor(() => expect(server.store.getAgentSession(session.id)?.status).toBe("error"), { timeout: 5000 });
    expect(snap().agentApprovals).toEqual([]);
    expect(log().some(l => l.method === "turn/start")).toBe(args === "--test-exit");
  }, 8000);

  it("does not send if Gemini silently changes plan mode or cannot confirm it in a terminal", async () => {
    const { cmd, file, worktreeId, server, log } = await prepare();
    const providerId = "gemini";
    await cmd({ type: "agents.update", change: { kind: "profile", id: providerId, patch: { command: file, permission: "plan_readonly" } } });
    await expect(cmd({ type: "session.create", providerId, worktreeId, surface: "cli" })).rejects.toThrow("权限");
    const { session } = await cmd({ type: "session.create", providerId, worktreeId });
    await cmd({ type: "session.send", sessionId: session.id, prompt: "test" });
    await vi.waitFor(() => expect(server.store.getAgentSession(session.id)?.lastError).toContain("未确认只读"), { timeout: 5000 });
    expect(server.store.getAgentSession(session.id)?.providerSessionId).toBeUndefined();
    expect(log().some(l => l.method === "session/prompt")).toBe(false);
  }, 9000);

  it.each(["claude", "gemini"] as const)("handles %s image input and permission decisions via stdio", async id => {
    const { cmd, file, snap, worktreeId, server, log } = await prepare();
    await cmd({ type: "agents.update", change: { kind: "profile", id, patch: { command: file, permission: "ask" } } });
    const { session } = await cmd({ type: "session.create", providerId: id, worktreeId });
    const sessionId = session.id;
    const image = { name: "example.png", mime: "image/png", base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" } as const;
    await cmd({ type: "session.send", sessionId, prompt: "看看", images: [image] });
    await vi.waitFor(() => expect(snap().agentApprovals).toHaveLength(1), { timeout: 5000 });
    const prompt = snap().agentApprovals![0];
    const claude = id === "claude";
    expect(log().find(item => item.args && !item.args.includes("--help")).args).toContain(claude ? "--permission-prompt-tool" : "--acp");
    expect(prompt.detail).toContain(claude ? "demo.ts" : "src/index.ts");
    expect(JSON.stringify(log())).toContain(image.base64);
    await cmd({ type: "agents.respond", id: prompt.id, optionId: claude ? "allow" : "no" });
    await vi.waitFor(() => expect(server.store.getAgentSession(sessionId)?.status).toBe("idle"), { timeout: 5000 });
    expect(server.sessions.listMessages(sessionId).at(-1)?.content).toBe(claude ? "已编辑" : "已取消 src/index.ts");
    if (claude) expect(log().at(-1)?.frame.response.response.updatedInput.file_path).toBe("demo.ts");
  }, 11000);
});
