import { execFileSync, execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WORKSPACE_MANIFESTS,
  checkRepoVersions,
  computeNextVersion,
  isPrereleaseVersion,
} from "./lib/release-utils.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

function printUsage() {
  console.log(`Usage:
  node scripts/release-prepare.mjs --check [--tag vX.Y.Z]
  node scripts/release-prepare.mjs <patch|minor|major|rc|stable|X.Y.Z[-rc.N]> [--dry-run] [--pr] [--no-lockfile]

Examples:
  npm run version:check
  npm run release:prepare -- patch --dry-run
  npm run release:prepare -- minor --pr
  npm run release:prepare -- rc --pr
  npm run release:prepare -- 0.2.0-rc.1 --pr
`);
}

function parseArgs(argv) {
  const opts = {
    check: false,
    tag: "",
    dryRun: false,
    createPr: false,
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
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--pr") {
      opts.createPr = true;
    } else if (arg === "--no-lockfile") {
      opts.noLockfile = true;
    } else if (arg === "--tag") {
      opts.tag = argv[++i] ?? "";
    } else if (arg.startsWith("--tag=")) {
      opts.tag = arg.slice("--tag=".length);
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
    cwd: root,
    encoding: "utf8",
    stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
}

function gh(args, options = {}) {
  return execFileSync("gh", args, {
    cwd: root,
    encoding: "utf8",
    stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
}

function updateManifestVersion(relPath, nextVersion) {
  const absPath = join(root, relPath);
  const raw = readFileSync(absPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const pkg = JSON.parse(raw);
  pkg.version = nextVersion;
  const serialized = JSON.stringify(pkg, null, 2).replaceAll("\n", eol) + eol;
  writeFileSync(absPath, serialized, "utf8");
}

function ensureCleanAndSyncForPr(branchName) {
  const status = git(["status", "--porcelain"]).trim();
  if (status) {
    throw new Error("Working tree is not clean. Commit or stash local changes before running with --pr.");
  }
  git(["fetch", "origin", "main", "--tags"], { inherit: true });

  const remoteBranch = git(["ls-remote", "--heads", "origin", branchName]).trim();
  if (remoteBranch) {
    throw new Error(`Remote branch "${branchName}" already exists. Update or delete it first.`);
  }
  git(["switch", "-c", branchName, "origin/main"], { inherit: true });
}

function createReleasePr(nextVersion, branchName) {
  const tag = `v${nextVersion}`;
  const isPre = isPrereleaseVersion(nextVersion);
  const filesToAdd = [...WORKSPACE_MANIFESTS, "package-lock.json"];
  git(["add", ...filesToAdd], { inherit: true });
  git(["commit", "-m", `chore(release): ${tag}`], { inherit: true });
  git(["push", "-u", "origin", branchName], { inherit: true });

  const body = [
    "## 目标与范围",
    "",
    `准备发布 **Flow ${tag}**${isPre ? "（预发布通道 Pre-release）" : ""}，同步更新根包、workspace 子包与 \`package-lock.json\` 版本号。`,
    "",
    "## 验证",
    "",
    "- [x] `npm run version:check` 通过（4 个 `package.json` 与 `package-lock.json` 版本一致）",
    "- [ ] 等待 `Flow PR Windows`（含打包与引导冒烟）与 `Flow PR Title` 通过",
    "",
    "## 合并后发版步骤",
    "",
    "1. 合并本 PR 到 `main` 并等待该提交的 `Windows regression` 全量回归通过。",
    "2. 在本地最新的 `main` 分支运行 `npm run release:tag`（或 `npm run release:tag -- --wait`）推送附注标签。",
    `3. 等待 \`Release Desktop Build\` 生成 **Draft Release (${tag})**，核验安装包、\`SHA256SUMS.txt\` 与中文分类说明后点击 **Publish release**。`,
    "",
    "- [x] 来自本仓库的独立分支，已同步最新 `main`",
    "- [x] 已检查公开内容，不含凭据、本机私有路径或用户数据",
  ].join("\n");

  const prUrl = gh([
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
  ]).trim();
  console.log(`[release-prepare] Created Release PR: ${prUrl}`);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  printUsage();
  process.exit(0);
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
    console.log("  - package-lock.json (via npm install --package-lock-only --ignore-scripts)");
  }
  if (opts.createPr) {
    console.log(`[release-prepare] Would create branch "${branchName}" and PR "chore(release): ${tag}".`);
  }
  process.exit(0);
}

if (opts.createPr) {
  ensureCleanAndSyncForPr(branchName);
}

for (const relPath of WORKSPACE_MANIFESTS) {
  updateManifestVersion(relPath, nextVersion);
}

if (!opts.noLockfile) {
  execSync("npm install --package-lock-only --ignore-scripts --no-audit --no-fund", {
    cwd: root,
    stdio: "inherit",
  });
}

const verify = checkRepoVersions(root, tag);
if (!verify.ok) {
  console.error("[release-prepare] Post-update version check failed:");
  for (const err of verify.errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(`[release-prepare] Synced all manifests and lockfile to ${nextVersion}.`);

if (opts.createPr) {
  createReleasePr(nextVersion, branchName);
}
