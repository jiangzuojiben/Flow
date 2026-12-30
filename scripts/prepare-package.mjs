import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const targetPlatform = process.env.FLOW_TARGET_PLATFORM || process.platform;
const targetArch = process.env.FLOW_TARGET_ARCH || process.arch;
const platformArch = `${targetPlatform}-${targetArch}`;

const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const serverPkg = JSON.parse(readFileSync(join(root, "apps/server/package.json"), "utf8"));
const desktopPkg = JSON.parse(readFileSync(join(root, "apps/desktop/package.json"), "utf8"));
const sharedPkg = JSON.parse(readFileSync(join(root, "packages/shared/package.json"), "utf8"));

const buildRoot = join(root, "apps/desktop/build");
const appStage = join(buildRoot, "app");
const serverStage = join(buildRoot, "server");

function ensureBuilt() {
  const required = [
    join(root, "packages/shared/dist/index.js"),
    join(root, "apps/server/dist/index.js"),
    join(root, "apps/desktop/dist/index.html"),
    join(root, "apps/desktop/dist-electron/main.cjs"),
    join(root, "apps/desktop/dist-electron/preload.cjs"),
    join(root, "apps/desktop/dist-electron/splash-preload.cjs"),
    join(root, "apps/desktop/dist-electron/splash.html"),
  ];
  for (const file of required) {
    if (!existsSync(file)) {
      throw new Error(`Missing build output: ${relative(root, file)}. Run "npm run build" first.`);
    }
  }
}

// Generate a valid Vista+ PNG-in-ICO icon container from the 256x256 flow.png without native deps.
function writePngIco(pngPath, icoPath) {
  const png = readFileSync(pngPath);
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) {
    throw new Error(`Invalid PNG icon at ${pngPath}`);
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const header = Buffer.alloc(6 + 16);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = ICO
  header.writeUInt16LE(1, 4); // count = 1 image
  header.writeUInt8(width >= 256 ? 0 : width, 6);
  header.writeUInt8(height >= 256 ? 0 : height, 7);
  header.writeUInt8(0, 8); // color palette
  header.writeUInt8(0, 9); // reserved
  header.writeUInt16LE(1, 10); // color planes
  header.writeUInt16LE(32, 12); // bits per pixel
  header.writeUInt32LE(png.length, 14); // bytes in resource
  header.writeUInt32LE(22, 18); // offset to PNG payload
  writeFileSync(icoPath, Buffer.concat([header, png]));
}

function resolvePackageDir(pkgName, searchRoots) {
  for (const base of searchRoots) {
    const candidate = join(base, "node_modules", ...pkgName.split("/"));
    if (existsSync(join(candidate, "package.json"))) {
      return candidate;
    }
  }
  return null;
}

function collectRuntimeDeps(entryDeps, searchRoots, skipNames = new Set()) {
  const resolved = new Map();
  const queue = [];

  for (const name of entryDeps) {
    if (!skipNames.has(name)) queue.push({ name, from: searchRoots });
  }

  while (queue.length) {
    const { name, from } = queue.shift();
    if (resolved.has(name) || skipNames.has(name)) continue;
    const pkgDir = resolvePackageDir(name, from);
    if (!pkgDir) continue;
    resolved.set(name, pkgDir);

    const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    const nextRoots = [pkgDir, ...searchRoots];
    const nextDeps = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
    ];
    for (const dep of nextDeps) {
      if (!resolved.has(dep) && !skipNames.has(dep)) {
        queue.push({ name: dep, from: nextRoots });
      }
    }
  }
  return resolved;
}

function copyFilteredDir(srcDir, dstDir, filterFn) {
  cpSync(srcDir, dstDir, {
    recursive: true,
    dereference: true,
    filter: (src) => {
      if (src === srcDir) return true;
      const rel = relative(srcDir, src).replaceAll("\\", "/");
      return filterFn(rel, src);
    },
  });
}

function prunePackageFilter(pkgName) {
  return (rel) => {
    const lower = rel.toLowerCase();
    if (lower.endsWith(".pdb") || lower.endsWith(".map") || lower.endsWith(".d.ts")) return false;
    if (lower.includes(".test.")) return false;

    if (pkgName === "node-pty") {
      if (
        lower === "deps" || lower.startsWith("deps/") ||
        lower === "src" || lower.startsWith("src/") ||
        lower === "scripts" || lower.startsWith("scripts/") ||
        lower === "typings" || lower.startsWith("typings/") ||
        lower === "third_party" || lower.startsWith("third_party/") ||
        lower === "binding.gyp"
      ) {
        return false;
      }
      if (lower.startsWith("prebuilds/")) {
        const sub = lower.slice("prebuilds/".length);
        return sub === platformArch || sub.startsWith(`${platformArch}/`);
      }
    }

    if (pkgName === "koffi") {
      // koffi/index.cjs requires ./src/koffi/index.cjs at runtime; keep JS/CJS entry
      // files under src/koffi and prune only docs, native C/C++ sources, and build headers.
      if (
        lower === "doc" || lower.startsWith("doc/") ||
        lower === "lib" || lower.startsWith("lib/") ||
        lower === "vendor" || lower.startsWith("vendor/") ||
        lower === "src/koffi/src/abi" || lower.startsWith("src/koffi/src/abi/") ||
        lower.endsWith("cmakelists.txt") ||
        /\.(?:c|cc|cpp|h|hh|inc|def|asm|s)$/.test(lower)
      ) {
        return false;
      }
    }

    return true;
  };
}

