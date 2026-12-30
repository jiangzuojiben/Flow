import { stripVTControlCharacters } from "node:util";
import { progressLabels, type TurnProgress } from "@flow/shared";
import type { Args } from "./args.js";
import { kebab, methods, schemas, version } from "./contract.js";
import { methodSummary } from "./methods.js";
import { aliases, globals, registry, type Spec } from "./specs.js";
import { objectValue } from "./errors.js";

const groups: Record<string, string> = {
  plugin: "插件、Meshy 连接与工具调用",
  cli: "命令行位置与用户 PATH",
  project: "项目和本地文件夹", worktree: "工作区、Git、预览与合并", agent: "智能体、聊天和原生 CLI",
  agents: "模型、偏好与配额接口", terminal: "终端、输入输出和等待", session: "会话接口、分叉和回退",
  file: "文件、编辑器与搜索", files: "工作区文件接口", review: "行内评审", delivery: "测试、拉取请求与交付",
  browser: "内置浏览器", approval: "提问与审批", plan: "计划、评议和导出", workflow: "工作流与运行记录",
  bot: "角色 Bot", team: "团队、协作与分派", ticket: "单子、母单与交付", gate: "决策", room: "讨论室",
  orchestration: "多智能体分派和等待", "ui-review": "界面评审", skills: "发现、安装和更新离线技能",
  rpc: "直接调用 Flow 接口", services: "本机服务", system: "环境预检、事件和内存诊断", desktop: "桌面端导航", pipeline: "协作流水线",
};

const guidance: Record<string, string> = {
  "plugin call": "先用 flow plugin tools <插件> --json 查看参数。传输本地文件请指定 --worktree。\n" +
    "示例  flow plugin call meshy get_balance --json\n" +
    "付费与传输操作需在 Flow 桌面端逐次确认。超时请先查任务和调用记录，避免重复扣费。",
  "plugin install": "先运行 flow plugin inspect <目录或 catalog: 引用> --json，核对清单和权限后传 --approve <fingerprint>。",
  "plugin catalog add": "先用 flow plugin catalog inspect <目录或 HTTPS 地址> --json 检查插件源，再指定 --approve <fingerprint>。",
  "plugin settings": "切换 Meshy 站点会移除原凭据，需要 --yes。禁用工具用 --blocked-tools 指定 JSON 数组。",
  "agent launch": "聊天用 --surface chat，原生 CLI 用 --surface terminal。--focus 在桌面端打开。\n" +
    "聊天输入可用 --prompt、--prompt-file 或 --stdin，图片可用 --image <文件> 或 --images <JSON 数组>。",
  "agent send": "会话忙碌时自动排队。--queue 追加待发消息，--now 向支持补充输入的回合发送。\n" +
    "--retry-request <请求ID或回执令牌> 只查询该消息的原回执，不会再次发送。",
  "agent wait": "指定助手回复的 requestId。timed_out 和 needs_input 后可继续等待原请求。",
  "agent list": "可按 --state working、waiting、blocked、done 或 failed 筛选。",
  "terminal read": "--screen 还原可见文本。增量读取用 --cursor <上次的 nextCursor>，不能与 --screen 同用。",
  "terminal wait": "--for exit 等待退出，output 配合 --text，idle 等待输入和输出静默，tui-idle 等待屏幕稳定。",
  "file write": "先用 flow file read <路径> --json 读取 result.file.version。保存时用 --file-version 指定该版本。",
  "worktree create": "--base-branch 决定 Git 起点。--parent-worktree 设置父级，--no-parent 表示无父级。",
  "open": "默认等待桌面端就绪，指定目录时还会等待选中对应工作区。--no-wait 在启动进程后立即返回。",
  ...Object.fromEntries(["install", "update", "uninstall"].map(verb => ["skills " + verb,
    "默认使用用户的 .agents/skills。--local 使用当前目录。--agent 可指定 codex、antigravity 等目标，多个目标用逗号分隔。\n" +
    "--dry-run 预览文件，--yes 确认执行。更新和移除只处理由 Flow 安装并保持原样的技能。"])),
};

