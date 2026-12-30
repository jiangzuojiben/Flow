import { Args } from "./args.js";
import { Runtime } from "./client.js";
import { isMethod, methods, schemas, version } from "./contract.js";
import { check, CliError } from "./errors.js";
import { completion, guide } from "./guide.js";
import { discovery, help, output } from "./output.js";
import { invoke } from "./rpc.js";
import { agents } from "./agent.js";
import { workspaces } from "./workspaces.js";
import { terminals } from "./terminals.js";
import { browser, records } from "./team.js";
import { events, open, serve, status } from "./system.js";
import { installation } from "./installation.js";
import { manageSkill } from "./skills.js";
import { localPlugin, updatePlugin } from "./plugins.js";
import { stripVTControlCharacters } from "node:util";

async function run(args: Args): Promise<unknown> {
  if (args.bool("help")) return help(args);
  if (args.path === "version" || args.bool("version")) return version;
  if (args.path.startsWith("cli ")) return installation(args);
  switch (args.path) {
    case "plugin create": case "plugin validate": return localPlugin(args);
    case "agent-context": return discovery();
    case "completion": return completion(args.require("shell"));
    case "skills list": return { skills: ["flow-cli"] };
    case "skills install": case "skills update": case "skills uninstall": return manageSkill(args, guide, version);
    case "skills get":
      check(!(args.has("name") || args.has("skill")) || args.require("name", "skill") === "flow-cli", "内置指南为 flow-cli。");
      return guide;
    case "schema": {
      if (!args.has("method")) return { methods };
      const method = args.require("method");
      check(isMethod(method), "未知的 Flow 方法 " + method);
      return schemas[method];
    }
  }
  const runtime = new Runtime(args);
  if (args.path === "plugin update") return updatePlugin(runtime);
  if (args.spec?.method) return invoke(runtime, args.spec.method);
  switch (args.path) {
    case "status": return status(runtime);
    case "doctor": return runtime.command({ type: "system.preflight" });
    case "open": return open(runtime);
    case "serve": return serve(runtime);
    case "events": return events(runtime);
    case "state": return runtime.state();
  }
  switch (args.path.split(" ")[0]) {
    case "project": case "worktree": case "file": case "ports": case "review": return workspaces(runtime);
    case "agent": case "approval": case "skills": return agents(runtime);
    case "terminal": return terminals(runtime);
    case "browser": return browser(runtime);
    default: return records(runtime);
  }
}

const argv = process.argv.slice(2);
let args: Args | undefined;
process.stdout.on("error", error => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});
try {
  args = new Args(argv);
  const result = await run(args);
  output(args, result);
} catch (error) {
  const code = error instanceof CliError ? error.code : "command_failed";
  const message = error instanceof Error ? error.message : String(error);
  const details = error instanceof CliError ? error.details : undefined;
  const json = args?.bool("json") ?? argv.some(token => ["--json", "-j", "--json=true"].includes(token));
  if (json) process.stdout.write(JSON.stringify({ ok: false, error: { code, message, details } }) + "\n");
  else process.stderr.write(stripVTControlCharacters("flow · " + code + " · " + message) + "\n");
  process.exitCode = ["invalid_argument", "unknown_command", "unknown_method"].includes(code) ? 2 : 1;
}
