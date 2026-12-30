import { lookup } from "node:dns";
import { BlockList, isIPv4 } from "node:net";
import { Agent } from "undici";
import type { ProxySettingsService } from "../system/proxySettings.js";
import { check, publicUrl } from "@flow/shared/plugin-node";

const reserved = new BlockList();
for (const cidr of ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3"]) {
  const [address, bits] = cidr.split("/");
  reserved.addSubnet(address, Number(bits));
}
reserved.addSubnet("2001::", 23, "ipv6");
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");

export function isPublicAddress(address: string) {
  return isIPv4(address) ? !reserved.check(address) :
    /^[23][0-9a-f]{3}:/i.test(address) && !reserved.check(address, "ipv6");
}

// Check the addresses returned to the socket, not a separate DNS preflight.
// User-supplied servers never receive the system proxy credentials.
function publicDispatcher() {
  return new Agent({ connect: {
    lookup(host, opts, callback) {
      lookup(host, { ...opts, all: true }, (error, records) => {
        if (error) return callback(error, "", 0);
        const available = records.filter(r => isPublicAddress(r.address));
        if (!available.length) return callback(new Error("仅允许公共网络地址。"), "", 0);
        if (opts.all) callback(null, available);
        else callback(null, available[0].address, available[0].family);
      });
    },
  } });
}

export async function boundedBody(response: Response, maximum: number) {
  check(Number(response.headers.get("content-length") ?? 0) <= maximum, "服务响应过大。");
  const chunks: Buffer[] = [];
  let total = 0;
  if (response.body) for await (const chunk of response.body) {
    total += chunk.byteLength;
    check(total <= maximum, "服务响应过大。");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, total);
}

export class PluginNetwork {
  constructor(private proxy?: ProxySettingsService, private fetchImpl: typeof fetch = fetch) {}

  async request<T>(address: string, init: RequestInit, consume: (response: Response) => Promise<T>, timeout = 30_000): Promise<T> {
    const url = publicUrl(address);
    const official = /^(?:mcp|api)\.meshy\.(?:ai|cn)$/.test(url.hostname);
    const dispatcher = official ? this.proxy?.createUndiciDispatcher(url) : publicDispatcher();
    const limit = AbortSignal.timeout(timeout);
    const signal = init.signal ? AbortSignal.any([limit, init.signal]) : limit;
    let response: Response | undefined;
    try {
      const options = { ...init, dispatcher, redirect: "error" as const, credentials: "omit" as const, signal };
      // Node and the app's undici expose the same dispatcher protocol but
      // ship different TypeScript declarations for its optional interceptors.
      response = await this.fetchImpl(url.href, options as RequestInit);
      return await consume(response);
    } catch (error) {
      if (init.signal?.aborted) throw new Error("插件请求已取消。");
      if (limit.aborted) throw new Error("连接插件服务超时。");
      if (!response || error instanceof TypeError) throw new Error("无法连接插件服务，请检查网络或代理设置。");
      throw error;
    } finally {
      await response?.body?.cancel().catch(() => {});
      await dispatcher?.destroy().catch(() => {});
    }
  }
}
