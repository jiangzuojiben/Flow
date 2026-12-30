import type { Credential } from "./credentials.js";
import { check, object } from "@flow/shared/plugin-node";
import { beginMeshyLogin, refreshMeshy } from "./meshyLogin.js";
import { PluginNetwork } from "./network.js";
import type { InstalledPlugin, PluginRegistry } from "./registry.js";
import { RemoteMcp } from "./remote.js";

export class PluginConnections {
  constructor(private registry: PluginRegistry, readonly network: PluginNetwork) {}

  async token(plugin: InstalledPlugin) {
    if (plugin.auth === "none") return;
    const credentials = this.registry.credentials;
    const auth = credentials.get(plugin.scope);
    check(auth, "请先在插件设置中登录或配置密钥。");
    if (auth.type === "key" || auth.expiresAt > Date.now() + 60_000) return auth.token;
    if (!plugin.renewing) {
      const signal = plugin.lifetime.signal;
      plugin.renewing = refreshMeshy(plugin.state.region, auth, this.network, signal).then(next => {
        signal.throwIfAborted();
        credentials.set(plugin.scope, next);
        return next;
      }).finally(() => { if (!signal.aborted) plugin.renewing = undefined; });
    }
    return (await plugin.renewing).token;
  }

  async refresh(plugin: InstalledPlugin, signal: AbortSignal, next?: Credential) {
    check(plugin.endpoint, "此插件没有远程连接。");
    check(!plugin.connecting, "正在检查连接，请稍等。");
    plugin.connecting = true;
    const lifetime = plugin.lifetime.signal;
    const scope = plugin.scope;
    const active = AbortSignal.any([lifetime, signal]);
    try {
      const token = next?.token ?? await this.token(plugin);
      active.throwIfAborted();
      const client = new RemoteMcp(this.network, plugin.endpoint, token, active);
      const tools = await client.list(plugin.remoteNames).finally(() => client.close());
      active.throwIfAborted();
      check(tools.length, "服务器未提供清单中声明的工具。");
      const serialized = JSON.stringify(tools);
      check(serialized.length <= 512 * 1024 && (!token || !serialized.includes(token)), "工具清单过大或包含凭据。");
      if (next) {
        this.registry.credentials.set(scope, next);
        plugin.credential = next.type;
      }
      // Revoke queued approvals and old MCP leases after a change of account
      // or schema. Existing capabilities must not transfer to the new account.
      if (next || JSON.stringify(plugin.state.remote) !== serialized) plugin.stop();
      plugin.error = undefined;
      plugin.state.remote = tools;
      return this.registry.save(plugin);
    } finally {
      if (!lifetime.aborted) plugin.connecting = false;
    }
  }

  async key(input: unknown, signal: AbortSignal) {
    check(object(input) && typeof input.id === "string" && typeof input.key === "string", "密钥设置无效。");
    const plugin = this.registry.active(input.id);
    check(plugin.fingerprint === input.fingerprint && plugin.endpoint === input.endpoint && plugin.auth !== "none",
      "插件或站点已改变，请重新核对凭据。");
    check(!plugin.login, "请先取消进行中的登录。");
    const key = input.key.trim();
    check(/^[\x21-\x7e]{8,4096}$/.test(key), "请输入有效的 API Key，不含 Bearer 前缀。");
    return this.refresh(plugin, signal, { type: "key", token: key });
  }

  async login(plugin: InstalledPlugin, shutdown: AbortSignal) {
    check(plugin.auth === "meshy", "此插件不支持账号登录。");
    check(!plugin.login && !plugin.connecting, "请先完成或取消当前连接。");
    const pending = new AbortController();
    plugin.login = pending;
    plugin.error = undefined;
    const signal = AbortSignal.any([shutdown, pending.signal, AbortSignal.timeout(300_000)]);
    const fail = (message: string) => {
      if (plugin.login !== pending) return;
      plugin.login = undefined;
      plugin.error = message;
      this.registry.changed();
    };
    signal.addEventListener("abort", () => fail("登录已取消或超时。"), { once: true });
    try {
      const url = await beginMeshyLogin(plugin.state.region, this.network, signal, async auth => {
        if (signal.aborted || plugin.login !== pending) throw new Error("此登录已失效。");
        if (!auth) return fail("登录失败或已拒绝，请检查站点与网络。");
        try { await this.refresh(plugin, signal, auth); }
        catch (error) {
          fail("Meshy 授权或工具发现失败，请重新登录。");
          throw error;
        }
      });
      this.registry.changed();
      return { url };
    } catch (error) {
      fail("无法启动 Meshy 登录，请重试。");
      throw error;
    }
  }
}
