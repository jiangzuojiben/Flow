// Offline adapters for the plugin UI test. Parse the actual child configuration,
// start the Flow companion and speak MCP over its real stdio pipes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { startAgentRpc } from "../../apps/server/dist/adapters/agentRpc.js";

const args = process.argv.slice(2);
const write = frame => process.stdout.write(JSON.stringify(frame) + "\n");
const input = createInterface({ input: process.stdin });
const sessionId = "fixture-meshy";
async function query(server, charge) {
  assert(server && server.args[0].endsWith("stdio.js"));
  const env = { ...process.env };
  if (server.env) Object.assign(env, Object.fromEntries(server.env.map(e => [e.name, e.value])));
  assert(env.FLOW_PLUGIN_PORT && env.FLOW_PLUGIN_TICKET);
  assert(!args.join(" ").includes(env.FLOW_PLUGIN_TICKET));
  const rpc = startAgentRpc({ file: server.command, args: server.args, env, cwd: process.cwd() }, {
    request: async () => assert.fail("Unexpected MCP question"), notify() {},
  }, AbortSignal.timeout(18000));
  try {
    const init = await rpc.call("initialize", { protocolVersion: "2025-06-18", capabilities: {},
      clientInfo: { name: "fixture", version: "1.0.0" } });
    assert.equal(init.protocolVersion, "2025-06-18");
    rpc.notify("notifications/initialized", {});
    const { tools } = await rpc.call("tools/list", {});
    assert(tools.some(t => t.name === "meshy__get_balance" && t.annotations.readOnlyHint));
    assert(tools.some(t => t.name === "meshy__text_to_3d_preview" && !t.annotations.readOnlyHint));
    const balance = await rpc.call("tools/call", { name: "meshy__get_balance", arguments: {} });
    assert.equal(JSON.parse(balance.content[0].text).data.balance, 125);
    if (charge) {
      const out = await rpc.call("tools/call", { name: "meshy__text_to_3d_preview", arguments: { prompt: "离线测试用灯笼" } });
      assert.equal(out.isError, true);
      assert.match(out.content[0].text, /未获确认/);
    } else {
      const path = "assets/meshy/agent-delivery.glb";
      const out = await rpc.call("tools/call", { name: "meshy__download_model",
        arguments: { task_id: "task-101", format: "glb", path } });
      assert.equal(JSON.parse(out.content[0].text).saved.path, path);
    }
    return "MCP 余额 125" + (charge ? "，用户已拒绝生成" : "");
  } finally { await rpc.close(); }
}

if (args.includes("--version") || args.includes("--help")) {
  console.log(args.includes("--help") ? "Options: --acp" : "1.1.0");
  input.close();
} else if (args.includes("--input-format")) {
  const raw = readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8");
  assert(!raw.includes(process.env.FLOW_PLUGIN_TICKET));
  const config = JSON.parse(raw);
  for await (const raw of input) {
    if (JSON.parse(raw).type !== "user") continue;
    write({ type: "system", subtype: "init", session_id: sessionId });
    write({ type: "result", result: await query(config.mcpServers.flow_plugins, false) });
    break;
  }
} else {
  let bridge;
  for await (const raw of input) {
    const { id, method, params } = JSON.parse(raw);
    const reply = result => write({ jsonrpc: "2.0", id, result });
    switch (method) {
      case "initialize":
        reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
        break;
      case "session/new": case "session/resume":
        bridge = params.mcpServers.find(s => s.name === "flow_plugins");
        reply({ sessionId });
        break;
      case "session/prompt": {
        const text = await query(bridge, true);
        write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text },
        } } });
        reply({ stopReason: "end_turn" });
        break;
      }
      default:
        if (id != null) reply({});
    }
  }
}
