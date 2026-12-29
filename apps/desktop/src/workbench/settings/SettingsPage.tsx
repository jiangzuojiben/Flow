import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  Activity, ArrowLeft, Bell, Bot, CalendarClock, Check, ChevronRight, CircleDashed, CircleEllipsis, CircleUserRound,
  ClipboardCheck, Ellipsis, FileStack, Folder, Folders, GitBranch, Globe, House, Keyboard, LayoutGrid, LockKeyhole, MessageSquare,
  Network, Palette, PanelLeft, Search, Server, Settings2, Sparkles, SquareTerminal, UserRoundCog, X,
} from "lucide-react";
import { AGENT_CATALOG, agentNames, type AgentProviderId } from "@flow/shared";
import { UpdateAction, UpdateDetails, UpdateProgress, useAppUpdate } from "../AppUpdates";
import { useFlowStore } from "../../store/useFlowStore";
import { addProject, desk, flow, newBrowser, newTerminal, report, show } from "../actions";
import { useDesk, defaults } from "../desk";
import { Action, AgentIcon, Avatar, IconButton, Popup } from "../ui";
import { navigation } from "../Sidebar";
import { TerminalShellSettings } from "../TerminalShells";
import { matchShortcut } from "../keybindings";
import { SideQuestionModel } from "../SideQuestionPopover";
import { inputMethodActive } from "../inputMethod";
import { ShortcutSettings } from "./ShortcutSettings";
import { AgentsPage, ToggleRow, type AgentFocus } from "./AgentsPage";
import { AppearancePage, FontRow, SizeRow } from "./AppearancePage";
import { DraftReadWarning, DraftWarning } from "../DraftWarning";
import { useDraftStatus } from "../promptDrafts";
import "./settings.css";

