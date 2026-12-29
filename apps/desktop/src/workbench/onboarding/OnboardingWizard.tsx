import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft, ArrowRight, Bot, Check, CheckCircle2, CircleAlert, Folder, FolderOpen,
  FolderPlus, GitBranch, Keyboard, LoaderCircle, MessageSquare, Monitor, Moon,
  RefreshCw, Server, Sparkles, SquareTerminal, Sun, Terminal,
} from "lucide-react";
import {
  agentNames, canLaunch, chooseAgent, permissionLabels, terminalShellNames,
  type AgentDefaults, type AgentPermission, type AgentProviderId, type SessionSurfaceMode, type SystemPreflightResult,
} from "@flow/shared";
import type { OrcaProject } from "../../types/desktop";
import { useFlowStore } from "../../store/useFlowStore";
import { desk, flow, importProject, notice, persistAgentSettings, show } from "../actions";
import { agentPreferences, useBuffers, useDesk } from "../desk";
import { inputMethodActive } from "../inputMethod";
import { onboardingStepMeta, onboardingSteps, type OnboardingStep } from "../onboarding";
import { useTerminalShells } from "../TerminalShells";
import { AgentIcon } from "../ui";
import { useColorScheme } from "../useAppearance";
import type { Theme } from "../appearance";
import "./onboarding.css";

const themeModes: Array<{ id: Theme; label: string; desc: string; Icon: typeof Moon }> = [
  { id: "dark", label: "深色", desc: "低眩光暗色工作台", Icon: Moon },
  { id: "light", label: "浅色", desc: "清晰明亮的日间配色", Icon: Sun },
  { id: "system", label: "跟随系统", desc: "随操作系统自动切换", Icon: Monitor },
];

const zoomChoices = [0.9, 1, 1.1, 1.2];

const permissionChoices: Array<{ id: AgentPermission; label: string; desc: string }> = [
  { id: "ask", label: permissionLabels.ask, desc: "需要执行命令或写入文件时先征得确认" },
  { id: "worktree_write", label: permissionLabels.worktree_write, desc: "允许在当前工作区目录内直接读写" },
  { id: "plan_readonly", label: permissionLabels.plan_readonly, desc: "仅分析与规划，不修改文件或执行命令" },
  { id: "auto", label: permissionLabels.auto, desc: "在支持的智能体中自动审批常规操作" },
];

function pathKey(path: string) {
  return window.flowDesktop?.platform === "win32" ? path.replaceAll("\\", "/").toLowerCase() : path;
}

