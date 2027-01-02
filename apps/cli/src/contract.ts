import { Ajv } from "ajv";
import type { FlowCommand } from "@flow/shared";
import { CliError } from "./errors.js";

export type Method = FlowCommand["type"];
export interface Schema {
  type?: string;
  const?: unknown;
  enum?: string[];
  anyOf?: Schema[];
  required?: string[];
  properties?: Record<string, Schema>;
}

declare const __FLOW_SCHEMAS__: Record<Method, Schema>;
declare const __FLOW_VERSION__: string;
export const version = __FLOW_VERSION__;
export const schemas = __FLOW_SCHEMAS__;
export const methods = Object.keys(schemas) as Method[];
export const kebab = (key: string) => key.replace(/[A-Z]/g, c => "-" + c.toLowerCase());

export function isMethod(value: string): value is Method {
  return Object.hasOwn(schemas, value);
}

export function validateCommand(command: unknown, method: Method): asserts command is FlowCommand {
  const validate = new Ajv({ strict: false, ownProperties: true }).compile(schemas[method]);
  if (validate(command)) return;
  const issues = validate.errors?.slice(0, 4).map(issue =>
    (issue.instancePath || method) + " " + issue.message);
  throw new CliError("invalid_argument", "参数与 " + method + " 不匹配 · " + issues?.join("，") +
    "。可用 flow schema " + method + " 查看格式。", issues);
}

// A destructive path has the same guard whether invoked by alias, direct verb or RPC.
const confirmed = new Set<Method>([
  "plugin.uninstall", "plugin.disconnect", "plugin.catalog.remove",
  "project.composition.remove", "project.remove", "project.flow.apply", "worktree.remove", "session.delete", "session.rewind", "terminal.close",
  "plan.delete", "workflow.delete", "bot.delete", "team.room.delete", "team.hub.disconnect",
  "workflow.graph.decide", "workflow.graph.assist", "workflow.graph.access",
  "ticket.split.publish", "ticket.create",
  "ticket.temp.delete", "ticket.temp.pushBranch", "ticket.temp.cleanup",
  "ticket.attachment.delete", "ticket.delete", "ticket.git.push",
  "ticket.epic.land", "ticket.epic.cleanup", "ticket.epic.git.push",
  "uiReview.delete", "uiReview.seedDemo", "delivery.publish", "worktree.integrate",
]);
export function needsConfirmation(method: Method, command?: FlowCommand) {
  if (confirmed.has(method)) return true;
  if (!command) return method === "review.notes" || method === "team.tasks.control" || method === "session.queue" || method === "plugin.settings";
  switch (command.type) {
    case "plugin.settings": return command.region !== undefined;
    case "review.notes": return command.operation.action === "remove";
    case "team.tasks.control": return ["cancel", "stop"].includes(command.command.action);
    case "session.queue": {
      const operation = command.operation;
      return operation.action === "remove" || "sendNow" in operation && operation.sendNow?.kind === "interrupt";
    }
    default: return false;
  }
}