const pages = [
  { id: "general", title: "通用", icon: House, group: "", keywords: "本机 运行时 布局 项目 引导 向导 首次 版本 更新 升级 通道 稳定版 预发布 stable pre-release 检查更新" },
  { id: "appearance", title: "外观", icon: Palette, group: "", keywords: "主题 浅色 深色 跟随系统 明暗 窗口 缩放 字号 字体 界面字体 聊天字体 代码字体 终端字体 编辑器字号 导航栏 自动换行" },
  { id: "plugins", title: "插件", icon: LayoutGrid, group: "", keywords: "扩展 本机集成 ACP 适配器 接口" },
  { id: "agents", title: "智能体", icon: Bot, group: "智能体", keywords: "打开方式 默认 权限 命令 参数 环境变量 聊天 终端 检测 安装 CLI 自动审批 休眠 模型" },
  { id: "providers", title: "AI 提供商账户", icon: UserRoundCog, group: "智能体", keywords: "登录 账户 环境变量 自动查询 余额 额度 配额" },
  { id: "bots", title: "机器人", icon: CircleEllipsis, group: "智能体", keywords: "Bots 角色 指令" },
  { id: "chat", title: "聊天与输入", icon: MessageSquare, group: "智能体", keywords: "发送 热键 快捷键 草稿 附件 预测消息 Tab 建议 补全 Side Question 旁聊 追问 默认智能体 模型 Agent" },
  { id: "teamwork", title: "编排", icon: Network, group: "智能体", keywords: "团队 协作 流水线" },
  { id: "workflows", title: "自动化", icon: CalendarClock, group: "智能体", keywords: "工作流 DAG" },
  { id: "browser", title: "浏览器", icon: Globe, group: "智能体", keywords: "网页 预览" },
  { id: "runtime", title: "本机运行时", icon: Server, group: "连接", keywords: "主机 连接 本机 事件" },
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
type Page = typeof pages[number]["id"];
const groups = [...new Set(pages.map(p => p.group))].filter(g => g !== "底部");
const close = () => show(null);
const leave = (action: () => void) => { close(); action(); };

const agentSections = [
  ["surface", "智能体打开方式", "聊天 终端 CLI"],
  ["defaults", "默认智能体", "新智能体 默认值"],
  ["permission", "权限", "只读 审批 自动审批 完全访问 请求批准"],
  ["installed", "已安装", "刷新 检测 发现 启用 停用"],
  ["available", "可安装", "安装说明 下载"],
  ["updates", "智能体 CLI 更新", "更新提醒 检查更新 npm 版本 升级"],
  ["behavior", "智能体行为", "标签页 标题 休眠 屏幕 常亮 隔离 工作树 连跑 完全访问 EPERM 子进程 Codex 终端 共享服务 提醒 --no-daemon"],
  ["cache", "提示缓存计时器", "缓存 倒计时 时长 cache"],
] as const;
const agentFields = [
  ["命令", "可执行文件 路径", '[aria-label="命令"]'],
  ["检查版本", "version", ".agent-program button"],
  ["启动参数", "额外参数 args", '[aria-label="启动参数"]'],
  ["环境变量", "env 变量值", ".agent-field .pref-line button"],
  ["默认模型", "模型 model", '[aria-label="默认模型"]'],
  ["推理强度", "思考 effort", ".agent-default-model select"],
  ["权限", "审批 只读", ".permission-select"],
] as const;

function SettingsHeader({ onGo }: { onGo: (page: Page) => void }) {
  return <header className="settings-titlebar title-drag native-inset">
    <Popup label="设置菜单" trigger={<Ellipsis/>}>
      <Action icon={<ArrowLeft/>} onClick={close}>返回应用</Action>
      <Action icon={<Bot/>} onClick={() => onGo("agents")}>智能体</Action>
      <Action icon={<Keyboard/>} onClick={() => onGo("shortcuts")}>键盘快捷键</Action>
    </Popup>
    <button className="flow-mark" aria-label="返回 Flow" onClick={close}>
      <svg viewBox="0 0 28 20" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="2.1">
        <path d="M2 15h5c6 0 6-10 12-10h6M6 18h4c6 0 6-10 12-10h1M5 11h2c5 0 5-9 11-9"/>
      </svg>
    </button>
  </header>;
}

function SettingsRail({ onGo }: { onGo: (page: Page) => void }) {
  const unread = useFlowStore(s => s.snapshot.decisionGates.some(g => g.status === "needs_you") || !!s.snapshot.agentApprovals?.length);
  return <nav className="rail settings-rail" aria-label="应用工具">
    {navigation.map(({ key, icon: Icon, label }) =>
      <IconButton key={key} label={label} onClick={() => leave(() => flow().setActiveNav(key))}>
        <Icon strokeWidth={1.7}/>{key === "inbox" && unread && <span className="unread"/>}
      </IconButton>)}
    <Popup label="更多工具" trigger={<Ellipsis/>}>
      <Action icon={<FileStack/>} onClick={() => show({ type: "search", scope: "chats" })}>会话历史</Action>
      <Action icon={<Keyboard/>} onClick={() => onGo("shortcuts")}>键盘快捷键</Action>
    </Popup>
    <div className="spacer"/>
    <IconButton label="使用情况" onClick={() => onGo("usage")}><span className="account">F</span></IconButton>
  </nav>;
}

export function SettingsPage({ target, initialPage }: { target?: AgentProviderId; initialPage?: Page }) {
  const [page, setPage] = useState<Page>(initialPage ?? "agents");
  const [focus, setFocus] = useState<AgentFocus | undefined>(() => target ? { id: target } : undefined);
  const [projectId, setProjectId] = useState<string>();
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLElement>(null);
  const snap = useFlowStore(s => s.snapshot);
  const rail = useDesk(s => s.prefs.rail);
  const project = snap.projects.find(p => p.id === projectId);
  const title = page === "projects" && project ? project.name : pages.find(p => p.id === page)!.title;
  const checklist = [
    { text: "打开项目", done: snap.projects.length > 0, go: () => leave(() => report(addProject())) },
    { text: "检测本机智能体", done: snap.installedAgents.some(a => a.installed && a.providerId !== "mock"), go: () => go("agents") },
    { text: "选择智能体偏好", done: !!snap.agentSettings?.revision, go: () => go("agents") },
    { text: "打开智能体会话", done: !!snap.agentSessions.length, go: close },
  ];
  useLayoutEffect(() => {
    root.current?.focus({ preventScroll: true });
    if (initialPage) root.current?.querySelector(".settings-nav [aria-current=page]")?.scrollIntoView({ block: "nearest" });
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.repeat || inputMethodActive(e) || e.defaultPrevented || document.querySelector("dialog[open], .popup")) return;
      const action = matchShortcut(e, "global", desk().prefs.shortcuts);
      if (action === "find") {
        e.preventDefault();
        (root.current?.querySelector<HTMLInputElement>(".shortcut-search input") ?? search.current)?.select();
      }
      if (e.key === "Escape" && document.activeElement === search.current && query) {
        e.preventDefault(); setQuery(""); return;
      }
      if (e.key === "Escape" || action === "settings" || action === "closeTab") {
        e.preventDefault(); close();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [query]);
  const go = (id: Page, agent?: AgentProviderId, project?: string) => {
    setPage(id);
    setProjectId(project);
    setFocus(agent ? { id: agent } : undefined);
    scroller.current?.scrollTo({ top: 0 });
  };
  const q = query.trim().toLowerCase();
  const includes = (value: string) => value.toLowerCase().includes(q);
  const found = pages.filter(p => includes([p.title, p.keywords].join(" ")));
  const foundProjects = snap.projects.filter(p => includes(p.name));
  const topics = q ? agentSections.filter(([, title, keywords]) => includes(title + " " + keywords)) : [];
  const fields = q ? agentFields.filter(([title, words]) => includes(title + " " + words)) : [];
  const parts = q.split(/\s+/);
  const field = parts.length > 1 ? agentFields.find(([title, words]) =>
    parts.some(part => (title + " " + words).includes(part))) : undefined;
  const foundAgents = q ? snap.installedAgents.filter(a => {
    const spec = AGENT_CATALOG[a.providerId];
    const names = [a.providerId, a.displayName, spec.command, ...spec.aliases ?? []].join(" ").toLowerCase();
    if (includes(names)) return true;
    return field && a.providerId !== "mock" && parts.some(word => names.includes(word)) &&
      parts.every(word => names.includes(word) || (field[0] + " " + field[1]).includes(word));
  }) : [];
  const highlight = (dest: AgentFocus) => { go("agents"); setFocus(dest); };
  const agentTarget = (id: AgentProviderId) => highlight({ id, field: field?.[2] });
  const fieldAgent = snap.installedAgents.find(a => a.installed && a.providerId !== "mock" &&
    a.providerId === snap.agentSettings?.preferred && a.supportsStructuredChat)?.providerId ??
    snap.installedAgents.find(a => a.installed && a.providerId !== "mock" && a.supportsStructuredChat)?.providerId ?? "codex";
  const fieldProvider = (selector: string) => selector.endsWith(" select") &&
    !["claude", "codex", "antigravity", "pi"].includes(fieldAgent) ? "codex" : fieldAgent;
  const fieldTarget = (selector: string) => highlight({ id: fieldProvider(selector), field: selector });
  const navLink = ({ id, title, icon: Icon }: typeof pages[number]) =>
    <button key={id} aria-current={page === id && !(id === "projects" && project) ? "page" : undefined}
      onClick={() => go(id)}><Icon/><span className="truncate">{title}</span>
      {id === "projects" && <small>{snap.projects.length}</small>}
      {id === "checklist" && <small>{checklist.filter(t => t.done).length}/{checklist.length}</small>}
    </button>;
  return <div className="settings-window" ref={root} tabIndex={-1} role="dialog" aria-label="设置">
    <SettingsHeader onGo={go}/>
    <div className="settings-layout">
      {rail && <SettingsRail onGo={go}/>}
      <aside className="settings-sidebar">
        <button className="return-app" onClick={close}><ArrowLeft size={16}/>返回应用</button>
        <div className="pref-search">
          <Search size={15}/><input ref={search} aria-label="搜索设置" value={query} placeholder="搜索设置"
            onChange={e => setQuery(e.target.value)} onKeyDown={e => {
              if (e.key === "Enter" && !inputMethodActive(e.nativeEvent)) {
                if (foundAgents.length) agentTarget(foundAgents[0].providerId);
                else if (topics.length) highlight({ section: topics[0][0] });
                else if (fields.length) fieldTarget(fields[0][2]);
                else if (found.length) go(found[0].id);
                else if (foundProjects.length) go("projects", undefined, foundProjects[0].id);
              }
            }}/>
          {query && <IconButton label="清除搜索" onClick={() => { setQuery(""); search.current?.focus(); }}><X/></IconButton>}
        </div>
        <nav className="settings-nav" aria-label="设置分类">
          {(!!topics.length || !!fields.length) && <div><h2>智能体设置</h2>
            {topics.map(([section, label]) =>
              <button key={section} onClick={() => highlight({ section })}><Settings2/>{label}</button>)}
            {fields.map(([label, , selector]) =>
              <button key={label} onClick={() => fieldTarget(selector)}><Bot/>{label}<small>
                {agentNames[fieldProvider(selector)]}</small></button>)}
          </div>}
          {groups.map(group => {
            const section = found.filter(p => p.group === group);
            return !!section.length && <div key={group}>{group && <h2>{group}</h2>}{section.map(navLink)}</div>;
          })}
          {!!foundAgents.length && <div><h2>智能体</h2>{foundAgents.map(a =>
            <button key={a.providerId} onClick={() => agentTarget(a.providerId)}>
              <AgentIcon id={a.providerId}/><span className="truncate">{agentNames[a.providerId]}</span>
            </button>)}</div>}
          {!!foundProjects.length && <div><h2>项目</h2>{foundProjects.map(p =>
            <button key={p.id} aria-current={projectId === p.id ? "page" : undefined}
              onClick={() => go("projects", undefined, p.id)}><Folder/><span className="truncate">{p.name}</span></button>)}</div>}
          {!found.length && !foundProjects.length && !foundAgents.length && !topics.length && !fields.length && <p>未找到相关设置</p>}
        </nav>
        <nav className="settings-foot">{found.filter(p => p.group === "底部").map(navLink)}</nav>
      </aside>
      <main className="settings-main">
        <header><button onClick={() => go("general")}>设置</button><ChevronRight size={14}/>
          <strong className="truncate">{title}</strong><div className="spacer"/>
          <IconButton label="关闭设置" onClick={close}><X/></IconButton></header>
        <section className="settings-scroll" ref={scroller}>
          <div className="pref-content">
            <header className="pref-intro"><h1>{title}</h1>{page === "agents" && <p>管理智能体、默认项与命令</p>}</header>
            {page === "agents" ? <AgentsPage focus={focus}/> : page === "appearance" ? <AppearancePage/> :
              page === "shortcuts" ? <ShortcutSettings openChat={() => go("chat")}/> : page === "checklist" ?
              <div className="pref-card">
                <LinkRow icon={<Sparkles/>} name="运行首次设置引导" detail="按步骤配置外观、智能体、终端与首个项目"
                  onClick={() => show({ type: "onboarding", replay: true })}/>
                {checklist.map(row => <LinkRow key={row.text}
                  icon={row.done ? <Check/> : <ClipboardCheck/>} name={row.text} onClick={row.go}/>)}
              </div>
              : <Preferences page={page} projectId={projectId} go={go}/>}
          </div>
        </section>
      </main>
    </div>
  </div>;
}

function LinkRow({ name, icon, detail, onClick }: { name: string; icon?: ReactNode; detail?: string; onClick: () => void }) {
  return <button className="pref-row clickable" onClick={onClick}>{icon}
    <span className="pref-link-name">{name}{detail && <small>{detail}</small>}</span><ChevronRight size={14}/></button>;
}

function UpdateSettings() {
  const state = useAppUpdate();
  const [open, setOpen] = useState(false);
  if (!state) return null;
  const { preferences, status } = state;
  const configure = (patch: Partial<typeof preferences>) => report(window.flowDesktop!.setUpdatePreferences(patch));
  return <>
    <div className="pref-row update-actions">
      <div>
        <h3>Flow v{state.currentVersion}{state.checkOnly && status !== "unsupported" && " · 仅检查版本"}</h3>
        <UpdateProgress state={state}/>
      </div>
      {state.availableVersion && <button className="secondary" onClick={() => setOpen(true)}>更新详情</button>}
      <UpdateAction state={state}/>
    </div>
    {status !== "unsupported" && <>
      <ToggleRow title="启动后自动检查 Flow 更新" description="延迟检查 GitHub Releases，仅提醒，不会自动下载或安装。"
        value={preferences.autoCheck} onChange={autoCheck => configure({ autoCheck })}/>
      <div className="pref-row">
        <h3>更新通道</h3>
        <select aria-label="更新通道" disabled={["checking", "downloading", "installing"].includes(status)}
          value={preferences.channel} onChange={e => configure({ channel: e.target.value === "stable" ? "stable" : "prerelease" })}>
          <option value="stable">稳定版 (Stable)</option>
          <option value="prerelease">含预发布版 (Pre-release)</option>
        </select>
      </div>
      {preferences.skippedVersion && <div className="pref-row">
        <h3>已跳过 v{preferences.skippedVersion}</h3>
        <button className="secondary" onClick={() => configure({ skippedVersion: null })}>恢复提醒</button>
      </div>}
    </>}
    {open && <UpdateDetails state={state} close={() => setOpen(false)}/>}
  </>;
}

function Preferences({ page, go, projectId }: {
  page: Page; go: (page: Page, agent?: AgentProviderId, projectId?: string) => void; projectId?: string;
}) {
  const prefs = useDesk(s => s.prefs);
  const { configure } = desk();
  const snap = useFlowStore(s => s.snapshot);
  const connected = useFlowStore(s => s.connected);
  const wt = useFlowStore(s => s.selectedWorktreeId);
  const [host, setHost] = useState("本机");
  useEffect(() => { void window.flowDesktop?.getHostname().then(setHost).catch(() => {}); }, []);
  const installed = snap.installedAgents.filter(a => a.installed && a.providerId !== "mock");
  const drafts = useDraftStatus(s => s.readError) ? <DraftReadWarning/> : <>
    <ToggleRow title="在本机保留未发送的文字草稿" value={prefs.rememberDrafts}
      description="关闭后清除本机的草稿和附件副本，保留当前输入和待发队列。"
      onChange={rememberDrafts => configure({ rememberDrafts, rememberDraftAttachments: false })}/>
    {prefs.rememberDrafts && <ToggleRow title="同时保留草稿附件" value={prefs.rememberDraftAttachments}
      description="在本机保存图片和文本附件（含代码片段）的未加密副本。关闭后清除这些副本。"
      onChange={rememberDraftAttachments => configure({ rememberDraftAttachments })}/>}
    <DraftWarning/>
  </>;
  const openPanel = (panel: "events" | "diff") => leave(() => {
    flow().setActiveNav("workspace"); desk().showPanel(panel, false);
  });
  return <div className="pref-card">
    {page === "general" && <>
      <LinkRow icon={<Sparkles/>} name="运行首次设置引导" detail="重新配置外观、智能体、终端和项目" onClick={() => show({ type: "onboarding", replay: true })}/>
      <UpdateSettings/>
      <LinkRow icon={<Bot/>} name="智能体" detail={installed.length + " 个已检测"} onClick={() => go("agents")}/>
      <LinkRow icon={<Server/>} name={host} detail={connected ? "运行时已连接" : "连接中"} onClick={() => go("runtime")}/>
      <LinkRow icon={<Folder/>} name="添加项目" onClick={() => leave(() => report(addProject()))}/>
      {window.flowDesktop?.listOrcaProjects && <LinkRow icon={<Folders/>} name="从 Orca 添加项目" onClick={() => show({ type: "orcaProjects" })}/>}
    </>}
    {(page === "general" || page === "workspace") && <>
      <ToggleRow title="显示侧边栏" value={prefs.leftOpen} onChange={leftOpen => configure({ leftOpen })}/>
      <ToggleRow title="显示右侧面板" value={prefs.rightOpen} onChange={rightOpen => configure({ rightOpen })}/>
      <LinkRow name="重置布局" icon={<Settings2/>} onClick={() => configure({
        leftOpen: true, leftWidth: defaults.leftWidth, rightOpen: false, rightWidth: defaults.rightWidth,
        panel: defaults.panel, collapsed: [], botsHeight: undefined, rail: true, zoom: 1,
        terminalFont: defaults.terminalFont, chatFont: defaults.chatFont, floatingHeight: defaults.floatingHeight,
      })}/>
    </>}
    {page === "plugins" && <>
      <div className="pref-row"><p>本机智能体集成可在聊天或终端中使用。选择一项可查看命令、管理权限或停用它。</p></div>
      {installed.map(a => {
        const chat = AGENT_CATALOG[a.providerId].chat === "acp" ? "ACP 聊天" : "原生聊天";
        const capabilities = [a.supportsStructuredChat && chat, a.supportsInteractiveCli && "终端",
          a.enabled === false && "已停用"].filter(Boolean).join(" · ");
        return <LinkRow icon={<AgentIcon id={a.providerId}/>} key={a.providerId} name={a.displayName}
          detail={capabilities} onClick={() => go("agents", a.providerId)}/>;
      })}
      <LinkRow name="查看所有可安装的智能体" icon={<LayoutGrid/>} onClick={() => go("agents",
        snap.installedAgents.find(a => !a.installed)?.providerId)}/>
    </>}
    {page === "workspace" && <ToggleRow title="编辑器自动换行"
      value={prefs.wrapLines} onChange={wrapLines => configure({ wrapLines })}/>}
    {page === "chat" && <><FontRow field="chatFontFamily"/><SizeRow field="chatFont"/></>}
    {page === "terminal" && <><TerminalShellSettings/><FontRow field="terminalFontFamily"/><SizeRow field="terminalFont"/></>}
    {page === "terminal" && <LinkRow name="新建终端" onClick={() => leave(() => report(newTerminal()))}/>}
    {page === "chat" && <>
      <label className="pref-row"><h3>发送快捷键</h3>
        <select value={prefs.sendWithMod ? "mod" : "enter"} onChange={e => configure({ sendWithMod: e.target.value === "mod" })}>
          <option value="enter">Enter</option><option value="mod">Ctrl + Enter</option>
        </select></label>
      <ToggleRow title="显示预测消息" value={prefs.showPromptSuggestions}
        description="根据对话内容预测你的下一条消息。按 Tab 键即可接受。"
        onChange={showPromptSuggestions => configure({ showPromptSuggestions })}/>
      {prefs.showPromptSuggestions && <ToggleRow title="使用 Codex 模型预测" value={prefs.sampleCodexSuggestions}
        description="在支持的 Codex 互动聊天中，回复完成后额外请求一次预测，可能消耗额度。其他情况使用本机建议。"
        onChange={sampleCodexSuggestions => configure({ sampleCodexSuggestions })}/>}
      <div className="pref-row">
        <div><h3>Side Question 默认智能体与模型</h3>
          <p>只列出支持只读追问的智能体。模型留空时使用该智能体的默认值。</p></div>
        <SideQuestionModel settings value={prefs.sideQuestion} change={sideQuestion => configure({ sideQuestion })}/>
      </div>
      {drafts}
    </>}
    {page === "notifications" && (window.flowDesktop?.notify ? <>
      <ToggleRow title="任务完成" description="智能体回复或群聊讨论结束时提醒，包括执行失败。分派任务按整批提醒。"
        value={prefs.notifyCompletion} onChange={notifyCompletion => configure({ notifyCompletion })}/>
      <ToggleRow title="需要输入" description="有智能体提问、工具审批或待决事项时提醒。"
        value={prefs.notifyInput} onChange={notifyInput => configure({ notifyInput })}/>
      <ToggleRow title="窗口聚焦时静音" description="使用 Flow 时不发送系统通知，未读标记和待决事项仍会更新。"
        value={prefs.muteFocused} onChange={muteFocused => configure({ muteFocused })}/>
      <div className="pref-row"><p>通知不含对话内容。点击通知可返回原会话或待决事项。请在系统设置中允许 Flow 发送通知。</p></div>
    </> : <div className="pref-row"><p>请在 Flow 桌面版中设置系统通知。</p></div>)}
    {page === "privacy" && <>{drafts}<LinkRow name="管理智能体权限" onClick={() => go("agents")}/></>}
    {page === "runtime" && <>
      <div className="pref-row"><h3>{host}</h3>{connected ? "运行时已连接" : "正在重新连接"}</div>
      <LinkRow name="查看运行时事件" onClick={() => openPanel("events")}/>
    </>}
    {page === "providers" && <>
      <div className="pref-row"><p>Flow 使用本机 CLI 已登录的账户。可在终端登录，或选择智能体设置独立的环境变量。</p></div>
      <ToggleRow title="自动查询账户余额和额度" value={prefs.autoRefreshQuotas}
        description="定期查询支持此功能的账户。剩余额度不超过 10% 或余额耗尽时，在聊天区提醒。关闭后仍可在底栏「本机」手动刷新。"
        onChange={autoRefreshQuotas => configure({ autoRefreshQuotas })}/>
      <label className="pref-row">
        <div>
          <h3>额度百分比显示方式</h3>
          <p>切换状态栏与智能体调度面板中各配额窗口的百分比基准，也可在底栏直接点击切换。</p>
        </div>
        <select value={prefs.quotaDisplay}
          onChange={e => configure({ quotaDisplay: e.target.value === "remaining" ? "remaining" : "used" })}>
          <option value="used">已用比例</option>
          <option value="remaining">剩余比例</option>
        </select>
      </label>
      {installed.map(a => <LinkRow key={a.providerId} name={a.displayName} icon={<AgentIcon id={a.providerId}/>}
        onClick={() => go("agents", a.providerId)}/>)}
      <LinkRow name="打开终端" icon={<SquareTerminal/>} onClick={() => leave(() => report(newTerminal()))}/>
    </>}
    {page === "usage" && snap.installedAgents.filter(a => a.installed || snap.agentSessions.some(s => s.providerId === a.providerId))
      .map(a => <div className="pref-row" key={a.providerId}><AgentIcon id={a.providerId}/><h3>{a.displayName}</h3>
        {snap.agentSessions.filter(s => s.providerId === a.providerId).length} 个本机会话</div>)}
    {page === "bots" && <>
      <LinkRow icon={<Bot/>} name="新建 Bot" onClick={() => show({ type: "bot" })}/>
      {snap.roleBots.map(bot => <LinkRow name={bot.name} key={bot.id} detail={agentNames[bot.providerId]}
        icon={<Avatar bot={bot} size={26}/>} onClick={() => show({ type: "bot", bot })}/>)}
    </>}
    {page === "projects" && <>
      {snap.projects.filter(p => !projectId || p.id === projectId).map(p => <LinkRow name={p.name} key={p.id} icon={<Folder/>}
        detail={p.repoPath} onClick={() => {
          const first = snap.worktrees.find(w => w.projectId === p.id);
          if (first) leave(() => flow().selectWorktree(first.id));
        }}/>)}
      <LinkRow name="添加项目" onClick={() => leave(() => report(addProject()))}/>
    </>}
    {page === "git" && <LinkRow name="打开源代码管理" icon={<GitBranch/>} onClick={() => openPanel("diff")}/>}
    {page === "browser" && <LinkRow name="新建浏览器标签" icon={<Globe/>} onClick={() => leave(() => newBrowser())}/>}
    {(page === "workflows" || page === "teamwork") && <LinkRow icon={page === "workflows" ? <CalendarClock/> : <Network/>}
      name={page === "workflows" ? "管理自动化工作流" : "管理团队和协作流水线"}
      onClick={() => leave(() => wt ? flow().setActiveNav(page) : report(addProject()))}/>}
  </div>;
}
