import { lazy, Suspense, useEffect, useState } from "react";
import { CircleAlert, FolderOpen, LoaderCircle, Plus, X } from "lucide-react";
import { TerminalShellError } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { flushDrafts, useBuffers, useDesk } from "./desk";
import { DraftReadWarning } from "./DraftWarning";
import { addProject, desk, flow, report, show, useOverlay } from "./actions";
import { IconButton, ResizeHandle } from "./ui";
import { AppMenu, Rail, Sidebar, SideHeader } from "./Sidebar";
import { Inspector } from "./Inspector";
import { StatusBar } from "./StatusBar";
import { Dialogs } from "./Dialogs";
import { Features } from "./Features";
import { Panes } from "./Panes";
import { RecentTabSwitcher } from "./RecentTabSwitcher";
import { useShortcuts } from "./shortcuts";
import { useConversationActivity } from "./activity";
import { useDesktopNotifications } from "./notifications";
import { NoticeConfirmation } from "./NoticeConfirmation";
import { useWorkflowDrafts } from "./workflowDrafts";
import { useReviews } from "./review";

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

export function Workspace() {
  const settingsOpen = useOverlay(s => s.overlay?.type === "settings");
  const selected = useFlowStore(s => s.selectedWorktreeId);
  const wt = useFlowStore(s => s.snapshot.worktrees.find(w => w.id === selected));
  const floating = useDesk(s => selected ? s.layouts[selected]?.floating : undefined);
  const active = useFlowStore(s => s.activeNav);
  const prefs = useDesk(s => s.prefs);
  const [width, setWidth] = useState(innerWidth);
  const right = wt && prefs.rightOpen && active === "workspace";
  const reviewing = useDesk(s => selected && s.layouts[selected]?.groups.some(g =>
    g.tabs.some(t => t.id === g.active && t.kind === "diff")));
  const watchChanges = active === "workspace" && (reviewing || right && prefs.panel === "diff");
  const compact = width < 980;
  const leftWidth = Math.min(prefs.leftWidth, Math.max(244, width - (right && !compact ? 640 : 335)));
  const rightWidth = Math.min(prefs.rightWidth, Math.max(276, width - (prefs.leftOpen && !compact ? leftWidth : 0) - 360));
  useShortcuts();
  useConversationActivity();
  useDesktopNotifications();

  useEffect(() => {
    if (!watchChanges || !selected) return;
    void flow().refreshDiff(selected);
    const timer = setInterval(() => {
      if (!document.hidden && !flow().diffLoading) void flow().refreshDiff(selected);
    }, 6500);
    return () => clearInterval(timer);
  }, [watchChanges, selected]);
  useEffect(() => {
    const clean = () => {
      if (!flow().ready) return;
      const { notes } = useReviews.getState();
      const kept = notes.filter(n => flow().snapshot.worktrees.some(w => w.id === n.wtId));
      if (kept.length !== notes.length) useReviews.setState({ notes: kept });
    };
    return useFlowStore.subscribe((s, prev) => {
      if (s.snapshot.worktrees !== prev.snapshot.worktrees) clean();
    });
  }, []);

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
    <div className="desk" inert={settingsOpen}>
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
      {active !== "workspace" ? <Features wt={wt}/> : wt ? <Panes wt={wt} key={wt.id + wt.branch}/> : <Welcome/>}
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
    {!settingsOpen && <DraftReadWarning/>}
    <StatusBar/>
    <Toast/>
    <Dialogs/>
    <NoticeConfirmation/>
  </div>;
}

function SidebarIcon() {
  return <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
    <rect x="1.5" y="3" width="13" height="10" rx="2"/><path d="M6 3v10"/>
  </svg>;
}
