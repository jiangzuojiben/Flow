import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkRepoVersions,
  classifyChangedFiles,
  compareSemver,
  computeNextVersion,
  detectUiRegressionImpact,
  isPrereleaseVersion,
  isStrictVersionBumpPair,
  parseReleaseCommitSubject,
  parseSemver,
  validateConventionalTitle,
} from "./lib/release-utils.mjs";

function makeVersionFixture(version, extra = {}) {
  return {
    manifests: {
      "package.json": { name: "flow-ade", version, scripts: { build: "tsc" }, ...(extra.root ?? {}) },
      "apps/desktop/package.json": { name: "@flow/desktop", version, ...(extra.desktop ?? {}) },
      "apps/server/package.json": { name: "@flow/server", version, ...(extra.server ?? {}) },
      "packages/shared/package.json": { name: "@flow/shared", version, ...(extra.shared ?? {}) },
    },
    lock: {
      name: "flow-ade",
      version,
      packages: {
        "": { version },
        "apps/desktop": { version },
        "apps/server": { version },
        "packages/shared": { version },
        "node_modules/ws": { version: "8.18.1", ...(extra.ws ?? {}) },
      },
    },
  };
}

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

describe("strict pure version-bump verification", () => {
  const versionFiles = [
    "package.json",
    "apps/desktop/package.json",
    "apps/server/package.json",
    "packages/shared/package.json",
    "package-lock.json",
  ];

  it("accepts a pure version-only increment across all 5 manifest files", () => {
    const base = makeVersionFixture("0.1.1");
    const head = makeVersionFixture("0.1.2");
    expect(
      isStrictVersionBumpPair({
        changedFiles: versionFiles,
        baseManifests: base.manifests,
        headManifests: head.manifests,
        baseLock: base.lock,
        headLock: head.lock,
      })
    ).toMatchObject({ ok: true, baseVersion: "0.1.1", nextVersion: "0.1.2", tag: "v0.1.2", prerelease: false });

    const rcHead = makeVersionFixture("0.2.0-rc.1");
    expect(
      isStrictVersionBumpPair({
        changedFiles: versionFiles,
        baseManifests: base.manifests,
        headManifests: rcHead.manifests,
        baseLock: base.lock,
        headLock: rcHead.lock,
      })
    ).toMatchObject({ ok: true, tag: "v0.2.0-rc.1", prerelease: true });
  });

  it("rejects any extra file, script change, dependency change, or version downgrade", () => {
    const base = makeVersionFixture("0.1.1");
    const head = makeVersionFixture("0.1.2");

    expect(
      isStrictVersionBumpPair({
        changedFiles: [...versionFiles, "apps/server/src/index.ts"],
        baseManifests: base.manifests,
        headManifests: head.manifests,
        baseLock: base.lock,
        headLock: head.lock,
      })
    ).toMatchObject({ ok: false });

    const scriptChanged = makeVersionFixture("0.1.2", { root: { scripts: { build: "echo hacked" } } });
    expect(
      isStrictVersionBumpPair({
        changedFiles: versionFiles,
        baseManifests: base.manifests,
        headManifests: scriptChanged.manifests,
        baseLock: base.lock,
        headLock: scriptChanged.lock,
      })
    ).toMatchObject({ ok: false });

    const depChanged = makeVersionFixture("0.1.2", { ws: { version: "8.18.2" } });
    expect(
      isStrictVersionBumpPair({
        changedFiles: versionFiles,
        baseManifests: base.manifests,
        headManifests: depChanged.manifests,
        baseLock: base.lock,
        headLock: depChanged.lock,
      })
    ).toMatchObject({ ok: false });

    expect(
      isStrictVersionBumpPair({
        changedFiles: versionFiles,
        baseManifests: head.manifests,
        headManifests: base.manifests,
        baseLock: head.lock,
        headLock: base.lock,
      })
    ).toMatchObject({ ok: false });
  });

  it("parses release commit subjects cleanly", () => {
    expect(parseReleaseCommitSubject("chore(release): v0.1.2 (#64)")).toEqual({
      version: "0.1.2",
      tag: "v0.1.2",
      prerelease: false,
    });
    expect(parseReleaseCommitSubject("chore(release): v0.2.0-rc.1")).toEqual({
      version: "0.2.0-rc.1",
      tag: "v0.2.0-rc.1",
      prerelease: true,
    });
    expect(parseReleaseCommitSubject("feat(desktop): add feature (#65)")).toBeNull();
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

  it("flags UI and E2E script edits with suggested regression suites without triggering on tests or server-only edits", () => {
    expect(detectUiRegressionImpact(["apps/server/src/index.ts", "apps/desktop/src/workbench/Chat.test.ts"])).toEqual({
      hint: false,
      matchedCount: 0,
      matchedFiles: [],
      suggestedSuites: [],
    });

    expect(
      classifyChangedFiles([
        "apps/desktop/src/workbench/Composer.tsx",
        "apps/desktop/src/workbench/ActivityInbox.tsx",
        "scripts/agent-check.mjs",
      ])
    ).toMatchObject({
      runCode: true,
      runPackaging: false,
      uiRegressionHint: true,
      uiRegressionCount: 3,
      uiRegressionSuites: ["core", "collab-workspaces", "agents"],
    });

    expect(detectUiRegressionImpact(["apps/desktop/src/components/EditorPane.tsx"])).toMatchObject({
      hint: true,
      suggestedSuites: ["editor-git"],
    });
  });
});
