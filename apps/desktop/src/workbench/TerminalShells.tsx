import { useEffect, useState } from "react";
import { RefreshCw, Settings, SquareTerminal } from "lucide-react";
import { TerminalShellError, terminalShellNames, type TerminalShellOption } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, newTerminal, report, show } from "./actions";
import { useDesk } from "./desk";
import { Action } from "./ui";

// Both surfaces mount on demand. Never persist detected paths or treat the
// renderer's last scan as permission to run a program.
export function useTerminalShells(enabled = true) {
  const connected = useFlowStore(s => s.connected);
  const preferred = useDesk(s => s.prefs.terminalShell);
  const [revision, setRevision] = useState(0);
  const [shells, setShells] = useState<TerminalShellOption[]>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  const supported = enabled && (!window.flowDesktop || window.flowDesktop.platform === "win32");
  useEffect(() => {
    if (!supported || !connected) return;
    let cancelled = false;
    setBusy(true);
    flow().dispatchCommand({ type: "terminal.shells" }).then(result => {
      if (!cancelled) { setShells(result.shells); setFailed(false); }
    }).catch(() => {
      if (!cancelled) { setShells(undefined); setFailed(true); }
    }).finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; };
  }, [supported, connected, revision]);
  const automatic = shells?.find(item => item.path);
  const selected = preferred === undefined ? automatic : shells?.find(item => item.id === preferred);
  return {
    shells, automatic, preferred, selected, busy: busy || !connected, failed,
    hidden: !supported || shells?.length === 0, refresh: () => setRevision(value => value + 1),
  };
}

export function TerminalShellMenu({ index }: { index: number }) {
  const { shells, selected, busy, failed, hidden } = useTerminalShells();
  if (hidden) return null;
  const available = shells?.filter(item => item.path)
    .sort((a, b) => Number(b === selected) - Number(a === selected));
  return <>
    <hr/><div className="menu-title">本次启动 Shell</div>
    {busy ? <p className="menu-note">正在检测本机 Shell…</p> :
      failed ? <p className="menu-note">无法检测本机 Shell</p> : <>
        {!selected?.path && <p className="menu-note">默认 Shell 不可用</p>}
        {available?.map(item => <Action key={item.id} icon={<SquareTerminal/>}
          hint={item === selected ? "默认" : undefined}
          onClick={() => report(newTerminal(undefined, index, item.id))}>{terminalShellNames[item.id]}</Action>)}
      </>}
    <Action icon={<Settings/>} onClick={() => show({ type: "settings", page: "terminal" })}>
      {shells && !selected?.path ? "修复默认 Shell" : "设置默认 Shell"}
    </Action>
  </>;
}

export function TerminalShellSettings() {
  const { shells, automatic, preferred, selected, busy, failed, hidden, refresh } = useTerminalShells();
  useEffect(() => {
    if (flow().lastError instanceof TerminalShellError) flow().clearError();
  }, []);
  if (hidden) return null;
  const stale = shells && preferred !== undefined && !selected?.path;
  return <>
    <div className="pref-row terminal-shell-pref">
      <div><h3>默认 Shell</h3><p>仅用于新建的普通终端。已运行的进程、智能体和工作流不受影响。</p></div>
      <select aria-label="默认 Shell" disabled={busy || !shells} value={preferred === undefined ? "" : selected?.id ?? "missing"}
        onChange={e => desk().configure({ terminalShell: shells?.find(item => item.id === e.target.value)?.id })}>
        <option value="">自动选择{automatic && " · " + terminalShellNames[automatic.id]}</option>
        {stale && !selected && <option disabled value="missing">原选择已失效</option>}
        {shells?.map(item => <option key={item.id} value={item.id} disabled={!item.path}>
          {terminalShellNames[item.id]}{!item.path && " · 未检测到"}
        </option>)}
      </select>
    </div>
    <div className="pref-row terminal-shell-pref">
      <div aria-live="polite"><h3>程序路径</h3>
        {busy ? <p>正在检测本机 Shell…</p> : failed ? <p>检测失败，请检查本地运行时并重试。</p> :
          selected?.path ? <p className="shell-program">{selected.path}</p> :
          <p><span className="error-text">{automatic
            ? "默认 Shell 已失效，请切换到可用项或重新检测。" : "未找到可用的 Shell，请安装后重新检测。"}</span></p>}
      </div>
      {stale && automatic && <button className="secondary" onClick={() => desk().configure({ terminalShell: undefined })}>
        恢复自动选择
      </button>}
      <button className="secondary" disabled={busy} onClick={refresh}>
        <RefreshCw size={13} className={busy ? "animate-spin" : ""}/>重新检测
      </button>
    </div>
    {window.flowDesktop?.platform === "win32" && window.flowDesktop.cliPath &&
      <FlowCliSetting manage={window.flowDesktop.cliPath}/>}
  </>;
}

type ManagePath = NonNullable<NonNullable<Window["flowDesktop"]>["cliPath"]>;

function FlowCliSetting({ manage }: { manage: ManagePath }) {
  const [info, setInfo] = useState<Awaited<ReturnType<ManagePath>>>();
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  async function run(action: Parameters<ManagePath>[0]) {
    setBusy(true);
    setFailed(false);
    try { setInfo(await manage(action)); }
    catch { setFailed(true); }
    finally { setBusy(false); }
  }
  useEffect(() => { void run("status"); }, [manage]);
  const update = failed || !info ? "status" : info.installed ? "uninstall" : "install";
  return <div className="pref-row terminal-shell-pref flow-cli-pref">
    <div aria-live="polite">
      <h3>Flow CLI</h3>
      <p>内置终端可直接运行 flow status。加入用户 PATH 后，也可以在外部终端使用 flow 命令。</p>
      {info && <p className="shell-program">{info.directory}</p>}
      {failed ? <p className="error-text">无法确认用户 PATH，请检查安装目录和访问权限。</p> :
        busy ? <p>正在检查命令行设置…</p> :
        info?.changed ? <p>{info.installed ? "已加入" : "已移出"}用户 PATH，请重新打开外部终端。</p> :
        info?.installed && <p>已加入用户 PATH</p>}
    </div>
    <button className="secondary" disabled={busy || (update === "install" && !info?.available)}
      onClick={() => void run(update)}>
      {update === "status" ? (busy ? "检测中…" : "重新检测 CLI") : update === "install" ? "加入用户 PATH" : "从用户 PATH 移除"}
    </button>
  </div>;
}
