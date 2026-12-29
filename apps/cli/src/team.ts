import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { dispatchActive, type TeamRoomMessageRecord, type AppStateSnapshot } from "@flow/shared";
import { readText } from "./args.js";
import type { Runtime } from "./client.js";
import { validateCommand } from "./contract.js";
import { check, CliError, jsonValue, objectValue, usage } from "./errors.js";
import { scopeFilter, selectedProject, selectedTree, worktree } from "./selectors.js";
import { lists, showRecords } from "./specs.js";

export async function records(runtime: Runtime): Promise<unknown> {
  const args = runtime.args;
  const limit = args.int("limit", 50, 1, 10000);
  const show = showRecords.get(args.path);
  if (show) {
    const rows = (await runtime.state())[show];
    const id = args.require("id").replace(/^id:/, "");
    const item = Array.isArray(rows) && rows.find(row => row.id === id);
    if (!item) throw new CliError("not_found", "找不到指定的记录 " + id);
    return item;
  }
  if (Object.hasOwn(lists, args.path)) {
    const key = lists[args.path as keyof typeof lists] satisfies keyof AppStateSnapshot;
    const state = await runtime.state();
    const rows = state[key] ?? [];
    if (!Array.isArray(rows)) return { [key]: rows };
    const filter = scopeFilter(args, state);
    const projectId = args.has("worktree") ? selectedTree(args, state).projectId : undefined;
    const items = (rows as unknown[]).filter(item => {
      if (!objectValue(item)) return false;
      if (projectId && typeof item.worktreeId !== "string" && typeof item.projectId === "string")
        return item.projectId === projectId;
      if (typeof item.worktreeId === "string" || typeof item.projectId === "string") return filter(item);
      if (typeof item.workflowId === "string") {
        const workflow = state.workflows.find(w => w.id === item.workflowId);
        return !!workflow && filter(workflow);
      }
      return true;
    });
    return { [key]: items.slice(0, args.has("limit") ? limit : undefined) };
  }
  switch (args.path) {
    case "room read": {
      const roomId = args.require("room-id");
      const { messages } = await runtime.get<{ messages: TeamRoomMessageRecord[] }>("/api/team/rooms/" + encodeURIComponent(roomId) + "/messages");
      return { roomId, messages: messages.slice(-limit) };
    }
    case "search": {
      const { matches } = await runtime.command({ type: "messages.search", query: args.require("query") });
      return { matches: matches.slice(0, limit) };
    }
    case "plan export": return runtime.get("/api/plans/" + encodeURIComponent(args.require("plan-id")) + "/decisions");
    case "orchestration task-list": {
      const { run } = await runtime.command({ type: "team.tasks.get", runId: args.require("run-id") });
      return { tasks: run.tasks };
    }
    case "orchestration pause": case "orchestration resume": case "orchestration cancel":
    case "orchestration retry-unfinished": case "orchestration stop": case "orchestration retry": {
      const runId = args.require("run-id");
      const { run } = await runtime.command({ type: "team.tasks.get", runId });
      const action = args.path.split(" ")[1];
      const version = args.int("control-version", run.controlVersion, 0, Number.MAX_SAFE_INTEGER);
      if (action === "stop" || action === "retry") {
        const taskId = args.require("task-id");
        const task = run.tasks.find(task => task.id === taskId);
        check(task, "该分派中没有此任务。");
        const attemptId = args.optional("attempt-id") ?? task.attempts.at(-1)?.id;
        return runtime.command({ type: "team.tasks.control", command: { action, runId, version, taskId, attemptId } });
      }
      check(action === "pause" || action === "resume" || action === "cancel" || action === "retry-unfinished", "未知的控制操作。");
      return runtime.command({ type: "team.tasks.control", command: { action, runId, version } });
    }
    case "orchestration dispatch": {
      check(args.has("plan") !== args.has("plan-file"), "请指定 --plan 或 --plan-file。");
      const data = args.has("plan") ? args.flags.get("plan") : jsonValue(readText(args.require("plan-file")), "计划");
      check(objectValue(data), "分派计划必须是 JSON 对象。");
      check(data.worktreeId === undefined || typeof data.worktreeId === "string" && data.worktreeId.trim(),
        "计划中的 worktreeId 必须是有效的工作区 ID。");
      const state = await runtime.state();
      const worktreeId = data.worktreeId && !args.has("worktree")
        ? worktree(state, "id:" + data.worktreeId, selectedProject(args)).id
        : selectedTree(args, state).id;
      check(data.worktreeId === undefined || data.worktreeId === worktreeId, "计划的工作区与选择不一致。");
      const command: unknown = { type: "team.tasks.start", plan: { requestId: randomUUID(), concurrency: 1, ...data, worktreeId } };
      validateCommand(command, "team.tasks.start");
      return runtime.command(command);
    }
    case "orchestration show": case "orchestration wait": {
      const runId = args.require("run-id");
      const deadline = Date.now() + args.int("timeout-ms", 60000, 1, 86400000);
      while (true) {
        const { run } = await runtime.command({ type: "team.tasks.get", runId });
        if (args.path === "orchestration show" || !dispatchActive(run.state) || run.state === "paused")
          return { run, outcome: run.state };
        if (Date.now() >= deadline) return { run, outcome: "timed_out" };
        await pause(Math.min(deadline - Date.now(), 500));
      }
    }
    default: return usage("未知的记录命令。");
  }
}

export async function browser(runtime: Runtime): Promise<unknown> {
  const args = runtime.args;
  const worktreeId = selectedTree(args, await runtime.state()).id;
  const type = "desktop.request";
  if (args.path === "browser list") return runtime.command({ type, worktreeId, request: { action: "browser.list" } });
  if (args.path === "browser open") return runtime.command({ type, worktreeId,
    request: { action: "browser.open", url: args.require("url") } });
  const tabs = async () => (await runtime.command({ type, worktreeId, request: { action: "browser.list" } })).tabs ?? [];
  const tabId = args.has("tab") ? args.require("tab") : (await tabs()).find(t => t.active)?.id;
  check(tabId, "请指定浏览器标签 ID，或先在桌面端选中浏览器。");
  if (args.path === "browser wait") {
    const deadline = Date.now() + args.int("timeout-ms", 30000, 1, 86400000);
    while (true) {
      const tab = (await tabs()).find(t => t.id === tabId);
      check(tab, "找不到此浏览器标签。");
      const remaining = deadline - Date.now();
      if (tab.ready || remaining <= 0) return { tab, outcome: tab.ready ? "success" : "timed_out" };
      await pause(Math.min(remaining, 200));
    }
  }
  const action = args.path.replace(" ", ".");
  check(action === "browser.switch" || action === "browser.reload" || action === "browser.back" || action === "browser.forward" ||
    action === "browser.close" || action === "browser.screenshot", "不支持的预览操作。");
  const file = action === "browser.screenshot" ? resolve(args.require("output")) : undefined;
  const { png, ...result } = await runtime.command({ type, worktreeId, request: { action, tabId } });
  if (!file) return result;
  check(png?.startsWith("iVBORw0KGgo"), "桌面端未返回 PNG。");
  writeFileSync(file, Buffer.from(png!, "base64"), { flag: "wx" });
  return { ...result, path: file };
}
