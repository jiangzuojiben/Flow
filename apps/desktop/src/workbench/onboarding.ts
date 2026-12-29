export type OnboardingStep =
  | "welcome"
  | "appearance"
  | "agents"
  | "terminal"
  | "project"
  | "ready";

export const onboardingStepMeta: Record<OnboardingStep, { title: string; shortTitle: string }> = {
  welcome: { title: "欢迎使用 Flow", shortTitle: "欢迎" },
  appearance: { title: "外观与主题", shortTitle: "外观" },
  agents: { title: "本机智能体", shortTitle: "智能体" },
  terminal: { title: "终端 Shell", shortTitle: "终端" },
  project: { title: "添加首个项目", shortTitle: "项目" },
  ready: { title: "准备就绪", shortTitle: "完成" },
};

export function onboardingSteps(platform?: string, full = false): OnboardingStep[] {
  if (!full) return ["welcome", "project"];
  const isWindows = !platform || platform === "win32";
  return isWindows
    ? ["welcome", "appearance", "agents", "terminal", "project", "ready"]
    : ["welcome", "appearance", "agents", "project", "ready"];
}

export interface OnboardingAutoCheck {
  ready: boolean;
  onboardingDone: boolean;
  projectCount: number;
  sessionCount: number;
  agentSettingsRevision: number;
  skipAutoOnboarding: boolean;
  forceOnboarding: boolean;
}

export function shouldMarkExistingUserOnboarded(input: OnboardingAutoCheck): boolean {
  if (!input.ready || input.onboardingDone || input.forceOnboarding) return false;
  return input.projectCount > 0 || input.sessionCount > 0 || input.agentSettingsRevision > 0;
}

export function shouldAutoShowOnboarding(input: OnboardingAutoCheck): boolean {
  if (!input.ready || input.onboardingDone) return false;
  if (input.forceOnboarding) return true;
  if (input.skipAutoOnboarding) return false;
  return input.projectCount === 0 && input.sessionCount === 0 && input.agentSettingsRevision === 0;
}
