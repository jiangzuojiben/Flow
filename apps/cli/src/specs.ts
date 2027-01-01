import { kebab, methods, needsConfirmation, schemas, type Method } from "./contract.js";
import { methodSummary } from "./methods.js";

export type Kind = "boolean" | "string" | "number" | "json";
export interface Spec {
  path: string;
  summary: string;
  flags: Record<string, Kind>;
  args: string[];
  method?: Method;
  example?: string;
}

export const globals = {
  help: "boolean", version: "boolean", json: "boolean",
  server: "string", port: "number", "data-dir": "string", "timeout-ms": "number", timeout: "number",
} as const;

const switches = new Set(("yes all force fresh screen enter ctrl-c wait stream follow activate focus no-parent " +
  "fast no-fast confirm-full-access native-questions sample-suggestion running include-disabled include-directories " +
  "whole-word case-sensitive regex create-parents history-only staged stdin dry-run now queue interrupt no-wait local").split(" "));
const numbers = new Set("cols rows limit cursor idle-ms line column from to revision since control-version".split(" "));
const objects = new Set("images answers plan operation change payload".split(" "));
export function spec(path: string, summary: string, options = "", args = "", example?: string): Spec {
  const flags = Object.fromEntries<Kind>(options.split(" ").filter(Boolean).map(name =>
    [name, switches.has(name) ? "boolean" : numbers.has(name) ? "number" : objects.has(name) ? "json" : "string"]));
  return { path, summary, flags, args: args.split(" ").filter(Boolean), example };
}

export const selectors: Record<string, string> = {
  worktreeId: "worktree", projectId: "project", sessionId: "session", terminalId: "terminal", providerId: "agent",
};

const positions: Partial<Record<Method, string[]>> = {
  "plugin.catalog.inspect": ["source"], "plugin.catalog.add": ["source"], "plugin.catalog.remove": ["id"],
  "plugin.inspect": ["path"], "plugin.install": ["path"], "plugin.uninstall": ["id"],
  "plugin.enable": ["id"], "plugin.disable": ["id"], "plugin.settings": ["id"],
  "plugin.login": ["id"], "plugin.cancelLogin": ["id"], "plugin.disconnect": ["id"],
  "plugin.refresh": ["id"], "plugin.tools": ["id"], "plugin.logs": ["id"], "plugin.call": ["id", "tool"],
  "files.create": ["path"], "files.mkdir": ["path"], "files.rename": ["path", "name"],
  "files.check": ["path", "version"], "terminal.resize": ["terminal", "cols", "rows"],
  "worktree.switchBranch": ["branch"], "worktree.compare": ["source"], "worktree.stage": ["path"],
  "worktree.checkpoint": ["label"], "worktree.commit": ["message"], "session.images": ["message-id"],
  "session.rewind.preview": ["session", "message-id"], "session.turn": ["message-id"],
  "ticket.update": ["ticket-id"], "ticket.delete": ["ticket-id"], "ticket.claim": ["ticket-id"],
  "ticket.git.status": ["ticket-id"], "ticket.epic.git.status": ["epic-id"],
  "ticket.temp.delete": ["temp-ticket-id"], "ticket.temp.pushBranch": ["temp-ticket-id"],
  "ticket.temp.cleanup": ["temp-ticket-id"], "ticket.epic.delivery.inspect": ["epic-id"],
  "bot.delete": ["bot-id"], "plan.delete": ["plan-id"], "workflow.delete": ["workflow-id"],
  "team.room.send": ["room-id", "message"], "team.room.stop": ["room-id"], "team.room.delete": ["room-id"],
  "gate.resolve": ["gate-id", "option-id"], "workflow.run.start": ["workflow-id"],
  "workflow.graph.get": ["workflow-id"], "workflow.run.plan": ["workflow-id"],
  "workflow.graph.access": ["workflow-id"],
  "workflow.attempt.get": ["workflow-id", "attempt-id"],
  "workflow.history.list": ["workflow-id", "node-id"], "workflow.artifact.read": ["workflow-id", "artifact-id"],
  "workflow.graph.propose": ["workflow-id"], "workflow.graph.assist": ["workflow-id"],
  "workflow.graph.decide": ["workflow-id", "proposal-id"], "workflow.branch.create": ["workflow-id"],
  "workflow.run.cancel": ["run-id"], "team.tasks.get": ["run-id"],
};

