import { lstat, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import type { AgentProviderId, ComposerCatalog, ComposerEntry } from "@flow/shared";
import { readWorkspaceHeader } from "../git/workspaceFiles.js";
import { nativePrompt } from "../sessions/nativePrompt.js";
import { record } from "./agentRpc.js";
import type { AgentTurnRequest } from "./types.js";

// Project roots, invocation syntax and ACP markers follow Orca v1.4.322
// (MIT, see apps/desktop/public/licenses/Orca.txt). Never follow home
// overrides, plugin manifests or paths supplied by a client or a skill.
type Sources = {
  commands: string[];
  skills: string[];
  skillPrefix?: "$" | "/skill:";
};
const shared = ".agents/skills";
const folders = (dir: string, includeShared = true): Sources => ({
  commands: [dir + "/commands"], skills: [dir + "/skills", ...(includeShared ? [shared] : [])],
});
const openCode = folders(".opencode");
const projectSources: Partial<Record<AgentProviderId, Sources>> = {
  claude: folders(".claude", false),
  codex: { ...folders(".codex"), commands: [".codex/commands", ".codex/prompts"], skillPrefix: "$" },
  gemini: folders(".gemini"),
  opencode: openCode, opencode2: openCode,
  cursor: folders(".cursor"),
  pi: { commands: [".pi/prompts", ".pi/commands"], skills: [".pi/skills", shared], skillPrefix: "/skill:" },
  omp: { ...folders(".omp"), skillPrefix: "/skill:" },
  aug: { ...folders(".augment"), skillPrefix: "/skill:" },
  antigravity: {
    commands: [".agents/workflows", ".agent/workflows", ".agents/commands", ".agent/commands", ".antigravity/commands"],
    skills: [shared, ".agent/skills", ".antigravity/skills"],
  },
  grok: folders(".grok"), copilot: folders(".github"), dsh: folders(".dsh"),
  droid: folders(".factory"), kiro: folders(".kiro", false), "qwen-code": folders(".qwen"),
  codebuddy: folders(".codebuddy"), devin: folders(".devin"), kimi: folders(".kimi"),
  goose: folders(".goose"), hermes: folders(".hermes"), cline: folders(".cline"),
  kilo: folders(".kilocode"), "qoder-cn": folders(".qoder"), "mimo-code": folders(".mimo"), muse: folders(".muse"),
};
const globalDirs: Partial<Record<AgentProviderId, string[]>> = {
  antigravity: [".gemini/antigravity", ".gemini/antigravity-cli"],
  opencode: [".config/opencode"], opencode2: [".config/opencode"], copilot: [".copilot"],
  pi: [".pi/agent"], omp: [".omp/agent"], goose: [".config/goose"], cline: [".cline/data"],
};
// The chat does not own account, permission or transcript changes made by
// these provider commands. Don't offer them as shortcuts in the composer.
const withheld: Partial<Record<AgentProviderId, string[]>> = {
  antigravity: ["logout"],
  copilot: ["allow-all", "permissions", "autopilot"],
  devin: ["ask", "code", "smart", "bypass", "login", "logout"],
  codebuddy: ["clear", "new", "fork", "branch"],
  goose: ["clear"],
  hermes: ["compress", "reset"],
  "qwen-code": ["compress", "clear", "reset", "new"],
};

function validName(name: unknown): name is string {
  return typeof name === "string" && name.length <= 96 &&
    /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]*$/u.test(name) && !name.includes("..");
}

// In-band context would turn a provider command into ordinary prose. Keep
// declared invocations intact, including arguments, but preserve the context
// for other prompts, bots and background tasks.
export async function cliPrompt(req: AgentTurnRequest, reported = req.cachedCommands ?? []) {
  if (!req.systemPrompt) return req.prompt;
  const token = req.interactiveChat && req.prompt.match(/^\/([\p{L}\p{N}_.:-]+)(?:\s|$)/u)?.[1];
  if (token && validName(token) && !withheld[req.providerId]?.includes(token.toLowerCase())) {
    const matches = (entry: ComposerEntry) => entry.token.toLowerCase() === "/" + token.toLowerCase();
    if (reported.some(matches) || (await discoverComposerCatalog(req.cwd, req.providerId)).entries.some(matches))
      return req.prompt;
  }
  return nativePrompt(req);
}

function marksSkill(provider: AgentProviderId, item: unknown) {
  const { description, input, _meta } = record(item);
  const meta = record(_meta);
  switch (provider) {
    case "droid": return true;
    case "kiro": return record(meta.kiro).type === "skill";
    case "codebuddy": return meta.type === "skill";
    case "copilot": return record(input).hint === "instructions for the skill";
    case "cursor": return typeof description === "string" && /\((?:project |user |builtin )?skill\)$/.test(description);
    case "grok": return typeof meta.path === "string" && typeof meta.scope === "string" &&
      ["local", "repo", "user", "server", "bundled", "plugin"].includes(meta.scope);
    default: return false;
  }
}

function descriptionOf(input: unknown) {
  if (typeof input !== "string") return;
  const text = input.slice(0, 1024).replace(/\x1b\[[0-9;]*[a-z]/gi, "")
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 240);
  if (!text || /(?:[a-z]:[\\/]|\/(?:Users|home)\/|(?:api[_-]?key|token|password|secret)\s*[:=]|Bearer\s+\S+)/i.test(text)) return;
  return text;
}

