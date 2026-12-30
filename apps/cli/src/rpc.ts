import { resolve } from "node:path";
import { readText } from "./args.js";
import { kebab, schemas, validateCommand, type Method } from "./contract.js";
import type { Runtime } from "./client.js";
import { check, jsonValue, objectValue } from "./errors.js";
import { optionalCurrent, project, session, terminal, worktree } from "./selectors.js";
import { selectors } from "./specs.js";

/** The explicit rpc form uses exact field names. Native verbs also resolve the caller's workspace. */
export async function invoke(runtime: Runtime, method: Method) {
  const args = runtime.args;
  const schema = schemas[method];
  const file = args.optional("input-file");
  check(file === undefined || !args.has("input-json"), "请选择一种 JSON 输入方式。");
  const input = file !== undefined ? jsonValue(readText(file), file) :
    args.has("input-json") ? args.flags.get("input-json") : {};
  check(objectValue(input), "输入必须是一个 JSON 对象。");
  check(!Object.hasOwn(input, "type") || input.type === method, "输入中的 type 与命令不一致。");
  const command: Record<string, unknown> = { ...input, type: method };
  for (const field of Object.keys(schema.properties ?? {})) {
    if (field === "type") continue;
    const key = kebab(field);
    const selector = Object.hasOwn(selectors, field) ? selectors[field] : undefined;
    const alias = selector && args.has(selector);
    check(!(alias && args.has(key)) && !((alias || args.has(key)) && Object.hasOwn(input, field)), "重复的字段 " + field);
    if (args.has(key)) command[field] = args.flags.get(key);
    const implicit = !args.path.startsWith("rpc ") && !Object.hasOwn(command, field) && schema.required?.includes(field);
    if (alias || implicit && (field === "worktreeId" || field === "projectId")) {
      const value = selector && args.optional(selector);
      switch (field) {
        case "projectId": command[field] = project(await runtime.state(), value).id; break;
        case "worktreeId": command[field] = worktree(await runtime.state(), value).id; break;
        case "sessionId": command[field] = session(await runtime.state(), value).id; break;
        case "terminalId": command[field] = terminal(await runtime.state(), value).id; break;
        case "providerId": command[field] = value; break;
      }
    }
  }
  if (method === "project.import" && typeof command.repoPath === "string") {
    check(command.repoPath.trim(), "项目路径不能为空。");
    command.repoPath = resolve(command.repoPath);
  }
  if ((method === "plugin.inspect" || method === "plugin.install") && typeof command.path === "string" &&
    command.path.trim() && !command.path.startsWith("catalog:"))
    command.path = resolve(command.path);
  if ((method === "plugin.catalog.inspect" || method === "plugin.catalog.add") && typeof command.source === "string" &&
    command.source.trim() && !/^https?:/i.test(command.source)) command.source = resolve(command.source);
  if (method === "plugin.call" && !Object.hasOwn(command, "worktreeId") && !args.path.startsWith("rpc ")) {
    const tree = optionalCurrent(await runtime.state());
    if (tree) command.worktreeId = tree.id;
  }
  validateCommand(command, method);
  return runtime.command(command);
}
