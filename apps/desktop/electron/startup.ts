import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const NODE_DOWNLOAD_URL = "https://nodejs.org/";
export const MIN_REQUIRED_NODE_MAJOR = 24;

export type StartupPhase =
  | "initializing"
  | "checking_env"
  | "starting_server"
  | "waiting_health"
  | "loading_window"
  | "ready"
  | "error";

export type StartupErrorCode =
  | "NODE_MISSING"
  | "NODE_VERSION_UNSUPPORTED"
  | "MISSING_BUILD"
  | "PORT_IN_USE"
  | "SPAWN_FAILED"
  | "HEALTH_TIMEOUT"
  | "SERVER_EXITED"
  | "WINDOW_FAILED"
  | "UNKNOWN";

export interface StartupDiagnosticError {
  code: StartupErrorCode;
  title: string;
  detail: string;
  suggestions: string[];
  actionUrl?: { label: string; url: string };
  exitCode?: number | null;
}

export type NodeRuntimeCheckResult =
  | { ok: true; binary: string; version: string; major: number }
  | {
      ok: false;
      code: "NODE_MISSING" | "NODE_VERSION_UNSUPPORTED";
      binary?: string;
      version?: string;
      detail: string;
    };

export interface StartupState {
  phase: StartupPhase;
  progress: number;
  stepLabel: string;
  serverUrl: string;
  logs: string[];
  error?: StartupDiagnosticError;
  attempt: number;
}

export interface HealthProbeResult {
  status: "flow" | "occupied" | "closed";
  detail?: string;
  health?: { ok?: boolean; pid?: number; dataDir?: string; service?: string; node?: string };
}

const MAX_LOG_LINES = 120;

export function redactDiagnosticLine(line: string): string {
  return line
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, "[REDACTED_KEY]")
    .replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*)([^\s"',;]+)/gi, "$1[REDACTED]");
}

export class StartupLogBuffer {
  private lines: string[] = [];

  push(source: string, chunk: string): void {
    const normalized = chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    for (const raw of normalized.split("\n")) {
      const trimmed = raw.trimEnd();
      if (!trimmed) continue;
      const stamp = new Date().toTimeString().slice(0, 8);
      this.lines.push(`[${stamp}] [${source}] ${redactDiagnosticLine(trimmed)}`);
    }
    if (this.lines.length > MAX_LOG_LINES) {
      this.lines = this.lines.slice(-MAX_LOG_LINES);
    }
  }

  snapshot(): string[] {
    return [...this.lines];
  }

  clear(): void {
    this.lines = [];
  }
}

function isExecutableOrScriptArg(arg: string): boolean {
  const lower = arg.toLowerCase();
  return (
    lower.endsWith(".exe") ||
    lower.endsWith(".cjs") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".js") ||
    lower.endsWith(".ts") ||
    lower.endsWith(".asar")
  );
}

export function extractLaunchDirectory(argv: string[], cwd = process.cwd()): string | null {
  const candidates: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]?.trim();
    if (!arg) continue;
    if (arg.startsWith("--open=")) {
      const value = arg.slice("--open=".length).trim();
      if (value) candidates.unshift(value);
      continue;
    }
    if (arg === "--open" && argv[i + 1]) {
      candidates.unshift(argv[++i].trim());
      continue;
    }
    if (arg.startsWith("-")) continue;
    if (i <= 2 && isExecutableOrScriptArg(arg)) continue;
    candidates.push(arg);
  }

  for (const raw of candidates) {
    const cleaned = raw.replace(/^["']|["']$/g, "");
    if (!cleaned || cleaned === ".") continue;
    const candidate = resolve(cwd, cleaned);
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch {
      // Ignore unreadable paths.
    }
  }
  return null;
}

function checkTcpListening(host: string, port: number, timeoutMs = 350): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const done = (listening: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe(listening);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

export async function probeServerEndpoint(baseUrl: string, timeoutMs = 900): Promise<HealthProbeResult> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return { status: "closed", detail: "无效的服务地址" };
  }
  const host = parsed.hostname || "127.0.0.1";
  const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));

  try {
    const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) {
      try {
        const health = (await res.json()) as HealthProbeResult["health"];
        if (health?.ok && health?.pid && health?.dataDir) {
          return { status: "flow", health };
        }
      } catch {
        // Non-JSON response on /api/health indicates another service on this port.
      }
    }
    return { status: "occupied", detail: `端口 ${port} 返回了非 Flow 服务响应 (HTTP ${res.status})` };
  } catch (err) {
    const code = (err as { cause?: { code?: string }; code?: string })?.cause?.code ?? (err as { code?: string })?.code;
    if (code === "ECONNREFUSED") {
      return { status: "closed" };
    }
    const listening = await checkTcpListening(host, port, 300);
    if (listening) {
      return { status: "occupied", detail: `端口 ${port} 已被其他本地进程占用` };
    }
    return { status: "closed", detail: err instanceof Error ? err.message : String(err) };
  }
}

