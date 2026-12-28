import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?$/;
const PRERELEASE_RANK = { alpha: 1, beta: 2, rc: 3 };

export const CONVENTIONAL_TITLE_RE =
  /^(feat|fix|perf|refactor|docs|test|ci|build|chore|revert)(?:\(([a-zA-Z0-9][a-zA-Z0-9._/-]*)\))?(!)?:\s+(\S.{1,119})$/;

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

export function checkRepoVersions(rootDir, expectedTag = "") {
  const entries = [];
  for (const relPath of WORKSPACE_MANIFESTS) {
    const absPath = join(rootDir, relPath);
    if (!existsSync(absPath)) {
      entries.push({ file: relPath, version: null, error: "missing file" });
      continue;
    }
    const pkg = JSON.parse(readFileSync(absPath, "utf8"));
    entries.push({ file: relPath, version: pkg.version ?? null });
  }

  const lockPath = join(rootDir, "package-lock.json");
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    entries.push({ file: "package-lock.json (root)", version: lock.version ?? null });
    for (const key of LOCKFILE_PACKAGE_KEYS) {
      const label = key === "" ? 'package-lock.json (packages[""])' : `package-lock.json (packages["${key}"])`;
      entries.push({ file: label, version: lock.packages?.[key]?.version ?? null });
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
  /^scripts\/(prepare-package|package-check|onboarding-check|release-prepare|release-tag|release-scripts\.test)\.mjs$/i,
  /^scripts\/lib\/release-utils\.mjs$/i,
  /^apps\/desktop\/(electron|scripts)\//i,
  /^apps\/desktop\/public\/flow\.png$/i,
  /onboarding/i,
  /^\.github\/workflows\/(pr-ci|release)\.yml$/i,
];

export function isDocsOnlyFile(filePath) {
  const normalized = String(filePath ?? "").replaceAll("\\", "/");
  return DOCS_ONLY_PATTERNS.some((re) => re.test(normalized));
}

export function isPackagingOrOnboardingFile(filePath) {
  const normalized = String(filePath ?? "").replaceAll("\\", "/");
  return PACKAGING_PATTERNS.some((re) => re.test(normalized));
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
    };
  }

  const docsOnly = normalized.every(isDocsOnlyFile);
  const matchedPackagingFiles = normalized.filter(isPackagingOrOnboardingFile);
  return {
    runCode: !docsOnly,
    runPackaging: matchedPackagingFiles.length > 0,
    docsOnly,
    changedCount: normalized.length,
    matchedPackagingFiles,
  };
}
