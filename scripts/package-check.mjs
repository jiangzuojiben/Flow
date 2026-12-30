import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { _electron as electron } from "playwright-core";
import { bindTestPort } from "./test-port.mjs";

const unpackedDir = resolve(process.env.FLOW_PACKAGE_DIR || "release/win-unpacked");
const flowExe = join(unpackedDir, "Flow.exe");
const bin = join(unpackedDir, "resources/bin");

async function freePort(except) {
  const srv = createServer();
  const port = await bindTestPort(srv, except);
  await new Promise(resolveClose => srv.close(resolveClose));
  return String(port);
}

async function cleanupTempDir(dir) {
  await pause(250);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  } catch {
    // Windows helper processes may briefly hold temp profile handles.
  }
}

function assertPackagedLayout() {
  const required = [
    flowExe,
    join(bin, "flow.exe"),
    join(bin, "flow.mjs"),
    join(bin, "flow.cmd"),
    join(unpackedDir, "resources/app.asar"),
    join(unpackedDir, "resources/app-update.yml"),
    join(unpackedDir, "resources/server/dist/index.js"),
    join(unpackedDir, "resources/server/dist/plugins/stdio.js"),
    join(unpackedDir, "resources/server/dist/plugins/pluginService.js"),
    join(unpackedDir, "resources/server/node_modules/oauth4webapi/package.json"),
    join(unpackedDir, "resources/server/node_modules/@flow/shared/dist/plugin-node.js"),
    join(unpackedDir, "resources/server/node_modules/@flow/shared/dist/index.js"),
    join(unpackedDir, "resources/server/node_modules/node-pty/prebuilds/win32-x64/conpty.node"),
    join(unpackedDir, "resources/server/node_modules/koffi/index.cjs"),
    join(unpackedDir, "resources/server/node_modules/koffi/src/koffi/index.cjs"),
    join(unpackedDir, "resources/server/node_modules/@koromix/koffi-win32-x64/package.json"),
  ];
  for (const file of required) {
    assert.ok(existsSync(file), `Missing packaged file: ${file}`);
  }
}

async function verifyPackagedCli() {
  const version = JSON.parse(readFileSync(join(unpackedDir, "resources/server/package.json"), "utf8")).version;
  const options = { windowsHide: true, encoding: "utf8", cwd: tmpdir(), timeout: 15000 };
  const cli = join(bin, "flow.exe");
  assert.equal(execFileSync(cli, ["--version"], options).trim(), version);
  const spec = JSON.parse(execFileSync(cli, ["schema", "session.send", "--json"], options));
  assert.ok(spec.ok && spec.result.required.includes("prompt"));
  const child = spawn(process.execPath, [resolve(import.meta.dirname, "flow-cli-runtime-check.mjs"), bin], {
    windowsHide: true, stdio: "inherit", cwd: tmpdir(),
  });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, "Packaged CLI was unable to serve a private workspace");
  console.log("[package-check] Standalone flow.exe, CLI schema and server lifecycle verified.");
}

async function verifyPackagedColdOpen() {
  const dir = mkdtempSync(join(tmpdir(), "flow-pkg-open-"));
  const data = join(dir, "新工作台");
  const hint = join(data, "cli-runtime.json");
  const port = await freePort();
  const env = {
    ...process.env, FLOW_SMOKE_TEST: "1", FLOW_ALLOW_MULTI_INSTANCE: "1", CODEX_HOME: join(dir, "codex"),
  };
  for (const key of ["ELECTRON_RUN_AS_NODE", "FLOW_SERVER_URL", "FLOW_RUNTIME_ID", "FLOW_RENDERER_URL",
    "FLOW_E2E", "FLOW_TEST_SPLASH", "FLOW_NODE_BINARY"]) delete env[key];
  try {
    // Synchronous readers must receive EOF while the detached app is still
    // running. Inheriting an extra stdout handle hangs them until app exit.
    const request = JSON.parse(execFileSync(join(bin, "flow.exe"),
      ["open", "--port", port, "--data-dir", data, "--no-wait", "--json"],
      { env, cwd: dir, windowsHide: true, encoding: "utf8", timeout: 15000 }));
    assert.ok(request.ok && request.result.requested);
    const until = Date.now() + 30000;
    while (!existsSync(hint) && Date.now() < until) await pause(20);
    assert.ok(existsSync(hint), "Cold open did not release the output pipe before desktop shutdown");
    assert.equal(JSON.parse(readFileSync(hint, "utf8")).port, Number(port));
    while (existsSync(hint) && Date.now() < until) await pause(100);
    assert.ok(!existsSync(hint), "Cold open did not shut down");
    assert.ok(existsSync(join(data, "desktop-profile")) && existsSync(join(data, "state.sqlite")));
    console.log("[package-check] Cold CLI open released stdout, started the isolated desktop and exited cleanly.");
  } finally {
    if (!existsSync(hint)) await cleanupTempDir(dir);
  }
}