export function rpcSpec(method: Method, path = "rpc " + method): Spec {
  const flags: Spec["flags"] = { "input-json": "json", "input-file": "string" };
  const schema = schemas[method];
  for (const [field, child] of Object.entries(schema.properties ?? {})) {
    if (field === "type") continue;
    flags[kebab(field)] = child.type === "number" || child.type === "boolean" || child.type === "string" ? child.type : "json";
    if (Object.hasOwn(selectors, field)) flags[selectors[field]] = "string";
  }
  if (needsConfirmation(method)) flags.yes = "boolean";
  return { path, method, summary: methodSummary[method], flags, args: positions[method] ?? [] };
}

const repo = "project repo";
const wt = "worktree " + repo;
const session = "session id";
const term = "terminal id";
const launch = "agent surface model effort fast no-fast bot policy confirm-full-access title";
const prompt = "prompt prompt-file stdin images image native-questions sample-suggestion wait stream";
const filter = "limit " + wt;
const custom = [
  spec("plugin create", "在指定目录创建一个可运行的本地插件，不覆盖清单", "path id name", "path",
    "flow plugin create ./prop-brief --name 道具简报"),
  spec("plugin validate", "离线校验 flow-plugin.json，显示清单与指纹", "path", "path"),
  spec("plugin update", "从原目录或已保存的插件源检查更新，传入 --approve 后应用", "id approve", "id"),
  spec("version", "显示 CLI 版本"),
  spec("cli path", "显示 Flow 命令的完整路径"),
  spec("cli status", "检查 Flow 命令与用户 PATH"),
  spec("cli install", "将当前 Flow CLI 目录加入 Windows 用户 PATH", "yes dry-run"),
  spec("cli uninstall", "从 Windows 用户 PATH 移除当前 Flow CLI 目录", "yes dry-run"),
  spec("status", "检查应用、服务与当前目录"),
  spec("doctor", "检查 Node.js、Git、Shell 与智能体"),
  spec("open", "打开桌面端并等待就绪，可指定项目目录", "path no-wait", "path", "flow open . --timeout 30"),
  spec("serve", "在前台运行本机 Flow 服务", "", "", "flow serve --port 4317"),
  spec("state", "读取工作台快照"),
  spec("events", "读取最近事件，或持续订阅", "limit since follow"),
  spec("agent-context", "输出全部命令、参数与 RPC 契约，离线可用"),
  spec("schema", "列出 RPC 方法或查看参数 JSON Schema", "method", "method"),
  spec("completion", "输出 PowerShell、Bash 或 Zsh 补全脚本", "shell", "shell"),
  spec("skills list", "列出内置操作指南"),
  spec("skills installed", "只读查找指定智能体可用的工作区技能", wt + " session agent"),
  spec("skills get", "读取内置操作指南", "name skill", "name"),
  ...[["install", "安装"], ["update", "更新"], ["uninstall", "移除"]].map(([verb, label]) =>
    spec("skills " + verb, label + "内置技能，保留用户修改", "skill all local agent dry-run yes", "skill",
      "flow skills " + verb + " flow-cli --local --dry-run")),
  spec("project list", "列出项目与本地文件夹"),
  spec("project show", "查看项目和所属工作区", repo, "project"),
  spec("project add", "导入 Git 仓库或文件夹", "path name", "path", "flow repo add . --json"),
  spec("project set", "更改项目名称", repo + " name", "project"),
  spec("project search-refs", "按名称搜索项目的本地分支", repo + " query limit", "query"),
  spec("project rm", "从 Flow 移除项目，保留磁盘目录", repo + " yes", "project"),
  spec("worktree list", "列出工作区，可按项目筛选", repo + " stage limit"),
  spec("worktree ps", "汇总各工作区的会话、终端与待审批项", repo + " stage limit"),
  spec("worktree show", "查看工作区详情", wt, "worktree"),
  spec("worktree current", "定位当前目录所属的工作区"),
  spec("worktree activate", "在桌面工作台打开工作区", wt, "worktree"),
  spec("worktree create", "创建隔离工作树，可同时启动智能体", repo +
    " name base-branch base-ref parent-worktree no-parent stage workspace-status comment activate focus " + launch + " " + prompt,
    "name", "flow worktree create --name fix --base-branch main --json"),
  spec("worktree set", "更新名称、批注或看板进度", wt + " name display-name stage workspace-status comment expected-stage", "worktree"),
  spec("worktree rm", "移除明确指定的工作树", wt + " yes force", "worktree"),
  spec("worktree diff", "查看工作区或未提交差异", wt + " scope", "worktree"),
  spec("agent installed", "列出可用的 Agent 与默认选项", "agent all include-disabled worktree"),
  spec("agent models", "查看智能体模型与推理强度", "agent worktree", "agent"),
  spec("agent quota", "查看配额，可主动刷新", "agent fresh"),
  spec("agent settings", "读取智能体配置，不包含环境变量值"),
  spec("agent refresh", "重新检测本地智能体"),
  spec("agent list", "列出聊天和原生 CLI 会话", filter + " agent running state"),
  spec("agent show", "查看会话、所在工作区及待处理交互", session, "id"),
  spec("agent launch", "创建聊天或原生终端，可发送首条消息", wt + " " + launch + " " + prompt + " activate focus",
    "", "flow agent launch --agent codex --prompt '检查改动' --wait --json"),
  spec("agent read", "读取会话消息，包括正在生成的内容", session + " limit", "id"),
  spec("agent send", "发送消息，返回可跟踪的请求 ID", session + " " + prompt + " text now queue interrupt yes turn-id retry-request", "id prompt",
    "flow agent send <id> '继续' --stream"),
  spec("agent wait", "等待指定回复，遇到审批、问题或超时返回当前状态", "request-id id stream", "request-id"),
  spec("agent receipt", "查询发送回执、排队状态和实际回复 ID", "request-id id session", "request-id"),
  spec("agent stop", "停止当前回合，可指定准确的请求 ID", session + " request-id", "id"),
  spec("agent rename", "重命名会话", session + " title name", "id title"),
  spec("agent switch", "在聊天和原生终端之间切换", session + " surface confirm-terminal-close", "id surface"),
  spec("agent activate", "在桌面端打开这个会话", session, "id"),
  spec("agent sync", "同步本机 CLI 会话记录", session, "id"),
  spec("agent queue", "查看待发列表或追加消息", session + " prompt prompt-file stdin request-id operation yes", "id prompt"),
  spec("agent fork", "从已有回复分叉聊天", session + " message-id request-id history-only retry-token", "id"),
  spec("agent rm", "删除指定会话", session + " yes", "id"),
  spec("approval list", "列出审批与提问", "session"),
  spec("approval respond", "选择一项审批决定", "id option", "id option"),
  spec("approval answer", "用 JSON 字符串数组的数组回答问题", "id answers", "id answers"),
  spec("search", "搜索聊天和讨论室消息", "query limit", "query"),
  spec("terminal list", "列出终端", wt + " running limit"),
  spec("terminal show", "读取终端元数据", term, "terminal"),
  spec("terminal create", "在工作区创建终端", wt + " shell command title cols rows activate focus"),
  spec("terminal split", "在桌面端拆分一个终端", term + " shell command title direction", "terminal"),
  spec("terminal switch", "在桌面端切换到指定终端", term, "terminal"),
  spec("terminal rename", "重命名终端", term + " title name", "terminal title"),
  spec("terminal read", "读取增量日志或还原屏幕", term + " screen cursor limit", "terminal"),
  spec("terminal send", "输入文本、回车或 Ctrl+C", term + " text text-file stdin enter ctrl-c interrupt", "terminal text"),
  spec("terminal wait", "等待退出、空闲或指定输出", term + " for text cursor idle-ms", "terminal"),
  spec("terminal close", "关闭终端", term + " yes", "terminal"),
  spec("ports", "列出工作区启动的本地服务", wt + " fresh"),
  spec("file list", "列出工作区文件", wt + " include-directories"),
  spec("file read", "读取文件及版本号", wt + " path", "path"),
  spec("file diff", "查看单文件差异，--staged 仅读取暂存部分", wt + " path staged scope focus", "path"),
  spec("file open", "在桌面编辑器打开文件，--focus 切换到该文件", wt + " path line column focus", "path"),
  spec("file open-changed", "打开改动文件，支持 edit、diff 或 both 模式", wt + " mode limit focus",
    "", "flow file open-changed --mode diff --focus"),
  spec("file search", "搜索工作区文件内容", wt + " query case-sensitive whole-word regex include exclude", "query"),
  spec("file write", "按版本更新文本", wt + " path text text-file stdin file-version", "path"),
  spec("review list", "列出当前工作区批注", wt),
  spec("review add", "为文件指定行添加评审意见", wt + " id path line from to text text-file stdin", "path text"),
  spec("review edit", "修改指定版本的评审意见", wt + " id revision text text-file stdin", "id text"),
  spec("review rm", "移除指定版本的评审意见", wt + " id revision yes", "id"),
  spec("room read", "读取讨论室消息", "room-id limit", "room-id"),
  spec("plan export", "导出决策记录", "plan-id", "plan-id"),
  spec("orchestration dispatch", "按分派计划启动多智能体任务", wt + " plan plan-file"),
  spec("orchestration show", "读取分派详情和各次尝试", "run-id", "run-id"),
  spec("orchestration task-list", "列出一次分派中的任务", "run-id", "run-id"),
  spec("orchestration wait", "等待分派结束或暂停", "run-id", "run-id"),
  spec("orchestration pause", "暂停派发后续任务", "run-id control-version", "run-id"),
  spec("orchestration resume", "继续派发后续任务", "run-id control-version", "run-id"),
  spec("orchestration cancel", "停止整次分派", "run-id control-version yes", "run-id"),
  spec("orchestration retry-unfinished", "重试本次分派未完成的任务", "run-id control-version", "run-id"),
  spec("orchestration stop", "停止指定任务", "run-id task-id attempt-id control-version yes", "run-id task-id"),
  spec("orchestration retry", "重试指定任务", "run-id task-id attempt-id control-version", "run-id task-id"),
  spec("browser open", "在工作区内置浏览器中打开网址", wt + " url", "url"),
  spec("browser list", "列出工作区的浏览器标签页", wt),
  spec("browser wait", "等待当前或指定标签页加载完成", wt + " tab", "tab"),
  ...["reload", "back", "forward", "close", "screenshot", "switch"].map(action =>
    spec("browser " + action, "操作内置浏览器标签页 · " + action, wt + " tab" + (action === "screenshot" ? " output" : ""), "tab")),
];

