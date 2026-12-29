import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { commandSchemas } from "./cli-schema.mjs";

const root = resolve(import.meta.dirname, "..");
const { version } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const schemas = commandSchemas(root);
const guide = readFileSync(resolve(root, "apps/cli/skills/flow-cli/SKILL.md"), "utf8").replaceAll("\r\n", "\n").trimEnd();
const outfile = resolve(root, "apps/cli/dist/flow.mjs");
await build({
  entryPoints: [resolve(root, "apps/cli/src/index.ts")],
  outfile, platform: "node", target: "node24", format: "esm", bundle: true,
  banner: { js: "#!/usr/bin/env node" },
  define: { __FLOW_VERSION__: JSON.stringify(version), __FLOW_SCHEMAS__: JSON.stringify(schemas), __FLOW_SKILL__: JSON.stringify(guide) },
});
chmodSync(outfile, 0o755);

if (process.platform === "win32") {
  const compiler = ["Framework64", "Framework"].map(dir =>
    resolve(process.env.SystemRoot ?? "C:/Windows", "Microsoft.NET", dir, "v4.0.30319", "csc.exe")).find(existsSync);
  if (compiler) {
    const source = resolve(root, "apps/cli/launcher/FlowLauncher.cs");
    const exe = resolve(root, "apps/cli/dist/flow.exe");
    if (!existsSync(exe) || statSync(exe).mtimeMs < statSync(source).mtimeMs)
      execFileSync(compiler, ["/nologo", "/target:exe", "/optimize+", "/out:" + exe, source],
        { windowsHide: true, stdio: "inherit" });
  } else {
    console.warn("[flow-cli] .NET Framework compiler missing, using the development .cmd wrapper.");
  }
} else {
  chmodSync(resolve(root, "bin/flow"), 0o755);
  chmodSync(resolve(root, "bin/flow.mjs"), 0o755);
}
