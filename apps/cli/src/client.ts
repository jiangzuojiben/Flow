import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { AppStateSnapshot, FlowCommand, FlowCommandResultMap, SessionMessageRecord } from "@flow/shared";
import type { Args } from "./args.js";
import { needsConfirmation } from "./contract.js";
import { check, CliError, objectValue, usage } from "./errors.js";

export type Health = { ok: true; service: "flow-server"; version: string; pid: number; dataDir: string;
  runtimeId?: string; cliProtocol?: number; desktop?: boolean; node: string; activeWorktreeId?: string };

function localUrl(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { return usage("无效的 Flow 本地服务地址。"); }
  check(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
    !!url.port && url.pathname === "/" && !url.username && !url.password && !url.search && !url.hash,
    "只接受带端口的本机 HTTP 地址，例如 http://127.0.0.1:4317。");
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url.origin;
}

export function target(args: Args) {
  const configured = args.optional("data-dir") ?? process.env.FLOW_DATA_DIR;
  const dataDir = resolve(configured || join(homedir(), ".flow-ade"));
  const url = args.optional("server") ?? (args.has("port") ? "http://127.0.0.1:" + args.flags.get("port") : undefined);
  if (url) return { url: localUrl(url), dataDir, checkDir: args.has("data-dir") };
  const inherited = process.env.FLOW_SERVER_URL ||
    (process.env.FLOW_SERVER_PORT ? "http://127.0.0.1:" + process.env.FLOW_SERVER_PORT : undefined);
  if (!args.has("data-dir") && inherited)
    return { url: localUrl(inherited), dataDir, checkDir: !!configured, id: process.env.FLOW_RUNTIME_ID };
  try {
    const info = JSON.parse(readFileSync(join(dataDir, "cli-runtime.json"), "utf8"));
    if (typeof info.id === "string" && Number.isInteger(info.port) && info.port > 0 && info.port < 65536)
      return { url: "http://127.0.0.1:" + info.port, dataDir, checkDir: true, id: info.id };
  } catch { /* Older releases use a fixed local port. */ }
  return { url: "http://127.0.0.1:4317", dataDir, checkDir: true };
}

export class Runtime {
  readonly target: ReturnType<typeof target>;
  private ready?: Promise<Health>;
  private runtimeId?: string;
  private snapshot?: Promise<AppStateSnapshot>;
  readonly args: Args;
  constructor(args: Args) {
    this.args = args;
    this.target = target(args);
  }

  private async fetch(path: string, body?: unknown, timeout = 30000) {
    const url = this.target.url;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.runtimeId) headers["X-Flow-Runtime"] = this.runtimeId;
    if (body) headers["Content-Type"] = "application/json";
    // Waiting commands use the caller's timeout for the condition. A very
    // short wait must not cancel the preceding send, launch or dispatch.
    const waiting = this.args.path.endsWith(" wait") || this.args.path === "open" ||
      this.args.bool("follow") || this.args.bool("wait") || this.args.bool("stream");
    const signal = AbortSignal.timeout(waiting ? timeout : this.args.int("timeout-ms", timeout, 1, 86400000));
    let result: unknown;
    try {
      const response = await fetch(url + path, {
        method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
        signal, redirect: "error", headers,
      });
      result = await response.json();
    } catch (error) {
      if (signal.aborted) throw new CliError("timeout", "Flow 服务响应超时。" + (body ? "请先检查操作是否生效，再决定是否重试。" : ""));
      if (error instanceof SyntaxError) throw new CliError("unexpected_runtime", "本地端口返回了无效内容。");
      throw new CliError("runtime_unavailable", "无法连接 " + url + "。请启动 Flow 或运行 flow serve。" +
        (body ? "请求结果未确认，请先检查当前状态。" : ""));
    }
    if (!objectValue(result)) throw new CliError("unexpected_runtime", "服务响应格式无效。");
    if (result.ok === false) throw new CliError(typeof result.code === "string" ? result.code : "command_failed",
      typeof result.error === "string" ? result.error : "Flow 请求失败", result.forkReview);
    return result;
  }

  health() {
    this.ready ??= this.fetch("/api/health", undefined, 3000).then(result => {
      if (result.service !== "flow-server" || result.ok !== true || typeof result.dataDir !== "string" ||
          (this.target.id && result.runtimeId !== this.target.id) ||
          (this.target.checkDir && relative(this.target.dataDir, result.dataDir) !== "")) {
        throw new CliError("runtime_mismatch", "端口、实例或数据目录与目标不一致，未执行操作。请核对 --port 和 --data-dir。");
      }
      if (!result.cliProtocol && (this.args.bool("stream") || this.args.bool("wait")))
        throw new CliError("runtime_outdated", "等待和流式输出需要同版本的 Flow 服务。");
      if (this.args.bool("activate") && !result.desktop)
        throw new CliError("desktop_unavailable", "请先启动并连接 Flow 桌面端，或移除 --activate。");
      if (typeof result.runtimeId === "string") this.runtimeId = result.runtimeId;
      return result as Health;
    });
    return this.ready;
  }

  async get<T>(path: string): Promise<T> {
    await this.health();
    return await this.fetch(path) as T;
  }
  state(fresh = false) {
    if (fresh) this.snapshot = undefined;
    return this.snapshot ??= this.get<AppStateSnapshot>("/api/state").then(async state => {
      const { activeWorktreeId } = await this.health();
      return activeWorktreeId ? { ...state, activeWorktreeId } : state;
    });
  }
  async messages(id: string) {
    const result = await this.get<{ messages: SessionMessageRecord[] }>("/api/sessions/" + encodeURIComponent(id) + "/messages");
    return result.messages;
  }

  async command<C extends FlowCommand>(command: C): Promise<FlowCommandResultMap[C["type"]]> {
    if (needsConfirmation(command.type, command) && !this.args.bool("yes")) {
      if (command.type === "ticket.split.publish" || command.type === "ticket.create") {
        throw new CliError(
          "confirmation_required",
          "直接发布单子入池需要 --yes 明确确认。在 Flow 对话中开单或拆单，默认应先输出 ```flow-tickets JSON 提案卡片供用户讨论与修改，仅当用户明确要求直接入池时才传 --yes 调用 CLI。可用 flow skills get flow-cli 查看卡片格式。"
        );
      }
      throw new CliError("confirmation_required", "此操作需要 --yes 明确确认。");
    }
    const health = await this.health();
    if ((health.cliProtocol ?? 0) < 2 && (command.type === "session.submit" || command.type === "session.receipt"))
      throw new CliError("runtime_outdated", "发送回执需要同版本的 Flow 服务。");
    if (!health.cliProtocol && (["terminal.send", "terminal.read", "terminal.rename", "terminal.resize", "session.turn", "desktop.request"].includes(command.type)
      || command.type === "session.create" && command.initialPrompt))
      throw new CliError("runtime_outdated", "当前服务缺少这个接口，请使用同版本的 Flow 服务。");
    const response = await this.fetch("/api/command", command, command.type === "plugin.call" ? 420_000 :
      command.type === "plugin.refresh" ? 180_000 : undefined);
    if (response.ok !== true) throw new CliError("command_failed", "Flow 未确认操作成功。");
    this.snapshot = undefined;
    return response.result as FlowCommandResultMap[C["type"]];
  }
}
