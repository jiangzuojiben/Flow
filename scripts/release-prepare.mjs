import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LOCKFILE_PACKAGE_KEYS,
  WORKSPACE_MANIFESTS,
  checkRepoVersions,
  computeNextVersion,
  isPrereleaseVersion,
  isStrictVersionBumpPair,
} from "./lib/release-utils.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

function printUsage() {
  console.log(`Usage:
  node scripts/release-prepare.mjs --check [--tag vX.Y.Z]
  node scripts/release-prepare.mjs --check-bump-only --base <ref> --head <ref> [--json]
  node scripts/release-prepare.mjs <patch|minor|major|rc|stable|X.Y.Z[-rc.N]> [--dry-run] [--pr] [--isolated] [--no-lockfile]

Examples:
  npm run version:check
  node scripts/release-prepare.mjs --check-bump-only --base HEAD^1 --head HEAD
  npm run release:prepare -- patch --dry-run
  npm run release:prepare -- minor --pr
  npm run release:prepare -- patch --pr --isolated
  npm run release:prepare -- rc --pr
`);
}

function parseArgs(argv) {
  const opts = {
    check: false,
    checkBumpOnly: false,
    base: "",
    head: "",
    json: false,
    tag: "",
    dryRun: false,
    createPr: false,
    isolated: false,
    noLockfile: false,
    target: "",
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--check") {
      opts.check = true;
    } else if (arg === "--check-bump-only") {
      opts.checkBumpOnly = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--pr") {
      opts.createPr = true;
    } else if (arg === "--isolated") {
      opts.isolated = true;
    } else if (arg === "--no-lockfile") {
      opts.noLockfile = true;
    } else if (arg === "--tag") {
      opts.tag = argv[++i] ?? "";
    } else if (arg.startsWith("--tag=")) {
      opts.tag = arg.slice("--tag=".length);
    } else if (arg === "--base") {
      opts.base = argv[++i] ?? "";
    } else if (arg.startsWith("--base=")) {
      opts.base = arg.slice("--base=".length);
    } else if (arg === "--head") {
      opts.head = argv[++i] ?? "";
    } else if (arg.startsWith("--head=")) {
      opts.head = arg.slice("--head=".length);
    } else if (arg.startsWith("--")) {
      const bare = arg.slice(2);
      if (["patch", "minor", "major", "rc", "stable"].includes(bare) && !opts.target) {
        opts.target = bare;
      } else {
        throw new Error(`Unknown option: ${arg}`);
      }
    } else if (!opts.target) {
      opts.target = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return opts;
}

function git(args, options = {}) {
  return execFileSync("git", args, {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
}

function gh(args, options = {}) {
  return execFileSync("gh", args, {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
}

function gitShowJson(ref, relPath, cwd = root) {
  try {
    const raw = git(["show", `${ref}:${relPath}`], { cwd });
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function updateManifestVersion(workDir, relPath, nextVersion) {
  const absPath = join(workDir, relPath);
  const raw = readFileSync(absPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const pkg = JSON.parse(raw);
  pkg.version = nextVersion;
  const serialized = JSON.stringify(pkg, null, 2).replaceAll("\n", eol) + eol;
  writeFileSync(absPath, serialized, "utf8");
}

function updateLockfileVersionInPlace(workDir, nextVersion) {
  const absPath = join(workDir, "package-lock.json");
  const raw = readFileSync(absPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lock = JSON.parse(raw);
  lock.version = nextVersion;
  for (const key of LOCKFILE_PACKAGE_KEYS) {
    if (!lock.packages?.[key]) {
      throw new Error(`package-lock.json missing expected workspace entry packages["${key}"].`);
    }
    lock.packages[key].version = nextVersion;
  }
  const serialized = JSON.stringify(lock, null, 2).replaceAll("\n", eol) + eol;
  writeFileSync(absPath, serialized, "utf8");
}

function applyVersionUpdate(workDir, nextVersion, updateLockfile) {
  for (const relPath of WORKSPACE_MANIFESTS) {
    updateManifestVersion(workDir, relPath, nextVersion);
  }
  if (updateLockfile) {
    updateLockfileVersionInPlace(workDir, nextVersion);
  }
  const verify = checkRepoVersions(workDir, `v${nextVersion}`);
  if (!verify.ok) {
    throw new Error(`Post-update version check failed:\n- ${verify.errors.join("\n- ")}`);
  }
}

function createReleasePrInDir(workDir, nextVersion, branchName) {
  const tag = `v${nextVersion}`;
  const isPre = isPrereleaseVersion(nextVersion);
  const filesToAdd = [...WORKSPACE_MANIFESTS, "package-lock.json"];
  git(["add", ...filesToAdd], { cwd: workDir, inherit: true });
  git(["commit", "-m", `chore(release): ${tag}`], { cwd: workDir, inherit: true });
  git(["push", "-u", "origin", branchName], { cwd: workDir, inherit: true });

  const body = [
    "## 目标与范围",
    "",
    `准备发布 **Flow ${tag}**${isPre ? "（预发布通道 Pre-release）" : ""}，仅同步更新 4 个 workspace \`package.json\` 与 \`package-lock.json\` 中的 \`version\` 字段。`,
    "",
    "## 验证",
    "",
    "- [x] `npm run version:check` 通过（9 处版本字段一致）",
    "- [ ] 自动走纯版本 PR 快速通道（`Flow PR Title` + `Flow PR Windows`）并由 `pr-auto-merge` 自动 Squash 合并",
    "- [ ] 合并后由 `release-auto-ship.yml` 自动继承主干回归、构建打包并产出 Draft Release",
    "",
    "- [x] 来自本仓库的独立分支，已同步最新 `main`",
    "- [x] 已检查公开内容，不含凭据、本机私有路径或用户数据",
  ].join("\n");

  const prUrl = gh(
    [
      "pr",
      "create",
      "--base",
      "main",
      "--head",
      branchName,
      "--title",
      `chore(release): ${tag}`,
      "--body",
      body,
    ],
    { cwd: workDir }
  ).trim();
  console.log(`[release-prepare] Created Release PR: ${prUrl}`);
  return prUrl;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  printUsage();
  process.exit(0);
}

if (opts.checkBumpOnly) {
  if (!opts.base || !opts.head) {
    console.error("[check-bump-only] Both --base <ref> and --head <ref> are required.");
    process.exit(1);
  }
  const changedFiles = git(["diff", "--name-only", opts.base, opts.head])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const baseManifests = {};
  const headManifests = {};
  for (const relPath of WORKSPACE_MANIFESTS) {
    baseManifests[relPath] = gitShowJson(opts.base, relPath);
    headManifests[relPath] = gitShowJson(opts.head, relPath);
  }
  const baseLock = gitShowJson(opts.base, "package-lock.json");
  const headLock = gitShowJson(opts.head, "package-lock.json");

  const result = isStrictVersionBumpPair({
    changedFiles,
    baseManifests,
    headManifests,
    baseLock,
    headLock,
  });

  if (opts.json) {
    console.log(JSON.stringify(result));
  } else if (result.ok) {
    console.log(`[check-bump-only] OK: ${result.reason}`);
  } else {
    console.error(`[check-bump-only] NOT_VERSION_ONLY: ${result.reason}`);
  }
  process.exit(result.ok ? 0 : 1);
}

if (opts.check) {
  const report = checkRepoVersions(root, opts.tag);
  if (!report.ok) {
    console.error("[version:check] FAILED:");
    for (const err of report.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `[version:check] OK: all ${report.entries.length} manifest/lockfile version fields match ${report.version}` +
      (opts.tag ? ` (tag ${opts.tag})` : "")
  );
  process.exit(0);
}

if (!opts.target) {
  printUsage();
  process.exit(1);
}

const dirty = git(["status", "--porcelain"]).trim();
const useIsolated = opts.createPr && (opts.isolated || Boolean(dirty));

if (opts.createPr && useIsolated) {
  const originUrl = git(["remote", "get-url", "origin"]).trim();
  const tmpDir = mkdtempSync(join(tmpdir(), "flow-release-prep-"));
  try {
    if (dirty && !opts.isolated) {
      console.log("[release-prepare] Local working tree has uncommitted changes; automatically using an isolated clone so your workspace stays untouched.");
    }
    git(["clone", "--depth=1", "--branch", "main", originUrl, tmpDir], { inherit: true });
    const currentReport = checkRepoVersions(tmpDir);
    if (!currentReport.ok) {
      throw new Error(`origin/main versions are out of sync:\n- ${currentReport.errors.join("\n- ")}`);
    }
    const nextVersion = computeNextVersion(currentReport.version, opts.target);
    const tag = `v${nextVersion}`;
    const branchName = `release/${tag}`;
    console.log(`[release-prepare] origin/main version: ${currentReport.version}`);
    console.log(`[release-prepare] Target version:      ${nextVersion} (${isPrereleaseVersion(nextVersion) ? "prerelease" : "stable"})`);

    if (opts.dryRun) {
      console.log(`[release-prepare] Dry run (isolated) — would create branch "${branchName}" and PR "chore(release): ${tag}".`);
      process.exit(0);
    }

    const remoteBranch = git(["ls-remote", "--heads", "origin", branchName], { cwd: tmpDir }).trim();
    if (remoteBranch) {
      throw new Error(`Remote branch "${branchName}" already exists. Update or delete it first.`);
    }
    const remoteTag = git(["ls-remote", "--tags", "origin", `refs/tags/${tag}`], { cwd: tmpDir }).trim();
    if (remoteTag) {
      throw new Error(`Remote tag "${tag}" already exists on origin.`);
    }

    git(["switch", "-c", branchName], { cwd: tmpDir, inherit: true });
    applyVersionUpdate(tmpDir, nextVersion, !opts.noLockfile);
    createReleasePrInDir(tmpDir, nextVersion, branchName);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
  process.exit(0);
}

const currentReport = checkRepoVersions(root);
if (!currentReport.ok) {
  console.error("[release-prepare] Current repository versions are out of sync:");
  for (const err of currentReport.errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

const currentVersion = currentReport.version;
const nextVersion = computeNextVersion(currentVersion, opts.target);
const tag = `v${nextVersion}`;
const branchName = `release/${tag}`;

console.log(`[release-prepare] Current version: ${currentVersion}`);
console.log(`[release-prepare] Target version:  ${nextVersion} (${isPrereleaseVersion(nextVersion) ? "prerelease" : "stable"})`);

if (opts.dryRun) {
  console.log("[release-prepare] Dry run — files that would be updated:");
  for (const file of WORKSPACE_MANIFESTS) {
    console.log(`  - ${file}`);
  }
  if (!opts.noLockfile) {
    console.log("  - package-lock.json (in-place workspace version fields only)");
  }
  if (opts.createPr) {
    console.log(`[release-prepare] Would create branch "${branchName}" and PR "chore(release): ${tag}".`);
  }
  process.exit(0);
}

if (opts.createPr) {
  git(["fetch", "origin", "main", "--tags"], { inherit: true });
  const remoteBranch = git(["ls-remote", "--heads", "origin", branchName]).trim();
  if (remoteBranch) {
    throw new Error(`Remote branch "${branchName}" already exists. Update or delete it first.`);
  }
  const remoteTag = git(["ls-remote", "--tags", "origin", `refs/tags/${tag}`]).trim();
  if (remoteTag) {
    throw new Error(`Remote tag "${tag}" already exists on origin.`);
  }
  git(["switch", "-c", branchName, "origin/main"], { inherit: true });
}

applyVersionUpdate(root, nextVersion, !opts.noLockfile);
console.log(`[release-prepare] Synced all manifests and lockfile to ${nextVersion}.`);

if (opts.createPr) {
  createReleasePrInDir(root, nextVersion, branchName);
}
