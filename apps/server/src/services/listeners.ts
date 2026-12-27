import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { LocalService } from "@flow/shared";
import { windowsProcesses } from "./windowsProcesses.js";

export type Listener = Pick<LocalService, "host" | "port" | "pid">;
export type ProcessTable = { parents: Map<number, number>; started?: (pid: number) => number | undefined };

// Only a loopback connect address can leave this module, even for a wildcard bind.
function listener(endpoint: string, pid: number, ipv6 = false): Listener[] {
  const match = /^(127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|\*):(\d{1,5})$/.exec(endpoint);
  if (!match || !Number(match[2]) || Number(match[2]) > 65535) return [];
  const host = match[1].startsWith("[") || match[1] === "*" && ipv6 ? "[::1]" : "127.0.0.1";
  return [{ host, port: Number(match[2]), pid }];
}

export function windowsListeners(output: string) {
  return output.split(/\r?\n/).flatMap(line => {
    // The state column is localized. Only listeners have this zero foreign endpoint.
    const match = /^\s*TCP\s+(\S+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)\s*$/.exec(line);
    return match ? listener(match[1], Number(match[2])) : [];
  });
}

export function linuxListeners(output: string) {
  return output.split("\n").flatMap(line => {
    const fields = line.trim().split(/\s+/);
    if (fields[0] !== "LISTEN" || !fields[3]) return [];
    const owners = [...line.matchAll(/\bpid=(\d+)/g)];
    return owners.length ? owners.flatMap(m => listener(fields[3], Number(m[1]))) : listener(fields[3], 0);
  });
}

export function lsofListeners(output: string) {
  let pid = 0, ipv6 = false;
  return output.split("\n").flatMap(line => {
    if (line[0] === "p") pid = Number(line.slice(1));
    if (line[0] === "t") ipv6 = line === "tIPv6";
    return line[0] === "n" ? listener(line.slice(1), pid, ipv6) : [];
  });
}

const run = promisify(execFile);
async function read(file: string, args: string[]) {
  return (await run(file, args, {
    windowsHide: true, timeout: 4000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8",
  })).stdout;
}

export async function readListeners(needParents: boolean): Promise<{ listeners: Listener[]; processes: ProcessTable }> {
  const parents = new Map<number, number>();
  if (process.platform === "win32") {
    if (!process.env.SystemRoot || !/^[a-z]:[\\/]/i.test(process.env.SystemRoot)) throw new Error("缺少系统目录");
    const netstat = join(process.env.SystemRoot, "System32", "netstat.exe");
    const listeners = windowsListeners(await read(netstat, ["-ano"]));
    return { listeners, processes: needParents ? windowsProcesses() : { parents } };
  }

  let listeners: Listener[];
  if (process.platform === "linux" && existsSync("/usr/bin/ss")) {
    listeners = linuxListeners(await read("/usr/bin/ss", ["-H", "-lntp"]));
  } else {
    const lsof = process.platform === "darwin" ? "/usr/sbin/lsof" : "/usr/bin/lsof";
    listeners = lsofListeners(await read(lsof, ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fptn"]));
  }
  if (!needParents) return { listeners, processes: { parents } };
  for (const line of (await read("/bin/ps", ["-Ao", "pid=,ppid="])).split("\n")) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (pid && Number.isInteger(parent)) parents.set(pid, parent);
  }
  return { listeners, processes: { parents } };
}
