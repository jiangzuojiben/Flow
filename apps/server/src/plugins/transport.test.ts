import { DatabaseSync } from "node:sqlite";
import * as oauth from "oauth4webapi";
import { describe, expect, it, vi } from "vitest";
import { PluginConnections } from "./connections.js";
import { meshyEndpoint } from "./meshyLogin.js";
import { PluginNetwork } from "./network.js";
import { PluginRegistry } from "./registry.js";
import { RemoteMcp } from "./remote.js";

const signal = new AbortController().signal;
const tools = (name: string) => [{ name, description: name, inputSchema: { type: "object", properties: {} } }];

describe("remote MCP", () => {
  it("negotiates a stateful session, handles paginated SSE and closes it without replaying calls", async () => {
    const methods: string[] = [];
    const network = new PluginNetwork(undefined, async (_address, init) => {
      expect(init?.redirect).toBe("error");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer local-test");
      const { id, method, params } = JSON.parse(String(init?.body ?? '{"method":"DELETE"}'));
      methods.push(method);
      const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
      if (method === "initialize") return Response.json(reply({ protocolVersion: "2025-06-18" }),
        { headers: { "Mcp-Session-Id": "private-session" } });
      expect(headers.get("mcp-session-id")).toBe("private-session");
      expect(headers.get("mcp-protocol-version")).toBe("2025-06-18");
      if (method === "notifications/initialized" || method === "DELETE") return new Response(null, { status: 202 });
      if (method === "tools/list" && !params.cursor)
        return Response.json(reply({ tools: [...tools("get_task"), ...tools("untrusted")], nextCursor: "next" }));
      if (method === "tools/list") expect(params.cursor).toBe("next");
      const result = method === "tools/list" ? { tools: tools("get_balance") } :
        { content: [{ type: "text", text: '{"balance":6,"note":"积分"}' }] };
      const text = ': keep-alive\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n'
        + 'data: {"jsonrpc":"2.0","id":99,"result":{}}\n\n' + "event: message\ndata: " + JSON.stringify(reply(result)) + "\r\n\r\n";
      const bytes = new TextEncoder().encode(text);
      const stream = new ReadableStream({ start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
        // A valid server can leave this open indefinitely after the answer.
      } });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
    });
    const client = new RemoteMcp(network, meshyEndpoint("global"), "local-test", signal);
    const list = await client.list(["get_balance", "get_task"]);
    expect(list.map(t => t.name)).toEqual(["get_task", "get_balance"]);
    expect(await client.call("get_balance", {})).toEqual({ balance: 6, note: "积分" });
    await client.close();
    expect(methods).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list", "tools/call", "DELETE"]);
  });

  it("rejects mismatched IDs, hostile schemas and remote errors without leaking response data", async () => {
    const hidden = "secret-from-remote";
    const open = (response: () => Response) => new RemoteMcp(new PluginNetwork(undefined, async (_, init) => {
      const { id, method } = JSON.parse(String(init?.body));
      if (method === "initialize") return Response.json({ id, jsonrpc: "2.0", result: { protocolVersion: "2025-11-25" } });
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      return response();
    }), meshyEndpoint("cn"), undefined, signal);
    await expect(open(() => Response.json({ id: 999, jsonrpc: "2.0", result: {} })).list([])).rejects.toThrow(/不匹配/);
    await expect(open(() => Response.json({ id: 2, jsonrpc: "2.0", result: { tools: [{
      name: "get_task", inputSchema: { type: "object", properties: { task: { $ref: "https://example.org/schema" } } },
    }] } })).list(["get_task"])).rejects.toThrow(/引用/);
    await expect(open(() => Response.json({ id: 2, jsonrpc: "2.0", result: { isError: true,
      content: [{ type: "text", text: "scope_not_granted " + hidden }] } })).call("get_task", {}))
      .rejects.toThrow(/^请求被拒绝，请检查密钥权限和 IP 白名单。$/);
    await expect(open(() => new Response(hidden, { status: 401 })).call("get_task", {})).rejects.toThrow(/登录已失效/);
    await expect(open(() => new Response(hidden, { headers: { "content-length": "999999999" } })).list([])).rejects.toThrow(/过大/);
  });
});

