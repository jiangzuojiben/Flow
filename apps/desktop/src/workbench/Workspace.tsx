import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { CircleAlert, FolderOpen, GitBranch, LoaderCircle, Play, Plus, RefreshCw, RotateCcw, X } from "lucide-react";
import { TerminalShellError, type AppStateSnapshot, type WorktreeRecord } from "@flow/shared";
import type { StartupContext } from "../types/desktop";
import { useFlowStore } from "../store/useFlowStore";
import { flushDrafts, useBuffers, useDesk } from "./desk";
import { DraftReadWarning } from "./DraftWarning";
import { addProject, desk, flow, report, show, useOverlay } from "./actions";
import {
  findProjectPreview, previewRestoreTargetLabel, previewSourceInfo, refreshMainPreview, stopMainPreview,
} from "./mainPreview";
import { shouldAutoShowOnboarding, shouldMarkExistingUserOnboarded } from "./onboarding";
import { IconButton, ResizeHandle } from "./ui";
import { AppMenu, Rail, Sidebar, SideHeader } from "./Sidebar";
import { Inspector } from "./Inspector";
import { StatusBar } from "./StatusBar";
import { Dialogs } from "./Dialogs";
import { Features } from "./Features";
import { Panes } from "./Panes";
import { TicketReview } from "../components/teamwork/TicketReview";
import { RecentTabSwitcher } from "./RecentTabSwitcher";
import { useShortcuts } from "./shortcuts";
import { useConversationActivity } from "./activity";
import { useDesktopNotifications } from "./notifications";
import { NoticeConfirmation } from "./NoticeConfirmation";
import { PluginConfirmation } from "./plugins/PluginConfirmation";
import { useWorkflowDrafts } from "./workflowDrafts";
import { useDraftStatus } from "./promptDrafts";
import { useReviewSync } from "./review";
import { useWorkbenchAppearance } from "./useAppearance";
import { useSettingsFocus } from "./settings/useSettingsFocus";

const FloatingTerminal = lazy(() => import("./TerminalView").then(m => ({ default: m.FloatingTerminal })));

function Welcome() {
  const ready = useFlowStore(s => s.ready);
  const left = useDesk(s => s.prefs.leftOpen);
  return <main className="panes">
    <section className="pane">
      <div className="tab-bar title-drag native-inset">
        {!left && <AppMenu/>}
        <div className="tab" aria-selected>Flow</div>
        <IconButton label="添加项目" onClick={() => report(addProject())}><Plus/></IconButton>
      </div>
      <div className="surface">
        <div className="chat-empty">
          {ready ? <>
            <div className="empty-icon"><FolderOpen/></div>
            <h2>打开项目，开始聊天</h2>
            <p>选择本地 Git 仓库或文件夹作为工作区。</p>
            <div className="row">
              <button className="primary" onClick={() => report(addProject())}><Plus size={15}/>添加项目</button>
              {window.flowDesktop && <button className="secondary" onClick={() => show({ type: "import" })}>输入路径</button>}
            </div>
            {window.flowDesktop?.listOrcaProjects && <button className="orca-import"
              onClick={() => show({ type: "orcaProjects" })}>从 Orca 添加项目</button>}
            <button className="orca-import" onClick={() => show({ type: "onboarding", replay: true })}>运行设置引导</button>
          </> : <><LoaderCircle size={20} className="animate-spin"/><p>正在连接本地运行时…</p></>}
        </div>
      </div>
    </section>
  </main>;
}

function Toast() {
  const error = useFlowStore(s => s.lastError);
  const notice = useFlowStore(s => s.sessionNotice);
  const close = error ? flow().clearError : () => flow().setSessionNotice(null);
  useEffect(() => {
    if (error || !notice) return;
    const timer = setTimeout(() => flow().setSessionNotice(null), 3600);
    return () => clearTimeout(timer);
  }, [notice, error]);
  if (!error && !notice) return null;
  return <div className="toast" role={error ? "alert" : "status"}>
    {error && <CircleAlert size={15} className="danger"/>}<span>{error instanceof Error ? error.message : error || notice}</span>
    {error instanceof TerminalShellError && <button className="secondary" onClick={() => {
      close(); show({ type: "settings", page: "terminal" });
    }}>修复 Shell</button>}
    <IconButton label="关闭提示" onClick={close}><X/></IconButton>
  </div>;
}

