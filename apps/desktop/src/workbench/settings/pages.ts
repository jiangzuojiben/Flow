import { House, Palette, LayoutGrid, Bot, UserRoundCog, CircleEllipsis, MessageSquare, Network, CalendarClock, Globe, Server, PanelLeft, SquareTerminal, GitBranch, Keyboard, Bell, LockKeyhole, Activity, Folders, CircleDashed } from "lucide-react";

export const pages = [
  { id: "general", title: "通用", icon: House, group: "", keywords: "本机 运行时 布局 项目 引导 向导 首次 版本 更新 升级 通道 稳定版 预发布 stable pre-release 检查更新" },
  { id: "appearance", title: "外观", icon: Palette, group: "", keywords: "主题 浅色 深色 跟随系统 明暗 窗口 缩放 字号 字体 界面字体 聊天字体 代码字体 终端字体 编辑器字号 导航栏 自动换行" },
  { id: "plugins", title: "插件", icon: LayoutGrid, group: "", keywords: "插件中心 安装 扩展 本机集成 MCP 智能体工具 Meshy 3D 模型 贴图 API Key 登录" },
  { id: "agents", title: "智能体", icon: Bot, group: "智能体", keywords: "打开方式 默认 权限 命令 参数 环境变量 聊天 终端 检测 安装 CLI 自动审批 休眠 模型" },
  { id: "providers", title: "AI 提供商账户", icon: UserRoundCog, group: "智能体", keywords: "登录 账户 环境变量 自动查询 余额 额度 配额" },
  { id: "bots", title: "机器人", icon: CircleEllipsis, group: "智能体", keywords: "Bots 角色 指令" },
  { id: "chat", title: "聊天与输入", icon: MessageSquare, group: "智能体", keywords: "发送 热键 快捷键 草稿 附件 预测消息 Tab 建议 补全 Side Question 旁聊 追问 默认智能体 模型 Agent" },
  { id: "teamwork", title: "编排", icon: Network, group: "智能体", keywords: "团队 协作 流水线" },
  { id: "workflows", title: "自动化", icon: CalendarClock, group: "智能体", keywords: "工作流 DAG" },
  { id: "browser", title: "浏览器", icon: Globe, group: "智能体", keywords: "网页 预览" },
  { id: "runtime", title: "本机运行时", icon: Server, group: "连接", keywords: "主机 连接 本机 事件" },
  { id: "proxy", title: "网络与代理", icon: Globe, group: "连接", keywords: "代理 proxy http https socks5 no_proxy clash v2ray 网络 连接 测速" },
  { id: "workspace", title: "工作区与输入", icon: PanelLeft, group: "工作区", keywords: "面板 布局 编辑器" },
  { id: "terminal", title: "终端", icon: SquareTerminal, group: "工作区", keywords: "终端字号 命令行 Flow CLI PATH 默认 Shell PowerShell pwsh CMD Git Bash 程序路径" },
  { id: "git", title: "Git 与代码审查", icon: GitBranch, group: "工作区", keywords: "源代码管理 变更" },
  { id: "shortcuts", title: "键盘快捷键", icon: Keyboard, group: "应用", keywords: "快捷键 快捷方式 按键" },
  { id: "notifications", title: "系统通知", icon: Bell, group: "应用", keywords: "后台 提醒 完成 需要输入 提问 审批 待决 静音 聚焦" },
  { id: "privacy", title: "隐私与安全", icon: LockKeyhole, group: "应用", keywords: "权限 草稿 附件 本地" },
  { id: "usage", title: "使用情况", icon: Activity, group: "底部", keywords: "用量 统计" },
  { id: "projects", title: "项目设置", icon: Folders, group: "底部", keywords: "添加项目 仓库" },
  { id: "checklist", title: "入门清单", icon: CircleDashed, group: "底部", keywords: "入门 引导 向导 首次" },
] as const;
export type Page = typeof pages[number]["id"];