describe("Meshy OAuth", () => {
  it.each(["cn", "global"] as const)("uses a single state-bound PKCE callback and rotates tokens once for %s", async region => {
    const suffix = region === "cn" ? "cn" : "ai";
    const issuer = "https://api.meshy." + suffix;
    const db = new DatabaseSync(":memory:");
    const registry = new PluginRegistry(db, vi.fn());
    const plugin = registry.get("meshy");
    plugin.state.enabled = true;
    registry.configure(plugin.id, { region });
    let redirect = "", verifier = "", grants = 0, renewals = 0;
    const client = new PluginConnections(registry, new PluginNetwork(undefined, async (url, init) => {
      if (url === issuer + "/openapi/oauth/register") {
        const data = JSON.parse(String(init?.body));
        expect(data.token_endpoint_auth_method).toBe("none");
        redirect = data.redirect_uris[0];
        expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
        return Response.json({ client_id: "local-client", ...data }, { status: 201 });
      }
      if (url === issuer + "/openapi/oauth/token") {
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("resource")).toBe(meshyEndpoint(region));
        expect(body.get("client_id")).toBe("local-client");
        if (body.get("grant_type") === "refresh_token") {
          renewals++;
          expect(body.get("refresh_token")).toBe("refresh-one");
          return Response.json({ access_token: "access-two", refresh_token: "refresh-two", token_type: "Bearer", expires_in: 3600 });
        }
        grants++;
        expect(body.get("redirect_uri")).toBe(redirect);
        expect(body.get("code")).toBe("local-code");
        verifier = body.get("code_verifier")!;
        return Response.json({ access_token: "access-one", refresh_token: "refresh-one", token_type: "Bearer", expires_in: 30 });
      }
      expect(url).toBe(meshyEndpoint(region));
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer access-one");
      const { id, method } = JSON.parse(String(init?.body));
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      return Response.json({ id, jsonrpc: "2.0", result: method === "initialize"
        ? { protocolVersion: "2025-11-25" } : { tools: tools("get_balance") } });
    }));
    try {
      const { url } = await client.login(plugin, signal);
      const auth = new URL(url);
      expect(auth.origin).toBe(region === "cn" ? "https://meshy.cn" : "https://www.meshy.ai");
      expect(auth.searchParams.get("redirect_uri")).toBe(redirect);
      expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
      expect(auth.searchParams.get("resource")).toBe(meshyEndpoint(region));
      const callback = new URL(redirect);
      callback.searchParams.set("iss", issuer);
      callback.searchParams.set("code", "local-code");
      callback.searchParams.set("state", "wrong-state");
      expect((await fetch(callback)).status).toBe(404);
      expect(grants).toBe(0);
      callback.searchParams.set("state", auth.searchParams.get("state")!);
      const reply = await fetch(callback);
      expect(await reply.text()).toContain("已连接");
      expect(reply.status).toBe(200);
      expect(grants).toBe(1);
      expect(await oauth.calculatePKCECodeChallenge(verifier)).toBe(auth.searchParams.get("code_challenge"));
      expect(registry.info(plugin)).toMatchObject({ credential: "oauth", login: undefined, error: undefined });
      expect(await Promise.all([client.token(plugin), client.token(plugin)])).toEqual(["access-two", "access-two"]);
      expect(renewals).toBe(1);
      expect(registry.credentials.get(plugin.scope)).toMatchObject({ refresh: "refresh-two" });
      expect(JSON.stringify(registry.catalog())).not.toContain("access-");
    } finally { registry.stop(); db.close(); }
  });

  it("rejects a wrong issuer, supports cancelling a pending login and never stores a grant", async () => {
    const db = new DatabaseSync(":memory:");
    const registry = new PluginRegistry(db, vi.fn());
    const plugin = registry.get("meshy");
    const receive = vi.fn(async () => Response.json({ client_id: "test-id" }, { status: 201 }));
    const client = new PluginConnections(registry, new PluginNetwork(undefined, receive));
    try {
      const url = new URL((await client.login(plugin, signal)).url);
      const callback = new URL(url.searchParams.get("redirect_uri")!);
      callback.searchParams.set("state", url.searchParams.get("state")!);
      callback.searchParams.set("iss", "https://example.org");
      callback.searchParams.set("code", "not-exchanged");
      expect((await fetch(callback)).status).toBe(400);
      expect(plugin.error).toContain("失败");
      expect(receive).toHaveBeenCalledTimes(1);
      const again = new URL((await client.login(plugin, signal)).url);
      plugin.login!.abort();
      expect(plugin.login).toBeUndefined();
      await expect(fetch(again.searchParams.get("redirect_uri")!)).rejects.toThrow();
      expect(registry.credentials.get(plugin.scope)).toBeUndefined();
    } finally { registry.stop(); db.close(); }
  });
});