function normalizePathKey(path: string) {
  const cleaned = path.replace(/[\\/]+$/, "");
  return window.flowDesktop?.platform === "win32" ? cleaned.replaceAll("\\", "/").toLowerCase() : cleaned;
}

function openOrImportProjectPath(dirPath: string) {
  const key = normalizePathKey(dirPath);
  const snap = flow().snapshot;
  const checkout = snap.worktrees.find(w => normalizePathKey(w.path) === key);
  if (checkout) {
    flow().selectWorktree(checkout.id);
    return;
  }
  const existing = snap.projects.find(p => normalizePathKey(p.repoPath) === key);
  if (existing) {
    const wt = snap.worktrees.find(w => w.projectId === existing.id && w.isMainCheckout)
      ?? snap.worktrees.find(w => w.projectId === existing.id);
    if (wt) {
      flow().selectWorktree(wt.id);
      return;
    }
  }
  report(addProject(dirPath));
}

export function MainPreviewBanner({ wt }: { wt: WorktreeRecord }) {
  const snap = useFlowStore(s => s.snapshot);
  const preview = wt.isMainCheckout ? findProjectPreview(snap, wt.projectId) : undefined;
  const [busy, setBusy] = useState<"refresh" | "stop" | null>(null);
  if (!preview) return null;
  const source = previewSourceInfo(snap, preview);
  const restoreTarget = previewRestoreTargetLabel(preview);
  const run = async (kind: "refresh" | "stop", fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(kind);
    try { await fn(); }
    finally { setBusy(null); }
  };
  return <section
    aria-label="主工程临时试玩横幅"
    className="main-preview-banner native-inset"
    role="status"
  >
    <div className="main-preview-banner-info">
      <span className="main-preview-banner-pill">
        <Play size={11}/>主工程试玩中
      </span>
      <span className="main-preview-banner-source truncate" title={`${source.label} · ${source.branch} (${preview.snapshotCommit})`}>
        正在试玩 <strong>{source.label}</strong>
        {source.label !== source.branch && (
          <code className="main-preview-branch"><GitBranch size={11}/>{source.branch}</code>
        )}
      </span>
      <code className="main-preview-sha" title={`快照提交：${preview.snapshotCommit}`}>{source.shortSha}</code>
      {!source.worktree && (
        <span className="main-preview-missing">（源工作树已移除）</span>
      )}
    </div>
    <div className="main-preview-banner-actions">
      <button
        type="button"
        className="main-preview-btn"
        disabled={Boolean(busy) || !source.worktree}
        title={source.worktree ? "重新打包源工作树最新改动并更新主工程试玩快照" : "源工作树已不存在，无法刷新快照"}
        onClick={() => report(run("refresh", () => refreshMainPreview(preview.projectId)))}
      >
        <RefreshCw size={12} className={busy === "refresh" ? "animate-spin" : ""}/>
        <span>{busy === "refresh" ? "刷新中…" : "刷新试玩"}</span>
      </button>
      <button
        type="button"
        className="main-preview-btn is-stop"
        disabled={Boolean(busy)}
        title={`结束临时试玩并还原主工程到 ${restoreTarget}`}
        onClick={() => report(run("stop", () => stopMainPreview(preview.projectId)))}
      >
        <RotateCcw size={12}/>
        <span>{busy === "stop" ? "还原中…" : `结束试玩 · 还原 ${restoreTarget}`}</span>
      </button>
    </div>
  </section>;
}

export function countActiveAiTasks(snap: AppStateSnapshot): number {
  return snap.agentSessions.filter(s => s.status === "running").length
    + snap.teamRooms.filter(r => r.status === "running").length
    + snap.teamPipelines.filter(p => p.status === "running").length
    + snap.workflowRuns.filter(w => w.status === "running").length
    + (snap.epicAutoRuns?.filter(r => r.status === "running").length ?? 0);
}

