import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const entry = new URL("../apps/server/dist/hub/hubServer.js", import.meta.url);
if (!existsSync(entry) && process.env.npm_execpath) {
  for (const workspace of ["@flow/shared", "@flow/server"]) {
    execFileSync(process.execPath, [process.env.npm_execpath, "run", "build", "-w", workspace], { stdio: "inherit" });
  }
}
const { createFlowHubServer } = await import(entry.href);
const hub = await createFlowHubServer({
  host: process.env.FLOW_HUB_HOST || "0.0.0.0",
  port: Number(process.env.FLOW_HUB_PORT || 4318),
  dataDir: process.env.FLOW_HUB_DATA_DIR || join(homedir(), ".flow-hub"),
  hubName: process.env.FLOW_HUB_NAME,
  pairCode: process.argv.includes("--rotate-code") ? randomBytes(6).toString("hex").toUpperCase() : undefined,
});

console.log(`\n${hub.hubName} · ${hub.host}:${hub.port}\n请选择团队可访问的网卡，仅向团队成员分享配对链接：`);
const addresses = new Set(Object.values(networkInterfaces()).flat()
  .filter(n => n && n.family === "IPv4" && !n.internal).map(n => n.address));
if (!["0.0.0.0", "::"].includes(hub.host)) {
  addresses.clear();
  addresses.add(hub.host);
}
if (!addresses.size) addresses.add("localhost");
for (const address of addresses) {
  const host = address.includes(":") ? `[${address}]` : address;
  console.log(`flow://pair?server=http://${host}:${hub.port}&code=${encodeURIComponent(hub.pairCode)}`);
}
console.log("\n刷新配对码可运行 npm run hub -- --rotate-code");
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => void hub.close());
