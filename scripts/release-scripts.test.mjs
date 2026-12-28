import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkRepoVersions,
  classifyChangedFiles,
  compareSemver,
  computeNextVersion,
  isPrereleaseVersion,
  parseSemver,
  validateConventionalTitle,
} from "./lib/release-utils.mjs";

describe("release-utils SemVer helpers", () => {
  it("parses stable and prerelease versions", () => {
    expect(parseSemver("0.1.0")).toEqual({
      raw: "0.1.0",
      major: 0,
      minor: 1,
      patch: 0,
      preTag: null,
      preNum: null,
    });
    expect(parseSemver("v1.2.3-rc.4")).toEqual({
      raw: "1.2.3-rc.4",
      major: 1,
      minor: 2,
      patch: 3,
      preTag: "rc",
      preNum: 4,
    });
    expect(parseSemver("0.1")).toBeNull();
    expect(parseSemver("0.1.0-foo.1")).toBeNull();
  });

  it("compares SemVer correctly across stable and prerelease", () => {
    expect(compareSemver("0.2.0-rc.1", "0.1.0")).toBe(1);
    expect(compareSemver("0.2.0-rc.2", "0.2.0-rc.1")).toBe(1);
    expect(compareSemver("0.2.0", "0.2.0-rc.2")).toBe(1);
    expect(compareSemver("0.2.0-beta.1", "0.2.0-rc.1")).toBe(-1);
    expect(isPrereleaseVersion("0.2.0-rc.1")).toBe(true);
    expect(isPrereleaseVersion("0.2.0")).toBe(false);
  });

  it("computes next versions for bump keywords and explicit targets", () => {
    expect(computeNextVersion("0.1.0", "patch")).toBe("0.1.1");
    expect(computeNextVersion("0.1.0", "minor")).toBe("0.2.0");
    expect(computeNextVersion("0.1.0", "major")).toBe("1.0.0");
    expect(computeNextVersion("0.1.0", "rc")).toBe("0.2.0-rc.1");
    expect(computeNextVersion("0.2.0-rc.1", "rc")).toBe("0.2.0-rc.2");
    expect(computeNextVersion("0.2.0-rc.2", "stable")).toBe("0.2.0");
    expect(computeNextVersion("0.2.0-rc.2", "minor")).toBe("0.2.0");
    expect(computeNextVersion("0.1.0", "v0.1.5")).toBe("0.1.5");
    expect(() => computeNextVersion("0.2.0", "0.1.9")).toThrow(/strictly greater/);
    expect(() => computeNextVersion("0.2.0", "stable")).toThrow(/already a stable/);
  });

  it("validates workspace manifests and lockfile consistency", () => {
    const dir = mkdtempSync(join(tmpdir(), "flow-version-check-"));
    try {
      mkdirSync(join(dir, "apps/desktop"), { recursive: true });
      mkdirSync(join(dir, "apps/server"), { recursive: true });
      mkdirSync(join(dir, "packages/shared"), { recursive: true });
      for (const rel of [
        "package.json",
        "apps/desktop/package.json",
        "apps/server/package.json",
        "packages/shared/package.json",
      ]) {
        writeFileSync(join(dir, rel), JSON.stringify({ name: rel, version: "0.2.0-rc.1" }));
      }
      writeFileSync(
        join(dir, "package-lock.json"),
        JSON.stringify({
          name: "flow-ade",
          version: "0.2.0-rc.1",
          packages: {
            "": { version: "0.2.0-rc.1" },
            "apps/desktop": { version: "0.2.0-rc.1" },
            "apps/server": { version: "0.2.0-rc.1" },
            "packages/shared": { version: "0.2.0-rc.1" },
          },
        })
      );

      expect(checkRepoVersions(dir, "v0.2.0-rc.1").ok).toBe(true);
      expect(checkRepoVersions(dir, "v0.2.0").ok).toBe(false);

      writeFileSync(join(dir, "apps/server/package.json"), JSON.stringify({ name: "@flow/server", version: "0.1.0" }));
      const mismatch = checkRepoVersions(dir);
      expect(mismatch.ok).toBe(false);
      expect(mismatch.errors.some((e) => e.includes("apps/server/package.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Conventional Commits PR title validation", () => {
  it("accepts valid English and Chinese titles and maps labels", () => {
    expect(validateConventionalTitle("feat(desktop): UX-26 统一主题与字体偏好")).toMatchObject({
      valid: true,
      type: "feat",
      scope: "desktop",
      label: "type:feat",
    });
    expect(validateConventionalTitle("fix!: handle startup race condition")).toMatchObject({
      valid: true,
      type: "fix",
      breaking: true,
      label: "type:fix",
    });
    expect(validateConventionalTitle("chore(release): v0.2.0")).toMatchObject({
      valid: true,
      type: "chore",
      scope: "release",
      label: "type:release",
    });
  });

  it("rejects non-conforming PR titles", () => {
    expect(validateConventionalTitle("UX-20 在新标签菜单搜索")).toMatchObject({ valid: false });
    expect(validateConventionalTitle("update readme")).toMatchObject({ valid: false });
    expect(validateConventionalTitle("feat: a")).toMatchObject({ valid: false });
  });
});

describe("PR changed file path classification", () => {
  it("skips heavy jobs for docs-only changes", () => {
    expect(classifyChangedFiles(["README.md", "CONTRIBUTING.md", ".github/release.yml"])).toMatchObject({
      docsOnly: true,
      runCode: false,
      runPackaging: false,
    });
  });

  it("runs standard code checks without packaging for normal app edits", () => {
    expect(classifyChangedFiles(["apps/server/src/index.ts", "README.md"])).toMatchObject({
      docsOnly: false,
      runCode: true,
      runPackaging: false,
    });
  });

  it("triggers packaging and onboarding checks when touching Electron, deps, workflows, or onboarding", () => {
    expect(classifyChangedFiles(["electron-builder.yml"])).toMatchObject({
      runCode: true,
      runPackaging: true,
    });
    expect(classifyChangedFiles(["apps/desktop/electron/updater.ts"])).toMatchObject({
      runCode: true,
      runPackaging: true,
    });
    expect(classifyChangedFiles(["apps/desktop/src/components/OnboardingWizard.tsx"])).toMatchObject({
      runCode: true,
      runPackaging: true,
    });
    expect(classifyChangedFiles([".github/workflows/pr-ci.yml"])).toMatchObject({
      runCode: true,
      runPackaging: true,
    });
  });
});
