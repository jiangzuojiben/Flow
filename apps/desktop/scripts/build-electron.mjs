import { build } from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const shared = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  external: ["electron"],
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
]);

console.log("[flow-desktop] built dist-electron/{main,preload}.cjs");
