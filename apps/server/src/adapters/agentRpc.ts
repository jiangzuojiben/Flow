import { spawn } from "cross-spawn";
import { killProcessTree } from "./processTree.js";

export type ObjectValue = Record<string, unknown>;
export function record(value: unknown): ObjectValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : {};
}
export function records(input: unknown): ObjectValue[] {
  return Array.isArray(input) ? input.map(record) : [];
}
export function stringValue(value: unknown) { return typeof value === "string" ? value : ""; }

// Only a negative response is a definite rejection. A broken connection may
// have dropped the acknowledgement after the agent already took the input.
export class AgentRpcRejection extends Error {}

interface Client {
  notify: (method: string, params: ObjectValue) => void;
  request: (method: string, params: ObjectValue, signal: AbortSignal) => Promise<unknown>;
}

// One local process per turn. During a pending prompt the agent may itself
// issue requests, so dispatch replies independently from the incoming stream.
export function startAgentRpc(
  executable: { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv },
  client: Client, signal: AbortSignal, protocol: "jsonrpc" | "codex" | "pi" = "jsonrpc",
) {
  signal.throwIfAborted();
  const { file, args, cwd, env } = executable;
  const proc = spawn(file, args, {
    env, cwd, shell: false, windowsHide: true, detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map<number, { method: string; resolve: (body: ObjectValue) => void; reject: (err: Error) => void }>();
  const lifetime = new AbortController();
  const stopped = new Promise<void>(resolve => proc.once("close", () => resolve()));
  let endProcess!: (reason: Error) => void;
  const exited = new Promise<Error>(resolve => { endProcess = resolve; });
  let nextId = 0, buffer = "", stderr = "";
  let closed: Error | undefined;
  const abort = () => finish(new Error("回合已停止"), true);
  function finish(error: Error, kill = false) {
    if (closed) return;
    closed = error;
    endProcess(error);
    lifetime.abort();
    signal.removeEventListener("abort", abort);
    for (const p of pending.values()) p.reject(error);
    pending.clear();
    if (kill) proc.stdin.destroy();
    else proc.stdin.end();
    if (kill && proc.exitCode === null && proc.signalCode === null) killProcessTree(proc.pid);
  }
  signal.addEventListener("abort", abort, { once: true });
  function write(message: ObjectValue) {
    if (closed) return;
    const frame = protocol === "jsonrpc" ? { jsonrpc: "2.0", ...message }
      : protocol === "pi" ? { type: message.method, id: message.id == null ? undefined : String(message.id), ...record(message.params) }
      : message;
    proc.stdin.write(JSON.stringify(frame) + "\n");
  }
  function receive(line: string) {
    if (closed || !line) return;
    let msg: ObjectValue;
    try { msg = record(JSON.parse(line)); } catch { return; }
    if (protocol === "pi") {
      if (msg.type !== "response") return client.notify(stringValue(msg.type), msg);
      // Pi may omit the request ID on a prompt acknowledgement. Each
      // command in this protocol is sent serially, so its name is unique.
      const key = msg.id == null ? [...pending].find(([, p]) => p.method === msg.command)?.[0] : Number(msg.id);
      if (key == null || pending.get(key)?.method !== msg.command) return;
      msg = { id: key, result: msg.data, error: msg.success === false ? { message: msg.error } : undefined };
    }
    const { id, method } = msg;
    if (typeof method === "string") {
      const params = record(msg.params);
      if (id === undefined || id === null) client.notify(method, params);
      else void client.request(method, params, lifetime.signal).then(
        result => write({ id, result }),
        () => write({ id, error: { code: -32601, message: "Unsupported client request" } }),
      );
      return;
    }
    if (typeof id !== "number") return;
    const waiting = pending.get(id);
    if (!waiting) return;
    pending.delete(id);
    if (msg.error) waiting.reject(new AgentRpcRejection(stringValue(record(msg.error).message).slice(0, 1500) || "智能体调用失败"));
    else waiting.resolve(record(msg.result));
  }
  proc.stdin.on("error", () => { /* A failed spawn also generates error/close. */ });
  proc.stderr.setEncoding("utf8").on("data", s => { stderr = (stderr + s).slice(-1800); });
  proc.stdout.setEncoding("utf8").on("data", (s: string) => {
    buffer += s;
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      receive(buffer.slice(0, end).trim());
      buffer = buffer.slice(end + 1);
    }
    if (buffer.length > 32 * 1024 * 1024) finish(new Error("智能体返回的单条消息过长"), true);
  });
  proc.once("error", err => finish(err));
  proc.once("close", code => {
    if (buffer.trim()) receive(buffer);
    finish(new Error(stderr.trim() || `智能体已退出（${code ?? "中断"}），请检查命令、版本和登录状态`));
  });
  return {
    // Some protocols acknowledge a turn first, then complete it by notification.
    // A process dying between those two frames must also release the waiter.
    exited,
    call(method: string, params: ObjectValue, timeout = 45_000, keepAliveOnTimeout = false): Promise<ObjectValue> {
      if (closed) return Promise.reject(closed);
      const id = ++nextId;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const response = new Promise<ObjectValue>((resolve, reject) => {
        pending.set(id, { method, resolve, reject });
        if (timeout) timer = setTimeout(() => {
          const error = new Error(`智能体连接超时 · ${method}`);
          if (!keepAliveOnTimeout) finish(error, true);
          else if (pending.delete(id)) reject(error);
        }, timeout);
        write({ id, method, params });
      });
      return response.finally(() => clearTimeout(timer));
    },
    notify(method: string, params: ObjectValue) { write({ method, params }); },
    async close() {
      if (closed) return;
      // Allow a normal EOF to flush native transcript state before resuming.
      // A misbehaving CLI must not block a future turn indefinitely.
      finish(new Error("会话已结束"));
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([stopped, new Promise<void>(resolve => {
        timer = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) killProcessTree(proc.pid);
          resolve();
        }, 1500);
      })]);
      clearTimeout(timer);
    },
  };
}
export type AgentRpc = ReturnType<typeof startAgentRpc>;
