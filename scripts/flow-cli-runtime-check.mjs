// Exercise the real foreground command and the bundled launcher in a private profile.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { bindTestPort } from "./test-port.mjs";

const bin = resolve(process.argv[2] ?? "apps/cli/dist");
const script = join(bin, "flow.mjs");
const windows = process.platform === "win32";
const executable = windows ? join(bin, "flow.exe") : process.execPath;
const root = mkdtempSync(join(tmpdir(), "flow-serve-"));
const data = join(root, "中文 data");
const repo = join(root, "一个文件夹");
const hint = join(data, "cli-runtime.json");
mkdirSync(repo);
const env = { ...process.env, FLOW_DATA_DIR: data, FLOW_NODE_BINARY: process.execPath };
for (const name of ["SERVER_URL", "SERVER_PORT", "RUNTIME_ID", "WORKTREE_ID", "SESSION_ID", "TERMINAL_ID"])
  delete env["FLOW_" + name];

function command(args, input = "", failure) {
  return new Promise((accept, reject) => {
    const child = execFile(executable, [...windows ? [] : [script], ...args, "--json"], {
      cwd: repo, env, windowsHide: true, timeout: 15000,
    }, (error, stdout, stderr) => {
      try {
        const response = JSON.parse(stdout);
        assert.equal(response.ok, !failure, stderr + stdout);
        if (failure) {
          assert.ok(error);
          assert.equal(response.error.code, failure, stdout);
        } else assert.ifError(error);
        accept(response.result);
      } catch (problem) { reject(problem); }
    });
    child.stdin.end(input);
  });
}

async function freePort(except) {
  const server = createServer();
  const port = await bindTestPort(server, except);
  await new Promise(done => server.close(done));
  return String(port);
}

const active = new Set();
async function verifySkills() {
  const action = (verb, ...args) => ["skills", verb, "--local", ...args];
  const guide = await command(["skills", "get", "flow-cli"]);
  assert.ok(guide.startsWith("---\nname: flow-cli\n"));
  const target = join(repo, ".agents/skills/flow-cli/SKILL.md");
  await command(action("install"), "", "confirmation_required");
  const planned = await command(action("install", "--agent", "codex,antigravity", "--dry-run"));
  assert.ok(planned.files.length === 2 && planned.files.every(file => file.action === "create"));
  assert.ok(!existsSync(join(repo, ".agents")) && !existsSync(join(repo, ".codex")));
  assert.equal((await command(action("install", "--skill", "flow-cli", "--yes"))).changed, 1);
  const copy = readFileSync(target, "utf8");
  assert.ok(copy.startsWith(guide));
  assert.equal((await command(action("install", "--all", "--yes"))).changed, 0);
  const old = "old guide\n";
  writeFileSync(target, old + "\n<!-- flow-cli 0.0.1 " + createHash("sha256").update(old).digest("hex") + " -->\n");
  assert.equal((await command(action("update", "--yes"))).changed, 1);
  assert.equal(readFileSync(target, "utf8"), copy);
  writeFileSync(target, "user changes\n" + copy);
  for (const verb of ["update", "uninstall"]) await command(action(verb, "--yes"), "", "skill_conflict");
  assert.equal(readFileSync(target, "utf8"), "user changes\n" + copy);
  writeFileSync(target, copy);
  assert.equal((await command(action("uninstall", "--yes"))).changed, 1);
  assert.ok(!existsSync(target));
  const outside = join(root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(repo, ".codex"), windows ? "junction" : "dir");
  await command(action("install", "--agent", "codex", "--yes"), "", "skill_conflict");
  assert.ok(!existsSync(join(outside, "skills")));
  console.log("Offline skill install, dry-run, revision upgrade, custom files and link protection passed");
}

