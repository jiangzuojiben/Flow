import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import type { WsServerMessage } from "@flow/shared";
import { Runtime } from "./client.js";
import { check, CliError, objectValue } from "./errors.js";
import { version } from "./contract.js";
import { frame } from "./output.js";
import { current } from "./selectors.js";

export async function status(runtime: Runtime) {
  const { url } = runtime.target;
  try {
    const health = await runtime.health();
    const state = await runtime.state();
    let tree;
    try { tree = current(state); } catch { /* Outside a managed checkout. */ }
    return {
      app: { running: health.desktop ?? null }, runtime: { running: true, url, ...health },
      cliVersion: version, current: tree, active: state.worktrees.find(w => w.id === health.activeWorktreeId),
      projects: state.projects.length, worktrees: state.worktrees.length,
      sessions: state.agentSessions.length, running: state.agentSessions.filter(s => s.status === "running").length,
      terminals: state.terminals.length, approvals: state.agentApprovals?.length ?? 0,
    };
  } catch (error) {
    if (!(error instanceof CliError) || error.code !== "runtime_unavailable") throw error;
    return { app: { running: false }, runtime: { url, running: false }, cliVersion: version, hint: "flow open 或 flow serve" };
  }
}

const root = resolve(import.meta.dirname, "../../..");
const resources = resolve(import.meta.dirname, "..");
const packaged = existsSync(join(resources, "server", "dist", "server.js"));