export function OnboardingWizard({ initialStep, replay = false }: { initialStep?: OnboardingStep; replay?: boolean }) {
  const platform = window.flowDesktop?.platform;
  const [full, setFull] = useState(replay || !!initialStep);
  const [offline, setOffline] = useState(false);
  const [example, setExample] = useState("请列出工作区顶层文件，不修改任何内容。");
  const steps = useMemo(() => onboardingSteps(platform, full), [platform, full]);
  const [step, setStep] = useState<OnboardingStep>(() =>
    initialStep && steps.includes(initialStep) ? initialStep : steps[0]
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const snap = useFlowStore(s => s.snapshot);
  const connected = useFlowStore(s => s.connected);
  const serverUrl = useFlowStore(s => s.serverUrl);
  const prefs = useDesk(s => s.prefs);
  const scheme = useColorScheme();

  const [preflight, setPreflight] = useState<SystemPreflightResult | null>(null);
  const [preflightBusy, setPreflightBusy] = useState(false);
  const [preflightError, setPreflightError] = useState("");
  const [refreshingAgents, setRefreshingAgents] = useState(false);
  const [savingAgents, setSavingAgents] = useState(false);
  const [agentError, setAgentError] = useState("");

  const [pathInput, setPathInput] = useState("");
  const [addingPath, setAddingPath] = useState(false);
  const [projectError, setProjectError] = useState("");

  const [orcaOpen, setOrcaOpen] = useState(false);
  const [orcaLoading, setOrcaLoading] = useState(false);
  const [orcaItems, setOrcaItems] = useState<OrcaProject[]>([]);
  const [orcaChecked, setOrcaChecked] = useState<string[]>([]);
  const [orcaBusy, setOrcaBusy] = useState(false);
  const [orcaError, setOrcaError] = useState("");

  const shellsState = useTerminalShells(full);

  const loadPreflight = useCallback(async () => {
    if (!flow().connected) return;
    setPreflightBusy(true);
    setPreflightError("");
    try {
      const result = await flow().dispatchCommand({ type: "system.preflight" });
      setPreflight(result);
    } catch (err) {
      setPreflightError(err instanceof Error ? err.message : "环境检测失败");
    } finally {
      setPreflightBusy(false);
    }
  }, []);

  useEffect(() => {
    if (connected && full) void loadPreflight();
  }, [connected, full, loadPreflight]);

  useLayoutEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  const finish = useCallback((skipped = false) => {
    desk().configure({ onboardingDone: true });
    show(null);
    if (skipped && !replay) notice("已跳过首次引导，可随时在应用菜单或设置中重新打开。");
  }, [replay]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || inputMethodActive(e) || e.defaultPrevented || document.querySelector("dialog[open], .popup")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        finish(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [finish]);

  const stepIndex = steps.indexOf(step);
  const canBack = stepIndex > 0;
  const isLast = stepIndex === steps.length - 1;
  const goNext = () => {
    if (isLast) finish(false);
    else setStep(steps[stepIndex + 1]);
  };
  const goBack = () => {
    if (canBack) setStep(steps[stepIndex - 1]);
  };

  const agentSettings = agentPreferences(snap);
  const realInstalledAgents = useMemo(
    () => snap.installedAgents.filter(a => a.installed && a.providerId !== "mock"),
    [snap.installedAgents]
  );
  const launchableAgents = useMemo(
    () => snap.installedAgents.filter(a => canLaunch(a)),
    [snap.installedAgents]
  );

  const updateAgentDefaults = async (patch: Partial<AgentDefaults>) => {
    setSavingAgents(true);
    setAgentError("");
    try {
      await persistAgentSettings({ kind: "defaults", patch });
      return true;
    } catch (err) {
      setAgentError(err instanceof Error ? err.message : String(err));
      flow().clearError();
    } finally {
      setSavingAgents(false);
    }
  };

  const rescanAgents = async () => {
    setRefreshingAgents(true);
    setAgentError("");
    try {
      await flow().dispatchCommand({ type: "agents.refresh" });
      await loadPreflight();
    } catch (err) {
      setAgentError(err instanceof Error ? err.message : String(err));
      flow().clearError();
    } finally {
      setRefreshingAgents(false);
    }
  };

  const chooseStart = async (mode: SessionSurfaceMode | "mock") => {
    if (savingAgents) return;
    const preferred = replay && agentSettings.preferred !== "blank" ? agentSettings.preferred : "auto";
    const saved = await updateAgentDefaults(mode === "mock"
      ? { preferred: "mock", surface: "chat" } : { surface: mode, preferred });
    if (saved && rootRef.current) {
      setOffline(mode === "mock");
      setStep("project");
    }
  };

  const prepareExample = (id: string) => {
    if (!offline || !rootRef.current) return;
    const tab = desk().createDraft(flow().snapshot, undefined, "mock");
    desk().open(id, { ...tab, policy: "plan_readonly" });
    useBuffers.getState().setPrompt(tab.id, { text: example, attachments: [] });
  };

  const openProject = async (input?: string) => {
    if (addingPath) return;
    setAddingPath(true);
    setProjectError("");
    try {
      const path = input ?? await window.flowDesktop?.pickDirectory();
      if (!path || !rootRef.current) return;
      await importProject(path, undefined, prepareExample);
      setPathInput("");
      if (!full && rootRef.current) finish();
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : String(err));
      flow().clearError();
    } finally {
      setAddingPath(false);
    }
  };

  const loadOrcaProjects = async () => {
    if (!window.flowDesktop?.listOrcaProjects) return;
    setOrcaOpen(true);
    setOrcaLoading(true);
    setOrcaError("");
    try {
      const rows = await window.flowDesktop.listOrcaProjects();
      setOrcaItems(rows);
    } catch (err) {
      setOrcaError(String(err instanceof Error ? err.message : err).replace(/^.*?Error: (?:Error: )?/, ""));
    } finally {
      setOrcaLoading(false);
    }
  };

  const existingProjectPaths = useMemo(
    () => new Set(snap.projects.map(p => pathKey(p.repoPath))),
    [snap.projects]
  );
  const selectableOrca = useMemo(
    () => orcaItems.filter(item => item.available && !existingProjectPaths.has(pathKey(item.path))),
    [orcaItems, existingProjectPaths]
  );

  const importSelectedOrca = async () => {
    const picked = selectableOrca.filter(item => orcaChecked.includes(item.path));
    if (!picked.length || orcaBusy || addingPath) return;
    setOrcaBusy(true);
    setOrcaError("");
    const failed: string[] = [];
    for (const item of picked) {
      if (!rootRef.current) return;
      try {
        await importProject(item.path, item.name, picked.length === 1 ? prepareExample : undefined);
        setOrcaChecked(paths => paths.filter(p => p !== item.path));
      } catch (err) {
        flow().clearError();
        failed.push(`${item.name} · ${err instanceof Error ? err.message : "添加失败"}`);
      }
    }
    setOrcaBusy(false);
    if (failed.length) setOrcaError(failed.join("\n"));
    else notice(`已添加 ${picked.length} 个本地项目`);
  };

  const resolvedDefaultAgent = agentSettings.preferred === "auto"
    ? chooseAgent(launchableAgents, "auto")?.providerId ?? "mock"
    : agentSettings.preferred;
  const resolvedAgentLabel = resolvedDefaultAgent === "blank"
    ? "空白终端"
    : agentNames[resolvedDefaultAgent];

  return (
    <div
      className="onboarding-window"
      ref={rootRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="Flow 首次引导"
      data-step={step}
    >
      <header className="onboarding-titlebar title-drag native-inset">
        <div className="onboarding-brand">
          <svg viewBox="0 0 28 20" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="2.1" aria-hidden="true">
            <path d="M2 15h5c6 0 6-10 12-10h6M6 18h4c6 0 6-10 12-10h1M5 11h2c5 0 5-9 11-9"/>
          </svg>
          <span>{replay ? "Flow 设置引导" : "Flow 首次设置引导"}</span>
        </div>
        <nav className="onboarding-stepper" aria-label="引导步骤">
          {steps.map((id, idx) => {
            const active = id === step;
            const passed = idx < stepIndex;
            return (
              <button
                key={id}
                type="button"
                className="onboarding-step-pill"
                aria-current={active ? "step" : undefined}
                data-passed={passed || undefined}
                disabled={savingAgents || addingPath || orcaBusy}
                onClick={() => setStep(id)}
              >
                <span className="step-index">{passed ? <Check size={11} strokeWidth={3}/> : idx + 1}</span>
                <span>{onboardingStepMeta[id].shortTitle}</span>
              </button>
            );
          })}
        </nav>
        <div className="onboarding-header-actions">
          <button type="button" className="subtle-action" onClick={() => finish(true)}>跳过引导</button>
        </div>
      </header>

      <main className="onboarding-body">
        <div className="onboarding-card">
          {step === "welcome" && (
            <section className="onboarding-section">
              <div className="onboarding-hero">
                <div className="onboarding-logo" aria-hidden="true">
                  <svg viewBox="0 0 28 20" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="2.1">
                    <path d="M2 15h5c6 0 6-10 12-10h6M6 18h4c6 0 6-10 12-10h1M5 11h2c5 0 5-9 11-9"/>
                  </svg>
                </div>
                <h1>欢迎使用 Flow</h1>
                <p>选择新建智能体时的默认打开方式。之后可在设置中调整外观、智能体和终端。</p>
              </div>

              {!full ? <>
                <div className="surface-choice-grid" aria-label="选择默认打开方式">
                  <button className="choice-card" disabled={savingAgents} onClick={() => void chooseStart("chat")}>
                    <span className="choice-card-head"><MessageSquare size={16}/>聊天</span>
                    <p>用自然语言提问，附上文件或图片，在对话中查看修改。</p>
                  </button>
                  <button className="choice-card" disabled={savingAgents} onClick={() => void chooseStart("cli")}>
                    <span className="choice-card-head"><SquareTerminal size={16}/>终端</span>
                    <p>在原生 CLI 中使用键盘交互，直接查看命令与输出。</p>
                  </button>
                </div>
                <div className="onboarding-panel">
                  <h2>离线体验 · Flow Mock</h2>
                  <p>无需账号或真实智能体。选择项目后会打开只读聊天草稿，手动发送后由本机 Mock 列出目录内容。</p>
                  <div className="path-input-row">
                    <input aria-label="离线示例任务" value={example} onChange={e => setExample(e.target.value)}/>
                    <button className="primary" disabled={savingAgents || !example.trim()} onClick={() => void chooseStart("mock")}>
                      试用 Flow Mock
                    </button>
                  </div>
                </div>
                {agentError && <p className="error-text" role="alert">{agentError}</p>}
              </> : <div className="onboarding-panel">
                <div className="onboarding-panel-head">
                  <h2>本机运行环境检查</h2>
                  <button type="button" className="secondary" onClick={() => setFull(false)}>快速开始</button>
                  <button type="button" className="secondary" disabled={preflightBusy || !connected} onClick={() => void loadPreflight()}>
                    <RefreshCw size={13} className={preflightBusy ? "animate-spin" : ""}/>重新检测
                  </button>
                </div>
                {preflightError && <p className="error-text" role="alert">{preflightError}</p>}
                <div className="preflight-grid">
                  <div className="preflight-item" data-ok={connected}>
                    <Server size={16}/>
                    <div>
                      <strong>本地运行时</strong>
                      <span>{connected ? `已连接 · ${serverUrl}` : "正在连接本地服务…"}</span>
                      {preflight && <small>Node {preflight.nodeVersion}</small>}
                    </div>
                    {connected ? <CheckCircle2 size={16} className="ok-icon"/> : <LoaderCircle size={16} className="animate-spin"/>}
                  </div>
                  <div className="preflight-item" data-ok={preflight?.gitAvailable}>
                    <GitBranch size={16}/>
                    <div>
                      <strong>Git 环境</strong>
                      <span>
                        {preflightBusy && !preflight ? "正在检测…" :
                          preflight?.gitAvailable ? `已就绪 · ${preflight.gitVersion || "Git"}` :
                          "未检测到 Git（仍可打开普通文件夹）"}
                      </span>
                    </div>
                    {preflight?.gitAvailable ? <CheckCircle2 size={16} className="ok-icon"/> :
                      preflight ? <CircleAlert size={16} className="warn-icon"/> : <LoaderCircle size={16} className="animate-spin"/>}
                  </div>
                  <div className="preflight-item" data-ok={true}>
                    <Bot size={16}/>
                    <div>
                      <strong>本机智能体</strong>
                      <span>
                        {realInstalledAgents.length > 0
                          ? `已检测到 ${realInstalledAgents.length} 个本机 CLI`
                          : "未检测到真实 CLI · 可先使用 Flow Mock 试用"}
                      </span>
                    </div>
                    <CheckCircle2 size={16} className="ok-icon"/>
                  </div>
                  {steps.includes("terminal") && (
                    <div className="preflight-item" data-ok={shellsState.shells?.some(s => Boolean(s.path))}>
                      <SquareTerminal size={16}/>
                      <div>
                        <strong>Windows 终端 Shell</strong>
                        <span>
                          {shellsState.busy ? "正在检测…" :
                            shellsState.automatic ? `首选 ${terminalShellNames[shellsState.automatic.id]}` :
                            "未检测到可用 Shell"}
                        </span>
                      </div>
                      {shellsState.automatic ? <CheckCircle2 size={16} className="ok-icon"/> :
                        shellsState.busy ? <LoaderCircle size={16} className="animate-spin"/> : <CircleAlert size={16} className="warn-icon"/>}
                    </div>
                  )}
                </div>
              </div>}
            </section>
          )}

          {step === "appearance" && (
            <section className="onboarding-section">
              <header className="onboarding-intro">
                <h1>选择外观与显示偏好</h1>
                <p>主题会同步应用到工作台、聊天、代码编辑器、差异对照与终端，并可随时在设置中微调字体。</p>
              </header>

              <div className="theme-card-grid" role="radiogroup" aria-label="选择主题">
                {themeModes.map(({ id, label, desc, Icon }) => {
                  const selected = prefs.theme === id;
                  return (
                    <label key={id} className="theme-choice-card" data-selected={selected || undefined}>
                      <input
                        type="radio"
                        name="onboarding-theme"
                        className="sr-only"
                        value={id}
                        checked={selected}
                        onChange={() => desk().configure({ theme: id })}
                      />
                      <div className={`theme-preview preview-${id}`} aria-hidden="true">
                        <div className="preview-side"><i/><i/><i/></div>
                        <div className="preview-main"><span/><span/><span/></div>
                      </div>
                      <div className="theme-choice-meta">
                        <Icon size={15}/>
                        <strong>{label}</strong>
                        {selected && <Check size={14} className="ok-icon"/>}
                      </div>
                      <p>{id === "system" ? `${desc}（当前：${scheme === "dark" ? "深色" : "浅色"}）` : desc}</p>
                    </label>
                  );
                })}
              </div>

              <div className="onboarding-panel compact">
                <div className="onboarding-inline-row">
                  <div>
                    <strong>界面缩放</strong>
                    <p>按屏幕分辨率调整工作台比例</p>
                  </div>
                  <div className="pill-group" role="group" aria-label="界面缩放">
                    {zoomChoices.map(z => (
                      <button
                        key={z}
                        type="button"
                        className="pill-choice"
                        aria-pressed={Math.abs(prefs.zoom - z) < 0.01}
                        onClick={() => desk().configure({ zoom: z })}
                      >
                        {Math.round(z * 100)}%
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </section>
          )}

          {step === "agents" && (
            <section className="onboarding-section">
              <header className="onboarding-intro with-action">
                <div>
                  <h1>配置本机智能体与偏好</h1>
                  <p>Flow 直接复用你本机已安装的智能体 CLI 及登录态；无需配置账号即可通过 Flow Mock 离线体验。</p>
                </div>
                <button type="button" className="secondary" disabled={refreshingAgents} onClick={() => void rescanAgents()}>
                  <RefreshCw size={13} className={refreshingAgents ? "animate-spin" : ""}/>重新扫描
                </button>
              </header>

              {agentError && <p className="error-text" role="alert">{agentError}</p>}

              <div className="onboarding-panel">
                <h2>默认打开方式</h2>
                <div className="surface-choice-grid" role="radiogroup" aria-label="默认打开方式">
                  {([
                    { id: "chat" as SessionSurfaceMode, title: "聊天模式", desc: "富文本回答、代码评审上下文、图片附件与队列调度", Icon: MessageSquare },
                    { id: "cli" as SessionSurfaceMode, title: "原生终端 CLI", desc: "在内置终端中直接运行各智能体自带的交互式 CLI", Icon: SquareTerminal },
                  ]).map(({ id, title, desc, Icon }) => {
                    const selected = agentSettings.surface === id;
                    return (
                      <label key={id} className="choice-card" data-selected={selected || undefined}>
                        <input
                          type="radio"
                          name="onboarding-surface"
                          className="sr-only"
                          value={id}
                          checked={selected}
                          disabled={savingAgents}
                          onChange={() => void updateAgentDefaults({ surface: id })}
                        />
                        <div className="choice-card-head">
                          <Icon size={16}/>
                          <strong>{title}</strong>
                          {selected && <Check size={14} className="ok-icon"/>}
                        </div>
                        <p>{desc}</p>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="onboarding-panel">
                <h2>默认智能体</h2>
                <div className="agent-choice-grid" role="radiogroup" aria-label="默认智能体">
                  {(["auto", ...launchableAgents.map(a => a.providerId)] as Array<"auto" | AgentProviderId>).map(id => {
                    const selected = agentSettings.preferred === id;
                    const record = snap.installedAgents.find(a => a.providerId === id);
                    const caps = id === "auto"
                      ? `自动选择（当前：${agentNames[chooseAgent(launchableAgents, "auto")?.providerId ?? "mock"]}）`
                      : id === "mock"
                        ? "内置模拟器 · 无需网络与账号"
                        : [record?.supportsStructuredChat && "聊天", record?.supportsInteractiveCli && "终端"].filter(Boolean).join(" / ");
                    return (
                      <label key={id} className="agent-choice-tile" data-selected={selected || undefined}>
                        <input
                          type="radio"
                          name="onboarding-agent"
                          className="sr-only"
                          value={id}
                          checked={selected}
                          disabled={savingAgents}
                          onChange={() => void updateAgentDefaults({ preferred: id })}
                        />
                        <span className="agent-tile-icon">
                          {id === "auto" ? <Sparkles size={15}/> : <AgentIcon id={id} size={16}/>}
                        </span>
                        <span className="agent-tile-text">
                          <strong className="truncate">{id === "auto" ? "自动" : agentNames[id]}</strong>
                          <small className="truncate">{caps}</small>
                        </span>
                        {selected && <Check size={14} className="ok-icon"/>}
                      </label>
                    );
                  })}
                </div>
                {realInstalledAgents.length === 0 && (
                  <p className="onboarding-hint">
                    暂未在本机 PATH 中检测到真实智能体 CLI。可以先使用 <strong>Flow Mock</strong> 体验完整流程，稍后在「设置 → 智能体」查看 46 个智能体的安装指引或手动指定程序路径。
                  </p>
                )}
              </div>

              <div className="onboarding-panel">
                <h2>默认权限策略</h2>
                <div className="permission-grid" role="radiogroup" aria-label="默认权限策略">
                  {permissionChoices.map(({ id, label, desc }) => {
                    const selected = agentSettings.permission === id;
                    return (
                      <label key={id} className="choice-card compact" data-selected={selected || undefined}>
                        <input
                          type="radio"
                          name="onboarding-permission"
                          className="sr-only"
                          value={id}
                          checked={selected}
                          disabled={savingAgents}
                          onChange={() => void updateAgentDefaults({ permission: id })}
                        />
                        <div className="choice-card-head">
                          <strong>{label}</strong>
                          {selected && <Check size={14} className="ok-icon"/>}
                        </div>
                        <p>{desc}</p>
                      </label>
                    );
                  })}
                </div>
              </div>
            </section>
          )}

          {step === "terminal" && (
            <section className="onboarding-section">
              <header className="onboarding-intro with-action">
                <div>
                  <h1>选择默认终端 Shell</h1>
                  <p>仅用于新建普通终端。已有进程、智能体 CLI 和工作流保持各自配置，且每次启动前都会重新校验程序路径。</p>
                </div>
                <button type="button" className="secondary" disabled={shellsState.busy} onClick={shellsState.refresh}>
                  <RefreshCw size={13} className={shellsState.busy ? "animate-spin" : ""}/>重新检测
                </button>
              </header>

              <div className="onboarding-panel">
                <div className="shell-choice-list" role="radiogroup" aria-label="默认终端 Shell">
                  <label className="shell-choice-row" data-selected={prefs.terminalShell === undefined || undefined}>
                    <input
                      type="radio"
                      name="onboarding-shell"
                      className="sr-only"
                      value="auto"
                      checked={prefs.terminalShell === undefined}
                      onChange={() => desk().configure({ terminalShell: undefined })}
                    />
                    <Terminal size={16}/>
                    <div className="shell-choice-text">
                      <strong>自动选择（推荐）</strong>
                      <small>
                        {shellsState.automatic
                          ? `当前将使用 ${terminalShellNames[shellsState.automatic.id]} · ${shellsState.automatic.path}`
                          : "优先 PowerShell，其次 CMD、Git Bash"}
                      </small>
                    </div>
                    {prefs.terminalShell === undefined && <Check size={15} className="ok-icon"/>}
                  </label>

                  {shellsState.shells?.map(item => {
                    const selected = prefs.terminalShell === item.id;
                    const available = Boolean(item.path);
                    return (
                      <label
                        key={item.id}
                        className="shell-choice-row"
                        data-selected={selected || undefined}
                        data-disabled={!available || undefined}
                      >
                        <input
                          type="radio"
                          name="onboarding-shell"
                          className="sr-only"
                          value={item.id}
                          disabled={!available}
                          checked={selected}
                          onChange={() => desk().configure({ terminalShell: item.id })}
                        />
                        <SquareTerminal size={16}/>
                        <div className="shell-choice-text">
                          <strong>{terminalShellNames[item.id]}</strong>
                          <small className="truncate">{item.path || "未在本机检测到"}</small>
                        </div>
                        {selected ? <Check size={15} className="ok-icon"/> :
                          <span className="shell-badge">{available ? "可用" : "未安装"}</span>}
                      </label>
                    );
                  })}
                </div>
                {shellsState.failed && <p className="error-text" role="alert">未能检测本机 Shell，请检查本地运行时后重试。</p>}
              </div>
            </section>
          )}

          {step === "project" && (
            <section className="onboarding-section">
              <header className="onboarding-intro">
                <h1>添加你的第一个项目</h1>
                <p>打开本地 Git 仓库或任意普通文件夹作为工作区，也可以从本机运行中的 Orca 导入现有本地目录。</p>
              </header>

              {offline && <p>已选 Flow Mock。添加一个项目后打开示例草稿，多选项目时仅导入目录。</p>}
              <div className="project-actions-row">
                {window.flowDesktop && (
                  <button type="button" className="primary" disabled={addingPath || orcaBusy} onClick={() => void openProject()}>
                    <FolderOpen size={15}/>选择本地文件夹
                  </button>
                )}
                {window.flowDesktop?.listOrcaProjects && (
                  <button type="button" className="secondary" disabled={orcaLoading || orcaBusy || addingPath} onClick={() => void loadOrcaProjects()}>
                    <FolderPlus size={15}/>{orcaLoading ? "正在读取 Orca…" : "从本机 Orca 导入项目"}
                  </button>
                )}
              </div>

              <form className="onboarding-panel path-import-form" onSubmit={e => { e.preventDefault(); if (pathInput.trim() && !orcaBusy) void openProject(pathInput.trim()); }}>
                <label htmlFor="onboarding-project-path">或直接输入本地目录路径</label>
                <div className="path-input-row">
                  <input
                    id="onboarding-project-path"
                    type="text"
                    value={pathInput}
                    placeholder="输入 Git 仓库或文件夹的绝对路径"
                    onChange={e => setPathInput(e.target.value)}
                  />
                  <button type="submit" className="secondary" disabled={addingPath || orcaBusy || !pathInput.trim()}>
                    {addingPath ? "添加中…" : "添加路径"}
                  </button>
                </div>
                {projectError && <p className="error-text" role="alert">{projectError}</p>}
              </form>

              {orcaOpen && (
                <div className="onboarding-panel">
                  <div className="onboarding-panel-head">
                    <h2>本机 Orca 项目</h2>
                    <button type="button" className="secondary" disabled={orcaLoading} onClick={() => void loadOrcaProjects()}>
                      <RefreshCw size={12} className={orcaLoading ? "animate-spin" : ""}/>刷新
                    </button>
                  </div>
                  <p className="onboarding-hint">仅打开勾选的本地目录，不会导入 Orca 的聊天记录、登录凭据或启动脚本。</p>
                  {orcaError && <p className="error-text" role="alert">{orcaError}</p>}
                  {orcaLoading ? (
                    <p className="onboarding-hint"><LoaderCircle size={13} className="animate-spin"/> 正在读取本机 Orca 项目…</p>
                  ) : orcaItems.length > 0 ? (
                    <>
                      <div className="onboarding-orca-list">
                        {orcaItems.map(({ path, name, available }) => {
                          const added = existingProjectPaths.has(pathKey(path));
                          return (
                            <label key={path} className="onboarding-orca-row" title={path}>
                              <input
                                type="checkbox"
                                checked={orcaChecked.includes(path) && !added}
                                disabled={orcaBusy || !available || added}
                                onChange={e => setOrcaChecked(list => e.target.checked ? [...list, path] : list.filter(p => p !== path))}
                              />
                              <Folder size={15}/>
                              <span className="truncate"><strong>{name}</strong><small>{path}</small></span>
                              {added ? <span className="shell-badge">已添加</span> : !available && <span className="shell-badge">不可用</span>}
                            </label>
                          );
                        })}
                      </div>
                      {selectableOrca.length > 0 && (
                        <div className="orca-import-foot">
                          <button
                            type="button"
                            className="secondary"
                            disabled={orcaBusy}
                            onClick={() => setOrcaChecked(
                              orcaChecked.length === selectableOrca.length ? [] : selectableOrca.map(i => i.path)
                            )}
                          >
                            {orcaChecked.length === selectableOrca.length ? "取消全选" : "全选"}
                          </button>
                          <button
                            type="button"
                            className="primary"
                            disabled={orcaBusy || !orcaChecked.some(p => selectableOrca.some(i => i.path === p))}
                            onClick={() => void importSelectedOrca()}
                          >
                            {orcaBusy ? "正在导入…" : "导入所选项目"}
                          </button>
                        </div>
                      )}
                    </>
                  ) : !orcaError && <p className="onboarding-hint">未在 Orca 中发现可用的本地项目。</p>}
                </div>
              )}

              <div className="onboarding-panel">
                <h2>已添加到 Flow 的项目（{snap.projects.length}）</h2>
                {snap.projects.length === 0 ? (
                  <p className="onboarding-hint">还没有添加项目，也可以先跳过此步，稍后随时在左栏点击「添加项目」。</p>
                ) : (
                  <div className="added-projects-list">
                    {snap.projects.map(p => (
                      <div key={p.id} className="added-project-row">
                        <Folder size={15}/>
                        <div className="added-project-info">
                          <strong>{p.name}</strong>
                          <small className="truncate">{p.repoPath}</small>
                        </div>
                        <span className="shell-badge">{p.isGitRepo ? `Git · ${p.defaultBranch}` : "文件夹"}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          )}

          {step === "ready" && (
            <section className="onboarding-section">
              <div className="onboarding-hero">
                <div className="onboarding-done-badge" aria-hidden="true">
                  <Check size={24} strokeWidth={2.5}/>
                </div>
                <h1>一切准备就绪</h1>
                <p>所有偏好均已保存在本机，可随时按 <code>Ctrl+,</code> 打开设置或从应用菜单重新运行引导。</p>
              </div>

              <div className="summary-grid">
                <div className="summary-item">
                  <span>外观主题</span>
                  <strong>{themeModes.find(m => m.id === prefs.theme)?.label ?? "深色"} · {Math.round(prefs.zoom * 100)}%</strong>
                </div>
                <div className="summary-item">
                  <span>默认智能体</span>
                  <strong>{agentSettings.preferred === "auto" ? `自动 (${resolvedAgentLabel})` : resolvedAgentLabel} · {agentSettings.surface === "cli" ? "终端" : "聊天"}</strong>
                </div>
                {steps.includes("terminal") && (
                  <div className="summary-item">
                    <span>默认终端 Shell</span>
                    <strong>{prefs.terminalShell ? terminalShellNames[prefs.terminalShell] : "自动选择"}</strong>
                  </div>
                )}
                <div className="summary-item">
                  <span>工作区项目</span>
                  <strong>{snap.projects.length > 0 ? `已添加 ${snap.projects.length} 个项目` : "暂未添加（可稍后添加）"}</strong>
                </div>
              </div>

              <div className="tips-grid">
                <div className="tip-card">
                  <MessageSquare size={15}/>
                  <strong>@ 文件与 / 命令</strong>
                  <p>在聊天输入框输入 <code>@</code> 引用工作区文件，输入 <code>/</code> 触发内置快捷命令与智能体技能。</p>
                </div>
                <div className="tip-card">
                  <SquareTerminal size={15}/>
                  <strong>聊天与 CLI 切换</strong>
                  <p>按 <code>Ctrl+Shift+J</code> 在同一智能体的富文本聊天和原生终端 CLI 之间无缝切换。</p>
                </div>
                <div className="tip-card">
                  <Keyboard size={15}/>
                  <strong>全局搜索与快捷键</strong>
                  <p>按 <code>Ctrl+K</code> 搜索工作区、文件与历史会话，按 <code>Ctrl+/</code> 查看全部快捷键。</p>
                </div>
              </div>
            </section>
          )}
        </div>
      </main>

      <footer className="onboarding-footer">
        <div className="onboarding-footer-inner">
          {canBack ? (
            <button type="button" className="secondary" disabled={addingPath || orcaBusy} onClick={goBack}>
              <ArrowLeft size={14}/>上一步
            </button>
          ) : <span/>}
          <div className="onboarding-footer-right">
            {full && step === "project" && snap.projects.length === 0 && (
              <button type="button" className="secondary" onClick={goNext}>稍后再说</button>
            )}
            {!full && step === "welcome" ?
              <button type="button" className="secondary" disabled={savingAgents} onClick={() => {
                setOffline(false); setFull(true);
              }}>完整设置</button> :
            <button type="button" className="primary" disabled={addingPath || orcaBusy || savingAgents} onClick={goNext}>
              {step === "welcome" ? <>开始配置<ArrowRight size={14}/></> :
                isLast ? <>进入 Flow 工作台<ArrowRight size={14}/></> :
                <>下一步<ArrowRight size={14}/></>}
            </button>}
          </div>
        </div>
      </footer>
    </div>
  );
}
