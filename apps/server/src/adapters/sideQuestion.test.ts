import { afterEach, expect, it, vi } from "vitest";
import type { AgentApprovals } from "./agentApprovals.js";
import type { AgentSettingsService } from "./agentSettings.js";
import * as rpc from "./agentRpc.js";
import { ClaudeCliAdapter, CodexCliAdapter, GeminiCliAdapter } from "./cliAdapters.js";
import { PiAdapter } from "./piAdapter.js";

// Stop at the launch boundary. No binaries, probes or real models are used.
const launch = vi.hoisted(() => vi.fn(() => { throw new Error("intercepted"); }));
vi.mock("cross-spawn", () => ({ spawn: launch }));
vi.mock("./cliProbe.js", () => ({ requirePiLimitedTools: async () => {}, geminiAcpFlag: async () => "--acp" }));

const runtime = vi.fn();
const settings = {
  agents: [], settings: { revision: 0, profiles: {} }, assertAvailable: vi.fn(), getEnv: () => ({}), cliEnvironment: runtime,
} as unknown as AgentSettingsService;
const request = {
  sessionId: "transient", cwd: process.cwd(), policy: "plan_readonly", readOnly: true, ephemeral: true, prompt: "仅选段",
} as const;

afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

it.each([
  [new ClaudeCliAdapter(settings), ["--no-session-persistence", "--permission-mode", "plan"]],
  [new CodexCliAdapter(settings), ["--ephemeral", "-s", "read-only"]],
  [new GeminiCliAdapter(settings, {} as AgentApprovals), ["--acp", "--approval-mode", "plan"]],
  [new PiAdapter(settings), ["--no-session", "--tools", "read,grep,find,ls", "--no-mcp"]],
] as const)("isolates the ephemeral $providerId transport from the Flow session environment", async (adapter, expected) => {
  const cmd = { ...request, providerId: adapter.providerId };
  await expect(adapter.runTurn(cmd, vi.fn(), new AbortController().signal)).rejects.toThrow("intercepted");
  expect(launch).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining([...expected]), expect.anything());
  expect(runtime).not.toHaveBeenCalled();
});

it("does not give Pi the selection if a persistent session was opened", async () => {
  const call = vi.fn(async () => ({ sessionFile: "unexpected.jsonl" }));
  const close = vi.fn(async () => {});
  vi.spyOn(rpc, "startAgentRpc").mockReturnValue({ call, close, notify: vi.fn(), exited: new Promise(() => {}) });
  const cmd = { ...request, providerId: "pi" as const };
  await expect(new PiAdapter(settings).runTurn(cmd, vi.fn(), new AbortController().signal)).rejects.toThrow("未发送消息");
  expect(call).toHaveBeenCalledOnce();
  expect(call).toHaveBeenCalledWith("get_state", {});
  expect(close).toHaveBeenCalledOnce();
});