export const lists = {
  "ticket list": "teamTickets", "ticket epic list": "ticketEpics", "ticket temp list": "localTempTickets",
  "plan list": "plans", "workflow list": "workflows", "workflow run list": "workflowRuns",
  "bot list": "roleBots", "room list": "teamRooms", "pipeline list": "teamPipelines",
  "gate list": "decisionGates", "ui-review list": "uiReviewItems", "orchestration list": "dispatches",
  "team hub status": "teamHub",
} as const;
const sections: Record<keyof typeof lists, string> = {
  "ticket list": "正式单", "ticket epic list": "母单", "ticket temp list": "Demo 单", "plan list": "计划",
  "workflow list": "工作流", "workflow run list": "工作流执行记录", "bot list": "角色 Bot", "room list": "讨论室",
  "pipeline list": "协作流水线", "gate list": "决策请求", "ui-review list": "界面评审",
  "orchestration list": "任务分派", "team hub status": "协作中心连接状态",
};
export const showRecords = new Map<string, (typeof lists)[keyof typeof lists]>();
for (const path of Object.keys(lists) as (keyof typeof lists)[]) {
  custom.push(spec(path, (path.endsWith("list") ? "列出" : "查看") + sections[path],
    path === "team hub status" ? "" : path === "bot list" ? "limit" : filter));
  if (path.endsWith("list") && path !== "orchestration list") {
    const show = path.slice(0, -4) + "show";
    showRecords.set(show, lists[path]);
    custom.push(spec(show, "读取指定" + sections[path] + "详情", "id", "id"));
  }
}

