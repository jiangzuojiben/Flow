import { spawn } from "node:child_process";
import { resolve } from "node:path";
import electron from "electron";

const env = { ...process.env, FLOW_NODE_BINARY: process.execPath };
delete env.ELECTRON_RUN_AS_NODE;
delete env.FLOW_RENDERER_URL;
const child = spawn(electron, [resolve("apps/desktop/dist-electron/main.cjs"), ...process.argv.slice(2)], {
  env, stdio: "inherit", windowsHide: true,
});
child.once("error", error => {
  console.error("[flow] Failed to launch Electron", error);
  process.exitCode = 1;
});
child.once("exit", code => { process.exitCode = code ?? 1; });
