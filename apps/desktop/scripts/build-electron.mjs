import { build } from "esbuild";
import { copyFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const shared = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  external: ["electron", "electron-updater"],
  sourcemap: true,
};

await Promise.all([
  build({
    ...shared,
    entryPoints: [resolve(root, "electron/main.ts")],
    outfile: resolve(root, "dist-electron/main.cjs"),
  }),
  build({
    ...shared,
    entryPoints: [resolve(root, "electron/preload.ts")],
    outfile: resolve(root, "dist-electron/preload.cjs"),
  }),
  build({
    ...shared,
    entryPoints: [resolve(root, "electron/splashPreload.ts")],
    outfile: resolve(root, "dist-electron/splash-preload.cjs"),
  }),
]);
copyFileSync(resolve(root, "electron/splash.html"), resolve(root, "dist-electron/splash.html"));

console.log("[flow-desktop] built dist-electron/{main,preload,splash-preload}.cjs + splash.html");