async function verifyPackagedDesktopCli() {
  const dir = mkdtempSync(join(tmpdir(), "flow-pkg-cli-"));
  const project = join(dir, "离线工作区");
  mkdirSync(project);
  const port = await freePort();
  const env = {
    ...process.env, FLOW_SERVER_PORT: port, FLOW_DATA_DIR: join(dir, "data"),
    FLOW_ALLOW_MULTI_INSTANCE: "0", FLOW_E2E: "1", CODEX_HOME: join(dir, "codex"),
  };
  for (const key of ["ELECTRON_RUN_AS_NODE", "FLOW_SERVER_URL", "FLOW_RUNTIME_ID", "FLOW_RENDERER_URL",
    "FLOW_SMOKE_TEST", "FLOW_TEST_SPLASH", "FLOW_NODE_BINARY", "FLOW_WORKTREE_ID", "FLOW_SESSION_ID", "FLOW_TERMINAL_ID"])
    delete env[key];
  const cli = (...args) => {
    const data = execFileSync(join(bin, "flow.exe"), [...args, "--json"], {
      env, cwd: project, windowsHide: true, encoding: "utf8", timeout: 20000, maxBuffer: 4 * 1024 * 1024,
    });
    const response = JSON.parse(data);
    assert.ok(response.ok, data);
    return response.result;
  };
  let app;
  try {
    app = await electron.launch({
      executablePath: flowExe, args: ["--user-data-dir=" + join(env.FLOW_DATA_DIR, "desktop-profile")], env, timeout: 30000,
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    const until = Date.now() + 15000;
    while (!cli("status").app.running) {
      assert.ok(Date.now() < until, "Packaged desktop did not register with the CLI");
      await pause(250);
    }
    const opened = cli("open", ".", "--timeout", "15");
    const { worktree: mainWorktree } = cli("worktree", "current");
    assert.ok(opened.ready && opened.worktreeId === mainWorktree.id);
    assert.equal(opened.runtimeId, cli("status").runtime.runtimeId);
    const plugins = cli("plugin", "list");
    assert(plugins.plugins.some(p => p.id === "meshy" && !p.enabled && !p.credential));
    const sample = cli("plugin", "create", join(dir, "local-brief"));
    cli("plugin", "install", sample.path, "--approve", sample.fingerprint);
    const result = cli("plugin", "call", "local-brief", "brief", "--args", JSON.stringify({ style: "低多边形", subject: "木剑" }));
    assert.match(result.data.text, /低多边形.*木剑/);
    cli("plugin", "uninstall", "local-brief", "--yes");
    console.log("[package-check] Bundled Meshy and declarative plugin creation, install, invocation and removal passed.");
    const chat = cli("agent", "launch", "--agent", "mock", "--surface", "chat", "--focus", "--prompt", "离线验收", "--wait");
    assert.equal(chat.worktreeId, mainWorktree.id);
    assert.equal(chat.navigated, true);
    assert.equal(chat.outcome, "success");
    await page.locator(".from-agent .message-actions").filter({ hasText: "用时" }).waitFor();
    assert.equal(cli("agent", "read", chat.sessionId).messages.at(-1).content, chat.message.content);
    const { handle } = cli("terminal", "create", "--shell", "cmd");
    const input = cli("terminal", "send", handle, "--text", "flow --version", "--enter");
    const output = cli("terminal", "wait", handle, "--cursor", String(input.cursor), "--for", "output",
      "--text", cli("version"), "--timeout", "10");
    assert.ok(output.met, "A terminal in packaged Flow could not find its own Flow CLI");
    cli("terminal", "close", handle, "--yes");
    console.log("[package-check] Desktop, packaged CLI, offline reply and nested terminal invocation passed.");
  } finally {
    await app?.close().catch(() => {});
    await cleanupTempDir(dir);
  }
}

async function verifyPackagedWindowsShell() {
  const serverPkg = join(unpackedDir, "resources/server/package.json");
  const packagedRequire = createRequire(serverPkg);
  const koffi = packagedRequire("koffi");
  assert.equal(typeof koffi?.load, "function", "Packaged koffi module missing load()");
  koffi.load("kernel32.dll");

  const runCommandUrl = pathToFileURL(join(unpackedDir, "resources/server/dist/workflow/runCommand.js")).href;
  const { runCommand } = await import(runCommandUrl);
  const res = await runCommand(unpackedDir, "echo flow-koffi-ok", new AbortController().signal, 15_000);
  assert.equal(res.ok, true, `Packaged runCommand failed: ${res.stderr}`);
  assert.ok(res.stdout.includes("flow-koffi-ok"), `Unexpected packaged runCommand stdout: ${res.stdout}`);
  console.log("[package-check] Packaged koffi + windowsShell runCommand verified.");
}

async function verifyPackagedSmokeTest() {
  const dir = mkdtempSync(join(tmpdir(), "flow-pkg-smoke-"));
  const port = await freePort();
  const dataDir = join(dir, "runtime");
  const profileDir = join(dir, "profile");

  try {
    const env = {
      ...process.env,
      FLOW_SERVER_PORT: port,
      FLOW_DATA_DIR: dataDir,
    };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.FLOW_SERVER_URL;
    delete env.FLOW_RENDERER_URL;
    delete env.FLOW_NODE_BINARY;
    delete env.FLOW_E2E;
    delete env.FLOW_TEST_SPLASH;

    console.log(`[package-check] Launching packaged Flow.exe smoke test on port ${port}...`);
    const child = spawn(flowExe, ["--smoke-test", `--user-data-dir=${profileDir}`], {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "inherit"],
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", chunk => {
      output += chunk;
      process.stdout.write(chunk);
    });
    const [code] = await once(child, "close");
    assert.equal(code, 0, `Packaged Flow.exe smoke test exited with ${code}`);
    assert.ok(output.includes("SMOKE_TEST_OK"), "Missing SMOKE_TEST_OK in packaged output");
    assert.ok(output.includes(`127.0.0.1:${port}`), "Packaged smoke test did not connect to expected port");
    assert.ok(output.includes("SERVER_CLOSED code=0"), "Packaged backend did not exit cleanly");
    assert.ok(existsSync(join(dataDir, "state.sqlite")), "Packaged backend did not create state.sqlite");
    await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1200) }));
    console.log("[package-check] Packaged Flow.exe smoke test passed.");
  } finally {
    await cleanupTempDir(dir);
  }
}

