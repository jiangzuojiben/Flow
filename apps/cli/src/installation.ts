import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join, win32 } from "node:path";
import { promisify } from "node:util";
import type { Args } from "./args.js";
import { check, CliError } from "./errors.js";

const run = promisify(execFile);
const canonical = (p: string) => win32.normalize(p.trim().replace(/^"(.*)"$/, "$1")).replace(/\\+$/, "").toLowerCase();

// Keep unrelated entries byte-for-byte, including %VARIABLES% and empty segments.
export function pathChange(raw: string, dir: string, action: string) {
  const items = raw ? raw.split(";") : [];
  const matches = (p: string) => canonical(p) === canonical(dir);
  const installed = items.some(matches);
  if (action === "install" && !installed) items.push(dir);
  const updated = action === "uninstall" ? items.filter(p => !matches(p)) : items;
  return { installed, next: updated.join(";") };
}

// Pass data via the environment, never as PowerShell source. Read unexpanded
// values and preserve REG_EXPAND_SZ, which setx can expand and truncate.
const readPath = String.raw`
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$win = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $false)
$opts = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
$raw = [string]$win.GetValue("Path", "", $opts)
$win.Close()
`;
const writePath = String.raw`
$win = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
try {
  if ([string]$win.GetValue("Path", "", $opts) -cne [string]$env:FLOW_PRIOR_PATH) { throw "Path has changed" }
  $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
  if ($win.GetValueNames() -contains "Path") { $kind = $win.GetValueKind("Path") }
  if ($kind -notin @("String","ExpandString")) { throw "Unsupported Path type" }
  $win.SetValue("Path", [string]$env:FLOW_NEXT_PATH, $kind)
} finally { $win.Close() }
try {
  Add-Type -Namespace Flow -Name EnvironmentChange -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)] public static extern System.IntPtr SendMessageTimeout(System.IntPtr window, uint msg, System.IntPtr data, string value, uint flags, uint timeout, out System.IntPtr result);'
  $result = [IntPtr]::Zero
  [void][Flow.EnvironmentChange]::SendMessageTimeout([IntPtr]65535, 26, [IntPtr]::Zero, "Environment", 2, 1000, [ref]$result)
} catch { }
`;

export async function installation(args: Args) {
  const action = args.path.split(" ")[1];
  const windows = process.platform === "win32";
  const dir = import.meta.dirname;
  const command = join(dir, windows ? "flow.exe" : "flow.mjs");
  const available = existsSync(command);
  const info = { command, directory: dir, available, onPath: process.env.PATH?.split(delimiter)
    .some(item => windows ? canonical(item) === canonical(dir) : item === dir) ?? false };
  if (action === "path") return command;
  if (!windows) {
    check(action === "status", "在此平台请使用 npm link 或将启动器链接到 PATH。");
    return info;
  }
  check(!dir.includes(";") && !dir.includes("%"), "CLI 路径包含 Windows PATH 特殊字符。");
  const writing = action !== "status" && !args.bool("dry-run");
  if (writing && !args.bool("yes")) throw new CliError("confirmation_required", "更改用户 PATH 需要 --yes。可先使用 --dry-run。");
  if (action === "install") check(available, "未找到 flow.exe，请重新构建或安装 Flow。");
  const ps = join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  const invoke = async (script: string, env = process.env) => (await run(ps,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", readPath + script],
    { windowsHide: true, timeout: 15000, env })).stdout;
  let raw: string;
  try { raw = await invoke("[Console]::Write($raw)"); }
  catch { throw new CliError("path_unavailable", "无法读取用户 PATH。"); }
  const { installed, next } = pathChange(raw, dir, action);
  const changed = writing && raw !== next;
  if (changed) {
    try { await invoke(writePath, { ...process.env, FLOW_PRIOR_PATH: raw, FLOW_NEXT_PATH: next }); }
    catch { throw new CliError("path_update_failed", "未能确认用户 PATH 更新，请检查权限及最新设置。"); }
  }
  return { ...info, installed: changed ? action === "install" : installed, changed, wouldChange: raw !== next,
    hint: changed ? "请重新打开外部终端。" : undefined };
}
