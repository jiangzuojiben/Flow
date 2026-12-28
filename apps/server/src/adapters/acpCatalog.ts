import { setTimeout as pause } from "node:timers/promises";
import { AGENT_CATALOG, ANTIGRAVITY_EFFORTS as levels, splitAgentArgs, type AgentModel, type AgentProviderId, type ComposerEntry } from "@flow/shared";
import { record, records, startAgentRpc, stringValue, type ObjectValue } from "./agentRpc.js";
import { geminiAcpFlag, type ProgramProbe } from "./cliProbe.js";
import { reportedCatalog } from "./composerCatalog.js";

export function valuesOf(option?: ObjectValue) {
  return records(option?.options).flatMap(o => Array.isArray(o.options) ? records(o.options) : [o]);
}

export function effortOption(options: ObjectValue[]) {
  return options.find(o => o.category === "thought_level" ||
    ["thought_level", "thinking_level", "reasoning_effort", "effort"].includes(stringValue(o.id)));
}

const validId = (id: string) => id.length <= 256 && !!id && !/^-|[\x00-\x1f\x7f\p{Cf}]/u.test(id);
const labelOf = (entry: ObjectValue) => stringValue(entry.name).replace(/[\x00-\x1f\x7f\p{Cf}]/gu, "").trim().slice(0, 120);

// agy exposes base IDs in configOptions but expanded IDs in availableModels
// and "agy models". Do not split independent models such as Orchestrator (Neon).
export function agyVariant(id: string) {
  const index = id.lastIndexOf("-");
  const effort = id.slice(index + 1).toLowerCase();
  if (index > 0 && levels.includes(effort)) return { id: id.slice(0, index), effort };
}

export function readCatalog(opened: ObjectValue, provider: AgentProviderId, previous?: AgentModel[]) {
  const options = records(opened.configOptions);
  const model = options.find(o => o.category === "model" || o.id === "model");
  const legacy = record(opened.models);
  const effort = effortOption(options);
  const efforts = [...new Set(valuesOf(effort).map(o => stringValue(o.value)).filter(e => /^[\w-]{1,48}$/.test(e)))].slice(0, 20);
  const seen = new Map<string, AgentModel>();
  const add = (id: string, label: string) => {
    if (!validId(id)) return;
    if (!seen.has(id) && seen.size < 256) seen.set(id, { id, label: label || id, efforts: [] });
    return seen.get(id);
  };
  for (const entry of valuesOf(model)) add(stringValue(entry.value), labelOf(entry));
  const expanded = new Map<string, { id: string; effort: string }>();
  const standalone = new Set<string>();
  for (const entry of records(legacy.availableModels)) {
    const raw = stringValue(entry.modelId);
    if (!validId(raw)) continue;
    const label = labelOf(entry);
    const variant = provider === "antigravity" && !seen.has(raw) && agyVariant(raw);
    if (!variant) {
      add(raw, label);
      standalone.add(raw);
      continue;
    }
    const item = add(variant.id, label.replace(/\s*\((?:none|low|medium|high|xhigh|max)\)$/i, ""));
    if (!item) continue;
    expanded.set(raw, variant);
    if (!item.efforts.includes(variant.effort)) item.efforts.push(variant.effort);
  }
  const current = stringValue(model?.currentValue ?? legacy.currentModelId);
  const active = expanded.get(current)?.id ?? current;
  const level = stringValue(effort?.currentValue) || expanded.get(current)?.effort;
  for (const item of seen.values()) {
    if (item.id === active && efforts.length) item.efforts = efforts;
    else if (item.efforts.length) item.efforts.sort((a, b) => levels.indexOf(a) - levels.indexOf(b));
    else if (!expanded.size || !standalone.has(item.id)) {
      const known = previous?.find(m => m.id === item.id);
      item.efforts = known?.efforts.length ? known.efforts : efforts;
    }
    if (item.id === active && level && item.efforts.includes(level)) item.defaultEffort = level;
  }
  return {
    models: [...seen.values()], defaultModel: seen.has(active) ? active : undefined,
    defaultEffort: seen.get(active)?.defaultEffort,
  };
}

export const acpInitialize = {
  protocolVersion: 1, clientInfo: { name: "flow", title: "Flow", version: "0.1.0" },
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
};

// Only request metadata. No user prompt, authentication, MCP servers, tool
// approvals, profile flags or project hooks should be needed for discovery.
export async function probeAcpCatalog(provider: AgentProviderId, program: ProgramProbe, signal: AbortSignal) {
  const args = provider === "gemini" ? [await geminiAcpFlag(program, signal)]
    : splitAgentArgs(AGENT_CATALOG[provider].acp!);
  let sessionId = "";
  const commands = new Map<string, ComposerEntry[]>();
  const rpc = startAgentRpc({ ...program, args }, {
    notify(method, params) {
      const update = record(params.update);
      const id = stringValue(params.sessionId);
      if (method !== "session/update" || !id || (sessionId && sessionId !== id) ||
          update.sessionUpdate !== "available_commands_update" || !Array.isArray(update.availableCommands)) return;
      if (commands.size < 4 || commands.has(id) || id === sessionId)
        commands.set(id, reportedCatalog(provider, update.availableCommands));
    },
    async request(method) {
      if (method === "session/request_permission") return { outcome: { outcome: "cancelled" } };
      throw new Error("Unsupported ACP method");
    },
  }, signal);
  try {
    await rpc.call("initialize", acpInitialize);
    const opened = await rpc.call("session/new", { cwd: program.cwd, mcpServers: [] });
    sessionId = stringValue(opened.sessionId);
    if (!sessionId) throw new Error("智能体未返回会话 ID");
    if (!commands.has(sessionId)) await pause(350, undefined, { signal });
    return { ...readCatalog(opened, provider), commands: commands.get(sessionId) };
  } finally {
    await rpc.close();
  }
}