async function verifyStartupProbe() {
  let checks = 0;
  let stall = false;
  const server = createHttpServer((req, res) => {
    assert.equal(req.url, "/api/health");
    if (stall) return;
    checks++;
    res.writeHead(checks === 1 ? 503 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(checks === 1 ? { ok: false, code: "runtime_starting" }
      : { ok: true, service: "flow-server", version: "0.1.0", dataDir: data }));
  });
  const port = String(await bindTestPort(server));
  try {
    // Wait for the in-progress start and refuse to open a second instance
    // against a legacy backend once it identifies itself.
    await command(["open", "--port", port, "--timeout", "3"], "", "runtime_outdated");
    assert.equal(checks, 2);
    stall = true;
    await command(["status", "--port", port, "--timeout-ms", "120"], "", "timeout");
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  console.log("Startup retry, legacy runtime detection and request timeout passed");
}

async function start(port) {
  const child = spawn(process.execPath, [script, "serve", "--port", port, "--json"], {
    cwd: repo, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  active.add(child);
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const finished = once(child, "exit");
  child.once("exit", () => active.delete(child));
  const lines = createInterface({ input: child.stdout });
  const deadline = AbortSignal.timeout(20000);
  const reply = await Promise.race([
    once(lines, "line", { signal: deadline }).then(([line]) => JSON.parse(line)),
    finished.then(() => { throw new Error("serve failed to start: " + stderr); }),
  ]);
  assert.ok(reply.ok && reply.result.running, JSON.stringify(reply));
  assert.equal(reply.result.pid, child.pid);
  return async (crash = false) => {
    if (crash) child.kill("SIGKILL");
    else child.send("flow:shutdown");
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    const [code] = await finished;
    clearTimeout(timer);
    if (!crash) assert.equal(code, 0, stderr);
  };
}

try {
  if (windows) {
    const ps = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
    execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command", [
      "$ErrorActionPreference = 'Stop'",
      "& $env:FLOW_TEST_CLI completion powershell | Out-String | Invoke-Expression",
      "foreach ($test in @(@('flow agent ','launch'),@('flow repo ','add'),@('flow.exe chat send --ret','--retry-request'),@('flow --port 5512 rpc session.send --pr','--prompt'))) {",
      "  $found = (TabExpansion2 -inputScript $test[0] -cursorColumn $test[0].Length).CompletionMatches",
      "  if ($found.CompletionText -notcontains $test[1]) { throw ('Missing completion ' + $test[1]) }",
      "}",
    ].join("\n")], { windowsHide: true, timeout: 15000, cwd: repo, env: { ...env, FLOW_TEST_CLI: executable } });
    console.log("PowerShell completion, aliases, RPC and global options passed");
  }
  await verifyStartupProbe();
  await verifySkills();
  const port = await freePort();
  const stop = await start(port);
  const first = await command(["status"]);
  assert.equal(first.runtime.url, "http://127.0.0.1:" + port);
  assert.equal(first.app.running, false);
  const other = await freePort(Number(port));
  await command(["serve", "--port", other], "", "runtime_running");
  await command(["serve", "--port", port, "--data-dir", join(root, "other")], "", "port_in_use");
  assert.equal(existsSync(join(root, "other/state.sqlite")), false);
  const name = '中文 "&|%TEMP%" project\\';
  const added = await command(["repo", "add", repo, "--name", name]);
  assert.equal(added.project.name, name);
  const target = { worktreeId: added.mainWorktree.id, path: "内容.txt" };
  const { file } = await command(["rpc", "files.create", "--input-json", JSON.stringify(target)]);
  const text = '引号 "ok"\n$PATH & <中文> | %TEMP%\n';
  await command(["file", "write", target.path, "--stdin", "--file-version", file.version], text);
  assert.equal((await command(["rpc", "files.read", "--input-file", "-"], JSON.stringify(target))).file.text, text);
  console.log("Launcher, quoting, pipes, discovery and runtime exclusivity passed");
  await stop();
  assert.equal(existsSync(hint), false);
  const crash = await start(port);
  const descriptor = JSON.parse(readFileSync(hint, "utf8"));
  assert.notEqual(first.runtime.runtimeId, descriptor.id);
  await crash(true);
  assert.ok(existsSync(hint));
  const restart = await start(other);
  const recovered = await command(["status"]);
  assert.notEqual(recovered.runtime.runtimeId, descriptor.id);
  assert.equal(recovered.projects, 1);
  assert.equal(recovered.runtime.url, "http://127.0.0.1:" + other);
  await restart();
  assert.equal(existsSync(hint), false);
  console.log("Graceful close, crash recovery and stale descriptor replacement passed");
} finally {
  for (const child of active) child.kill("SIGKILL");
  await pause(100);
  await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
}