async function verifyMissingNodeSplashInPackage() {
  const dir = mkdtempSync(join(tmpdir(), "flow-pkg-nonode-"));
  const port = await freePort();
  const dataDir = join(dir, "runtime");
  const profileDir = join(dir, "profile");
  let app;

  try {
    const env = {
      ...process.env,
      FLOW_SERVER_PORT: port,
      FLOW_DATA_DIR: dataDir,
      FLOW_NODE_BINARY: join(dir, "nonexistent-node.exe"),
      FLOW_E2E: "1",
      FLOW_TEST_SPLASH: "1",
    };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.FLOW_SERVER_URL;
    delete env.FLOW_RENDERER_URL;
    delete env.FLOW_SMOKE_TEST;

    console.log("[package-check] Verifying missing-Node Splash diagnostics in packaged Flow.exe...");
    app = await electron.launch({
      executablePath: flowExe,
      args: [`--user-data-dir=${profileDir}`],
      env,
      timeout: 20000,
    });
    const splash = await app.firstWindow();
    splash.setDefaultTimeout(10000);
    await splash.getByRole("heading", { name: "未检测到 Node.js 24+ 运行环境" }).waitFor();
    await splash.getByRole("button", { name: "下载 Node.js 24" }).waitFor();
    await splash.getByRole("button", { name: "重试启动" }).waitFor();
    console.log("[package-check] Missing-Node Splash diagnostics verified in packaged Flow.exe.");
  } finally {
    await app?.close().catch(() => {});
    await cleanupTempDir(dir);
  }
}

assertPackagedLayout();
await verifyPackagedCli();
await verifyPackagedWindowsShell();
await verifyPackagedSmokeTest();
await verifyPackagedColdOpen();
await verifyPackagedDesktopCli();
await verifyMissingNodeSplashInPackage();
console.log("All packaged Flow.exe verification checks passed!");
