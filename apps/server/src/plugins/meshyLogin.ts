import { createServer } from "node:http";
import * as oauth from "oauth4webapi";
import type { MeshyRegion } from "@flow/shared";
import type { Credential } from "./credentials.js";
import { check } from "@flow/shared/plugin-node";
import { boundedBody, type PluginNetwork } from "./network.js";

type Tokens = Extract<Credential, { type: "oauth" }>;

export function meshyEndpoint(region: MeshyRegion) {
  return "https://mcp.meshy." + (region === "cn" ? "cn" : "ai") + "/mcp";
}

function authority(region: MeshyRegion): oauth.AuthorizationServer {
  const issuer = region === "cn" ? "https://api.meshy.cn" : "https://api.meshy.ai";
  return {
    issuer, authorization_response_iss_parameter_supported: true,
    registration_endpoint: issuer + "/openapi/oauth/register",
    authorization_endpoint: (region === "cn" ? "https://meshy.cn" : "https://www.meshy.ai") + "/oauth/authorize",
    token_endpoint: issuer + "/openapi/oauth/token",
  };
}

function options(network: PluginNetwork, signal: AbortSignal) {
  return {
    signal,
    [oauth.customFetch]: (url: string, init: RequestInit) => network.request(url, init, async response => {
      const bytes = await boundedBody(response, 64 * 1024);
      return new Response(bytes, { status: response.status, headers: response.headers });
    }, 15_000),
  };
}

function tokens(result: oauth.TokenEndpointResponse, clientId: string, previous?: string): Tokens {
  check(result.token_type === "bearer" && result.access_token, "Meshy 未返回可用的登录凭据。");
  return { type: "oauth", clientId, token: result.access_token, refresh: result.refresh_token ?? previous,
    expiresAt: Date.now() + (result.expires_in ?? 900) * 1000 };
}

export async function refreshMeshy(region: MeshyRegion, previous: Tokens, network: PluginNetwork, signal: AbortSignal) {
  const server = authority(region);
  const client = { client_id: previous.clientId };
  check(previous.refresh, "Meshy 登录已过期，请重新登录。");
  try {
    const response = await oauth.refreshTokenGrantRequest(server, client, oauth.None(), previous.refresh,
      { ...options(network, signal), additionalParameters: { resource: meshyEndpoint(region) } });
    return tokens(await oauth.processRefreshTokenResponse(server, client, response), client.client_id, previous.refresh);
  } catch { throw new Error("无法刷新 Meshy 登录，请检查网络或重新登录。"); }
}

// A private loopback listener handles exactly one state-bound callback. The
// code verifier, callback code and access/refresh tokens stay in this process.
export async function beginMeshyLogin(region: MeshyRegion, network: PluginNetwork, signal: AbortSignal,
  complete: (auth?: Tokens) => Promise<void>) {
  const issuer = authority(region);
  const state = oauth.generateRandomState();
  const verifier = oauth.generateRandomCodeVerifier();
  const listener = createServer();
  const close = () => {
    signal.removeEventListener("abort", close);
    listener.close();
    listener.closeAllConnections();
  };
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    const address = listener.address();
    check(address && typeof address === "object", "无法创建本地登录回调。");
    const origin = "http://127.0.0.1:" + address.port;
    const redirect = origin + "/oauth/callback";
    const resource = meshyEndpoint(region);
    const registration = await oauth.dynamicClientRegistrationRequest(issuer, {
      client_name: "Flow", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"], token_endpoint_auth_method: "none",
    }, options(network, signal));
    const client = await oauth.processDynamicClientRegistrationResponse(registration);
    const url = new URL(issuer.authorization_endpoint!);
    url.search = new URLSearchParams({ response_type: "code", client_id: client.client_id, resource, redirect_uri: redirect,
      state, code_challenge_method: "S256", code_challenge: await oauth.calculatePKCECodeChallenge(verifier) }).toString();
    let received = false;
    signal.throwIfAborted();
    listener.on("request", async (req, res) => {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Content-Security-Policy", "default-src 'none'");
      let callback: URL;
      try { callback = new URL(req.url!, origin); }
      catch { res.writeHead(400).end(); return; }
      if (received || req.method !== "GET" || "http://" + req.headers.host !== origin || callback.origin !== origin ||
          callback.pathname !== "/oauth/callback" || callback.searchParams.get("state") !== state) {
        res.writeHead(404).end();
        return;
      }
      received = true;
      listener.close();
      signal.removeEventListener("abort", close);
      try {
        const params = oauth.validateAuthResponse(issuer, client, callback, state);
        const response = await oauth.authorizationCodeGrantRequest(issuer, client, oauth.None(), params, redirect, verifier,
          { ...options(network, signal), additionalParameters: { resource } });
        const result = await oauth.processAuthorizationCodeResponse(issuer, client, response);
        signal.throwIfAborted();
        await complete(tokens(result, client.client_id));
        res.end("已连接 Meshy。请返回 Flow，可以关闭此页。");
      } catch {
        await complete().catch(() => {});
        res.writeHead(400).end("未完成登录。请返回 Flow 检查站点和网络后重试。");
      }
    });
    return url.href;
  } catch {
    close();
    throw new Error("无法启动 Meshy 登录，请检查站点与网络，或改用 API Key。");
  }
}
