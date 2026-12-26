// Explicit opt-in only. Check the native ACP handshake without creating a
// conversation, requesting authentication or sending a model prompt.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AGENT_CATALOG, isAgentId } from "@flow/shared";
import { detectInstalledAgentClis } from "../apps/server/dist/adapters/cliHealth.js";
import { startAgentRpc } from "../apps/server/dist/adapters/agentRpc.js";
import { resolveProgram } from "../apps/server/dist/adapters/agentLaunch.js";
import { isolateCli } from "./fixtures/isolatedCli.mjs";

const selected = [...new Set(process.argv.slice(2))];
assert.ok(selected.length, "Specify installed agents, e.g. node scripts/acp-local-check.mjs antigravity kimi");
for (const id of selected) assert.ok(isAgentId(id) && AGENT_CATALOG[id].chat === "acp", "Not an ACP provider: " + id);
const parent = resolve("output");
mkdirSync(parent, { recursive: true });
const root = mkdtempSync(join(parent, "flow-acp-check-"));
try {
  const home = join(root, "home");
  const cwd = join(root, "workspace");
  mkdirSync(home);
  mkdirSync(cwd);
  const agents = await detectInstalledAgentClis(undefined, undefined, home);
  isolateCli(home, {
    GEMINI_HOME: join(home, ".gemini"), COPILOT_HOME: join(home, ".copilot"), KIMI_CODE_HOME: join(home, ".kimi-code"),
    DSH_HOME: join(home, ".dsh"), GIT_CEILING_DIRECTORIES: root, AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    KIMI_CODE_NO_AUTO_UPDATE: "1", NO_BROWSER: "true", CI: "true",
  });
  execFileSync("git", ["init", "--quiet", "--template=", "--initial-branch=main"], { cwd, windowsHide: true });
  for (const id of selected) {
    const agent = agents.find(a => a.providerId === id);
    const file = agent.chatBinaryPath || agent.binaryPath;
    assert.ok(file && agent.supportsStructuredChat, "Missing chat executable: " + id);
    const { env, base } = resolveProgram(id, "own", "chat");
    const rpc = startAgentRpc({ file, env, cwd, args: base }, {
      notify() {},
      request: async () => { throw new Error("Unexpected agent request"); },
    }, AbortSignal.timeout(30000));
    try {
      const init = await rpc.call("initialize", {
        protocolVersion: 1, clientInfo: { name: "flow", title: "Flow", version: "0.1.0" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, 25000);
      assert.equal(init.protocolVersion, 1, id + " returned an unsupported protocol version");
      const cap = init.agentCapabilities;
      assert.ok(cap && typeof cap === "object");
      console.log(id, "· ACP initialized", {
        load: !!cap.loadSession, resume: !!cap.sessionCapabilities?.resume, images: !!cap.promptCapabilities?.image,
      });
    } finally {
      await rpc.close();
    }
  }
} finally {
  await rm(root, { force: true, recursive: true, maxRetries: 12, retryDelay: 150 });
}