export async function open(runtime: Runtime) {
  const dir = runtime.args.optional("path");
  if (dir) check(statSync(dir).isDirectory(), "请提供项目目录。");
  const executable = packaged ? resolve(resources, "../Flow.exe") : process.execPath;
  const script = join(root, "scripts/start.mjs");
  check(existsSync(executable) && (packaged || existsSync(join(root, "apps/desktop/dist-electron/main.cjs"))),
    "未找到 Flow 桌面程序，请先运行 npm run build。");
  const deadline = Date.now() + runtime.args.int("timeout-ms", 30000, 1, 86400000);
  let initial;
  for (;;) {
    try { initial = await runtime.health(); break; }
    catch (error) {
      if (!(error instanceof CliError)) throw error;
      if (error.code === "runtime_unavailable") { await checkOwner(runtime); break; }
      if (error.code !== "runtime_starting") throw error;
      if (Date.now() >= deadline) throw new CliError("timeout", "Flow 服务仍在启动，请稍后查看 flow status。");
      await pause(Math.min(200, deadline - Date.now()));
      runtime = new Runtime(runtime.args);
    }
  }
  const { url, dataDir } = runtime.target;
  if (initial && !initial.cliProtocol)
    throw new CliError("runtime_outdated", "请先保存工作并退出旧版 Flow，再运行 flow open。");
  const selectedDataDir = resolve(initial?.dataDir ?? dataDir);
  const env = { ...process.env, FLOW_SERVER_URL: url, FLOW_DATA_DIR: selectedDataDir };
  // Electron routes a second launch by its user-data directory. Keep an
  // isolated workspace from sending the requested folder to the default app.
  const profile = relative(join(homedir(), ".flow-ade"), selectedDataDir) === ""
    ? [] : ["--user-data-dir=" + join(selectedDataDir, "desktop-profile")];
  const child = spawn(executable, [...packaged ? [] : [script], ...profile, ...dir ? ["--open=" + resolve(dir)] : []],
    { env, cwd: packaged ? resources : root, detached: true, windowsHide: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  child.unref();
  const requested = { requested: true, path: dir && resolve(dir), url };
  if (runtime.args.bool("no-wait")) return requested;
  // A restarted service replaces the discovery file. Check its new identity
  // every time, without trusting a different process on the selected port.
  do {
    const probe = new Runtime(runtime.args);
    const health = await probe.health().catch(error => {
      if (!(error instanceof CliError) || !["runtime_unavailable", "runtime_starting"].includes(error.code)) throw error;
    });
    if (health?.desktop) {
      const ready = { ...requested, ready: true, url: probe.target.url, runtimeId: health.runtimeId };
      if (!requested.path) return ready;
      if (health.activeWorktreeId) {
        const state = await probe.state();
        try {
          // Git may import a parent directory if given a nested path.
          const tree = current(state, requested.path, "");
          if (tree.id === health.activeWorktreeId) return { ...ready, worktreeId: tree.id };
        } catch (error) {
          if (!(error instanceof CliError) || error.code !== "no_current_workspace") throw error;
        }
      }
    }
    if (child.exitCode) throw new CliError("open_failed", "桌面端启动失败，请检查启动诊断。", requested);
    await pause(Math.min(200, Math.max(0, deadline - Date.now())));
  } while (Date.now() < deadline);
  throw new CliError("timeout", dir ? "桌面端尚未确认打开目标目录。可用 flow status 查看状态。" :
    "已请求启动，尚未收到桌面端就绪信号。可用 flow status 查看状态。", requested);
}

// Older desktop versions do not publish the descriptor or acquire a runtime lock.
async function checkOwner(runtime: Runtime) {
  const { url, dataDir } = runtime.target;
  for (const address of new Set([url, "http://127.0.0.1:4317"])) {
    let response: Response;
    try {
      response = await fetch(address + "/api/health", { signal: AbortSignal.timeout(900), redirect: "error" });
    } catch (error) {
      if (address === url && (error as { cause?: { code?: string } }).cause?.code !== "ECONNREFUSED")
        throw new CliError("port_in_use", "无法确认端口空闲，请检查 " + url + "。");
      continue;
    }
    const health: unknown = await response.json().catch(() => null);
    if (objectValue(health) && health.service === "flow-server" &&
      typeof health.dataDir === "string" && relative(dataDir, health.dataDir) === "")
      throw new CliError("runtime_running", "此数据目录已有 Flow 服务 " + address + "。");
    if (address === url) throw new CliError("port_in_use", "端口已被占用，请指定其他 --port。");
  }
}

export async function serve(runtime: Runtime) {
  const { dataDir, url } = runtime.target;
  const port = Number(new URL(url).port);
  check(new URL(url).hostname === "127.0.0.1", "服务仅监听 127.0.0.1。");
  await checkOwner(runtime);
  const entry = packaged ? join(resources, "server/dist/server.js") : join(root, "apps/server/dist/server.js");
  check(existsSync(entry), "未构建 Flow 服务。请先运行 npm run build。");
  const { createFlowServer } = await import(pathToFileURL(entry).href);
  let server;
  try { server = await createFlowServer({ port, dataDir }); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "runtime_running") throw new CliError(code, (error as Error).message);
    if (code === "EADDRINUSE") throw new CliError("port_in_use", "端口已被占用，请指定其他 --port。");
    throw error;
  }
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    await server.close();
    if (process.connected) process.disconnect();
  };
  if (process.send) {
    process.on("message", message => { if (message === "flow:shutdown") void stop(); });
    process.once("disconnect", stop);
    if (!process.connected) void stop();
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return { running: true, url, pid: process.pid, dataDir };
}

export async function events(runtime: Runtime) {
  const args = runtime.args;
  let since = args.has("since") ? args.int("since", 0, 0, Number.MAX_SAFE_INTEGER) : undefined;
  const limit = args.int("limit", 50, 1, 10000);
  const health = await runtime.health();
  if (!health.runtimeId || (health.cliProtocol ?? 0) < 2) {
    if (args.bool("follow")) throw new CliError("runtime_outdated", "事件订阅需要同版本的 Flow 服务。");
    return { events: (await runtime.state()).recentEvents.filter(e => e.seq > (since ?? 0))
      .sort((a, b) => a.seq - b.seq).slice(-limit) };
  }
  const read = () => runtime.command({ type: "system.events", since, limit });
  if (!args.bool("follow")) return read();
  // Subscribe first and coalesce notifications while paging through the log.
  // The read-only socket never receives a workspace snapshot or agent output.
  const url = new URL("/ws", runtime.target.url);
  url.protocol = "ws:";
  url.searchParams.set("events", "1");
  url.searchParams.set("runtime", health.runtimeId);
  const client = new WebSocket(url);
  return await new Promise<{ since: number }>((resolve, reject) => {
    let stopped = false;
    let pending: Promise<void> | undefined;
    let dirty = false;
    const close = () => { stopped = true; client.close(); };
    const timeout = args.has("timeout-ms") ? setTimeout(close, args.int("timeout-ms", 60000, 1, 86400000)) : undefined;
    process.once("SIGINT", close);
    const drain = async () => {
      while (dirty && !stopped) {
        dirty = false;
        const page = await read();
        for (const entry of page.events)
          frame({ kind: "event", event: entry }, args.bool("json"), JSON.stringify(entry) + "\n", true);
        since = page.nextSince;
        dirty ||= page.more;
      }
    };
    client.onmessage = event => {
      const data = JSON.parse(String(event.data)) as WsServerMessage;
      if (data.kind !== "events.updated") return;
      dirty = true;
      pending ??= drain().catch(error => { close(); reject(error); }).finally(() => { pending = undefined; });
    };
    client.onerror = () => { if (!stopped) reject(new CliError("runtime_unavailable", "无法订阅 Flow 事件。")); };
    client.onclose = async () => {
      clearTimeout(timeout);
      process.removeListener("SIGINT", close);
      await pending;
      if (stopped) resolve({ since: since ?? 0 });
      else reject(new CliError("runtime_unavailable", "事件连接已关闭，可用 --since " + (since ?? 0) + " 恢复。"));
    };
  });
}