function usage(spec: Spec) {
  return ["flow", spec.path, ...spec.args.map(arg => "[<" + arg + ">]"), "[选项]"].join(" ");
}

export function discovery() {
  return { name: "flow", version, globals, commands: [...registry.values()].map(s => ({ ...s, usage: usage(s) })),
    aliases, rpc: { usage: "flow rpc <method> [--input-json <JSON> | --input-file <文件或 ->]", schemas } };
}

export function help(args: Args) {
  const spec = args.spec;
  if (spec) {
    const schema = spec.method ? schemas[spec.method] : undefined;
    const hints = guidance[spec.path];
    const details = { ...spec, usage: usage(spec), globals, schema, hints };
    if (args.bool("json")) return details;
    const options = Object.entries(spec.flags).map(([name, kind]) => {
      const field = Object.entries(schema?.properties ?? {}).find(([key]) => kebab(key) === name)?.[1];
      return "  --" + name + (field?.enum ? " <" + field.enum.join("|") + ">" :
        kind === "boolean" ? "" : kind === "json" ? " <JSON>" : kind === "number" ? " <数字>" : " <值>");
    });
    return [spec.summary, "", usage(spec), ...options, "",
      schema && "必填字段  " + (schema.required?.filter(p => p !== "type").join("、") || "无"),
      schema && "完整格式  flow schema " + spec.method, hints, spec.example && "示例  " + spec.example,
      spec.flags.stream && "--stream 连续显示本轮进度，配合 --json 时每行一个 JSON 对象。",
      spec.flags.worktree && "工作区可用 id:<ID>、path:<路径>、name:<名称>、branch:<分支>、current（所在目录）或 active（桌面选择）。",
      spec.path === "agent send" ? "打断回合时需要 --interrupt --turn-id <ID> --yes。" :
        spec.path === "terminal send" ? "--interrupt 或 --ctrl-c 向终端发送 Ctrl+C，不能与文本或 --enter 同用。" :
        spec.path === "agent queue" || ["session.queue", "review.notes", "team.tasks.control"].includes(spec.method ?? "") ?
          "移除、打断或取消操作需要 --yes 确认。" :
        spec.flags.yes && "执行前需要 --yes 确认。",
      "布尔参数可用 --选项=false 显式关闭。--timeout 按秒计算，--timeout-ms 按毫秒计算。",
      "全局选项  --json  --server <本机地址>  --port <端口>  --data-dir <目录>  --timeout-ms <毫秒>  --help",
    ].filter(line => typeof line === "string").join("\n");
  }
  const prefix = args.path ? args.path + " " : "";
  const commands = new Map<string, string>();
  for (const item of registry.values()) {
    if (!item.path.startsWith(prefix)) continue;
    const rest = item.path.slice(prefix.length);
    const name = prefix ? rest : rest.split(" ")[0];
    if (!commands.has(name)) commands.set(name, rest === name ? item.summary : groups[name] ?? "");
  }
  if (!prefix) commands.set("rpc", groups.rpc);
  for (const [alias, path] of Object.entries(aliases)) {
    if (!alias.startsWith(prefix) || prefix && !alias.includes(" ")) continue;
    const name = alias.slice(prefix.length);
    if (prefix && !commands.has(name)) commands.set(name, "同 flow " + path);
    if (!prefix && alias.includes(" ") && !commands.has(alias.split(" ")[0]))
      commands.set(alias.split(" ")[0], "参见 flow " + path);
  }
  if (args.path === "rpc") for (const method of methods) commands.set(method, methodSummary[method]);
  if (args.bool("json")) return { name: "flow", version, path: args.path, commands: Object.fromEntries(commands), globals, aliases };
  return ["Flow " + version + (args.path ? "  ·  " + args.path : "  ·  本地工作台"),
    "", "flow " + prefix + "<命令> [选项]", "", ...[...commands].map(([name, note]) => "  " + name.padEnd(24) + note),
    "", "使用 flow " + prefix + "<命令> --help 查看选项。--json 输出机器可读结果。",
    !prefix ? "常用别名  repo → project  ·  workspace → worktree  ·  chat → agent\n" +
      "快速开始  flow status  ·  flow repo add .  ·  flow agent installed  ·  flow skills get flow-cli" : "",
  ].join("\n").trimEnd();
}

