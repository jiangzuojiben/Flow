import { useEffect, useState } from "react";
import {
  FolderGit2,
  GitBranch,
  Plus,
  Trash2,
  TerminalSquare,
  MessageSquare,
  Workflow,
  Layers,
  Users,
  Inbox,
  FolderOpen,
  AlertCircle,
  CheckCircle2,
  Cpu,
  RefreshCw,
  Sparkles,
  X,
  ArrowLeftRight,
} from "lucide-react";
import type { ProjectRecord } from "@flow/shared";
import { useFlowStore, type NavSection } from "./store/useFlowStore";
import { TerminalPane } from "./components/terminal/TerminalPane";
import { DiffInspector } from "./components/worktrees/DiffInspector";
import { CreateWorktreeModal } from "./components/worktrees/CreateWorktreeModal";
import { ChatSessionPane } from "./components/chat/ChatSessionPane";
import { NewSessionModal } from "./components/chat/NewSessionModal";
import { MultiPlanArena } from "./components/plans/MultiPlanArena";
import { WorkflowStudio } from "./components/workflow/WorkflowStudio";
import { TeamWorkHub } from "./components/teamwork/TeamWorkHub";

export function App() {
  const {
    connected,
    snapshot,
    activeNav,
    selectedWorktreeId,
    selectedTerminalId,
    selectedSessionId,
    messagesBySession,
    activeDiff,
    diffLoading,
    switchingSurface,
    sessionNotice,
    lastError,
    initialize,
    setActiveNav,
    selectWorktree,
    selectSession,
    switchSessionSurface,
    syncSessionTranscript,
    clearError,
    setSessionNotice,
    dispatchCommand,
  } = useFlowStore();

  const [worktreeModalProject, setWorktreeModalProject] = useState<ProjectRecord | null>(null);
  const [showNewSessionModal, setShowNewSessionModal] = useState(false);
  const [manualRepoPath, setManualRepoPath] = useState("");
  const [showManualImport, setShowManualImport] = useState(false);

  useEffect(() => {
    void initialize();
  }, [initialize]);

  const handleAddRepo = async () => {
    if (window.flowDesktop) {
      const picked = await window.flowDesktop.pickDirectory();
      if (picked) {
        const { mainWorktree } = await dispatchCommand({
          type: "project.import",
          repoPath: picked,
        });
        selectWorktree(mainWorktree.id);
      }
    } else {
      setShowManualImport(true);
    }
  };

  const handleManualImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualRepoPath.trim()) return;
    const { mainWorktree } = await dispatchCommand({
      type: "project.import",
      repoPath: manualRepoPath.trim(),
    });
    selectWorktree(mainWorktree.id);
    setManualRepoPath("");
    setShowManualImport(false);
  };

  const activeWorktree =
    snapshot.worktrees.find((w) => w.id === selectedWorktreeId) ?? snapshot.worktrees[0] ?? null;

  const activeTerminals = activeWorktree
    ? snapshot.terminals.filter((t) => t.worktreeId === activeWorktree.id)
    : [];

  const worktreeSessions = activeWorktree
    ? snapshot.agentSessions.filter((s) => s.worktreeId === activeWorktree.id)
    : [];

  const activeSession =
    worktreeSessions.find((s) => s.id === selectedSessionId) ?? worktreeSessions[0] ?? null;

  const activeSessionMessages = activeSession ? messagesBySession[activeSession.id] ?? [] : [];
  const needsYouCount = snapshot.decisionGates.filter((g) => g.status === "needs_you").length;

  const navItems: Array<{ id: NavSection; label: string; icon: React.ReactNode; badge?: number }> = [
    {
      id: "workspace",
      label: "Workspace (Chat | CLI)",
      icon: <TerminalSquare className="h-3.5 w-3.5" />,
    },
    {
      id: "plans",
      label: "Multi-Plan Arena",
      icon: <Layers className="h-3.5 w-3.5" />,
    },
    {
      id: "workflows",
      label: "Workflows (DAG & .ts)",
      icon: <Workflow className="h-3.5 w-3.5" />,
    },
    {
      id: "teamwork",
      label: "TeamWork & Bots",
      icon: <Users className="h-3.5 w-3.5" />,
    },
    {
      id: "inbox",
      label: "Needs You",
      icon: <Inbox className="h-3.5 w-3.5" />,
      badge: needsYouCount,
    },
  ];

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#090d16] text-slate-100">
      {/* Top Global Control Bar */}
      <header className="flex h-11 shrink-0 items-center justify-between border-b border-slate-800/90 bg-slate-950 px-3.5">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <div className="flex h-6 w-6 items-center justify-center rounded-md bg-gradient-to-br from-cyan-400 to-blue-600 text-xs font-black text-slate-950">
              F
            </div>
            <span className="text-sm font-bold tracking-tight text-slate-100">Flow ADE</span>
            <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
              v0.1 · Full ADE
            </span>
          </div>

          <nav className="ml-3 flex items-center gap-1">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveNav(item.id)}
                className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                  activeNav === item.id
                    ? "bg-slate-800/90 text-cyan-300 ring-1 ring-cyan-500/30"
                    : "text-slate-400 hover:bg-slate-900 hover:text-slate-200"
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
                {item.badge !== undefined && item.badge > 0 && (
                  <span className="rounded-full bg-amber-500 px-1.5 text-[10px] font-bold text-slate-950">
                    {item.badge}
                  </span>
                )}
              </button>
            ))}
          </nav>
        </div>

        <div className="flex items-center gap-2.5 text-xs">
          <div className="flex items-center gap-1.5 rounded-full border border-slate-800 bg-slate-900/80 px-2.5 py-1">
            <span
              className={`h-2 w-2 rounded-full ${
                connected ? "bg-emerald-400 shadow-[0_0_8px_#34d399]" : "bg-rose-500"
              }`}
            />
            <span className="text-[11px] text-slate-300">
              {connected ? "Runtime Connected" : "Reconnecting..."}
            </span>
          </div>
        </div>
      </header>

      {/* Error Toast Banner */}
      {lastError && (
        <div className="flex items-center justify-between border-b border-rose-500/30 bg-rose-950/60 px-4 py-2 text-xs text-rose-200">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 text-rose-400" />
            <span>{lastError}</span>
          </div>
          <button
            type="button"
            onClick={clearError}
            className="rounded px-2 py-0.5 text-rose-300 hover:bg-rose-900/60"
          >
            关闭
          </button>
        </div>
      )}

      {/* Main Workspace Body */}
      <div className="flex flex-1 overflow-hidden">
        {/* Left Sidebar: Projects, Isolated Git Worktrees & Detected Agent Harnesses */}
        <aside className="flex w-68 shrink-0 flex-col border-r border-slate-800/80 bg-slate-950/75">
          <div className="flex items-center justify-between border-b border-slate-800/70 px-3 py-2.5">
            <span className="text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
              Repositories &amp; Worktrees
            </span>
            <button
              type="button"
              onClick={() => void handleAddRepo()}
              className="flex items-center gap-1 rounded-md bg-cyan-500/15 px-2 py-1 text-xs font-medium text-cyan-300 ring-1 ring-cyan-500/30 transition hover:bg-cyan-500/25"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Add Repo</span>
            </button>
          </div>

          {showManualImport && (
            <form
              onSubmit={(e) => void handleManualImport(e)}
              className="border-b border-slate-800 bg-slate-900/70 p-2.5 space-y-2"
            >
              <input
                type="text"
                value={manualRepoPath}
                onChange={(e) => setManualRepoPath(e.target.value)}
                placeholder="输入本地 Git 仓库路径 (如 d:\Dev\FlowSandbox)..."
                className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 focus:border-cyan-500 focus:outline-none"
              />
              <div className="flex justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowManualImport(false)}
                  className="rounded px-2 py-1 text-[11px] text-slate-400 hover:bg-slate-800"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="rounded bg-cyan-500 px-2.5 py-1 text-[11px] font-semibold text-slate-950"
                >
                  导入
                </button>
              </div>
            </form>
          )}

          {/* Project & Worktree Tree */}
          <div className="flex-1 overflow-y-auto p-2 space-y-3">
            {snapshot.projects.length === 0 ? (
              <div className="mt-8 rounded-xl border border-dashed border-slate-800 p-4 text-center">
                <FolderGit2 className="mx-auto h-7 w-7 text-slate-500" />
                <p className="mt-2 text-xs font-medium text-slate-300">尚未导入任何仓库</p>
                <p className="mt-1 text-[11px] text-slate-500">
                  点击右上角 Add Repo 导入 <code className="text-cyan-400">d:\Dev\FlowSandbox</code> 开始演练。
                </p>
              </div>
            ) : (
              snapshot.projects.map((project) => {
                const projectWorktrees = snapshot.worktrees.filter(
                  (w) => w.projectId === project.id
                );
                return (
                  <div key={project.id} className="space-y-1">
                    <div className="group flex items-center justify-between rounded-md px-2 py-1 text-xs font-semibold text-slate-300">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
                        <span className="truncate">{project.name}</span>
                      </div>
                      {project.isGitRepo && (
                        <button
                          type="button"
                          onClick={() => setWorktreeModalProject(project)}
                          className="rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-cyan-300"
                          title="Create isolated child Git worktree (+)"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>

                    <div className="space-y-0.5 pl-2">
                      {projectWorktrees.map((wt) => {
                        const isSelected = activeWorktree?.id === wt.id;
                        const sessCount = snapshot.agentSessions.filter(
                          (s) => s.worktreeId === wt.id
                        ).length;
                        const termCount = snapshot.terminals.filter(
                          (t) => t.worktreeId === wt.id && t.status === "running"
                        ).length;
                        return (
                          <div
                            key={wt.id}
                            onClick={() => {
                              selectWorktree(wt.id);
                              setActiveNav("workspace");
                            }}
                            className={`group flex cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-xs transition ${
                              isSelected
                                ? "bg-cyan-500/15 text-cyan-200 ring-1 ring-cyan-500/30"
                                : "text-slate-400 hover:bg-slate-900 hover:text-slate-200"
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <GitBranch className="h-3 w-3 shrink-0 text-emerald-400" />
                                <span className="truncate font-medium">{wt.name}</span>
                              </div>
                              <div className="mt-0.5 flex items-center gap-1.5 pl-4 text-[10px] text-slate-500">
                                <span className="truncate font-mono">{wt.branch}</span>
                                {sessCount > 0 && (
                                  <span className="rounded bg-cyan-500/15 px-1 text-cyan-300">
                                    {sessCount} Agent
                                  </span>
                                )}
                                {termCount > 0 && (
                                  <span className="rounded bg-emerald-500/15 px-1 text-emerald-300">
                                    {termCount} PTY
                                  </span>
                                )}
                              </div>
                            </div>

                            {!wt.isMainCheckout && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void dispatchCommand({
                                    type: "worktree.remove",
                                    worktreeId: wt.id,
                                    force: true,
                                  });
                                }}
                                className="ml-1 hidden rounded p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300 group-hover:block"
                                title="Remove isolated worktree"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Detected Local Agent Harnesses Dock */}
          <div className="border-t border-slate-800/80 bg-slate-950 p-3">
            <div className="mb-2 flex items-center gap-1.5 text-[10px] font-semibold tracking-wider text-slate-400 uppercase">
              <Cpu className="h-3 w-3 text-cyan-400" />
              <span>Detected Agent Harnesses</span>
            </div>
            <div className="space-y-1">
              {snapshot.installedAgents.map((agent) => (
                <div
                  key={agent.providerId}
                  className="flex items-center justify-between text-[11px]"
                >
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        agent.installed ? "bg-emerald-400" : "bg-slate-600"
                      }`}
                    />
                    <span className={agent.installed ? "text-slate-200" : "text-slate-500"}>
                      {agent.displayName}
                    </span>
                  </div>
                  <span className="max-w-[92px] truncate font-mono text-[10px] text-slate-500">
                    {agent.installed ? agent.version || "ready" : "missing"}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </aside>

        {/* Center Main Stage */}
        <main className="flex flex-1 overflow-hidden">
          {activeNav === "workspace" ? (
            activeWorktree ? (
              <div className="flex flex-1 overflow-hidden">
                <div className="flex flex-1 flex-col overflow-hidden">
                  {/* Worktree Header */}
                  <div className="flex items-center justify-between border-b border-slate-800/80 bg-slate-950/60 px-4 py-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-slate-100">
                          {activeWorktree.name}
                        </span>
                        <span className="rounded-md bg-emerald-500/15 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                          {activeWorktree.branch}
                        </span>
                        {!activeWorktree.isMainCheckout && (
                          <span className="rounded bg-cyan-500/15 px-1.5 py-0.5 text-[10px] text-cyan-300">
                            Isolated Worktree
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 flex items-center gap-2 text-[11px] text-slate-400">
                        <span className="truncate font-mono">{activeWorktree.path}</span>
                        {window.flowDesktop && (
                          <button
                            type="button"
                            onClick={() =>
                              void window.flowDesktop?.openInExplorer(activeWorktree.path)
                            }
                            className="inline-flex items-center gap-1 text-cyan-400 hover:underline"
                          >
                            <FolderOpen className="h-3 w-3" />
                            <span>Explorer</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Orca-style Seamless Chat | CLI Toggle for Active Agent Session */}
                    {activeSession ? (
                      <div className="flex items-center gap-2">
                        {activeSession.providerSessionId && (
                          <span
                            className="rounded border border-slate-800 bg-slate-900 px-2 py-1 font-mono text-[10px] text-slate-400"
                            title={`Native CLI Session ID: ${activeSession.providerSessionId}`}
                          >
                            sid:{activeSession.providerSessionId.slice(0, 8)}
                          </span>
                        )}

                        <button
                          type="button"
                          onClick={() => void syncSessionTranscript(activeSession.id)}
                          className="rounded-md border border-slate-800 bg-slate-900 p-1.5 text-slate-400 hover:border-cyan-500/40 hover:text-cyan-300"
                          title="从本地 CLI JSONL Transcript 手动同步消息"
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                        </button>

                        <div className="flex items-center rounded-lg border border-slate-800 bg-slate-900 p-0.5">
                          <button
                            type="button"
                            disabled={switchingSurface}
                            onClick={() => {
                              if (activeSession.surface !== "chat") {
                                void switchSessionSurface(activeSession.id, "chat");
                              }
                            }}
                            className={`flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition ${
                              activeSession.surface === "chat"
                                ? "bg-cyan-500 text-slate-950 font-semibold"
                                : "text-slate-400 hover:text-slate-200"
                            }`}
                          >
                            <MessageSquare className="h-3.5 w-3.5" />
                            <span>Chat</span>
                          </button>
                          <button
                            type="button"
                            disabled={switchingSurface}
                            onClick={() => {
                              if (activeSession.surface !== "cli") {
                                void switchSessionSurface(activeSession.id, "cli");
                              }
                            }}
                            className={`flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition ${
                              activeSession.surface === "cli"
                                ? "bg-cyan-500 text-slate-950 font-semibold"
                                : "text-slate-400 hover:text-slate-200"
                            }`}
                          >
                            <TerminalSquare className="h-3.5 w-3.5" />
                            <span>CLI</span>
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setShowNewSessionModal(true)}
                        className="flex items-center gap-1.5 rounded-lg bg-cyan-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>New Agent Session</span>
                      </button>
                    )}
                  </div>

                  {/* Multi-Agent Session Strip */}
                  <div className="flex items-center justify-between border-b border-slate-800/70 bg-slate-900/50 px-3 py-1.5">
                    <div className="flex items-center gap-1 overflow-x-auto">
                      {worktreeSessions.map((sess) => {
                        const isSelected = activeSession?.id === sess.id;
                        return (
                          <div
                            key={sess.id}
                            onClick={() => selectSession(sess.id)}
                            className={`group flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1 text-xs transition ${
                              isSelected
                                ? "bg-slate-800 text-cyan-200 ring-1 ring-cyan-500/35"
                                : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
                            }`}
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                sess.status === "running"
                                  ? "animate-pulse bg-cyan-400"
                                  : sess.status === "error"
                                    ? "bg-rose-400"
                                    : "bg-emerald-400"
                              }`}
                            />
                            <span className="rounded bg-slate-950 px-1 py-0.2 font-mono text-[10px] uppercase text-slate-300">
                              {sess.providerId}
                            </span>
                            <span className="max-w-[140px] truncate font-medium">{sess.title}</span>
                            <span className="text-[10px] text-slate-500">
                              [{sess.surface.toUpperCase()}]
                            </span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void dispatchCommand({
                                  type: "session.delete",
                                  sessionId: sess.id,
                                });
                              }}
                              className="rounded p-0.5 text-slate-500 opacity-60 hover:bg-slate-700 hover:text-rose-300 group-hover:opacity-100"
                              title="Close Agent Session"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                        );
                      })}

                      <button
                        type="button"
                        onClick={() => setShowNewSessionModal(true)}
                        className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-cyan-300 hover:bg-slate-800"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>Agent Session</span>
                      </button>
                    </div>

                    {activeSession && (
                      <div className="flex items-center gap-2 text-[11px] text-slate-400">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                            activeSession.policy === "plan_readonly"
                              ? "bg-amber-500/15 text-amber-300"
                              : "bg-emerald-500/15 text-emerald-300"
                          }`}
                        >
                          {activeSession.policy === "plan_readonly" ? "Read-Only Plan" : "Worktree Write"}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Seamless Handoff Notification Bar */}
                  {sessionNotice && (
                    <div className="flex items-center justify-between border-b border-cyan-500/25 bg-cyan-950/40 px-4 py-1.5 text-[11px] text-cyan-200">
                      <div className="flex items-center gap-2">
                        <ArrowLeftRight className="h-3.5 w-3.5 text-cyan-400" />
                        <span>{sessionNotice}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setSessionNotice(null)}
                        className="text-cyan-400 hover:text-cyan-200"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}

                  {/* Active Surface Stage */}
                  <div className="flex-1 overflow-hidden">
                    {activeSession ? (
                      activeSession.surface === "chat" ? (
                        <ChatSessionPane
                          session={activeSession}
                          messages={activeSessionMessages}
                        />
                      ) : (
                        <TerminalPane
                          worktree={activeWorktree}
                          terminals={activeTerminals}
                          selectedTerminalId={activeSession.activeTerminalId ?? selectedTerminalId}
                          installedAgents={snapshot.installedAgents}
                        />
                      )
                    ) : (
                      <TerminalPane
                        worktree={activeWorktree}
                        terminals={activeTerminals}
                        selectedTerminalId={selectedTerminalId}
                        installedAgents={snapshot.installedAgents}
                      />
                    )}
                  </div>
                </div>

                <DiffInspector
                  worktree={activeWorktree}
                  diff={activeDiff}
                  loading={diffLoading}
                  recentEvents={snapshot.recentEvents}
                />
              </div>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
                <div className="max-w-md rounded-2xl border border-slate-800 bg-slate-900/50 p-7">
                  <FolderGit2 className="mx-auto h-10 w-10 text-cyan-400" />
                  <h2 className="mt-3 text-base font-bold text-slate-100">
                    欢迎使用 Flow Multi-Agent ADE
                  </h2>
                  <p className="mt-2 text-xs leading-relaxed text-slate-400">
                    已为你准备好测试沙盒工程 <code className="text-cyan-300">d:\Dev\FlowSandbox</code>。
                    导入后即可体验隔离 Git Worktree、多 Agent 结构化 Chat 与原生 CLI 无缝双向切换。
                  </p>
                  <button
                    type="button"
                    onClick={() => void handleAddRepo()}
                    className="mt-5 inline-flex items-center gap-2 rounded-lg bg-cyan-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-400"
                  >
                    <Plus className="h-4 w-4" />
                    <span>选择本地 Git 仓库</span>
                  </button>
                </div>
              </div>
            )
          ) : activeNav === "plans" ? (
            activeWorktree ? (
              <MultiPlanArena
                worktree={activeWorktree}
                plans={snapshot.plans}
                installedAgents={snapshot.installedAgents}
              />
            ) : (
              <div className="flex flex-1 items-center justify-center p-8 text-xs text-slate-400">
                请先在左侧导入一个本地 Git 仓库（如 d:\Dev\FlowSandbox）以启动 Multi-Plan Arena。
              </div>
            )
          ) : activeNav === "workflows" ? (
            activeWorktree ? (
              <WorkflowStudio
                worktree={activeWorktree}
                workflows={snapshot.workflows}
                workflowRuns={snapshot.workflowRuns}
                decisionGates={snapshot.decisionGates}
              />
            ) : (
              <div className="flex flex-1 items-center justify-center p-8 text-xs text-slate-400">
                请先在左侧导入一个本地 Git 仓库（如 d:\Dev\FlowSandbox）以启动 Workflow Studio。
              </div>
            )
          ) : activeNav === "inbox" ? (
            <div className="flex-1 overflow-y-auto p-6">
              <h2 className="text-base font-bold text-slate-100">Needs You · 全局决策收件箱</h2>
              <p className="mt-1 text-xs text-slate-400">
                集中处理来自多 Plan 竞赛裁决、Workflow 决策门（<code>ask</code>）与 TeamWork 返工熔断的待决事项。
              </p>
              {snapshot.decisionGates.length === 0 ? (
                <div className="mt-6 flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-900/50 p-4 text-xs text-slate-400">
                  <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                  <span>当前没有阻塞等待你拍板的 Decision Gate。</span>
                </div>
              ) : (
                <div className="mt-4 space-y-4">
                  {snapshot.decisionGates.map((gate) => (
                    <div
                      key={gate.id}
                      className={`rounded-2xl border p-4 ${
                        gate.status === "needs_you"
                          ? "border-amber-500/40 bg-slate-900/80"
                          : "border-slate-800 bg-slate-900/40 opacity-75"
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] uppercase text-cyan-300">
                            {gate.sourceType}
                          </span>
                          <span className="text-sm font-semibold text-slate-100">{gate.title}</span>
                        </div>
                        <span
                          className={`rounded px-2 py-0.5 text-[11px] font-semibold ${
                            gate.status === "needs_you"
                              ? "bg-amber-500/20 text-amber-300"
                              : "bg-emerald-500/20 text-emerald-300"
                          }`}
                        >
                          {gate.status === "needs_you" ? "Needs You" : "Resolved"}
                        </span>
                      </div>
                      <p className="mt-2 text-xs text-slate-300">{gate.question}</p>

                      {gate.evidenceSummary && (
                        <pre className="mt-2.5 overflow-x-auto rounded-lg bg-slate-950 p-2.5 font-mono text-[11px] text-slate-400">
                          {gate.evidenceSummary}
                        </pre>
                      )}

                      {gate.status === "needs_you" ? (
                        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                          {gate.options.map((opt) => (
                            <button
                              key={opt.id}
                              type="button"
                              onClick={() =>
                                void dispatchCommand({
                                  type: "gate.resolve",
                                  gateId: gate.id,
                                  optionId: opt.id,
                                })
                              }
                              className={`flex flex-col items-start rounded-xl border p-3 text-left transition ${
                                opt.recommended
                                  ? "border-cyan-500/50 bg-cyan-500/10 hover:bg-cyan-500/20"
                                  : "border-slate-800 bg-slate-950/70 hover:border-slate-600"
                              }`}
                            >
                              <div className="flex items-center gap-2 text-xs font-semibold text-slate-100">
                                <span>{opt.label}</span>
                                {opt.recommended && (
                                  <span className="rounded bg-cyan-500 px-1.5 py-0.2 text-[9px] font-bold text-slate-950">
                                    推荐
                                  </span>
                                )}
                              </div>
                              {opt.description && (
                                <span className="mt-1 text-[11px] text-slate-400">
                                  {opt.description}
                                </span>
                              )}
                            </button>
                          ))}
                        </div>
                      ) : (
                        gate.resolution && (
                          <div className="mt-3 rounded-lg border border-emerald-500/30 bg-emerald-950/20 px-3 py-2 text-xs text-emerald-300">
                            已裁决：<strong>{gate.resolution.optionId}</strong>{" "}
                            <span className="text-[10px] text-emerald-400/70">
                              ({new Date(gate.resolution.resolvedAt).toLocaleTimeString()})
                            </span>
                          </div>
                        )
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            activeWorktree ? (
              <TeamWorkHub
                worktree={activeWorktree}
                roleBots={snapshot.roleBots}
                teamPipelines={snapshot.teamPipelines}
                teamRooms={snapshot.teamRooms}
                installedAgents={snapshot.installedAgents}
              />
            ) : (
              <div className="flex flex-1 items-center justify-center p-8 text-xs text-slate-400">
                请先在左侧导入一个本地 Git 仓库（如 d:\Dev\FlowSandbox）以启动 TeamWork 协作指挥台。
              </div>
            )
          )}
        </main>
      </div>

      {worktreeModalProject && (
        <CreateWorktreeModal
          project={worktreeModalProject}
          onClose={() => setWorktreeModalProject(null)}
        />
      )}

      {showNewSessionModal && activeWorktree && (
        <NewSessionModal
          worktree={activeWorktree}
          installedAgents={snapshot.installedAgents}
          onClose={() => setShowNewSessionModal(false)}
        />
      )}
    </div>
  );
}
