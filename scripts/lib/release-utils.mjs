import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

export const WORKSPACE_MANIFESTS = [
  "package.json",
  "apps/desktop/package.json",
  "apps/server/package.json",
  "packages/shared/package.json",
];

export const LOCKFILE_PACKAGE_KEYS = [
  "",
  "apps/desktop",
  "apps/server",
  "packages/shared",
];

export const VERSION_ONLY_FILES = [...WORKSPACE_MANIFESTS, "package-lock.json"];

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?$/;
const PRERELEASE_RANK = { alpha: 1, beta: 2, rc: 3 };

export const CONVENTIONAL_TITLE_RE =
  /^(feat|fix|perf|refactor|docs|test|ci|build|chore|revert)(?:\(([a-zA-Z0-9][a-zA-Z0-9._/-]*)\))?(!)?:\s+(\S.{1,119})$/;

export const RELEASE_COMMIT_RE =
  /^chore\(release\):\s+v(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?)(?:\s+\(#\d+\))?$/;

export const TYPE_LABELS = [
  "type:feat",
  "type:fix",
  "type:perf",
  "type:refactor",
  "type:docs",
  "type:ci",
  "type:build",
  "type:test",
  "type:chore",
  "type:revert",
  "type:release",
];

export function parseSemver(raw) {
  const cleaned = String(raw ?? "").trim().replace(/^v/, "");
  const match = SEMVER_RE.exec(cleaned);
  if (!match) return null;
  return {
    raw: cleaned,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    preTag: match[4] ?? null,
    preNum: match[5] !== undefined ? Number(match[5]) : null,
  };
}

export function isPrereleaseVersion(raw) {
  const parsed = parseSemver(raw);
  return Boolean(parsed?.preTag);
}

export function parseReleaseCommitSubject(subject) {
  const trimmed = String(subject ?? "").trim();
  const match = RELEASE_COMMIT_RE.exec(trimmed);
  if (!match) return null;
  const version = match[1];
  return {
    version,
    tag: `v${version}`,
    prerelease: isPrereleaseVersion(version),
  };
}

export function compareSemver(aRaw, bRaw) {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) {
    throw new Error(`Invalid SemVer comparison: "${aRaw}" vs "${bRaw}"`);
  }
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }
  if (!a.preTag && !b.preTag) return 0;
  if (!a.preTag && b.preTag) return 1;
  if (a.preTag && !b.preTag) return -1;
  if (a.preTag !== b.preTag) {
    return PRERELEASE_RANK[a.preTag] > PRERELEASE_RANK[b.preTag] ? 1 : -1;
  }
  if (a.preNum !== b.preNum) return a.preNum > b.preNum ? 1 : -1;
  return 0;
}

export function computeNextVersion(currentRaw, targetRaw) {
  const cur = parseSemver(currentRaw);
  if (!cur) {
    throw new Error(`Current version "${currentRaw}" is not valid SemVer.`);
  }
  const target = String(targetRaw ?? "").trim();
  if (!target) {
    throw new Error("Target version or bump keyword (patch|minor|major|rc|stable|<semver>) is required.");
  }

  let next;
  switch (target) {
    case "patch":
      next = cur.preTag
        ? `${cur.major}.${cur.minor}.${cur.patch}`
        : `${cur.major}.${cur.minor}.${cur.patch + 1}`;
      break;
    case "minor":
      next = cur.preTag && cur.patch === 0
        ? `${cur.major}.${cur.minor}.0`
        : `${cur.major}.${cur.minor + 1}.0`;
      break;
    case "major":
      next = cur.preTag && cur.minor === 0 && cur.patch === 0
        ? `${cur.major}.0.0`
        : `${cur.major + 1}.0.0`;
      break;
    case "stable":
      if (!cur.preTag) {
        throw new Error(`Current version ${cur.raw} is already a stable version. Use patch/minor/major or an explicit version.`);
      }
      next = `${cur.major}.${cur.minor}.${cur.patch}`;
      break;
    case "rc":
      if (cur.preTag === "rc") {
        next = `${cur.major}.${cur.minor}.${cur.patch}-rc.${cur.preNum + 1}`;
      } else if (cur.preTag) {
        next = `${cur.major}.${cur.minor}.${cur.patch}-rc.1`;
      } else {
        next = `${cur.major}.${cur.minor + 1}.0-rc.1`;
      }
      break;
    default: {
      const explicit = parseSemver(target);
      if (!explicit) {
        throw new Error(
          `Invalid target version "${target}". Expected patch, minor, major, rc, stable, or X.Y.Z[-(alpha|beta|rc).N].`
        );
      }
      next = explicit.raw;
      break;
    }
  }

  if (compareSemver(next, cur.raw) <= 0) {
    throw new Error(`Target version ${next} must be strictly greater than current version ${cur.raw}.`);
  }
  return next;
}

