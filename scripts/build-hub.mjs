import { build } from "esbuild";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

function parseBuildArgs(argv) {
  let outfile = resolve(root, "release/flow-hub-standalone.mjs");
  let versionOverride = "";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --out");
      outfile = resolve(process.cwd(), next);
    } else if (arg.startsWith("--out=")) {
      const val = arg.slice("--out=".length);
      if (!val) throw new Error("Missing value for --out");
      outfile = resolve(process.cwd(), val);
    } else if (arg === "--version") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --version");
      versionOverride = next.trim();
    } else if (arg.startsWith("--version=")) {
      const val = arg.slice("--version=".length).trim();
      if (!val) throw new Error("Missing value for --version");
      versionOverride = val;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { outfile, versionOverride };
}

function readPackageVersion() {
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  if (typeof pkg.version !== "string" || !pkg.version.trim()) {
    throw new Error("package.json is missing a valid version field.");
  }
  return pkg.version.trim();
}

function readHubSchemaVersion() {
  const src = readFileSync(resolve(root, "apps/server/src/hub/hubServer.ts"), "utf8");
  const match = /export\s+const\s+HUB_SCHEMA_VERSION\s*=\s*(\d+)\s*;/.exec(src);
  if (!match) {
    throw new Error("Unable to locate HUB_SCHEMA_VERSION in apps/server/src/hub/hubServer.ts.");
  }
  const value = Number(match[1]);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid HUB_SCHEMA_VERSION: ${match[1]}`);
  }
  return value;
}

const optionalNativeStubPlugin = {
  name: "stub-optional-ws-native-addons",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^(bufferutil|utf-8-validate)$/ }, args => ({
      path: args.path,
      namespace: "optional-native-stub",
    }));
    pluginBuild.onLoad({ filter: /.*/, namespace: "optional-native-stub" }, args => ({
      contents: `throw new Error("Optional native addon ${args.path} is not bundled in flow-hub-standalone");`,
      loader: "js",
    }));
  },
};

const { outfile, versionOverride } = parseBuildArgs(process.argv.slice(2));
const version = versionOverride || readPackageVersion();
const schemaVersion = readHubSchemaVersion();

mkdirSync(dirname(outfile), { recursive: true });

await build({
  stdin: {
    contents: [
      `import { runFlowHubCli } from "./apps/server/src/hub/hubServer.ts";`,
      `try {`,
      `  await runFlowHubCli();`,
      `} catch (err) {`,
      `  console.error("[flow-hub]", err instanceof Error ? err.message : String(err));`,
      `  process.exit(1);`,
      `}`,
      ``,
    ].join("\n"),
    resolveDir: root,
    loader: "ts",
  },
  outfile,
  platform: "node",
  target: "node24",
  format: "esm",
  bundle: true,
  banner: {
    js: [
      "#!/usr/bin/env node",
      'import { createRequire as __flowHubCreateRequire } from "node:module";',
      "const require = __flowHubCreateRequire(import.meta.url);",
    ].join("\n"),
  },
  define: {
    __FLOW_HUB_VERSION__: JSON.stringify(version),
    __FLOW_HUB_SCHEMA_VERSION__: String(schemaVersion),
  },
  plugins: [optionalNativeStubPlugin],
});

if (process.platform !== "win32") {
  chmodSync(outfile, 0o755);
}

const sizeKb = (statSync(outfile).size / 1024).toFixed(1);
const sha256 = createHash("sha256").update(readFileSync(outfile)).digest("hex");
const displayPath = relative(root, outfile) || outfile;
console.log(
  `[build:hub] Built ${displayPath} (${sizeKb} KB) · version=${version} · schemaVersion=${schemaVersion} · sha256=${sha256}`,
);
