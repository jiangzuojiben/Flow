import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ProjectSetup } from "../src/types/desktop.js";

const unsafe = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/;
export function localPath(value: string) {
  if (typeof value !== "string" || !isAbsolute(value) || unsafe.test(value) ||
      /^[\\/]{2}/.test(value) || (process.platform === "win32" && !/^[a-z]:[\\/][^:]*$/i.test(value))) {
    throw new Error("请使用本机绝对路径。");
  }
  return resolve(value);
}

async function directory(value: string) {
  const path = localPath(await realpath(localPath(value)));
  if (!(await stat(path)).isDirectory()) throw new Error("请选择本机文件夹。");
  return path;
}

export async function planProject(request: ProjectSetup) {
  const { kind, name } = request;
  if (!["folder", "git", "clone"].includes(kind) || typeof name !== "string" || !name ||
      name !== name.trim() || unsafe.test(name) || /[\\/:*?"<>|]|[. ]$|^-|^\.git$/i.test(name) ||
      /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) throw new Error("请输入有效的单个新目录名。");
  const parent = await directory(request.parent);
  const target = join(parent, name);
  if (existsSync(target)) throw new Error("目标已存在，请换一个目录名。");
  // Flow normalizes an imported folder to its enclosing repository.
  if (kind === "folder") {
    for (let path = parent; ; path = dirname(path)) {
      if (existsSync(join(path, ".git"))) throw new Error("请在已有 Git 仓库之外新建普通文件夹。");
      if (path === dirname(path)) break;
    }
  }
  if (kind !== "clone") return { kind, target };
  let source = request.source;
  if (!source || typeof source !== "string" || unsafe.test(source)) throw new Error("请提供仓库地址。");
  if (/^https:\/\//i.test(source)) {
    const url = new URL(source);
    if (url.username || url.password || /[\s\\?#]|%0[ad]|%00/i.test(source) || !url.hostname || url.pathname === "/") {
      throw new Error("请使用不含账号、令牌和查询参数的 HTTPS 仓库地址。");
    }
    source = url.href;
  } else {
    source = await directory(source);
    if (!existsSync(join(source, ".git")) && !existsSync(join(source, "HEAD"))) throw new Error("来源不是本地 Git 仓库。");
  }
  return { kind, target, source };
}

type Plan = Awaited<ReturnType<typeof planProject>>;
export function gitSetup(plan: Plan) {
  const protocol = plan.source?.startsWith("https://") ? "https" : "file";
  const args = ["-c", "http.followRedirects=false", "-c", "credential.helper=", "-c", "core.hooksPath=/dev/null",
    ...(plan.kind === "clone"
      ? ["clone", "--progress", "--template=", "--no-local", "--no-recurse-submodules", "--", plan.source!, plan.target]
      : ["init", "--template=", "-b", "main", "--", plan.target])];
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(GIT_|SSH_|GCM_)/i.test(key)));
  Object.assign(env, {
    LC_ALL: "C", GIT_ALLOW_PROTOCOL: protocol, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1",
  });
  return { args, env };
}

// Forward only known stages and numeric percentages. Git output may include remote text.
export function cloneProgress(line: string) {
  const match = /^(Receiving objects|Resolving deltas|Updating files):\s*(\d{1,3})%/.exec(line);
  if (!match || Number(match[2]) > 100) return;
  const stage = match[1] === "Receiving objects" ? "接收对象" : match[1] === "Resolving deltas" ? "处理差异" : "写入文件";
  return stage + " " + match[2] + "%";
}

export async function createLocalProject(plan: Plan, signal: AbortSignal, progress?: (status: string) => void) {
  signal.throwIfAborted();
  // Exclusive reservation. Never remove or reuse a target, even on failure.
  progress?.("正在创建目录…");
  await mkdir(plan.target, { recursive: false });
  signal.throwIfAborted();
  if (plan.kind !== "folder") {
    const { args, env } = gitSetup(plan);
    await new Promise<void>((done, fail) => {
      progress?.(plan.kind === "clone" ? "正在克隆仓库…" : "正在初始化 Git…");
      const child = spawn("git", args, { windowsHide: true, shell: false, stdio: ["ignore", "ignore", "pipe"], env,
        cwd: dirname(process.execPath), detached: process.platform !== "win32" });
      let partial = "";
      let last = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        const lines = (partial + chunk).split(/[\r\n]/);
        partial = (lines.pop() ?? "").slice(0, 160);
        for (const line of lines) {
          const stage = cloneProgress(line);
          if (stage && stage !== last) {
            last = stage;
            progress?.(stage);
          }
        }
      });
      const stop = () => {
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
        if (process.platform === "win32" && process.env.SystemRoot) {
          const kill = spawn(join(process.env.SystemRoot, "System32", "taskkill.exe"),
            ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          kill.once("error", () => child.kill());
          kill.once("exit", code => { if (code) child.kill(); });
        } else {
          try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill(); }
        }
      };
      signal.addEventListener("abort", stop, { once: true });
      child.once("error", () => fail(new Error("无法启动 Git，请确认已安装且可运行。")));
      child.once("close", code => {
        signal.removeEventListener("abort", stop);
        if (code === 0) done();
        else fail(new Error("Git 操作失败，请检查来源、读取权限和磁盘空间。"));
      });
    });
  }
  signal.throwIfAborted();
  return plan.target;
}
