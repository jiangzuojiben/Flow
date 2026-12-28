import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { _electron as electron } from "playwright-core";
import { bindTestPort } from "./test-port.mjs";

const unpackedDir = resolve("release/win-unpacked");
const flowExe = join(unpackedDir, "Flow.exe");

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
    join(unpackedDir, "resources/app.asar"),
    join(unpackedDir, "resources/app-update.yml"),
    join(unpackedDir, "resources/server/dist/index.js"),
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
await verifyPackagedWindowsShell();
await verifyPackagedSmokeTest();
await verifyMissingNodeSplashInPackage();
console.log("All packaged Flow.exe verification checks passed!");