export function checkManifestObjects(manifests, lockObj, expectedTag = "") {
  const entries = [];
  for (const relPath of WORKSPACE_MANIFESTS) {
    const pkg = manifests?.[relPath];
    if (!pkg || typeof pkg !== "object") {
      entries.push({ file: relPath, version: null, error: "missing manifest" });
      continue;
    }
    entries.push({ file: relPath, version: pkg.version ?? null });
  }

  if (lockObj && typeof lockObj === "object") {
    entries.push({ file: "package-lock.json (root)", version: lockObj.version ?? null });
    for (const key of LOCKFILE_PACKAGE_KEYS) {
      const label = key === "" ? 'package-lock.json (packages[""])' : `package-lock.json (packages["${key}"])`;
      entries.push({ file: label, version: lockObj.packages?.[key]?.version ?? null });
    }
  }

  const rootVersion = entries[0]?.version ?? null;
  const errors = [];

  if (!rootVersion || !parseSemver(rootVersion)) {
    errors.push(`Root package.json version "${rootVersion}" is not valid SemVer.`);
  }

  for (const entry of entries) {
    if (entry.error) {
      errors.push(`${entry.file}: ${entry.error}`);
    } else if (entry.version !== rootVersion) {
      errors.push(`${entry.file} has version "${entry.version}" (expected "${rootVersion}")`);
    }
  }

  if (expectedTag) {
    const normalizedTag = String(expectedTag).trim();
    if (!normalizedTag.startsWith("v")) {
      errors.push(`Release tag "${normalizedTag}" must start with "v".`);
    } else {
      const tagVersion = normalizedTag.slice(1);
      if (!parseSemver(tagVersion)) {
        errors.push(`Release tag "${normalizedTag}" is not valid SemVer.`);
      } else if (tagVersion !== rootVersion) {
        errors.push(`Release tag "${normalizedTag}" does not match repository version "${rootVersion}".`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    version: rootVersion,
    entries,
    errors,
  };
}

export function checkRepoVersions(rootDir, expectedTag = "") {
  const manifests = {};
  for (const relPath of WORKSPACE_MANIFESTS) {
    const absPath = join(rootDir, relPath);
    if (existsSync(absPath)) {
      manifests[relPath] = JSON.parse(readFileSync(absPath, "utf8"));
    }
  }
  const lockPath = join(rootDir, "package-lock.json");
  const lockObj = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, "utf8")) : null;
  return checkManifestObjects(manifests, lockObj, expectedTag);
}

/**
 * Verifies with mathematical precision (deep JSON structural equality) that a diff
 * between base and head ONLY increments the repository SemVer version fields across
 * the 4 workspace package.json files and package-lock.json, with zero code, script,
 * or dependency mutations.
 */
export function isStrictVersionBumpPair({ changedFiles, baseManifests, headManifests, baseLock, headLock }) {
  const normalized = [...new Set((changedFiles ?? []).map((f) => String(f).replaceAll("\\", "/")).filter(Boolean))];
  if (normalized.length === 0) {
    return { ok: false, reason: "No changed files detected." };
  }

  const allowedSet = new Set(VERSION_ONLY_FILES);
  const disallowed = normalized.filter((f) => !allowedSet.has(f));
  if (disallowed.length > 0) {
    return {
      ok: false,
      reason: `Non-version files modified: ${disallowed.slice(0, 5).join(", ")}`,
    };
  }

  const baseCheck = checkManifestObjects(baseManifests, baseLock);
  if (!baseCheck.ok) {
    return { ok: false, reason: `Base versions invalid: ${baseCheck.errors.join("; ")}` };
  }
  const headCheck = checkManifestObjects(headManifests, headLock);
  if (!headCheck.ok) {
    return { ok: false, reason: `Head versions invalid: ${headCheck.errors.join("; ")}` };
  }

  const baseVersion = baseCheck.version;
  const nextVersion = headCheck.version;
  if (compareSemver(nextVersion, baseVersion) <= 0) {
    return {
      ok: false,
      reason: `Head version (${nextVersion}) must be strictly greater than base version (${baseVersion}).`,
    };
  }

  for (const relPath of WORKSPACE_MANIFESTS) {
    const baseClone = structuredClone(baseManifests[relPath]);
    baseClone.version = nextVersion;
    if (!isDeepStrictEqual(baseClone, headManifests[relPath])) {
      return {
        ok: false,
        reason: `${relPath} contains non-version JSON changes.`,
      };
    }
  }

  if (!baseLock || !headLock) {
    return { ok: false, reason: "Missing package-lock.json in base or head." };
  }
  const baseLockClone = structuredClone(baseLock);
  baseLockClone.version = nextVersion;
  for (const key of LOCKFILE_PACKAGE_KEYS) {
    if (!baseLockClone.packages?.[key]) {
      return { ok: false, reason: `package-lock.json missing packages["${key}"] in base.` };
    }
    baseLockClone.packages[key].version = nextVersion;
  }
  if (!isDeepStrictEqual(baseLockClone, headLock)) {
    return {
      ok: false,
      reason: "package-lock.json contains non-version dependency or metadata changes.",
    };
  }

  return {
    ok: true,
    baseVersion,
    nextVersion,
    tag: `v${nextVersion}`,
    prerelease: isPrereleaseVersion(nextVersion),
    reason: `Strict version-only bump: ${baseVersion} -> ${nextVersion}`,
  };
}

export function validateConventionalTitle(title) {
  const trimmed = String(title ?? "").trim();
  const match = CONVENTIONAL_TITLE_RE.exec(trimmed);
  if (!match) {
    return {
      valid: false,
      reason:
        'PR title must follow Conventional Commits: "<type>(<optional-scope>): <summary>" (e.g. "feat(desktop): add release check").',
    };
  }
  const [, type, scope = "", breaking = "", subject] = match;
  const label = type === "chore" && scope.toLowerCase() === "release" ? "type:release" : `type:${type}`;
  return {
    valid: true,
    type,
    scope: scope || null,
    breaking: Boolean(breaking),
    subject,
    label,
  };
}

const DOCS_ONLY_PATTERNS = [
  /\.md$/i,
  /^\.github\/pull_request_template\.md$/i,
  /^\.github\/release\.yml$/i,
  /^\.github\/ISSUE_TEMPLATE\//i,
  /^LICENSE(\.[^/]+)?$/i,
];

const PACKAGING_PATTERNS = [
  /^electron-builder\.yml$/i,
  /^package\.json$/i,
  /^package-lock\.json$/i,
  /^(apps|packages)\/[^/]+\/package\.json$/i,
  /^scripts\/(prepare-package|package-check|onboarding-check|release-prepare|release-tag|release-ship|release-scripts\.test)\.mjs$/i,
  /^scripts\/lib\/release-utils\.mjs$/i,
  /^apps\/desktop\/(electron|scripts)\//i,
  /^apps\/desktop\/public\/flow\.png$/i,
  /onboarding/i,
  /^\.github\/workflows\/(pr-ci|release|release-auto-ship)\.yml$/i,
];

const UI_REGRESSION_PATTERNS = [
  /^apps\/desktop\/src\/(App\.tsx|styles\/|workbench\/|components\/)/i,
  /^apps\/desktop\/src\/.*\.css$/i,
  /^scripts\/(desktop-check|desktop-tabs-check|desktop-tab-input|desktop-check-harness|chat-experience-check|content-search-check|agent-check|start-check)\.mjs$/i,
];

const TEST_ONLY_FILE_RE = /\.test\.(ts|tsx|js|mjs|cjs)$/i;

export function isDocsOnlyFile(filePath) {
  const normalized = String(filePath ?? "").replaceAll("\\", "/");
  return DOCS_ONLY_PATTERNS.some((re) => re.test(normalized));
}

export function isPackagingOrOnboardingFile(filePath) {
  const normalized = String(filePath ?? "").replaceAll("\\", "/");
  return PACKAGING_PATTERNS.some((re) => re.test(normalized));
}

export function isUiRegressionFile(filePath) {
  const normalized = String(filePath ?? "").replaceAll("\\", "/");
  if (TEST_ONLY_FILE_RE.test(normalized)) return false;
  return UI_REGRESSION_PATTERNS.some((re) => re.test(normalized));
}

export function detectUiRegressionImpact(files) {
  const normalized = (files ?? []).map((f) => String(f).replaceAll("\\", "/")).filter(Boolean);
  const matchedFiles = normalized.filter(isUiRegressionFile);
  if (matchedFiles.length === 0) {
    return {
      hint: false,
      matchedCount: 0,
      matchedFiles: [],
      suggestedSuites: [],
    };
  }

  const suites = new Set();
  for (const file of matchedFiles) {
    if (/agent-check\.mjs$|settings\/|ActivityInbox|Agent/i.test(file)) {
      suites.add("agents");
    }
    if (/Editor|Git|Diff|editor-git/i.test(file)) {
      suites.add("editor-git");
    }
    if (/teamwork\/|ActivityInbox|Sidebar|Room|Group|content-search-check\.mjs$/i.test(file)) {
      suites.add("collab-workspaces");
    }
    if (/App\.tsx$|workbench\/(Chat|Composer|ToolActivity|Tab|Workbench|Layout|chat\.css|timeline\.css)|desktop-check|chat-experience-check|desktop-tabs-check|desktop-tab-input|start-check/i.test(file)) {
      suites.add("core");
    }
  }
  if (suites.size === 0) {
    suites.add("core");
  }

  const ordered = ["core", "editor-git", "collab-workspaces", "agents"].filter((s) => suites.has(s));
  return {
    hint: true,
    matchedCount: matchedFiles.length,
    matchedFiles,
    suggestedSuites: ordered,
  };
}

export function classifyChangedFiles(files) {
  const normalized = (files ?? []).map((f) => String(f).replaceAll("\\", "/")).filter(Boolean);
  if (normalized.length === 0) {
    return {
      runCode: true,
      runPackaging: false,
      docsOnly: false,
      changedCount: 0,
      matchedPackagingFiles: [],
      uiRegressionHint: false,
      uiRegressionCount: 0,
      uiRegressionSuites: [],
    };
  }

  const docsOnly = normalized.every(isDocsOnlyFile);
  const matchedPackagingFiles = normalized.filter(isPackagingOrOnboardingFile);
  const uiImpact = detectUiRegressionImpact(normalized);
  return {
    runCode: !docsOnly,
    runPackaging: matchedPackagingFiles.length > 0,
    docsOnly,
    changedCount: normalized.length,
    matchedPackagingFiles,
    uiRegressionHint: uiImpact.hint,
    uiRegressionCount: uiImpact.matchedCount,
    uiRegressionSuites: uiImpact.suggestedSuites,
  };
}
