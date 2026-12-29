import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { computeNextVersion, isPrereleaseVersion } from "./lib/release-utils.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

function printUsage() {
  console.log(`Usage:
  node scripts/release-ship.mjs <patch|minor|major|rc|stable|X.Y.Z[-rc.N]> [--publish] [--dry-run] [--no-wait]

One-command end-to-end release orchestrator (safe to run even with a dirty local workspace):
  1. Verifies origin/main HEAD has passed (or is running) Windows regression
  2. Creates chore(release): vX.Y.Z PR in an isolated temporary clone
  3. Waits for the ~20s pure-version fast CI + automatic Squash merge into main
  4. Tracks cloud release-auto-ship.yml (Release Desktop Build) until Draft Release is ready
  5. Prints generated Chinese Release Notes and assets
  6. If --publish is passed, publishes the Draft Release live immediately
`);
}

function parseArgs(argv) {
  const opts = {
    target: "",
    publish: false,
    dryRun: false,
    noWait: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--publish") opts.publish = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--no-wait") opts.noWait = true;
    else if (arg.startsWith("--")) {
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

function gh(args, options = {}) {
  return execFileSync("gh", args, {
    cwd: root,
    encoding: "utf8",
    stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
}

function ghJson(args) {
  return JSON.parse(gh(args));
}

function resolveRepo() {
  return gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]).trim();
}

function getOriginMainInfo(repo) {
  const branch = ghJson(["api", `repos/${repo}/branches/main`]);
  const sha = branch.commit.sha;
  const pkgContent = ghJson(["api", `repos/${repo}/contents/package.json?ref=${sha}`]);
  const pkg = JSON.parse(Buffer.from(pkgContent.content, "base64").toString("utf8"));
  return { sha, version: pkg.version };
}

function checkMainRegressionPreflight(repo, mainSha) {
  const data = ghJson([
    "api",
    `repos/${repo}/actions/workflows/regression.yml/runs?branch=main&head_sha=${mainSha}&per_page=20`,
  ]);
  const runs = (Array.isArray(data.workflow_runs) ? data.workflow_runs : []).filter(
    (r) => ["push", "workflow_dispatch"].includes(r.event) && r.head_branch === "main"
  );
  const passed = runs.find((r) => r.status === "completed" && r.conclusion === "success");
  if (passed) {
    console.log(`[release-ship] origin/main (${mainSha.slice(0, 12)}) Windows regression PASSED: ${passed.html_url}`);
    return "passed";
  }
  const active = runs.find((r) => ["queued", "in_progress", "waiting"].includes(r.status));
  if (active) {
    console.log(
      `[release-ship] origin/main (${mainSha.slice(0, 12)}) Windows regression is currently ${active.status} (${active.html_url}); release_gate will wait for it automatically.`
    );
    return "active";
  }
  const failed = runs.find((r) => r.status === "completed");
  if (failed) {
    throw new Error(
      `Aborting before creating Release PR: Windows regression on origin/main (${mainSha.slice(0, 12)}) ended with "${failed.conclusion}": ${failed.html_url}`
    );
  }
  throw new Error(
    `Aborting before creating Release PR: no Windows regression run found for origin/main (${mainSha.slice(0, 12)}).`
  );
}

async function waitForPrMerge(repo, prNumber) {
  console.log(`[release-ship] Waiting for Release PR #${prNumber} fast checks & auto-merge...`);
  for (let i = 1; i <= 60; i += 1) {
    const pr = ghJson([
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      "state,mergeCommit,mergeStateStatus,statusCheckRollup",
    ]);
    if (pr.state === "MERGED" && pr.mergeCommit?.oid) {
      console.log(`[release-ship] Release PR #${prNumber} merged into main at ${pr.mergeCommit.oid.slice(0, 12)}.`);
      return pr.mergeCommit.oid;
    }
    if (pr.state === "CLOSED") {
      throw new Error(`Release PR #${prNumber} was closed without merging.`);
    }
    const failed = (pr.statusCheckRollup || []).find(
      (c) => c.status === "COMPLETED" && c.conclusion && !["SUCCESS", "SKIPPED", "NEUTRAL"].includes(c.conclusion)
    );
    if (failed) {
      throw new Error(`Release PR #${prNumber} check "${failed.name}" failed (${failed.conclusion}): ${failed.detailsUrl}`);
    }
    await pause(10_000);
  }
  throw new Error(`Timed out waiting for Release PR #${prNumber} to merge.`);
}

async function findAutoShipRun(repo, mergeSha) {
  console.log(`[release-ship] Locating cloud release-auto-ship.yml run for ${mergeSha.slice(0, 12)}...`);
  for (let i = 1; i <= 24; i += 1) {
    const data = ghJson([
      "api",
      `repos/${repo}/actions/workflows/release-auto-ship.yml/runs?head_sha=${mergeSha}&event=push&per_page=5`,
    ]);
    const run = (data.workflow_runs || [])[0];
    if (run) {
      console.log(`[release-ship] Found cloud release run #${run.id}: ${run.html_url}`);
      return run.id;
    }
    await pause(5_000);
  }
  throw new Error(`Could not find release-auto-ship.yml workflow run for ${mergeSha.slice(0, 12)}.`);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help || !opts.target) {
  printUsage();
  process.exit(opts.help ? 0 : 1);
}

const repo = resolveRepo();
const mainInfo = getOriginMainInfo(repo);
const nextVersion = computeNextVersion(mainInfo.version, opts.target);
const tag = `v${nextVersion}`;
const isPre = isPrereleaseVersion(nextVersion);

console.log(`[release-ship] Repository:     ${repo}`);
console.log(`[release-ship] origin/main:    ${mainInfo.sha.slice(0, 12)} (v${mainInfo.version})`);
console.log(`[release-ship] Target release: ${tag} (${isPre ? "pre-release" : "stable"}, ${opts.publish ? "auto-publish" : "draft"})`);

checkMainRegressionPreflight(repo, mainInfo.sha);

if (opts.dryRun) {
  console.log("[release-ship] Dry run passed preflight checks:");
  console.log(`  1. Would create isolated Release PR "chore(release): ${tag}"`);
  console.log(`  2. Would wait for ~20s fast CI & automatic Squash merge`);
  console.log(`  3. Would watch cloud release-auto-ship.yml build & create Draft Release ${tag}`);
  if (opts.publish) {
    console.log(`  4. Would publish ${tag} live (--draft=false${isPre ? " --latest=false" : " --latest"})`);
  }
  process.exit(0);
}

const prepOutput = execFileSync(
  process.execPath,
  [resolve(root, "scripts/release-prepare.mjs"), nextVersion, "--pr", "--isolated"],
  { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }
);
process.stdout.write(prepOutput);

const prMatch = prepOutput.match(/https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/);
if (!prMatch) {
  throw new Error("Failed to parse created Release PR URL from release-prepare output.");
}
const prNumber = Number(prMatch[1]);

if (opts.noWait) {
  console.log(`[release-ship] --no-wait specified. PR #${prNumber} will auto-merge and trigger cloud release-auto-ship.yml.`);
  process.exit(0);
}

const mergeSha = await waitForPrMerge(repo, prNumber);
const runId = await findAutoShipRun(repo, mergeSha);

console.log(`[release-ship] Watching cloud release build (run ${runId})...`);
gh(["run", "watch", String(runId), "--repo", repo, "--interval", "15", "--exit-status"], { inherit: true });

const release = ghJson([
  "release",
  "view",
  tag,
  "--repo",
  repo,
  "--json",
  "name,tagName,isDraft,isPrerelease,url,assets,body",
]);

console.log(`\n[release-ship] Draft Release ready: ${release.name} (${release.assets.length} assets)`);
for (const asset of release.assets) {
  const mb = (asset.size / (1024 * 1024)).toFixed(2);
  console.log(`  - ${asset.name} (${mb} MB)`);
}
console.log("\n--- Release Notes ---");
console.log(release.body);
console.log("---------------------\n");

if (opts.publish) {
  const editArgs = ["release", "edit", tag, "--repo", repo, "--draft=false"];
  editArgs.push(isPre ? "--latest=false" : "--latest");
  const liveUrl = gh(editArgs).trim();
  console.log(`[release-ship] Published live: ${liveUrl}`);
} else {
  console.log(`[release-ship] Release ${tag} kept as Draft for your review: ${release.url}`);
  console.log(`[release-ship] To publish when ready: gh release edit ${tag} --draft=false${isPre ? " --latest=false" : " --latest"}`);
}
