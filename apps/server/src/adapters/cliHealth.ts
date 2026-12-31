import { constants } from "node:fs";
import { access, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join } from "node:path";
import {
  AGENT_CATALOG, AGENT_IDS, DEFAULT_AGENTS, resumeFlags, splitAgentArgs,
  type AgentCliHealth, type AgentModel, type AgentSettings,
} from "@flow/shared";
import { identifyNpm } from "./cliUpdates.js";
import { readCatalog } from "./acpCatalog.js";
import { probe, type ProgramProbe } from "./cliProbe.js";

export function modelRoster(agent: AgentCliHealth) {
  if (!agent.models?.length) return agent.defaultModel
    ? agent.defaultModel + (agent.defaultEffort ? " [default effort: " + agent.defaultEffort + "]" : "")
    : "使用 CLI 默认模型";
  const models = agent.providerId === "antigravity" ? agent.models : agent.models.slice(0, 10);
  return models.map(m => m.id + (m.efforts.length ? " [efforts: " + m.efforts.join(",") + "]" : "") +
    (m.supportsFast ? ' [supports fast/speed mode: "fast":true]' : "")).join(", ");
}

export function parseAntigravityModels(output: string) {
  const availableModels = output.split(/\r?\n/).flatMap(line => {
    const row = /^([\w][\w./:-]{0,255})(?:\t+| {2,})([^\t]+)$/.exec(line.trim());
    if (!row || /^(?:id|model|model_id)$/i.test(row[1])) return [];
    return [{ modelId: row[1], name: row[2] }];
  });
  return readCatalog({ models: { availableModels } }, "antigravity");
}

export async function readAntigravityModels(program: ProgramProbe, signal: AbortSignal) {
  return parseAntigravityModels(await probe(program, "models", signal, 8000));
}

