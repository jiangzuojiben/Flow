import { describe, expect, it } from "vitest";
import {
  onboardingSteps,
  shouldAutoShowOnboarding,
  shouldMarkExistingUserOnboarded,
} from "./onboarding";

describe("onboarding flow decisions", () => {
  it("reaches project selection directly on first launch", () => {
    expect(onboardingSteps("win32")).toEqual(["welcome", "project"]);
    expect(onboardingSteps("linux")).toEqual(["welcome", "project"]);
  });

  it("includes terminal shell step only on Windows or unknown platform", () => {
    expect(onboardingSteps("win32", true)).toEqual(["welcome", "appearance", "agents", "terminal", "project", "ready"]);
    expect(onboardingSteps(undefined, true)).toEqual(["welcome", "appearance", "agents", "terminal", "project", "ready"]);
    expect(onboardingSteps("darwin", true)).toEqual(["welcome", "appearance", "agents", "project", "ready"]);
    expect(onboardingSteps("linux", true)).toEqual(["welcome", "appearance", "agents", "project", "ready"]);
  });

  it("auto-shows onboarding only for truly fresh local profiles", () => {
    const fresh = {
      ready: true,
      onboardingDone: false,
      projectCount: 0,
      sessionCount: 0,
      agentSettingsRevision: 0,
      skipAutoOnboarding: false,
      forceOnboarding: false,
    };
    expect(shouldAutoShowOnboarding(fresh)).toBe(true);
    expect(shouldMarkExistingUserOnboarded(fresh)).toBe(false);

    expect(shouldAutoShowOnboarding({ ...fresh, ready: false })).toBe(false);
    expect(shouldAutoShowOnboarding({ ...fresh, onboardingDone: true })).toBe(false);
    expect(shouldAutoShowOnboarding({ ...fresh, skipAutoOnboarding: true })).toBe(false);
    expect(shouldAutoShowOnboarding({ ...fresh, skipAutoOnboarding: true, forceOnboarding: true })).toBe(true);
  });

  it("silently marks upgrading existing users as onboarded without interrupting them", () => {
    const existingWithProject = {
      ready: true,
      onboardingDone: false,
      projectCount: 1,
      sessionCount: 0,
      agentSettingsRevision: 0,
      skipAutoOnboarding: false,
      forceOnboarding: false,
    };
    expect(shouldMarkExistingUserOnboarded(existingWithProject)).toBe(true);
    expect(shouldAutoShowOnboarding(existingWithProject)).toBe(false);

    const existingWithAgentPrefs = {
      ...existingWithProject,
      projectCount: 0,
      agentSettingsRevision: 2,
    };
    expect(shouldMarkExistingUserOnboarded(existingWithAgentPrefs)).toBe(true);
    expect(shouldAutoShowOnboarding(existingWithAgentPrefs)).toBe(false);
  });
});