export const aliases: Record<string, string> = {
  "plugin catalog rm": "plugin catalog remove", "plugin check": "plugin validate",
  "diagnostics memory": "system memory",
  "orchestration run-list": "orchestration list", "orchestration run-show": "orchestration show",
  "orchestration gate-list": "gate list",
  repo: "project", workspace: "worktree", chat: "agent", "project import": "project add",
  "worktree update": "worktree set", "worktree remove": "worktree rm", "worktree new": "worktree create",
  "project remove": "project rm", "session list": "agent list", "session read": "agent read",
  "session show": "agent show", "session wait": "agent wait", "agent abort": "agent stop",
  "terminal new": "terminal create", "terminal set-pane-title": "terminal rename",
  "terminal focus": "terminal switch",
  "agent images": "session images", "agent update": "session update", "agent delete": "agent rm",
  "room create": "team room create", "room send": "team room send", "room stop": "team room stop",
  "room rm": "team room delete", "pipeline start": "team pipeline start", "review remove": "review rm",
  "worktree switch": "worktree switch-branch", "worktree status": "worktree index",
  "agent approvals": "approval list", "search messages": "search", "messages search": "search",
  "orchestration get": "orchestration show", "file create": "files create", "file mkdir": "files mkdir",
  "file rename": "files rename", "file check": "files check", "agent discover": "agents discover",
};
export const registry = new Map(custom.map(item => [item.path, item]));
for (const method of methods) {
  const path = kebab(method).replaceAll(".", " ");
  if (!registry.has(path) && !Object.hasOwn(aliases, path)) registry.set(path, rpcSpec(method, path));
}
