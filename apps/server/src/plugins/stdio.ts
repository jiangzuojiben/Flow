// Standalone MCP stdio companion. Runs under the server's Node binary in
// development and in a packaged app. No SDK, project code or credentials.
import { createInterface } from "node:readline";

const port = process.env.FLOW_PLUGIN_PORT;
const ticket = process.env.FLOW_PLUGIN_TICKET;
if (!port || !/^\d{1,5}$/.test(port) || !ticket || !/^[0-9a-f-]{36}$/.test(ticket)) process.exit(1);
const endpoint = "http://127.0.0.1:" + port + "/api/plugins/agent";
const active = new Map<string | number, AbortController>();
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const write = (frame: unknown) => process.stdout.write(JSON.stringify(frame) + "\n");
const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

input.on("line", async line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message?.jsonrpc !== "2.0") return;
  const { method, id, params } = message;
  if (method === "notifications/cancelled") { active.get(params?.requestId)?.abort(); return; }
  if (typeof id !== "number" && typeof id !== "string" || active.has(id)) return;
  const reply = (result: unknown) => write({ jsonrpc: "2.0", id, result });
  const error = (code: number, reason: string) => write({ jsonrpc: "2.0", id, error: { code, message: reason } });
  if (method === "initialize") return reply({
    protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
    capabilities: { tools: {} }, serverInfo: { name: "flow_plugins", version: "1.0.0" },
  });
  if (method === "ping") return reply({});
  if (method !== "tools/list" && method !== "tools/call") return error(-32601, "Unsupported method");
  if (active.size >= 12 || line.length > 64_000) return error(-32602, "请求过多或过大。");
  const controller = new AbortController();
  active.set(id, controller);
  try {
    const response = await fetch(endpoint, {
      method: "POST", redirect: "error", signal: controller.signal,
      headers: { "content-type": "application/json", authorization: "Bearer " + ticket },
      body: JSON.stringify({ method, params }),
    });
    const payload = await response.json() as { ok: boolean; result: unknown; error?: string };
    if (payload.ok) reply(payload.result);
    else if (method === "tools/call") reply({ isError: true, content: [{ type: "text", text: payload.error ?? "插件调用失败。" }] });
    else error(-32603, "插件会话不可用。");
  } catch {
    if (!controller.signal.aborted) error(-32603, "无法连接 Flow 插件服务，请核对操作结果。");
  } finally { active.delete(id); }
});
input.on("close", () => { for (const request of active.values()) request.abort(); });