export function isAllowedStartupUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "nodejs.org";
  } catch {
    return false;
  }
}

export function parseNodeMajorVersion(output: string): number | null {
  const match = /^\s*v?(\d+)\.\d+\.\d+/i.exec(output.trim());
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isInteger(major) ? major : null;
}

export function resolveNodeCandidatePaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string[] {
  const explicit = env.FLOW_NODE_BINARY?.trim();
  if (explicit) return [explicit];

  const candidates = ["node"];
  if (platform === "win32") {
    const fallbacks = [
      env.ProgramFiles ? join(env.ProgramFiles, "nodejs", "node.exe") : "",
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs", "nodejs", "node.exe") : "",
      env.NVM_SYMLINK ? join(env.NVM_SYMLINK, "node.exe") : "",
    ];
    for (const item of fallbacks) {
      if (item && existsSync(item) && !candidates.includes(item)) {
        candidates.push(item);
      }
    }
  }
  return candidates;
}

export async function checkNodeRuntime(options?: {
  minMajor?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): Promise<NodeRuntimeCheckResult> {
  const minMajor = options?.minMajor ?? MIN_REQUIRED_NODE_MAJOR;
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const candidates = resolveNodeCandidatePaths(env, platform);
  let bestUnsupported: { binary: string; version: string; major: number } | null = null;

  for (const binary of candidates) {
    try {
      const { stdout } = await execFileAsync(binary, ["-v"], {
        timeout: 2500,
        windowsHide: true,
        maxBuffer: 32 * 1024,
      });
      const version = String(stdout ?? "").trim();
      const major = parseNodeMajorVersion(version);
      if (major !== null && major >= minMajor) {
        return { ok: true, binary, version, major };
      }
      if (major !== null && (!bestUnsupported || major > bestUnsupported.major)) {
        bestUnsupported = { binary, version, major };
      }
    } catch {
      // Candidate not found or failed to execute; try next candidate.
    }
  }

  if (bestUnsupported) {
    return {
      ok: false,
      code: "NODE_VERSION_UNSUPPORTED",
      binary: bestUnsupported.binary,
      version: bestUnsupported.version,
      detail: `检测到本机 Node.js 版本为 ${bestUnsupported.version}（${bestUnsupported.binary}），但 Flow 本地运行时需要 Node.js ${minMajor} 或更高版本。`,
    };
  }

  return {
    ok: false,
    code: "NODE_MISSING",
    detail: env.FLOW_NODE_BINARY?.trim()
      ? `指定的 FLOW_NODE_BINARY 不可用：${env.FLOW_NODE_BINARY.trim()}`
      : `未在系统 PATH 或常见安装路径中找到 Node.js ${minMajor}+ 运行时。`,
  };
}

export function classifyStartupFailure(input: {
  code?: StartupErrorCode;
  serverUrl: string;
  message?: string;
  exitCode?: number | null;
  logs?: string[];
}): StartupDiagnosticError {
  const port = (() => {
    try {
      return new URL(input.serverUrl).port || "4317";
    } catch {
      return "4317";
    }
  })();
  const combinedLogs = (input.logs ?? []).join("\n");
  const hasAddrInUse = /EADDRINUSE|address already in use/i.test(`${input.message ?? ""}\n${combinedLogs}`);
  const code: StartupErrorCode = hasAddrInUse ? "PORT_IN_USE" : input.code ?? "UNKNOWN";

  switch (code) {
    case "NODE_MISSING":
      return {
        code,
        title: `未检测到 Node.js ${MIN_REQUIRED_NODE_MAJOR}+ 运行环境`,
        detail: input.message || `Flow 本地运行时依赖 Node.js ${MIN_REQUIRED_NODE_MAJOR} 或更高版本（内置 SQLite 与原生终端引擎）。`,
        actionUrl: { label: `下载 Node.js ${MIN_REQUIRED_NODE_MAJOR}`, url: NODE_DOWNLOAD_URL },
        suggestions: [
          `点击下方「下载 Node.js ${MIN_REQUIRED_NODE_MAJOR}」或在终端执行 winget install OpenJS.NodeJS.LTS 安装最新 Node.js ${MIN_REQUIRED_NODE_MAJOR}+。`,
          "安装完成后点击「重试启动」（若刚修改系统 PATH，建议重新打开 Flow）。",
          "也可以设置环境变量 FLOW_NODE_BINARY 指向本机 node.exe 路径。",
        ],
      };
    case "NODE_VERSION_UNSUPPORTED":
      return {
        code,
        title: `当前 Node.js 版本低于 v${MIN_REQUIRED_NODE_MAJOR}`,
        detail: input.message || `Flow 本地运行时需要 Node.js ${MIN_REQUIRED_NODE_MAJOR} 或更高版本。`,
        actionUrl: { label: `升级到 Node.js ${MIN_REQUIRED_NODE_MAJOR}`, url: NODE_DOWNLOAD_URL },
        suggestions: [
          `请将本机 Node.js 升级至 v${MIN_REQUIRED_NODE_MAJOR}+（或使用 nvm / fnm 切换到 v${MIN_REQUIRED_NODE_MAJOR} 后设置默认版本）。`,
          "若本机已安装多个版本，可通过环境变量 FLOW_NODE_BINARY 指定 Node 24 的 node.exe 路径。",
          "完成后点击「重试启动」。",
        ],
      };
    case "MISSING_BUILD":
      return {
        code,
        title: "未找到本地服务构建产物",
        detail: input.message || "缺少 apps/server/dist/index.js，且未检测到外部运行中的开发服务。",
        suggestions: [
          "在仓库根目录运行 npm run build 完成构建后点击「重试启动」。",
          "若在开发模式下启动，请使用 npm run dev。",
        ],
      };
    case "PORT_IN_USE":
      return {
        code,
        title: `本地端口 ${port} 已被占用`,
        detail: input.message || `无法在 127.0.0.1:${port} 启动 Flow 本地运行时，该端口当前被其他程序占用。`,
        suggestions: [
          `关闭占用 127.0.0.1:${port} 的程序后点击「重试启动」。`,
          "或设置环境变量 FLOW_SERVER_PORT 指定其他空闲端口（同时建议使用独立 FLOW_DATA_DIR）。",
        ],
      };
    case "SPAWN_FAILED":
      return {
        code,
        title: "无法启动本地运行时进程",
        detail: input.message || "启动 Node.js 后端进程失败，请检查 Node 运行环境。",
        suggestions: [
          "确认本机已安装 Node.js 24 或更高版本，并在 PATH 中可用。",
          "如自定义了 FLOW_NODE_BINARY，请检查路径是否指向有效的 node 可执行文件。",
        ],
      };
    case "SERVER_EXITED":
      return {
        code,
        title: "本地运行时异常退出",
        detail:
          input.message ||
          `后端服务在完成健康检查前已退出${input.exitCode !== undefined && input.exitCode !== null ? `（退出码 ${input.exitCode}）` : ""}。`,
        exitCode: input.exitCode,
        suggestions: [
          "展开下方诊断日志查看具体报错信息（如 SQLite 数据库锁定或权限问题）。",
          "确认没有其他 Flow 后台进程正在操作同一个数据目录，然后点击「重试启动」。",
        ],
      };
    case "HEALTH_TIMEOUT":
      return {
        code,
        title: "等待本地服务就绪超时",
        detail: input.message || `已在 ${input.serverUrl} 等待本地运行时响应，但健康检查超时。`,
        suggestions: [
          "检查本机防火墙或安全软件是否拦截了 127.0.0.1 回环连接。",
          "展开下方日志查看服务卡住的位置，或点击「重试启动」。",
        ],
      };
    case "WINDOW_FAILED":
      return {
        code,
        title: "无法加载工作台界面",
        detail: input.message || "主窗口加载渲染页面失败。",
        suggestions: [
          "若在开发模式，请确认 Vite 渲染服务已正常启动。",
          "在生产模式下，请重新执行 npm run build 后重试。",
        ],
      };
    default:
      return {
        code: "UNKNOWN",
        title: "启动 Flow 时遇到错误",
        detail: input.message || "发生未知启动异常。",
        suggestions: [
          "展开下方日志或复制诊断信息以便排查。",
          "点击「重试启动」重新初始化本地服务。",
        ],
      };
  }
}

export function formatDiagnosticsReport(
  state: StartupState,
  meta: { appVersion?: string; electronVersion?: string; platform?: string; nodeVersion?: string }
): string {
  const header = [
    "Flow Startup Diagnostics",
    `Time: ${new Date().toISOString()}`,
    `App: ${meta.appVersion ?? "0.1.0"} | Electron: ${meta.electronVersion ?? "unknown"} | Node: ${meta.nodeVersion ?? process.version} | Platform: ${meta.platform ?? process.platform}`,
    `Server URL: ${state.serverUrl}`,
    `Phase: ${state.phase} (attempt ${state.attempt})`,
  ];
  if (state.error) {
    header.push(`Error Code: ${state.error.code}`);
    header.push(`Error Title: ${state.error.title}`);
    header.push(`Error Detail: ${state.error.detail}`);
  }
  const logs = state.logs.length ? ["", "--- Recent Logs ---", ...state.logs] : ["", "(No startup logs captured)"];
  return [...header, ...logs].join("\n");
}