// Only expose UI metadata. The config and catalog can also contain private
// settings and model instructions, which must never reach the renderer.
export async function readCodexModels(home = process.env.CODEX_HOME || join(homedir(), ".codex")) {
  const [config, cache] = await Promise.all(
    ["config.toml", "models_cache.json"].map((file) =>
      readFile(join(home, file), "utf8").catch(() => ""))
  );
  const root = config.split(/^\s*\[/m, 1)[0];
  const defaultModel = root.match(/^model\s*=\s*["']([\w.\/:-]+)["']/m)?.[1];
  const defaultEffort = root.match(/^model_reasoning_effort\s*=\s*["']([\w-]+)["']/m)?.[1];
  const defaultServiceTier = root.match(/^service_tier\s*=\s*["']([\w-]+)["']/m)?.[1]?.toLowerCase();
  const defaultFast = defaultServiceTier === "fast" || defaultServiceTier === "priority";
  const models: AgentModel[] = [];
  try {
    const parsed = JSON.parse(cache);
    for (const model of parsed.models) {
      if (model.visibility !== "list" || typeof model.slug !== "string") continue;
      const hasAdditionalFast = Array.isArray(model.additional_speed_tiers) &&
        model.additional_speed_tiers.some((tier: unknown) => typeof tier === "string" && tier.toLowerCase() === "fast");
      const hasServiceTierFast = Array.isArray(model.service_tiers) && model.service_tiers.some((tier: unknown) => {
        if (typeof tier === "string") {
          const lower = tier.toLowerCase();
          return lower === "fast" || lower === "priority";
        }
        if (tier && typeof tier === "object") {
          const rec = tier as { id?: unknown; name?: unknown; slug?: unknown; tier?: unknown };
          const id = typeof rec.id === "string" ? rec.id.toLowerCase()
            : typeof rec.slug === "string" ? rec.slug.toLowerCase()
            : typeof rec.tier === "string" ? rec.tier.toLowerCase() : "";
          const name = typeof rec.name === "string" ? rec.name.toLowerCase() : "";
          return id === "fast" || id === "priority" || name === "fast";
        }
        return false;
      });
      const supportsFast = hasAdditionalFast || hasServiceTierFast;
      models.push({
        id: model.slug,
        label: typeof model.display_name === "string" ? model.display_name : model.slug,
        efforts: Array.isArray(model.supported_reasoning_levels)
          ? model.supported_reasoning_levels.flatMap((item: { effort?: unknown }) =>
              typeof item?.effort === "string" ? [item.effort] : [])
          : [],
        defaultEffort: typeof model.default_reasoning_level === "string"
          ? model.default_reasoning_level : undefined,
        ...(supportsFast ? { supportsFast: true } : {}),
      });
    }
  } catch {
    // A new CLI install can lack its model cache until its first launch.
  }
  return {
    models,
    defaultModel,
    defaultEffort,
    ...(defaultFast ? { defaultFast: true } : {}),
  };
}

const windows = process.platform === "win32";
const key = (name: string) => windows ? name.toLowerCase() : name;

// An absolute override may be an unquoted path containing spaces. Additional
// arguments belong in the arguments editor, never in a shell expression.
export function commandParts(command: string) {
  if (isAbsolute(command)) return [command];
  return splitAgentArgs(command);
}

function searchDirectories() {
  // Keep unit/integration tests deterministic across developer machines and clean CI runners.
  if (process.env.FLOW_TEST_ISOLATE_HOST_CLIS === "1") {
    const raw = process.env.FLOW_TEST_CLI_SEARCH_DIRS ?? "";
    const custom = raw.split(delimiter).map(s => s.trim().replace(/^"|"$/g, "")).filter(Boolean);
    return [...new Set(custom.filter(dir => isAbsolute(dir) && (!windows || !dir.startsWith("\\\\"))))];
  }
  const home = homedir();
  const local = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const dirs = [
    ...(process.env.PATH || "").split(delimiter).map(s => s.trim().replace(/^"|"$/g, "")),
    join(home, ".local", "bin"), join(home, ".kimi-code", "bin"), join(home, ".opencode", "bin"),
    join(home, ".bun", "bin"), join(home, ".cargo", "bin"), join(home, ".antigravity", "bin"),
    join(process.env.GROK_HOME || join(home, ".grok"), "bin"),
    ...(windows ? [
      join(local, "agy", "bin"), join(local, "Microsoft", "WindowsApps"),
      join(process.env.APPDATA || join(home, "AppData", "Roaming"), "npm"),
      join(local, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin"),
      join(process.env.ProgramFiles || "C:\\Program Files", "DeepSeek Harness", "resources", "runtime", "cli", "bin"),
    ] : [
      "/opt/homebrew/bin", "/usr/local/bin",
      "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin",
      join(home, "Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin"),
    ]),
  ];
  // Never discover commands from the opened project's current directory.
  return [...new Set(dirs.filter(dir => isAbsolute(dir) && (!windows || !dir.startsWith("\\\\"))))];
}

// Index directories once per refresh, rather than running dozens of shells or
// executing an override simply because its name was typed into Settings.
async function indexExecutables(dirs: string[]) {
  const entries = await Promise.all(dirs.map(async dir => {
    const paths = await readdir(dir).catch(() => [] as string[]);
    return new Map(paths.map(p => [key(p), p]));
  }));
  const extensions = windows ? [".exe", ".cmd", ".bat", ".com"] : [""];
  return async (name: string) => {
    const file = basename(name);
    const full = isAbsolute(name);
    const suffixes = windows && extensions.includes(extname(file).toLowerCase()) ? [""] : extensions;
    for (const [i, dir] of (full ? [dirname(name)] : dirs).entries()) {
      for (const suffix of suffixes) {
        const candidate = full ? file + suffix : entries[i].get(key(file + suffix));
        if (!candidate) continue;
        const path = join(dir, candidate);
        try {
          if (!(await stat(path)).isFile()) continue;
          await access(path, windows ? constants.F_OK : constants.X_OK);
          return path;
        } catch { /* Another directory may have a usable program. */ }
      }
    }
  };
}

export async function detectInstalledAgentClis(settings = DEFAULT_AGENTS, dirs = searchDirectories(), codexHome?: string): Promise<AgentCliHealth[]> {
  const find = await indexExecutables(dirs);
  return Promise.all(AGENT_IDS.map(async (id): Promise<AgentCliHealth> => {
    if (id === "mock") return {
      providerId: "mock", displayName: "Flow Deterministic Mock", installed: true, enabled: true,
      binaryPath: "builtin://mock-agent", version: "0.2.0", supportsStructuredChat: true,
      supportsInteractiveCli: true, supportsSessionResume: true,
    };

    const spec = AGENT_CATALOG[id];
    const profile = settings.profiles[id];
    const command = commandParts(profile?.command || spec.command)[0];
    let binaryPath = await find(command);
    if (!profile?.command && !binaryPath) {
      for (const name of spec.aliases ?? []) {
        binaryPath = await find(name);
        if (binaryPath) break;
      }
    }
    // DSH's desktop package ships the ACP program independently of dsh-tui.
    const chatBinaryPath = spec.chatCommand ? await find(spec.chatCommand) : spec.chat ? binaryPath : undefined;
    const installed = Boolean(binaryPath || chatBinaryPath);
    const supportsStructuredChat = Boolean(spec.chat && (!installed || chatBinaryPath));
    return {
      providerId: id, displayName: spec.label, installed, enabled: profile?.enabled !== false,
      binaryPath, chatBinaryPath: chatBinaryPath !== binaryPath ? chatBinaryPath : undefined,
      version: installed ? "installed" : undefined, supportsStructuredChat,
      ...await identifyNpm(id, binaryPath ?? chatBinaryPath),
      supportsInteractiveCli: !installed || !!binaryPath,
      supportsSessionResume: supportsStructuredChat && !!binaryPath && !!resumeFlags[id],
      ...(id === "codex" && installed ? await readCodexModels(codexHome || undefined) : {}),
    };
  }));
}
