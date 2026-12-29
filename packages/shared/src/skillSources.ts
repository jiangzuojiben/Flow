import type { AgentProviderId } from "./agentCatalog.ts";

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
export const projectSkillSources: Partial<Record<AgentProviderId, Sources>> = {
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
export const globalSkillRoots: Partial<Record<AgentProviderId, string[]>> = {
  antigravity: [".gemini/antigravity", ".gemini/antigravity-cli"],
  opencode: [".config/opencode"], opencode2: [".config/opencode"], copilot: [".copilot"],
  pi: [".pi/agent"], omp: [".omp/agent"], goose: [".config/goose"], cline: [".cline/data"],
};

export function skillDirectory(provider: AgentProviderId | "universal", local: boolean): string | undefined {
  if (provider === "universal") return shared;
  const root = globalSkillRoots[provider]?.[0];
  if (!local && root) return root + "/skills";
  return projectSkillSources[provider]?.skills[0];
}
