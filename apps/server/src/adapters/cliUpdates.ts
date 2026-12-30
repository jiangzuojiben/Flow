import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { AgentCliHealth, AgentCliRelease, AgentProviderId } from "@flow/shared";
import type { ProxySettingsService } from "../system/proxySettings.js";

// Fixed distribution names. A program's name or its user-provided arguments
// must never determine the URL, executable or upgrade command.
const packages: Partial<Record<AgentProviderId, string>> = {
  claude: "@anthropic-ai/claude-code", codex: "@openai/codex", copilot: "@github/copilot",
  gemini: "@google/gemini-cli", kimi: "@moonshot-ai/kimi-code", dsh: "@deepseek-ai/dsh",
  opencode: "opencode-ai", opencode2: "@opencode/cli", omp: "@oh-my-pi/pi-coding-agent",
  "mimo-code": "@mimo-ai/cli", "qwen-code": "@qwen-code/qwen-code", aug: "@augmentcode/auggie",
  kilo: "@kilocode/cli", codebuddy: "@tencent-ai/codebuddy-code",
};

const version = /^(\d{1,8})\.(\d{1,8})\.(\d{1,8})(?:-([\w.-]{1,48}))?(?:\+[\w.-]{1,48})?$/;
async function smallFile(path: string, max: number) {
  const s = await stat(path);
  return s.isFile() && s.size <= max ? readFile(path, "utf8") : "";
}

// A standalone binary next to an npm install is not necessarily managed by
// npm. Require both the matching executable target and the package manifest.
export async function identifyNpm(id: AgentProviderId, file?: string) {
  const name = packages[id];
  if (!name || !file) return;
  try {
    const path = await realpath(file);
    let dir: string, target: string;
    if (/\.cmd$/i.test(path)) {
      const shim = (await smallFile(path, 8192)).replaceAll("\\", "/");
      const prefix = "%dp0%/node_modules/" + name + "/";
      const start = shim.indexOf(prefix);
      if (start < 0 || /[\\/]node_modules[\\/]\.bin[\\/]/i.test(path)) return;
      dir = join(dirname(path), "node_modules", name);
      target = shim.slice(start + prefix.length).split('"', 1)[0];
    } else {
      const posix = path.replaceAll("\\", "/");
      const prefix = "/lib/node_modules/" + name + "/";
      const index = posix.lastIndexOf(prefix);
      if (index < 0) return;
      dir = posix.slice(0, index + prefix.length);
      target = relative(dir, path);
    }
    const pkg = JSON.parse(await smallFile(join(dir, "package.json"), 128 * 1024));
    if (pkg.name !== name || typeof pkg.version !== "string" || !version.test(pkg.version)) return;
    const bins = typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin ?? {});
    if (!bins.some(b => typeof b === "string" && resolve(dir, b) === resolve(dir, target))) return;
    return { npmPackage: name, version: pkg.version as string };
  } catch { return; }
}

function newer(stable: string, installed: string) {
  const a = stable.match(version), b = installed.match(version);
  if (!a || !b || a[4]) return false;
  for (const i of [1, 2, 3]) if (+a[i] !== +b[i]) return +a[i] > +b[i];
  return !!b[4];
}

async function readLatestResponse(
  name: string,
  response: { ok: boolean; body: AsyncIterable<Uint8Array> | null & { cancel?: () => Promise<unknown> } | null },
) {
  if (!response.ok || !response.body) {
    await (response.body as { cancel?: () => Promise<unknown> } | null)?.cancel?.();
    return;
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const part of response.body) {
    if ((length += part.length) > 512 * 1024) return;
    chunks.push(part);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (data?.name === name && typeof data.version === "string" && version.test(data.version)) return data.version as string;
}

async function latest(name: string, signal: AbortSignal, proxySettings?: ProxySettingsService) {
  const url = "https://registry.npmjs.org/" + encodeURIComponent(name).replace(/^%40/, "@") + "/latest";
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(7000)]);
  const dispatcher = proxySettings?.createUndiciDispatcher(url);
  if (dispatcher) {
    const { fetch: undiciFetch } = await import("undici");
    try {
      const response = await undiciFetch(url, {
        signal: requestSignal, credentials: "omit", redirect: "error", dispatcher,
      });
      return await readLatestResponse(name, response);
    } finally {
      await dispatcher.destroy().catch(() => {});
    }
  }
  const response = await fetch(url, {
    signal: requestSignal, credentials: "omit", redirect: "error",
  });
  return await readLatestResponse(name, response);
}

export class CliUpdates {
  private cache = new Map<string, { expires: number; value: string }>();
  private pending = new Map<string, Promise<string | undefined>>();
  private controller = new AbortController();

  constructor(private readonly proxySettings?: ProxySettingsService) {}

  private lookup(name: string, manual: boolean) {
    const saved = this.cache.get(name);
    if (!manual && saved && saved.expires > Date.now()) return saved.value;
    const pending = this.pending.get(name);
    if (pending) return pending;
    const signal = this.controller.signal;
    const job = latest(name, signal, this.proxySettings).catch(() => undefined).then(value => {
      if (signal.aborted) return;
      if (value) this.cache.set(name, { value, expires: Date.now() + 86_400_000 });
      this.pending.delete(name);
      return value;
    });
    this.pending.set(name, job);
    return job;
  }

  async check(agents: AgentCliHealth[], manual: boolean): Promise<AgentCliRelease[]> {
    const results: Promise<AgentCliRelease>[] = [];
    for (const agent of agents) {
      const id = agent.providerId, name = packages[id], installed = agent.version;
      if (!agent.installed || agent.enabled === false || !name || agent.npmPackage !== name ||
          !installed || !version.test(installed)) continue;
      results.push(Promise.resolve(this.lookup(name, manual)).then(v => ({
        id, packageName: name, installed, latest: v,
        status: !v ? "unavailable" : newer(v, installed) ? "available" : "current",
      })));
    }
    return Promise.all(results);
  }

  cancel() {
    this.controller.abort();
    this.controller = new AbortController();
    this.pending.clear();
    this.cache.clear();
  }
}
