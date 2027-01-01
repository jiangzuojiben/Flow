import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { OpenCvMetrics, PixelRect } from "@flow/shared";

const script = resolve(import.meta.dirname, "../../../assets/workflow/opencv_measure.py");
const setup = "需要 Python 3、opencv-python-headless 和 numpy。可用 FLOW_OPENCV_PYTHON 指定解释器绝对路径，重启 Flow 后重新预演。";
const errors = new Map(Object.entries({
  dependencies: "无法加载 OpenCV 或 NumPy。" + setup,
  codec: "当前 OpenCV 无法处理 PNG，请检查安装。",
  baseline: "基准图无法解码或尺寸超限。请使用静态 PNG、JPEG 或 WebP，单边 ≤ 8192，总像素 ≤ 9,437,184。",
  candidate: "候选图无法解码或尺寸超限。请使用静态 PNG、JPEG 或 WebP，单边 ≤ 8192，总像素 ≤ 9,437,184。",
  animated: "不支持动图，请导出单帧截图。",
  ignore: "忽略区域超出图像边界或格式无效，请检查坐标和宽高。",
  empty: "忽略区域覆盖了全部像素，无法验收。",
  encode: "差异图或掩码超出归档限制，请降低截图分辨率。",
  params: "输入过大或通道容差无效。",
  measure: "OpenCV 无法完成测量，请检查图片与运行环境。",
}));

export interface MeasurementRequest {
  baseline: string;
  candidate: string;
  tolerance: number;
  ignore: PixelRect[];
}
interface WorkerReply {
  engine?: string;
  error?: string;
  metrics?: OpenCvMetrics;
  diff?: string;
  mask?: string;
}

// Resolve before spawn. No project cwd, shell, graph-provided command, arguments or file paths.
async function python() {
  const configured = process.env.FLOW_OPENCV_PYTHON?.trim();
  const windows = process.platform === "win32";
  const paths = (process.env.PATH ?? "").split(delimiter).map(path => path.replace(/^"|"$/g, ""))
    .filter(path => isAbsolute(path) && resolve(path) !== process.cwd() &&
      !/(?:^|[\\/])(?:WindowsApps|node_modules)(?:[\\/]|$)/i.test(path));
  const names = windows ? ["python.exe", "python3.exe"] : ["python3", "python"];
  const candidates = configured ? [configured] : paths.flatMap(path => names.map(name => join(path, name)));
  for (const path of candidates) {
    if (!isAbsolute(path) || windows && !/^[a-z]:[\\/].*\.exe$/i.test(path)) continue;
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return path;
    } catch { /* Try the next PATH entry, but never silently ignore an explicit override. */ }
  }
  throw new Error("未找到可用的 Python。" + setup);
}

async function invoke(signal: AbortSignal, input?: MeasurementRequest): Promise<WorkerReply> {
  signal.throwIfAborted();
  const executable = await python();
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "PATH", "LANG", "LC_ALL"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const reply = await new Promise<WorkerReply>((resolveReply, reject) => {
    const child = spawn(executable, ["-I", "-B", script, ...(input ? [] : ["--probe"])], {
      cwd: dirname(script), env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    function stop(reason: Error) {
      failure ??= reason;
      if (child.pid && !child.killed) child.kill("SIGKILL");
    }
    const abort = () => stop(signal.reason);
    const timer = setTimeout(() => stop(new Error("OpenCV " + (input ? "测量" : "环境检查") + "超时。")), input ? 60_000 : 15_000);
    signal.addEventListener("abort", abort, { once: true });
    child.on("error", () => stop(new Error("无法启动 Python。" + setup)));
    // An unavailable import can close the input pipe before the host finishes sending images.
    child.stdin.on("error", () => {});
    child.stdout.on("error", () => stop(new Error("读取 OpenCV 输出失败。")));
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > (input ? 17 * 1024 * 1024 : 4096)) stop(new Error("OpenCV 输出超限。"));
      else chunks.push(chunk);
    });
    child.once("close", code => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (failure) return reject(failure);
      if (code !== 0) return reject(new Error("OpenCV 进程异常退出。" + setup));
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
        resolveReply(value);
      } catch { reject(new Error("无法解析 OpenCV 结果。")); }
    });
    child.stdin.end(input ? JSON.stringify(input) : undefined);
  });
  signal.throwIfAborted();
  if (reply.error !== undefined) throw new Error(errors.get(reply.error) ?? "OpenCV 返回未知错误。");
  return reply;
}

// Decode one pair at a time, even when several graphs run concurrently.
let tail = Promise.resolve();
function queued(signal: AbortSignal, input?: MeasurementRequest) {
  const task = tail.then(() => invoke(signal, input));
  tail = task.then(() => {}, () => {});
  return task;
}

export function isOpenCvEngine(value: unknown): value is string {
  return typeof value === "string" && /^OpenCV [a-z\d.+_-]{1,48} \/ NumPy [a-z\d.+_-]{1,48}$/i.test(value);
}

export async function probeOpenCv(signal: AbortSignal) {
  const { engine } = await queued(signal);
  if (!isOpenCvEngine(engine)) throw new Error("无法识别 OpenCV 环境。" + setup);
  return engine;
}

export async function measureImages(signal: AbortSignal, input: MeasurementRequest) {
  const result = await queued(signal, input);
  if (!result.metrics) throw new Error("OpenCV 未返回测量数据。");
  return { metrics: result.metrics, diff: result.diff, mask: result.mask };
}
