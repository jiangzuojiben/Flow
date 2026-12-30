import { mkdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { inspectPlugin, parseManifest } from "@flow/shared/plugin-node";
import type { Args } from "./args.js";
import type { Runtime } from "./client.js";
import { check } from "./errors.js";

export async function localPlugin(args: Args) {
  const path = resolve(args.require("path"));
  if (args.path === "plugin create") {
    const id = args.optional("id") ?? basename(path);
    const manifest = parseManifest({
      manifestVersion: 1, execution: "declarative", id, name: args.optional("name") ?? id, version: "1.0.0",
      description: "根据主题和风格准备一份 3D 道具简报。",
      contributes: { prompts: [{
        name: "brief", description: "根据主题和风格生成简报",
        template: "设计一件{{style}}风格的{{subject}}。请说明轮廓、材质、配色和建模重点。",
      }] },
    });
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "flow-plugin.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
  }
  return inspectPlugin(path);
}

export async function updatePlugin(runtime: Runtime) {
  const id = runtime.args.require("id");
  const plugin = (await runtime.command({ type: "plugin.list" })).plugins.find(p => p.id === id);
  check(plugin?.path, "请选择已安装的非内置插件。");
  const next = await runtime.command({ type: "plugin.inspect", path: plugin.path });
  check(next.manifest.id === id, "插件标识已改变，请重新检查来源。");
  const approve = runtime.args.optional("approve");
  if (!approve) return { ...next, installedVersion: plugin.version, changed: next.fingerprint !== plugin.fingerprint };
  check(approve === next.fingerprint, "清单指纹已变化，请先预览更新。");
  return runtime.command({ type: "plugin.install", path: next.path, approve });
}