function useCloseGuardSync() {
  const activeAiTasks = useFlowStore(s => countActiveAiTasks(s.snapshot));
  const hasUnsavedFiles = useBuffers(s => Object.keys(s.files).length > 0);
  const hasUnsavedWorkflows = useWorkflowDrafts(s => Object.keys(s.drafts).length > 0);
  const hasDraftRisk = useDraftStatus(s => !!(s.pending || s.restoring || s.skipped.size || s.failed.size
    || s.textError || s.indexError || s.cleanupError || s.preferencesError || s.readError));
  const hasUnsavedChanges = hasUnsavedFiles || hasUnsavedWorkflows || hasDraftRisk;

  useEffect(() => {
    window.flowDesktop?.setCloseGuardState?.({ activeAiTasks, hasUnsavedChanges });
  }, [activeAiTasks, hasUnsavedChanges]);
}

export function Workspace() {
  const settingsOpen = useOverlay(s => s.overlay?.type === "settings");
  const onboardingOpen = useOverlay(s => s.overlay?.type === "onboarding");
  const fullscreenOverlay = settingsOpen || onboardingOpen;
  const ready = useFlowStore(s => s.ready);
  const selected = useFlowStore(s => s.selectedWorktreeId);
  const wt = useFlowStore(s => s.snapshot.worktrees.find(w => w.id === selected));
  const floating = useDesk(s => selected ? s.layouts[selected]?.floating : undefined);
  const active = useFlowStore(s => s.activeNav);
  const prefs = useDesk(s => s.prefs);
  const [width, setWidth] = useState(innerWidth);
  const [startupContext, setStartupContext] = useState<StartupContext | null>(null);
  const onboardingEvaluated = useRef(false);
  const right = wt && prefs.rightOpen && active === "workspace";
  const reviewing = useDesk(s => selected && s.layouts[selected]?.groups.some(g =>
    g.tabs.some(t => t.id === g.active && t.kind === "diff")));
  const watchChanges = active === "workspace" && (reviewing || right && prefs.panel === "diff");
  const compact = width < 980;
  const leftWidth = Math.min(prefs.leftWidth, Math.max(244, width - (right && !compact ? 640 : 335)));
  const rightWidth = Math.min(prefs.rightWidth, Math.max(276, width - (prefs.leftOpen && !compact ? leftWidth : 0) - 360));
  useShortcuts();
  useConversationActivity();
  useCloseGuardSync();
  useReviewSync(selected);
  useDesktopNotifications();
  useSettingsFocus(fullscreenOverlay);
  useWorkbenchAppearance(fullscreenOverlay || Boolean(right && !compact));

  useEffect(() => {
    let activeMount = true;
    const bridge = window.flowDesktop;
    if (bridge?.getStartupContext) {
      void bridge.getStartupContext()
        .then(ctx => { if (activeMount) setStartupContext(ctx); })
        .catch(() => { if (activeMount) setStartupContext({ skipAutoOnboarding: false, forceOnboarding: false }); });
    } else {
      setStartupContext({ skipAutoOnboarding: false, forceOnboarding: false });
    }
    const offOpen = bridge?.onOpenProjectPath?.(dirPath => {
      if (flow().ready) openOrImportProjectPath(dirPath);
    });
    return () => {
      activeMount = false;
      offOpen?.();
    };
  }, []);

  useEffect(() => {
    if (!ready || !startupContext || onboardingEvaluated.current) return;
    onboardingEvaluated.current = true;
    if (startupContext.pendingProjectPath) {
      openOrImportProjectPath(startupContext.pendingProjectPath);
    }
    const snap = flow().snapshot;
    const check = {
      ready,
      onboardingDone: desk().prefs.onboardingDone,
      projectCount: snap.projects.length,
      sessionCount: snap.agentSessions.length,
      agentSettingsRevision: snap.agentSettings?.revision ?? 0,
      skipAutoOnboarding: startupContext.skipAutoOnboarding,
      forceOnboarding: startupContext.forceOnboarding,
    };
    if (shouldMarkExistingUserOnboarded(check)) {
      desk().configure({ onboardingDone: true });
      return;
    }
    if (shouldAutoShowOnboarding(check) && !useOverlay.getState().overlay) {
      show({ type: "onboarding" });
    }
  }, [ready, startupContext]);

  useEffect(() => {
    if (!watchChanges || !selected) return;
    void flow().refreshDiff(selected);
    const timer = setInterval(() => {
      if (!document.hidden && !flow().diffLoading) void flow().refreshDiff(selected);
    }, 6500);
    return () => clearInterval(timer);
  }, [watchChanges, selected]);

  useEffect(() => {
    void flow().initialize();
    const resize = () => setWidth(innerWidth);
    const preventDrop = (e: DragEvent) => { if (e.dataTransfer?.types.includes("Files")) e.preventDefault(); };
    const checkUnsaved = (e: BeforeUnloadEvent) => {
      if (flushDrafts() || Object.keys(useBuffers.getState().files).length || Object.keys(useWorkflowDrafts.getState().drafts).length) {
        e.preventDefault();
        e.returnValue = true;
      }
    };
    window.addEventListener("resize", resize);
    window.addEventListener("beforeunload", checkUnsaved);
    window.addEventListener("drop", preventDrop);
    window.addEventListener("dragover", preventDrop);
    return () => {
      window.removeEventListener("resize", resize);
      window.removeEventListener("beforeunload", checkUnsaved);
      window.removeEventListener("drop", preventDrop);
      window.removeEventListener("dragover", preventDrop);
    };
  }, []);
  useEffect(() => {
    if (window.flowDesktop?.setZoom) report(window.flowDesktop.setZoom(prefs.zoom));
    else document.documentElement.style.zoom = String(prefs.zoom);
  }, [prefs.zoom]);
  useEffect(() => { document.title = wt ? wt.name + " · Flow" : "Flow"; }, [wt?.name]);

  const desktop = window.flowDesktop?.setZoom ? window.flowDesktop.platform : "web";
  return <div className={`workspace ${desktop}${right ? " with-inspector" : ""}${!prefs.leftOpen ? " hide-sidebar" : ""}`}>
    <RecentTabSwitcher wtId={active === "workspace" ? wt?.id : undefined}/>
    <div className="desk" inert={fullscreenOverlay}>
      {(prefs.leftOpen || prefs.rail) && <div className="left" style={{ width: prefs.leftOpen ? leftWidth : 40 }}>
        {prefs.leftOpen ? <SideHeader/> :
          <div className="title-drag mini-header"><IconButton label="展开侧边栏" onClick={() => desk().configure({ leftOpen: true })}>
            <SidebarIcon/>
          </IconButton></div>}
        <div className="side-body">
          {prefs.rail && <Rail/>}
          {prefs.leftOpen && <Sidebar/>}
        </div>
        {prefs.leftOpen && <ResizeHandle label="调整侧边栏宽度" size={leftWidth}
          onSize={size => desk().configure({ leftWidth: Math.max(244, Math.min(620, size)) })}
          reset={() => desk().configure({ leftWidth: 344 })}/>}
      </div>}
      {active !== "workspace" ? <Features wt={wt}/> : wt ? <div className="ticket-workspace">
        <MainPreviewBanner wt={wt}/>
        <div className="ticket-workspace-body">
          <Panes wt={wt} key={wt.id + wt.branch}/>
          <TicketReview wt={wt}/>
        </div>
      </div> : <Welcome/>}
      {right && <div className={"inspector-host" + (compact ? " floating" : "")} style={{ width: rightWidth }}>
        <Inspector wt={wt} key={wt.id + wt.branch}/>
        <ResizeHandle label="调整右侧边栏宽度" className="left-seam" size={rightWidth} reverse
          onSize={size => desk().configure({ rightWidth: Math.max(276, Math.min(780, size)) })}
          reset={() => desk().configure({ rightWidth: 344 })}/>
      </div>}
    </div>
    {wt && floating?.visible && <Suspense fallback={null}>
      <FloatingTerminal wtId={wt.id} name={wt.name} id={floating.id} key={floating.id}/>
    </Suspense>}
    {!fullscreenOverlay && <DraftReadWarning/>}
    <StatusBar/>
    <Toast/>
    <Dialogs/>
    <NoticeConfirmation/>
    <PluginConfirmation/>
  </div>;
}

function SidebarIcon() {
  return <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
    <rect x="1.5" y="3" width="13" height="10" rx="2"/><path d="M6 3v10"/>
  </svg>;
}
