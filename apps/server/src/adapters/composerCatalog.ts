import { lstat, opendir, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import type { AgentProviderId, ComposerCatalog, ComposerEntry } from "@flow/shared";
import { readWorkspaceHeader } from "../git/workspaceFiles.js";
import { record } from "./agentRpc.js";

// Project roots, invocation syntax and ACP markers follow Orca v1.4.322
// (MIT, see apps/desktop/public/licenses/Orca.txt). Never follow home
// overrides, plugin manifests or paths supplied by a client or a skill.
type ProjectSources = {
  commands?: string;
  extension?: ".toml";
  skills?: string[];
  skillPrefix?: "$" | "/skill:";
};
const shared = ".agents/skills";
const openCode = { commands: ".opencode/commands", skills: [".opencode/skills", shared] };
const projectSources: Partial<Record<AgentProviderId, ProjectSources>> = {
  claude: { commands: ".claude/commands", skills: [".claude/skills"] },
  codex: { skills: [".codex/skills", shared], skillPrefix: "$" },
  gemini: { commands: ".gemini/commands", extension: ".toml" },
  opencode: openCode,
  opencode2: openCode,
  cursor: { commands: ".cursor/commands", skills: [".cursor/skills", shared] },
  pi: { commands: ".pi/prompts", skills: [shared], skillPrefix: "/skill:" },
  omp: { skills: [".omp/skills", shared], skillPrefix: "/skill:" },
  aug: { skills: [".augment/skills", shared], skillPrefix: "/skill:" },
  antigravity: { skills: [shared] },
  grok: { skills: [".grok/skills", shared] },
  copilot: { skills: [".github/skills", shared] },
  dsh: { skills: [".dsh/skills", shared] },
  droid: { skills: [".factory/skills", shared] },
  kiro: { skills: [".kiro/skills"] },
  "qwen-code": { skills: [".qwen/skills", shared] },
  codebuddy: { skills: [".codebuddy/skills", shared] },
  devin: { skills: [shared] },
};
// The chat does not own account, permission or transcript changes made by
// these provider commands. Don't offer them as shortcuts in the composer.
const withheld: Partial<Record<AgentProviderId, string[]>> = {
  antigravity: ["logout"],
  copilot: ["allow-all", "permissions", "autopilot"],
  devin: ["ask", "plan", "code", "smart", "bypass", "login", "logout"],
  codebuddy: ["clear", "new", "fork", "branch"],
  goose: ["clear"],
  hermes: ["compress", "reset"],
  "qwen-code": ["compress", "clear", "reset", "new"],
};

function validName(name: unknown): name is string {
  return typeof name === "string" && name.length <= 96 &&
    /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]*$/u.test(name) && !name.includes("..");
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

// Consume names and provider-specific skill markers. Never return instructions,
// metadata paths, descriptions or a provider's idea of a Flow action.
export function reportedCatalog(provider: AgentProviderId, commands: unknown, skills?: unknown): ComposerEntry[] {
  if (!Array.isArray(commands)) return [];
  const skillNames = new Set(Array.isArray(skills) ? skills.slice(0, 128) : []);
  const entries = new Map<string, ComposerEntry>();
  for (const item of commands.slice(0, 128)) {
    const name = typeof item === "string" ? item : record(item).name;
    if (!validName(name)) continue;
    const skill = skillNames.has(name) || name.startsWith("skill:") || marksSkill(provider, item);
    entries.set(name, { kind: skill ? "skill" : "command", token: "/" + name, source: "当前会话" });
  }
  return [...entries.values()];
}

function metadataName(header: string, fallback: string, skill: boolean) {
  if (!/^---[ \t]*\r?\n/.test(header)) return fallback;
  const lines = header.split(/\r?\n/);
  const end = lines.findIndex((line, i) => i > 0 && /^---[ \t]*$/.test(line));
  if (end < 0) throw new Error("文件头不完整");
  let name = fallback;
  for (const line of lines.slice(1, end)) {
    if (/^user-invocable:\s*['"]?false['"]?\s*(?:#.*)?$/i.test(line)) return;
    if (skill && line.startsWith("name:")) {
      name = line.slice(5).replace(/\s+#.*$/, "").trim().replace(/^(['"])(.*)\1$/, "$2");
    }
  }
  return name;
}

export async function discoverComposerCatalog(root: string, provider: AgentProviderId,
  reported: ComposerEntry[] = []): Promise<ComposerCatalog> {
  const entries = new Map<string, ComposerEntry>();
  const add = (entry: ComposerEntry) => {
    if (withheld[provider]?.includes(entry.token.slice(1).toLowerCase())) return;
    const key = entry.kind + ":" + entry.token;
    const prior = entries.get(key);
    if (!prior) entries.set(key, { ...entry });
    else if (!prior.source.split(" · ").includes(entry.source)) prior.source += " · " + entry.source;
  };
  reported.forEach(add);
  const sources = projectSources[provider];
  const deadline = Date.now() + 3000;
  let partial = false;
  const scan = async (source: string, skill: boolean) => {
    const extension = sources?.extension ?? ".md";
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
        if (skill ? !item.isDirectory() : !item.isFile() || !item.name.endsWith(extension)) continue;
        const base = skill ? item.name : item.name.slice(0, -extension.length);
        if (!validName(base)) continue;
        try {
          const path = source + "/" + item.name + (skill ? "/SKILL.md" : "");
          const name = metadataName(await readWorkspaceHeader(root, path), base, skill);
          if (!validName(name)) continue;
          add({ kind: skill ? "skill" : "command", token: prefix + name, source });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") partial = true;
        }
      }
    } catch (error) {
      // An agent without a project catalog is the normal case.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") partial = true;
    }
  };
  if (sources?.commands) await scan(sources.commands, false);
  for (const source of sources?.skills ?? []) await scan(source, true);
  return {
    entries: [...entries.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.token.localeCompare(b.token)),
    partial,
  };
}