function stageDependencies(depMap, targetNodeModules) {
  mkdirSync(targetNodeModules, { recursive: true });
  for (const [name, srcDir] of depMap.entries()) {
    const dstDir = join(targetNodeModules, ...name.split("/"));
    mkdirSync(dirname(dstDir), { recursive: true });
    copyFilteredDir(srcDir, dstDir, prunePackageFilter(name));
  }
}

function dirSizeBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(full);
    else total += statSync(full).size;
  }
  return total;
}

ensureBuilt();

rmSync(buildRoot, { recursive: true, force: true });
mkdirSync(appStage, { recursive: true });
mkdirSync(serverStage, { recursive: true });

// 1. Icons
const sourcePng = join(root, "apps/desktop/public/flow.png");
writePngIco(sourcePng, join(buildRoot, "icon.ico"));
cpSync(sourcePng, join(buildRoot, "icon.png"));

// Keep the CLI outside app.asar so a regular shell can start it without Electron.
const cliStage = join(buildRoot, "bin");
mkdirSync(cliStage, { recursive: true });
cpSync(join(root, "apps/cli/dist/flow.mjs"), join(cliStage, "flow.mjs"));
if (targetPlatform === "win32") cpSync(join(root, "apps/cli/dist/flow.exe"), join(cliStage, "flow.exe"));
for (const name of ["flow", "flow.cmd"]) cpSync(join(root, "bin", name), join(cliStage, name));

// 2. Stage backend server (unpacked extraResources/server)
writeFileSync(
  join(serverStage, "package.json"),
  JSON.stringify(
    {
      name: "@flow/server",
      version: rootPkg.version,
      private: true,
      type: "module",
      main: "./dist/index.js",
    },
    null,
    2
  ) + "\n"
);

copyFilteredDir(join(root, "apps/server/dist"), join(serverStage, "dist"), (rel) => {
  const lower = rel.toLowerCase();
  return !lower.endsWith(".map") && !lower.endsWith(".d.ts") && !lower.includes(".test.");
});

if (existsSync(join(root, "apps/server/assets"))) {
  cpSync(join(root, "apps/server/assets"), join(serverStage, "assets"), { recursive: true });
}

// Stage compiled @flow/shared inside server's node_modules
const sharedStage = join(serverStage, "node_modules/@flow/shared");
mkdirSync(sharedStage, { recursive: true });
writeFileSync(
  join(sharedStage, "package.json"),
  JSON.stringify(
    {
      name: "@flow/shared",
      version: sharedPkg.version || rootPkg.version,
      private: true,
      type: "module",
      main: "./dist/index.js",
      exports: { ".": "./dist/index.js", "./plugin-node": "./dist/plugin-node.js" },
    },
    null,
    2
  ) + "\n"
);
copyFilteredDir(join(root, "packages/shared/dist"), join(sharedStage, "dist"), (rel) => {
  const lower = rel.toLowerCase();
  return !lower.endsWith(".map") && !lower.endsWith(".d.ts") && !lower.includes(".test.");
});

const serverDeps = collectRuntimeDeps(
  Object.keys(serverPkg.dependencies ?? {}),
  [join(root, "apps/server"), root],
  new Set(["@flow/shared"])
);
stageDependencies(serverDeps, join(serverStage, "node_modules"));

// Verify critical runtime binaries for Windows x64
if (platformArch === "win32-x64") {
  const mustExist = [
    join(serverStage, "dist/index.js"),
    join(serverStage, "node_modules/@flow/shared/dist/index.js"),
    join(serverStage, "node_modules/node-pty/prebuilds/win32-x64/conpty.node"),
    join(serverStage, "node_modules/koffi/index.cjs"),
    join(serverStage, "node_modules/koffi/src/koffi/index.cjs"),
    join(serverStage, "node_modules/@koromix/koffi-win32-x64/package.json"),
  ];
  for (const file of mustExist) {
    if (!existsSync(file)) {
      throw new Error(`Staged server missing required file: ${relative(root, file)}`);
    }
  }
  if (process.platform === "win32" && process.arch === "x64") {
    const stagedRequire = createRequire(join(serverStage, "package.json"));
    const koffi = stagedRequire("koffi");
    if (!koffi || typeof koffi.load !== "function") {
      throw new Error("Staged koffi module failed to export load()");
    }
    koffi.load("kernel32.dll");
  }
}

// 3. Stage minimal Electron app directory (goes into app.asar)
const updaterVersion = desktopPkg.dependencies?.["electron-updater"] ?? "*";
writeFileSync(
  join(appStage, "package.json"),
  JSON.stringify(
    {
      name: "flow-ade",
      productName: "Flow",
      version: rootPkg.version,
      description: rootPkg.description,
      author: "Flow Contributors",
      private: true,
      main: "dist-electron/main.cjs",
      dependencies: {
        "electron-updater": updaterVersion,
      },
    },
    null,
    2
  ) + "\n"
);

copyFilteredDir(join(root, "apps/desktop/dist"), join(appStage, "dist"), (rel) => !rel.endsWith(".map"));
copyFilteredDir(join(root, "apps/desktop/dist-electron"), join(appStage, "dist-electron"), (rel) => !rel.endsWith(".map"));

const appDeps = collectRuntimeDeps(
  ["electron-updater"],
  [join(root, "apps/desktop"), root]
);
stageDependencies(appDeps, join(appStage, "node_modules"));

const serverMb = (dirSizeBytes(serverStage) / (1024 * 1024)).toFixed(2);
const appMb = (dirSizeBytes(appStage) / (1024 * 1024)).toFixed(2);
console.log(
  `[flow-package] Staged for ${platformArch}: app=${appMb} MB (${appDeps.size} deps), server=${serverMb} MB (${serverDeps.size} deps)`
);
