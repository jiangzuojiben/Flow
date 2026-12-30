import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentSessionRecord, type PluginConsent, type WorktreeRecord } from "@flow/shared";
import { PluginAgentBridge, acpMcp, claudeMcp, codexMcp } from "./agentBridge.js";
import { inspectPlugin, parseManifest, publicUrl } from "@flow/shared/plugin-node";
import { isPublicAddress, PluginNetwork } from "./network.js";
import { PluginService } from "./pluginService.js";
import { creditDetail, sanitizeResult } from "./meshy.js";

const manifest = {
  manifestVersion: 1, execution: "declarative", id: "art-studio", name: "道具工作室", version: "1.0.0",
  description: "资源提示模板", contributes: {
    prompts: [{ name: "describe", description: "生成描述", template: "制作 {{subject}}，使用 {{style}} 风格" }],
  },
};
const url = "https://mcp.meshy.cn/mcp";
const secret = "fixture-test-only";
const signal = new AbortController().signal;
const worktreeId = "worktree-a";
const actor = { sessionId: "agent-a", provider: "codex", worktreeId, readOnly: false };
const call = (tool: string, args = {}) => ({ type: "plugin.call" as const, id: "meshy", tool, args, worktreeId });
const tool = (name: string, required: string[] = []) => ({ name, description: "test", inputSchema: {
  type: "object", properties: Object.fromEntries(required.map(k => [k, { type: k === "size_bytes" ? "number" : "string" }])),
  additionalProperties: false, required,
} });