const plain = (text: string) => stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");

export function frame(value: object, json: boolean, description: string, stdout = false) {
  if (json) process.stdout.write(JSON.stringify(value) + "\n");
  else if (stdout) process.stdout.write(plain(description));
  else process.stderr.write(plain(description) + "\n");
}

function list(items: unknown[]) {
  if (!items.length) return "暂无记录";
  if (items.every(row => typeof row === "string")) return items.join("\n");
  if (!items.every(objectValue)) return JSON.stringify(items, null, 2);
  const keys = ["id", "name", "title", "branch", "status", "state", "stage", "surface", "providerId", "installed",
    "default", "enabled", "version", "path", "repoPath", "running", "terminals", "sessions", "approvals",
    "host", "port", "line", "preview", "url", "revision", "text", "priority", "planType", "usedPercent", "seq", "type"];
  const fields = keys.filter(k => items.some(row => row[k] !== undefined && typeof row[k] !== "object"));
  if (!fields.length) return JSON.stringify(items, null, 2);
  return [fields.join("\t"), ...items.map(row => fields.map(k =>
    String(row[k] ?? "").replace(/[\r\n\t]+/g, " ")).join("\t"))].join("\n");
}

function render(args: Args, value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return list(value);
  if (!objectValue(value)) return JSON.stringify(value, null, 2) ?? "";
  if (args.path === "status" && objectValue(value.runtime)) {
    const r = value.runtime;
    if (!r.running) return "Flow 服务未连接  " + r.url + "\n启动服务  " + value.hint;
    const current = objectValue(value.current) ? value.current : undefined;
    const active = objectValue(value.active) ? value.active : undefined;
    return [
      "Flow CLI " + value.cliVersion + "  ·  服务 " + r.version + "  ·  " +
        (r.desktop === undefined ? "桌面状态未知" : r.desktop ? "桌面已连接" : "独立服务"),
      "服务地址  " + r.url + "  ·  PID " + r.pid,
      "数据目录  " + r.dataDir,
      "当前目录  " + (current?.path ?? "未关联工作区"),
      active && "桌面选择  " + active.name + "  ·  " + active.path,
      [value.projects + " 个项目", value.worktrees + " 个工作区", value.sessions + " 个会话",
        value.running + " 个执行中", value.approvals + " 个待处理交互", value.terminals + " 个终端"].join("  ·  "),
      !r.cliProtocol && "此服务版本较早。使用实时等待和桌面操作前，请先更新并重启 Flow。",
    ].filter(Boolean).join("\n");
  }
  if (args.path === "agent installed" && Array.isArray(value.agents)) {
    return list(value.agents.filter(objectValue).map(a => ({
      id: a.id, name: a.displayName, status: !a.installed ? "未安装" : !a.enabled && a.enabled !== undefined ? "已禁用" :
        a.default ? "默认" : "可用", version: a.version,
    })));
  }
  if ((args.path === "agent launch" || args.path === "agent send") && value.sessionId && !value.outcome) {
    return [
      "会话  " + value.sessionId,
      value.replayed && "已读取原回执",
      value.queuedId && "待发  " + value.queuedId + (value.delivery ? "  ·  " + value.delivery : ""),
      objectValue(value.terminal) && "终端  " + value.terminal.id + "\n查看  flow terminal read " + value.terminal.id + " --screen",
      value.requestId && "请求  " + value.requestId + "\n跟踪  flow agent wait " + value.requestId + " --stream",
    ].filter(Boolean).join("\n");
  }
  if (args.path === "terminal read") return String(value.data);
  if (args.path.startsWith("skills ") && Array.isArray(value.files)) {
    const verbs: Record<string, string> = { create: "安装", update: "更新", remove: "移除", missing: "未安装",
      current: "已是当前版本", conflict: "已修改，将保留" };
    return [value.dryRun ? "预览 · 未写入" : "已修改 " + value.changed + " 个文件",
      ...value.files.filter(objectValue).map(item => verbs[String(item.action)] + "  " + item.file)].join("\n");
  }
  if (args.path === "skills installed" && Array.isArray(value.skills)) {
    const skills = value.skills.filter(objectValue).map(s => [s.token, s.source, s.description].filter(Boolean).join("  ·  "));
    return [value.providerId, ...skills.length ? skills : ["未检测到工作区技能"], value.partial && "部分目录未能读取"].filter(Boolean).join("\n");
  }
  if (args.path === "system memory" && objectValue(value.server) && Array.isArray(value.terminals)) {
    const mb = (n: unknown) => (Number(n) / 1024 / 1024).toFixed(1) + " MiB";
    return [
      "服务 PID " + value.server.pid + "  ·  驻留内存 " + mb(value.server.rss) +
        "  ·  已用堆内存 " + mb(value.server.heapUsed) + " / " + mb(value.server.heapTotal),
      ...value.terminals.filter(objectValue).map(t => "终端 " + t.id + "  ·  缓存 " + t.scrollbackBytes + " 字节"),
    ].join("\n");
  }
  if (args.path === "events" && Array.isArray(value.events)) return list(value.events);
  if (args.path === "agent models" && Array.isArray(value.agents)) {
    return value.agents.filter(objectValue).map(agent => {
      const options = Array.isArray(agent.models) ? agent.models.filter(objectValue).map(model =>
        [model.id, model.id === agent.defaultModel && "(默认)", Array.isArray(model.efforts) && model.efforts.join(", ")].filter(Boolean).join("  ")) : [];
      return [agent.providerId, ...options.length ? options : [agent.defaultModel ?? "暂无已检测的模型"]].join("\n  ");
    }).join("\n\n") || "暂无记录";
  }
  if (args.path === "approval list" && Array.isArray(value.approvals) && value.approvals.length) return JSON.stringify(value.approvals, null, 2);
  if (args.path === "file read" && objectValue(value.file)) return String(value.file.text);
  if (Array.isArray(value.opened)) return ["已打开 " + value.opened.length + " 个标签" +
    (value.total !== undefined ? "  ·  共 " + value.total + " 个改动文件" : ""), ...value.opened].join("\n");
  if (args.path === "file diff") return [value.patch || "未找到该文件的差异", value.truncated && "差异已截断"].filter(Boolean).join("\n");
  if (args.path === "worktree diff" && objectValue(value.diff)) return String(value.diff.error || value.diff.unifiedDiff || "无差异");
  if (args.path === "agent read" && Array.isArray(value.messages))
    return value.messages.filter(objectValue).map(m => [m.role + " · " + m.status + " · " + m.id, progressLabels[m.progress as TurnProgress], m.thinking,
      ...Array.isArray(m.toolEvents) ? m.toolEvents.filter(objectValue).map(t => "  [" + t.status + "] " + t.summary) : [],
      m.content].filter(Boolean).join("\n")).join("\n\n") || "暂无消息";
  if (objectValue(value.message) && value.outcome && value.requestId) {
    const text = args.bool("stream") ? "" : value.message.content;
    const approvals = Array.isArray(value.approvals) && value.approvals.length ? JSON.stringify(value.approvals, null, 2) : "";
    return [text, approvals, String(value.outcome) + " · " + value.requestId + " · " + value.sessionId].filter(Boolean).join("\n");
  }
  const [rows] = Object.values(value);
  if (Object.keys(value).length === 1 && Array.isArray(rows) && args.path !== "schema" && !args.path.startsWith("rpc "))
    return list(rows);
  return JSON.stringify(value, null, 2);
}

export function output(args: Args, value: unknown) {
  if (args.bool("json")) process.stdout.write(JSON.stringify({ ok: true, result: value }) + "\n");
  else {
    if (args.bool("stream")) process.stdout.write("\n");
    process.stdout.write(plain(render(args, value)) + "\n");
  }
}
