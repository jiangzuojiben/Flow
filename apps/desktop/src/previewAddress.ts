// URL.port is empty for an explicit default port, including ws:80 / wss:443.
export function webPort(url: URL) {
  if (url.protocol === "http:" || url.protocol === "ws:") return Number(url.port || 80);
  if (url.protocol === "https:" || url.protocol === "wss:") return Number(url.port || 443);
}

export function localRuntime(serverUrl: string) {
  try {
    const url = new URL(serverUrl);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  } catch { return false; }
}

export function serviceAddress(service: { host: string; port: number }, serverUrl: string, rendererUrl: string) {
  const { host, port } = service;
  if (!localRuntime(serverUrl) || (host !== "127.0.0.1" && host !== "[::1]") ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      port === webPort(new URL(serverUrl)) || port === webPort(new URL(rendererUrl))) return;
  const protocol = port === 443 || port === 8443 ? "https" : "http";
  return new URL(protocol + "://" + host + ":" + port).href;
}