// Consume public labels only. Never return tool input, instructions or metadata paths.
export function reportedCatalog(provider: AgentProviderId, commands: unknown, skills?: unknown): ComposerEntry[] {
  if (!Array.isArray(commands)) return [];
  const skillNames = new Set(Array.isArray(skills) ? skills.slice(0, 128) : []);
  const entries = new Map<string, ComposerEntry>();
  for (const item of commands.slice(0, 128)) {
    const name = typeof item === "string" ? item : record(item).name;
    if (!validName(name)) continue;
    const skill = skillNames.has(name) || name.startsWith("skill:") || marksSkill(provider, item);
    const description = descriptionOf(record(item).description) ?? entries.get(name)?.description;
    entries.set(name, { kind: skill ? "skill" : "command", token: "/" + name, source: "当前会话",
      ...(description && { description }) });
  }
  return [...entries.values()];
}

function metadata(header: string, fallback: string, skill: boolean, toml: boolean) {
  if (toml) {
    // Do not search inside the (possibly multiline) prompt.
    const preamble = header.split(/^\s*(?:prompt\s*=|\[)/m, 1)[0];
    return { name: fallback, description: descriptionOf(/^description\s*=\s*(["'])(.*)\1\s*$/m.exec(preamble)?.[2]) };
  }
  if (!/^---[ \t]*\r?\n/.test(header)) return { name: fallback };
  const lines = header.split(/\r?\n/);
  const end = lines.findIndex((line, i) => i > 0 && /^---[ \t]*$/.test(line));
  if (end < 0) throw new Error("文件头不完整");
  let name = fallback, description: string | undefined;
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (/^user-invocable:\s*['"]?false['"]?\s*(?:#.*)?$/i.test(line)) return;
    const field = /^(name|description):\s*(.*)$/.exec(line);
    if (!field) continue;
    const value = field[2].replace(/\s+#.*$/, "").trim().replace(/^(['"])(.*)\1$/, "$2");
    if (skill && field[1] === "name") name = value;
    if (field[1] === "description") {
      if (/^[|>][-+]?$/.test(value)) {
        const parts = [];
        while (i + 1 < end && /^\s+/.test(lines[i + 1])) parts.push(lines[++i]);
        description = descriptionOf(parts.join(" "));
      } else description = descriptionOf(value);
    }
  }
  return { name, description };
}

export async function discoverComposerCatalog(root: string, provider: AgentProviderId,
  reported: ComposerEntry[] = [], home = homedir()): Promise<ComposerCatalog> {
  const entries = new Map<string, ComposerEntry>();
  const add = (entry: ComposerEntry) => {
    if (withheld[provider]?.includes(entry.token.slice(1).toLowerCase())) return;
    const key = entry.kind + ":" + entry.token;
    const prior = entries.get(key);
    if (!prior) entries.set(key, { ...entry });
    else {
      if (!prior.source.split(" · ").includes(entry.source)) prior.source += " · " + entry.source;
      if (!prior.description && entry.description) prior.description = entry.description;
    }
  };
  reported.forEach(add);
  const sources = projectSources[provider];
  const deadline = Date.now() + 3000;
  let partial = false;
  const scan = async (root: string, source: string, skill: boolean, global: boolean) => {
    const prefix = skill ? sources?.skillPrefix ?? "/" : "/";
    try {
      let dir = root;
      for (const part of source.split("/")) {
        dir = join(dir, part);
        if (!(await lstat(dir)).isDirectory()) throw new Error("无效的发现目录");
      }
      if (relative(join(await realpath(root), source), await realpath(dir))) throw new Error("无效的发现目录");
      let visited = 0;
      for await (const item of await opendir(dir)) {
        if (++visited > 96 || Date.now() > deadline) { partial = true; break; }
        if (item.isSymbolicLink()) continue;
        const toml = !skill && provider === "gemini" && item.name.endsWith(".toml");
        const extension = toml ? ".toml" : ".md";
        if (skill ? !item.isDirectory() : !item.isFile() || !item.name.endsWith(extension)) continue;
        const base = skill ? item.name : item.name.slice(0, -extension.length);
        if (!validName(base)) continue;
        try {
          const path = source + "/" + item.name + (skill ? "/SKILL.md" : "");
          const info = metadata(await readWorkspaceHeader(root, path), base, skill, toml);
          if (!info || !validName(info.name)) continue;
          add({ kind: skill ? "skill" : "command", token: prefix + info.name, source: global ? "~/" + source : source,
            ...(info.description && { description: info.description }) });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") partial = true;
        }
      }
    } catch (error) {
      // An agent without a project catalog is the normal case.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") partial = true;
    }
  };
  if (sources) {
    for (const dir of sources.commands) await scan(root, dir, false, false);
    for (const dir of sources.skills) await scan(root, dir, true, false);
    if (relative(root, home)) {
      const extra = globalDirs[provider] ?? [];
      const commands = [...sources.commands, ...extra.map(dir => dir + "/commands")];
      if (provider === "pi") commands.push(".pi/agent/prompts");
      if (provider === "antigravity") commands.push(".gemini/antigravity/global_workflows", ".gemini/antigravity/workflows");
      for (const dir of commands) await scan(home, dir, false, true);
      for (const dir of [...sources.skills, ...extra.map(dir => dir + "/skills")]) await scan(home, dir, true, true);
    }
  }
  return {
    entries: [...entries.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.token.localeCompare(b.token)),
    partial,
  };
}
