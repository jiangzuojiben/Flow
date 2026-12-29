// CLI names, launch options and documentation adapted from Orca v1.4.322.
// Copyright (c) 2026 Lovecast Inc. MIT, see apps/desktop/public/licenses/Orca.txt.
// Ordering is shared by discovery, settings, pickers and the default fallback.
export interface AgentSpec {
  label: string;
  command: string;
  url?: string;
  aliases?: readonly string[];
  chat?: "native" | "acp" | "pi";
  /** Some chat servers use a different executable from their terminal override. */
  chatCommand?: string;
  acp?: string;
  full?: string;
}

const catalog = {
  claude: {
    label: "Claude", command: "claude", chat: "native", full: "--dangerously-skip-permissions",
    url: "https://code.claude.com/docs",
  },
  openclaude: {
    label: "OpenClaude", command: "openclaude", full: "--dangerously-skip-permissions",
    url: "https://openclaude.gitlawb.com/",
  },
  codex: {
    label: "Codex", command: "codex", chat: "native", full: "--dangerously-bypass-approvals-and-sandbox",
    url: "https://github.com/openai/codex",
  },
  antigravity: {
    label: "Antigravity", command: "agy", chat: "acp", acp: "acp", full: "--dangerously-skip-permissions",
    url: "https://antigravity.google/docs/getting-started?tab=cli",
  },
  grok: {
    label: "Grok", command: "grok", chat: "acp", acp: "agent stdio", full: "--permission-mode bypassPermissions",
    url: "https://x.ai/cli",
  },
  copilot: {
    label: "GitHub Copilot", command: "copilot", chat: "acp", acp: "--acp", full: "--yolo",
    url: "https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli",
  },
  opencode2: {
    label: "OpenCode 2", command: "opencode2 --standalone", chat: "acp", acp: "acp",
    url: "https://opencode.ai/v2/docs/",
  },
  opencode: {
    label: "OpenCode", command: "opencode", chat: "acp", acp: "acp",
    url: "https://opencode.ai/docs/cli/",
  },
  "mimo-code": {
    label: "MiMo Code", command: "mimo", chat: "acp", acp: "acp",
    url: "https://mimo.xiaomi.com/coder",
  },
  "minimax-code": {
    label: "MiniMax Code", command: "mcode",
    url: "https://agent.minimax.io/download",
  },
  ante: {
    label: "Ante", command: "ante", full: "--yolo",
    url: "https://github.com/AntigmaLabs/ante-preview",
  },
  trae: {
    label: "Trae", command: "traecli", full: "--yolo",
    url: "https://docs.trae.cn/cli_get-started-with-trae-cli",
  },
  muse: {
    label: "Muse", command: "muse", chat: "acp", acp: "acp", full: "--yolo",
    url: "https://dev.meta.ai/docs/muse-code",
  },
  dsh: {
    label: "DeepSeek Harness", command: "dsh-tui .", aliases: ["dst"], chat: "acp", chatCommand: "dsh", acp: "--profile acp",
    url: "https://deepseek-harness.github.io/deepseek-harness/",
  },
  reasonix: {
    label: "Reasonix", command: "reasonix",
    url: "https://github.com/esengine/DeepSeek-Reasonix",
  },
  qoder: {
    label: "Qoder CLI", command: "qodercli", aliases: ["qoder"], full: "--dangerously-skip-permissions",
    url: "https://docs.qoder.com/cli/overview",
  },
  "qoder-cn": {
    label: "Qoder CLI China", command: "qoderclicn", aliases: ["qodercn"], chat: "acp", acp: "--acp", full: "--dangerously-skip-permissions",
    url: "https://docs.qoder.cn/cli/overview",
  },
  zcode: {
    label: "ZCode", command: "zcode", full: "--mode yolo",
    url: "https://zcode.z.ai/en/docs",
  },
  pi: {
    label: "Pi", command: "pi", chat: "pi",
    url: "https://pi.dev",
  },
  omp: {
    label: "OMP", command: "omp", chat: "acp", acp: "acp",
    url: "https://omp.sh",
  },
  "prime-agent": {
    label: "Prime Agent", command: "prime-agent",
    url: "https://github.com/PrimeIntellect-ai/prime-agent",
  },
  gemini: {
    label: "Gemini", command: "gemini", chat: "native", full: "--yolo",
    url: "https://github.com/google-gemini/gemini-cli",
  },
  aider: {
    label: "Aider", command: "aider", full: "--yes-always",
    url: "https://aider.chat/docs/",
  },
  goose: {
    label: "Goose", command: "goose", chat: "acp", acp: "acp",
    url: "https://goose-docs.ai/docs/quickstart/",
  },
  amp: {
    label: "Amp", command: "amp", full: "--dangerously-allow-all",
    url: "https://ampcode.com/manual#install",
  },
  kilo: {
    label: "Kilocode", command: "kilo", chat: "acp", acp: "acp",
    url: "https://kilo.ai/docs/cli",
  },
  kiro: {
    label: "Kiro", command: "kiro-cli chat --tui", chat: "acp", chatCommand: "kiro-cli", acp: "acp --agent-engine v3 --auth-method cli", full: "--trust-all-tools",
    url: "https://kiro.dev/docs/cli/",
  },
  crush: {
    label: "Charm", command: "crush", full: "--yolo",
    url: "https://github.com/charmbracelet/crush",
  },
  aug: {
    label: "Auggie", command: "auggie", chat: "acp", acp: "--acp",
    url: "https://docs.augmentcode.com/cli/overview",
  },
  autohand: {
    label: "Autohand Code", command: "autohand", full: "--unrestricted",
    url: "https://github.com/autohandai/code-cli",
  },
  cline: {
    label: "Cline", command: "cline", chat: "acp", acp: "--acp", full: "--auto-approve true",
    url: "https://docs.cline.bot/cline-cli/overview",
  },
  codebuff: {
    label: "Codebuff", command: "codebuff",
    url: "https://www.codebuff.com/docs/help/quick-start",
  },
  freebuff: {
    label: "Freebuff", command: "freebuff",
    url: "https://freebuff.com/cli",
  },
  "command-code": {
    label: "Command Code", command: "command-code", full: "--yolo",
    url: "https://commandcode.ai/docs/quickstart",
  },
  continue: {
    label: "Continue", command: "cn", full: "--allow \"*\"",
    url: "https://docs.continue.dev/cli/quickstart",
  },
  cursor: {
    label: "Cursor", command: "cursor-agent", chat: "acp", acp: "--disable-auto-update acp", full: "--yolo",
    url: "https://cursor.com/cli",
  },
  droid: {
    label: "Droid", command: "droid", chat: "acp", acp: "exec --output-format acp", full: "--auto high",
    url: "https://docs.factory.ai/cli/getting-started/quickstart",
  },
  kimi: {
    label: "Kimi", command: "kimi", aliases: ["kimi-code"], chat: "acp", acp: "acp", full: "--auto",
    url: "https://www.kimi.com/code/docs/en/kimi-code-cli/getting-started.html",
  },
  "mistral-vibe": {
    label: "Mistral Vibe", command: "vibe", aliases: ["mistral-vibe"], full: "--agent auto-approve",
    url: "https://github.com/mistralai/mistral-vibe",
  },
  "qwen-code": {
    label: "Qwen Code", command: "qwen", chat: "acp", acp: "--acp", full: "--approval-mode yolo",
    url: "https://github.com/QwenLM/qwen-code",
  },
  rovo: {
    label: "Rovo Dev", command: "acli rovodev run", full: "--yolo",
    url: "https://support.atlassian.com/rovo/docs/install-and-run-rovo-dev-cli-on-your-device/",
  },
  hermes: {
    label: "Hermes", command: "hermes --tui", chat: "acp", acp: "acp", full: "--yolo",
    url: "https://hermes-agent.nousresearch.com/docs/",
  },
  devin: {
    label: "Devin", command: "devin", chat: "acp", acp: "acp --process-model in-process", full: "--permission-mode bypass --respect-workspace-trust false",
    url: "https://devin.ai/cli",
  },
  openclaw: {
    label: "OpenClaw", command: "openclaw",
    url: "https://github.com/openclaw/openclaw",
  },
  codebuddy: {
    label: "CodeBuddy", command: "codebuddy", aliases: ["cbc"], chat: "acp", acp: "--acp", full: "--dangerously-skip-permissions",
    url: "https://www.codebuddy.ai/cli",
  },
  jcode: {
    label: "Jcode", command: "jcode",
    url: "https://github.com/1jehuang/jcode",
  },
  mock: { label: "Flow Mock", command: "mock", chat: "native" },
} as const satisfies Record<string, AgentSpec>;

export type AgentProviderId = keyof typeof catalog;
export const quotaProviders = ["claude", "codex", "antigravity", "copilot", "dsh", "gemini", "kimi"] as const satisfies readonly AgentProviderId[];
export const AGENT_CATALOG: Readonly<Record<AgentProviderId, AgentSpec>> = catalog;
export const AGENT_IDS = Object.keys(catalog) as AgentProviderId[];
export function isAgentId(value: unknown): value is AgentProviderId {
  return typeof value === "string" && Object.hasOwn(catalog, value);
}
export const agentNames = Object.fromEntries(AGENT_IDS.map(id => [id, catalog[id].label])) as Record<AgentProviderId, string>;
