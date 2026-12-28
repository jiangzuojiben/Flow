import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { checkRepoVersions, isPrereleaseVersion } from "./lib/release-utils.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

function printUsage() {
  console.log(`Usage:
  node scripts/release-tag.mjs [--dry-run] [--wait]

Pre-flight checks before creating and pushing an annotated release tag v<version>:
  1. Current branch is main and working tree is clean
  2. HEAD matches origin/main exactly
  3. All 4 workspace package.json files and package-lock.json match a valid SemVer version
  4. Tag v<version> does not already exist locally or on origin
  5. GitHub Actions "Windows regression" (regression.yml) succeeded for HEAD
     (pass --wait to poll while a regression run is still queued/in_progress)
`);
}

function parseArgs(argv) {
  const opts = { dryRun: false, wait: false, help: false };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--wait") opts.wait = true;
    else throw new Error(`Unknown option: ${arg}`);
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

function gh(args) {
  return execFileSync("gh", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function resolveRepoNameWithOwner() {
  return gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]).trim();
}

async function ensureRegressionPassed(repo, sha, wait) {
  const maxAttempts = wait ? 45 : 1; // 45 * 20s = 15 minutes
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const raw = gh([
      "api",
      `repos/${repo}/actions/workflows/regression.yml/runs?head_sha=${sha}&event=push&per_page=10`,
    ]);
    const data = JSON.parse(raw);
    const runs = Array.isArray(data.workflow_runs) ? data.workflow_runs : [];

    const passed = runs.find((r) => r.status === "completed" && r.conclusion === "success");
    if (passed) {
      console.log(`[release-tag] Windows regression passed: ${passed.html_url}`);
      return;
    }

    const active = runs.find((r) => r.status === "queued" || r.status === "in_progress" || r.status === "waiting");
    if (active && wait && attempt < maxAttempts) {
      console.log(
        `[release-tag] Windows regression is ${active.status} (${active.html_url}); waiting 20s (${attempt}/${maxAttempts})...`
      );
      await pause(20_000);
      continue;
    }

    if (active) {
      throw new Error(
        `Windows regression for ${sha.slice(0, 12)} is still ${active.status}: ${active.html_url}. Re-run with --wait or wait until it completes.`
      );
    }

    const failed = runs.find((r) => r.status === "completed");
    if (failed) {
      throw new Error(
        `Windows regression for ${sha.slice(0, 12)} ended with "${failed.conclusion}": ${failed.html_url}`
      );
    }

    throw new Error(
      `No push-triggered Windows regression run found for ${sha.slice(0, 12)}. Ensure main regression has completed before tagging.`
    );
  }
  throw new Error(`Timed out waiting for Windows regression on ${sha.slice(0, 12)}.`);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  printUsage();
  process.exit(0);
}

const branch = git(["branch", "--show-current"]).trim();
if (branch !== "main") {
  throw new Error(`Must run on branch "main" (currently on "${branch || "DETACHED"}").`);
}

const dirty = git(["status", "--porcelain"]).trim();
if (dirty) {
  throw new Error("Working tree is not clean. Commit or stash changes before tagging a release.");
}

git(["fetch", "origin", "main", "--tags"], { inherit: true });

const headSha = git(["rev-parse", "HEAD"]).trim();
const originMainSha = git(["rev-parse", "origin/main"]).trim();
if (headSha !== originMainSha) {
  throw new Error(
    `Local main (${headSha.slice(0, 12)}) does not match origin/main (${originMainSha.slice(0, 12)}). Run "git pull --ff-only origin main" first.`
  );
}

const versionCheck = checkRepoVersions(root);
if (!versionCheck.ok) {
  throw new Error(`Version check failed:\n- ${versionCheck.errors.join("\n- ")}`);
}

const version = versionCheck.version;
const tag = `v${version}`;

const localTag = git(["tag", "-l", tag]).trim();
if (localTag === tag) {
  throw new Error(`Local tag "${tag}" already exists.`);
}
const remoteTag = git(["ls-remote", "--tags", "origin", `refs/tags/${tag}`]).trim();
if (remoteTag) {
  throw new Error(`Remote tag "${tag}" already exists on origin.`);
}

const repo = resolveRepoNameWithOwner();
await ensureRegressionPassed(repo, headSha, opts.wait);

const channel = isPrereleaseVersion(version) ? "pre-release (Draft + Pre-release)" : "stable (Draft)";
console.log(`[release-tag] Ready to tag ${tag} at ${headSha.slice(0, 12)} [${channel}]`);

if (opts.dryRun) {
  console.log(`[release-tag] Dry run — would execute:`);
  console.log(`  git tag -a ${tag} -m "Flow ${tag}"`);
  console.log(`  git push origin ${tag}`);
  process.exit(0);
}

git(["tag", "-a", tag, "-m", `Flow ${tag}`], { inherit: true });
git(["push", "origin", tag], { inherit: true });
console.log(
  `[release-tag] Pushed ${tag}. Release Desktop Build will verify the gate and publish a Draft Release for your review.`
);
