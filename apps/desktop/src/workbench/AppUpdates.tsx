import { useEffect, useState } from "react";
import { Download, ExternalLink, RotateCw } from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { AppUpdateState } from "../types/desktop";
import { flow, report } from "./actions";
import { flushDrafts, useBuffers } from "./desk";
import { useWorkflowDrafts } from "./workflowDrafts";
import { Modal } from "./ui";

export function useAppUpdate() {
  const [state, setState] = useState<AppUpdateState>();
  useEffect(() => {
    const bridge = window.flowDesktop;
    if (!bridge?.getUpdateState) return;
    let pending = true;
    const off = bridge.onUpdateState(next => { pending = false; setState(next); });
    void bridge.getUpdateState().then(next => { if (pending) setState(next); }).catch(() => {});
    return () => { pending = false; off(); };
  }, []);
  return state;
}

export function UpdateBadge() {
  const state = useAppUpdate();
  const [open, setOpen] = useState(false);
  if (!state) return null;
  const { status, availableVersion, progress } = state;
  const label = status === "downloading" ? `下载 ${progress ?? 0}%`
    : status === "downloaded" ? "重启更新" : status === "installing" ? "准备重启"
    : status === "error" ? "更新失败" : `新版本 v${availableVersion}`;
  return <>
    {availableVersion && <button className="status-item update-badge" title="查看 Flow 更新详情" onClick={() => setOpen(true)}>
      {status === "downloaded" ? <RotateCw/> : <Download/>}{label}
    </button>}
    {open && <UpdateDetails state={state} close={() => setOpen(false)}/>}
  </>;
}

export function UpdateProgress({ state }: { state: AppUpdateState }) {
  return <>
    <p>{state.detail}</p>
    {state.status === "downloading" && <progress className="update-progress" aria-label="更新下载进度" max={100} value={state.progress ?? 0}/>}
    {state.error && <div className="error-text">{state.error}</div>}
  </>;
}

export function UpdateAction({ state }: { state: AppUpdateState }) {
  const bridge = window.flowDesktop!;
  const [warning, setWarning] = useState("");
  const install = () => {
    if (flushDrafts() || Object.keys(useBuffers.getState().files).length || Object.keys(useWorkflowDrafts.getState().drafts).length) {
      setWarning("还有未保存的草稿、附件、文件或工作流，请先保存或处理后再重启。");
      return;
    }
    setWarning("");
    const snap = flow().snapshot;
    const terminals = snap.terminals.filter(t => t.status === "running");
    const linked = new Set(terminals.map(t => t.linkedAgentSessionId));
    const tasks = terminals.length + snap.agentSessions.filter(a => a.status === "running" && !linked.has(a.id)).length
      + snap.workflowRuns.filter(w => w.status === "running").length
      + (snap.epicAutoRuns?.filter(r => r.status === "running").length ?? 0);
    report(bridge.installUpdate(tasks));
  };
  switch (state.status) {
    case "available":
      return state.checkOnly
        ? <button className="primary" onClick={() => report(bridge.openUpdateRelease())}>前往 GitHub 下载<ExternalLink size={13}/></button>
        : <button className="primary" onClick={() => report(bridge.downloadUpdate())}>下载 v{state.availableVersion}</button>;
    case "downloading":
      return bridge.cancelUpdateDownload
        ? <button className="secondary" onClick={() => report(bridge.cancelUpdateDownload!())}>取消下载</button>
        : null;
    case "downloaded":
      return <>
        {warning && <span className="error-text" role="alert">{warning}</span>}
        <button className="primary" onClick={install}>重启并安装</button>
      </>;
    case "error":
      return <>
        {state.availableVersion && !state.checkOnly && (
          <button className="primary" onClick={() => report(bridge.downloadUpdate())}>重试下载</button>
        )}
        <button className="secondary" onClick={() => report(bridge.checkForUpdates())}>检查更新</button>
      </>;
    case "idle":
    case "not-available":
    case "checking":
      return <button className="secondary" disabled={state.status === "checking"} onClick={() => report(bridge.checkForUpdates())}>
        {state.status === "checking" ? "检查中…" : "检查更新"}
      </button>;
    default: return null;
  }
}

export function UpdateDetails({ state, close }: { state: AppUpdateState; close: () => void }) {
  const { availableVersion, currentVersion, preferences } = state;
  return <Modal title="Flow 更新" width={540} close={close}>
    <div className="form-body">
      <div>
        <div className="modal-sub">{preferences.channel === "stable" ? "稳定版" : "含预发布版"} · 当前 v{currentVersion}</div>
        <UpdateProgress state={state}/>
      </div>
      {availableVersion && <>
        <section className="update-notes message-body" aria-label="发布说明">
          <Markdown remarkPlugins={[remarkGfm]} skipHtml components={{
            img: ({ alt }) => <span>{alt}</span>,
            a: ({ href, children }) => href?.startsWith("https://")
              ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
          }}>{state.releaseNotes || "此版本暂无发布说明。"}</Markdown>
        </section>
        {state.checkOnly && <p className="modal-sub">当前版本仅支持检查更新。请在发布页下载 ZIP 并解压到新目录。</p>}
      </>}
      <footer className="update-actions">
        {availableVersion && state.status === "available" && <button className="secondary" onClick={() => {
          report(window.flowDesktop!.setUpdatePreferences({ skippedVersion: availableVersion }));
          close();
        }}>跳过此版本</button>}
        <div className="spacer"/>
        {availableVersion && !state.checkOnly && <button className="secondary"
          onClick={() => report(window.flowDesktop!.openUpdateRelease())}>GitHub Release<ExternalLink size={13}/></button>}
        <UpdateAction state={state}/>
      </footer>
    </div>
  </Modal>;
}