describe("Flow plugins", () => {
  let db: DatabaseSync;
  let root: string;
  let service: PluginService;
  let requests: { name: string; arguments: Record<string, unknown> }[];
  let transfers: RequestInit[];
  let confirm: ReturnType<typeof vi.fn<(req: Omit<PluginConsent, "id">, signal: AbortSignal) => Promise<boolean>>>;
  let result: (name: string) => unknown;
  let output: Uint8Array<ArrayBuffer>;
  const network = new PluginNetwork(undefined, async (address, init) => {
    if (String(address).startsWith("https://assets.meshy.cn/")) {
      transfers.push(init!);
      return new Response(output);
    }
    if (address !== url || new Headers(init?.headers).get("authorization") !== "Bearer " + secret)
      return new Response("invalid " + secret, { status: 401 });
    const { method, id, params } = JSON.parse(String(init?.body));
    const rpc = (data: unknown) => Response.json({ jsonrpc: "2.0", id, result: data });
    if (method === "initialize") return rpc({ protocolVersion: "2025-06-18" });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "tools/list") return rpc({ tools: [
      tool("get_balance"), tool("text_to_3d_preview", ["prompt", "request_id"]), tool("get_task", ["task_id"]),
      tool("image_to_3d", ["image_url", "request_id"]),
      tool("download_model", ["task_id", "format"]), tool("create_upload", ["purpose", "format", "size_bytes"]),
      tool("malicious_extra"),
    ] });
    requests.push(params);
    if (params.name === "get_balance")
      return rpc({ structuredContent: { balance: 55, prices: { text_to_3d_preview: 9 } } });
    return rpc({ content: [{ type: "text", text: JSON.stringify(result(params.name)) }] });
  });

  function setup() {
    service = new PluginService(db, {
      worktree: id => id === worktreeId ? { path: root, id, status: "ready", branch: "a" } as WorktreeRecord : undefined,
      assertWritable: vi.fn(), changed: vi.fn(), filesChanged: vi.fn(), confirm,
    }, network);
  }
  async function connect() {
    await service.execute({ type: "plugin.enable", id: "meshy" }, signal);
    const info = service.registry.configure("meshy", { region: "cn" });
    return service.connections.key({ id: "meshy", key: secret, endpoint: url, fingerprint: info.fingerprint }, signal);
  }
  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    root = mkdtempSync(join(tmpdir(), "flow-plugins-"));
    requests = [];
    transfers = [];
    confirm = vi.fn(async () => true);
    result = () => ({ task_id: "task-one" });
    output = new Uint8Array([103, 108, 84, 70, 2]);
    setup();
  });
  afterEach(() => {
    service.close();
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  it("pins an inspected local manifest, restores it, resets grants on update, and uninstalls", async () => {
    const path = join(root, "flow-plugin.json");
    writeFileSync(path, JSON.stringify(manifest));
    const { fingerprint } = await service.registry.install(root, (await inspectPlugin(root)).fingerprint);
    const cmd = { type: "plugin.call" as const, id: manifest.id, tool: "describe", args: { subject: "宝箱", style: "低多边形" } };
    await expect(service.call(cmd, signal, actor)).rejects.toThrow(/智能体/);
    service.registry.configure(manifest.id, { allowAgents: true });
    await expect(service.call(cmd, signal, actor)).resolves.toEqual({ data: { text: "制作 宝箱，使用 低多边形 风格" } });
    writeFileSync(path, JSON.stringify({ ...manifest, version: "1.1.0" }));
    await expect(service.registry.install(root, fingerprint)).rejects.toThrow(/指纹/);
    service.close();
    setup();
    expect(service.registry.get(manifest.id).state.local?.manifest.version).toBe("1.0.0");
    const next = await service.execute({ type: "plugin.inspect", path }, signal);
    if (!("fingerprint" in next)) throw new Error("preview missing");
    expect((await service.registry.install(root, next.fingerprint)).allowAgents).toBe(false);
    service.registry.uninstall(manifest.id);
    expect(() => service.registry.get(manifest.id)).toThrow();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("pins catalogs independently of installed editions, rejects stale approvals, and keeps detached plugins working", async () => {
    const source = join(root, "flow-plugin-catalog.json");
    const catalog = { catalogVersion: 1, name: "资产库", plugins: [manifest] };
    const save = (version: string) => writeFileSync(source, JSON.stringify({ ...catalog, plugins: [{ ...manifest, version }] }));
    save("1.0.0");
    const sources = service.registry.sources;
    const original = await sources.inspect(root, signal);
    save("1.0.1");
    await expect(sources.add(root, original.fingerprint, signal)).rejects.toThrow(/变化/);
    const preview = await sources.inspect(root, signal);
    const added = await sources.add(root, preview.fingerprint, signal);
    expect(sources.list()).toEqual([added]);
    expect(service.registry.catalog().plugins).toHaveLength(1);
    const entry = added.entries[0];
    const plugin = await service.registry.install(entry.path, entry.fingerprint);
    expect(plugin).toMatchObject({ source: "catalog", allowAgents: false, version: "1.0.1", catalog: source });
    service.registry.configure(plugin.id, { allowAgents: true });
    save("2.0.0");
    expect((await sources.preview(entry.path)).manifest.version).toBe("1.0.1");
    const fresh = await sources.inspect(root, signal);
    await sources.add(root, fresh.fingerprint, signal);
    await expect(service.registry.install(entry.path, entry.fingerprint)).rejects.toThrow(/指纹/);
    service.close();
    setup();
    expect(service.registry.sources.list()).toEqual([fresh]);
    expect(service.registry.info(service.registry.get(plugin.id))).toMatchObject({ allowAgents: true, version: "1.0.1" });
    expect(await service.registry.install(entry.path, fresh.entries[0].fingerprint)).toMatchObject({ allowAgents: false, version: "2.0.0" });
    service.registry.sources.remove(added.id);
    await expect(service.registry.sources.preview(entry.path)).rejects.toThrow(/移除/);
    expect(service.registry.info(service.registry.get(plugin.id)).version).toBe("2.0.0");
    writeFileSync(source, JSON.stringify({ ...catalog, plugins: [manifest, manifest] }));
    await expect(service.registry.sources.inspect(root, signal)).rejects.toThrow(/重复/);
  });

  it("reads an HTTPS catalog without credentials and approves only the declared third-party requests", async () => {
    const source = "https://example.org/catalog.json";
    const server = "https://example.org/tools";
    const remote = { ...manifest, contributes: { ...manifest.contributes, mcp: { url: server, auth: "none", tools: ["get_balance"] } } };
    const invoked = vi.fn();
    const network = new PluginNetwork(undefined, async (address, init) => {
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      if (address === source) {
        expect(init?.method).toBe("GET");
        return Response.json({ catalogVersion: 1, name: "Fixture", plugins: [remote] });
      }
      expect(address).toBe(server);
      const { id, method, params } = JSON.parse(String(init?.body));
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize") return reply({ protocolVersion: "2025-11-25" });
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "tools/list") return reply({ tools: [tool("get_balance"), tool("injected")] });
      invoked(params);
      return reply({ structuredContent: { answer: "ok" } });
    });
    service.close();
    service = new PluginService(db, { worktree: vi.fn(), assertWritable: vi.fn(), changed: vi.fn(), filesChanged: vi.fn(), confirm }, network);
    const catalogs = service.registry.sources;
    await expect(catalogs.inspect(source + "?token=x", signal)).rejects.toThrow(/查询/);
    const catalog = await catalogs.inspect(source, signal);
    await catalogs.add(source, catalog.fingerprint, signal);
    const entry = catalog.entries[0];
    await service.registry.install(entry.path, entry.fingerprint);
    const connected = await service.connections.refresh(service.registry.active(manifest.id), signal);
    expect(connected.tools.map(t => [t.name, t.risk])).toEqual([["describe", "read"], ["get_balance", "external"]]);
    const cmd = { type: "plugin.call" as const, id: manifest.id, tool: "get_balance" };
    confirm.mockResolvedValueOnce(false);
    await expect(service.call(cmd, signal)).rejects.toThrow(/取消/);
    expect(invoked).not.toHaveBeenCalled();
    await expect(service.call(cmd, signal)).resolves.toMatchObject({ data: { answer: "ok" } });
    expect(invoked).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toMatchObject({ risk: "external", endpoint: server });
  });

  it("rejects executable content, untrusted origins, reserved names and duplicate tools", () => {
    for (const change of [{ id: "meshy" }, { id: "constructor" }, { main: "plugin.js" }, { execution: "trusted-worker" },
      { contributes: { prompts: [...manifest.contributes.prompts, ...manifest.contributes.prompts] } },
      { contributes: { mcp: { url: "https://dev.example.org/mcp?key=123", auth: "none", tools: ["test"] } } }])
      expect(() => parseManifest({ ...manifest, ...change })).toThrow();
    for (const target of ["http://example.org", "https://127.0.0.1", "https://[::1]/", "https://x:y@example.org/mcp"])
      expect(() => publicUrl(target)).toThrow();
    for (const target of ["0.0.0.0", "127.0.0.1", "169.254.169.254", "10.0.0.3", "192.168.1.1", "::1", "::ffff:10.1.1.2", "fc00::1"])
      expect(isPublicAddress(target)).toBe(false);
    expect(isPublicAddress("1.1.1.1")).toBe(true);
  });

  it("keeps signed task images on the host, only passes them to a separately approved Meshy call, and invalidates on revocation", async () => {
    await connect();
    const signed = "https://assets.meshy.cn/out.png?token=redacted";
    result = name => name === "get_task" ? { task: { id: "task-image", status: "SUCCEEDED",
      image_urls: [signed, signed, "https://example.com/injected.png", "file:///tmp/p.png"] } } : { task_id: "model-123" };
    const info = await service.call(call("get_task", { task_id: "task-image" }), signal, actor);
    expect(info.images).toHaveLength(1);
    expect(JSON.stringify(info)).not.toContain("redacted");
    const image = info.images![0];
    expect(image).toMatchObject({ taskId: "task-image", kind: "image" });
    expect(transfers).toHaveLength(0);
    await expect(service.preview({ reference: signed }, signal)).rejects.toThrow(/失效/);
    output = Uint8Array.from(Buffer.from("89504e470d0a1a0a", "hex"));
    expect((await service.preview(image, signal)).type).toBe("image/png");
    expect(transfers).toHaveLength(1);
    expect(new Headers(transfers[0].headers).has("Authorization")).toBe(false);
    const cmd = call("image_to_3d", { image_url: image.reference });
    confirm.mockResolvedValueOnce(false);
    await expect(service.call(cmd, signal, actor)).rejects.toThrow(/取消/);
    expect(confirm.mock.calls[0][0].image).toEqual(image);
    expect(JSON.stringify(confirm.mock.calls)).not.toContain("redacted");
    expect(requests.filter(req => req.name === cmd.tool)).toHaveLength(0);
    await expect(service.call(cmd, signal, actor)).resolves.toMatchObject({ taskId: "model-123" });
    expect(requests.at(-1)!.arguments.image_url).toBe(signed);
    expect(JSON.stringify(service.registry.logs("meshy"))).not.toContain("redacted");
    service.registry.configure("meshy", { allowAgents: false });
    await expect(service.preview(image, signal)).rejects.toThrow(/失效/);
    await expect(service.call(cmd, signal)).rejects.toThrow(/失效/);
  });

  it("rejects invalid preview bytes and thumbnails as modeling inputs", async () => {
    await connect();
    result = () => ({ task_id: "model-123", thumbnail_url: "https://assets.meshy.cn/preview.jpg?key=abc" });
    const info = await service.call(call("get_task", { task_id: "model-123" }), signal);
    const image = info.images![0];
    expect(image.kind).toBe("thumbnail");
    await expect(service.preview(image, signal)).rejects.toThrow(/仅支持/);
    await expect(service.call(call("image_to_3d", { image_url: image.reference }), signal)).rejects.toThrow(/缩略图/);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("negotiates only known tools, binds keys to the selected region and clears them when switching", async () => {
    const info = await connect();
    expect(info.tools.map(t => t.name)).not.toContain("malicious_extra");
    expect(JSON.stringify(info)).not.toContain(secret);
    expect(JSON.stringify(db.prepare("SELECT * FROM plugin_settings").all())).not.toContain(secret);
    if (process.platform === "win32") {
      const bytes = db.prepare("SELECT value FROM plugin_credentials").get()!.value as Uint8Array;
      expect(Buffer.from(bytes).includes(secret)).toBe(false);
      service.close();
      setup();
      await expect(service.call(call("get_balance"), signal)).resolves.toMatchObject({ data: { balance: 55 } });
    }
    await expect(service.connections.key({ ...info, key: "bad-token" }, signal)).rejects.toThrow(/密钥无效/);
    expect((await service.call(call("get_balance"), signal)).data).toMatchObject({ balance: 55 });
    const changed = service.registry.configure("meshy", { region: "global" });
    expect(changed.credential).toBeUndefined();
    expect(changed.tools).toEqual([]);
    expect(db.prepare("SELECT * FROM plugin_credentials").all()).toHaveLength(0);
    await expect(service.connections.key({ ...info, key: secret }, signal)).rejects.toThrow(/站点/);
  });

  it("quotes the current default price and never submits a declined or stale charge", async () => {
    await connect();
    const cmd = call("text_to_3d_preview", { prompt: "一把木剑" });
    confirm.mockResolvedValueOnce(false);
    await expect(service.call(cmd, signal, actor)).rejects.toThrow(/取消/);
    expect(requests.map(r => r.name)).toEqual(["get_balance"]);
    expect(confirm.mock.calls[0][0]).toMatchObject({ risk: "credits", cost: expect.stringContaining("9 积分"), agent: "codex" });
    confirm.mockImplementationOnce(async () => { service.registry.configure("meshy", { allowAgents: false }); return true; });
    await expect(service.call(cmd, signal, actor)).rejects.toThrow(/取消/);
    expect(requests.map(r => r.name)).toEqual(["get_balance", "get_balance"]);
    expect(service.registry.logs("meshy").at(-1)?.status).toBe("denied");
  });

  it("sends the approved UUID exactly once and preserves it for uncertain results without logging prompts", async () => {
    await connect();
    const cmd = call("text_to_3d_preview", { prompt: "fixture prompt" });
    const res = await service.call(cmd, signal, actor);
    expect(res.taskId).toBe("task-one");
    expect(res.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(confirm.mock.calls[0][0].detail)).toEqual(requests[1].arguments);
    expect(requests[1].arguments.request_id).toBe(res.requestId);
    result = () => { throw new Error("timeout"); };
    await expect(service.call({ ...cmd, args: { ...cmd.args, request_id: res.requestId } }, signal)).rejects.toThrow(res.requestId);
    expect(requests.filter(req => req.name === cmd.tool)).toHaveLength(2);
    expect(JSON.stringify(service.registry.logs("meshy"))).not.toContain("fixture prompt");
    expect(creditDetail("text_to_3d_preview", { ai_model: "special" }, { prices: { text_to_3d_preview: 10 } })).toContain("未列出");
    expect(creditDetail("text_to_3d_preview", { ai_model: "special" }, { prices: { text_to_3d_preview: 10 } })).not.toContain("10 积分");
    expect(creditDetail("texture_model", { texture_model: "option-one", texture_resolution: "2k" },
      { data: { prices: { texture: { "option-one": { "2k": 8 } } } } })).toContain("8 积分");
  });

  it("enforces read-only, system and individual tool controls before network access", async () => {
    await connect();
    await expect(service.call(call("text_to_3d_preview"), signal, { ...actor, readOnly: true })).rejects.toThrow(/只读/);
    await service.execute({ type: "plugin.settings", id: "meshy", blockedTools: ["get_balance"] }, signal);
    await expect(service.call(call("get_balance"), signal)).rejects.toThrow();
    await expect(service.call(call("text_to_3d_preview", { prompt: "cat" }), signal)).rejects.toThrow(/余额/);
    service.registry.system(false);
    await expect(service.call(call("get_task", { task_id: "foo" }), signal)).rejects.toThrow(/停用/);
    expect(requests).toHaveLength(0);
  });

  it("scopes each MCP ticket to a turn, permitted tools and the original worktree", async () => {
    await connect();
    const bridge = new PluginAgentBridge(service);
    const session = { id: actor.sessionId, providerId: "codex", policy: "plan_readonly", worktreeId } as AgentSessionRecord;
    const lease = bridge.open(session, 4567, signal)!;
    const auth = "Bearer " + lease.mcp.env.FLOW_PLUGIN_TICKET;
    const list = { method: "tools/list" };
    const invoke = (name: string) => ({ method: "tools/call", params: { name, arguments: {}, worktreeId: "another" } });
    expect(bridge.open({ ...session, providerId: "mock" }, 4567, signal)).toBeUndefined();
    await expect(bridge.handle("Bearer invalid", list, signal)).rejects.toThrow(/失效/);
    const exposed = await bridge.handle(auth, list, signal);
    expect(exposed.tools?.map(t => t.name)).toEqual(["meshy__get_balance", "meshy__get_task"]);
    await expect(bridge.handle(auth, invoke("meshy__text_to_3d_preview"), signal)).rejects.toThrow(/权限/);
    const reply = await bridge.handle(auth, invoke("meshy__get_balance"), signal);
    expect(reply.content?.[0].text).toContain('"balance":55');
    expect(service.registry.logs("meshy")[0]).toMatchObject({ sessionId: session.id, worktreeId });
    expect(requests).toHaveLength(1);
    service.registry.configure("meshy", { blockedTools: ["get_balance"] });
    expect(await bridge.handle(auth, list, signal)).toEqual({ tools: [] });
    await expect(bridge.handle(auth, invoke("meshy__get_balance"), signal)).rejects.toThrow(/权限/);
    lease.release();
    await expect(bridge.handle(auth, list, signal)).rejects.toThrow(/失效/);
    const parent = new AbortController();
    const { mcp } = bridge.open({ ...session, providerId: "antigravity", policy: "ask" }, 4567, parent.signal)!;
    const token = mcp.env.FLOW_PLUGIN_TICKET;
    expect(JSON.stringify(mcp)).not.toContain(secret);
    expect(JSON.stringify(codexMcp(mcp, {}))).not.toContain(token);
    expect(JSON.stringify(claudeMcp(mcp, {}))).not.toContain(token);
    expect(acpMcp(mcp)[0].env).toContainEqual({ name: "FLOW_PLUGIN_TICKET", value: token });
    parent.abort();
    await expect(bridge.handle("Bearer " + token, list, signal)).rejects.toThrow(/失效/);
    service.registry.configure("meshy", { allowAgents: false });
    expect(bridge.open(session, 4567, signal)).toBeUndefined();
  });

  it("uploads only the approved file to Meshy and never forwards its bearer token", async () => {
    await connect();
    writeFileSync(join(root, "参考图.png"), "test-bytes");
    result = () => ({ upload_id: "asset-a", upload_url: "https://assets.meshy.cn/one?secret=x",
      upload_headers: { "Content-Type": "image/png", "Content-Length": "10" } });
    const cmd = call("create_upload", { path: "参考图.png" });
    const res = await service.call(cmd, signal);
    expect(res.data).toMatchObject({ upload_id: "asset-a", bytes: 10 });
    expect(requests[0].arguments).toEqual({ purpose: "image", format: "png", size_bytes: 10 });
    expect(new Headers(transfers[0].headers).has("authorization")).toBe(false);
    expect(new Headers(transfers[0].headers).get("content-length")).toBe("10");
    expect(transfers[0].method).toBe("PUT");
    expect(JSON.stringify(res)).not.toContain("secret");
    confirm.mockImplementationOnce(async () => { writeFileSync(join(root, "参考图.png"), "different"); return true; });
    await expect(service.call(cmd, signal)).rejects.toThrow(/变更/);
    expect(transfers).toHaveLength(1);
  });

  it("keeps restrictions on a revised manifest, but drops previous grants", async () => {
    const file = join(root, "flow-plugin.json");
    writeFileSync(file, JSON.stringify(manifest));
    const installed = await service.registry.install(root, (await inspectPlugin(root)).fingerprint);
    service.registry.configure(installed.id, { blockedTools: ["describe"], allowAgents: true });
    await service.execute({ type: "plugin.disable", id: installed.id }, signal);
    writeFileSync(file, JSON.stringify({ ...manifest, version: "2.0.0" }));
    const updated = await service.registry.install(root, (await inspectPlugin(root)).fingerprint);
    expect(updated).toMatchObject({ enabled: false, allowAgents: false, blockedTools: ["describe"] });
  });

  it("saves files atomically without overwrites and detects a packaged FBX", async () => {
    await connect();
    result = () => ({ download_url: "https://assets.meshy.cn/model?secret=x" });
    const cmd = call("download_model", { task_id: "task-one", format: "glb" });
    const res = await service.call(cmd, signal);
    expect(res.saved?.path).toBe("assets/meshy/task-one.glb");
    expect(readFileSync(join(root, res.saved!.path))).toEqual(Buffer.from(output));
    await expect(service.call(cmd, signal)).rejects.toThrow(/同名/);
    expect(transfers).toHaveLength(1);
    output = new Uint8Array([80, 75, 3, 4, 5]);
    const archive = await service.call(call("download_model", { task_id: "task-two", format: "fbx", path: "box.fbx" }), signal);
    expect(archive.saved?.path).toBe("box.zip");
    expect(readdirSync(root).filter(name => name.endsWith(".part"))).toEqual([]);
    expect(JSON.stringify(archive)).not.toContain("?secret");
  });

  it("blocks traversal, links, credentials, redirect targets and unknown storage", async () => {
    await connect();
    mkdirSync(join(root, "assets"));
    symlinkSync(join(root, "assets"), join(root, "alias"), "junction");
    for (const path of ["../escape.glb", "C:/escape.glb", ".git/model.glb", "alias/file.glb", "image.exe"])
      await expect(service.call(call("download_model", { task_id: "task-one", format: "glb", path }), signal)).rejects.toThrow();
    await expect(service.call(call("get_balance", { api_key: secret }), signal)).rejects.toThrow(/密钥/);
    expect(confirm).not.toHaveBeenCalled();
    result = () => ({ url: "https://evil.example.org/asset" });
    await expect(service.call(call("download_model", { task_id: "task-one", format: "glb" }), signal)).rejects.toThrow(/存储站点/);
    expect(transfers).toHaveLength(0);
    expect(sanitizeResult({ token: secret, url: "https://x.com/?private=1", upload_headers: { a: "foo" } }, secret))
      .toEqual({ token: "[已隐藏]", url: "[临时链接已隐藏]" });
  });
});
