import { useLayoutEffect, useRef, useState } from "react";
import { CornerDownLeft, Pencil, Plus, SquareTerminal, Terminal, Trash2 } from "lucide-react";
import { sendWsFrame, useFlowStore } from "../store/useFlowStore";
import { useDesk } from "./desk";
import { commandWorkspace, fillNewTerminal, stillSelected, type CommandWorkspace } from "./newTerminalCommand";
import { desk, fail, flow } from "./actions";
import { IconButton, Modal } from "./ui";
import {
  commandError, parseQuickCommands, quickCommandInput, quickCommandsKey, quickCommandTarget,
  visibleInProject, type CommandTarget, type QuickCommand,
} from "./quickCommandModel";
import "./terminalQuickCommands.css";

function currentTarget(id: string, floating: boolean) {
  const state = flow();
  const layout = state.selectedWorktreeId ? desk().layouts[state.selectedWorktreeId] : undefined;
  return quickCommandTarget(state, layout, id, floating);
}

export function QuickCommandLauncher({ worktreeId, index }: { worktreeId: string; index: number }) {
  const [origin, setOrigin] = useState<CommandWorkspace>();
  const connected = useFlowStore(s => s.connected);
  return <>
    <IconButton label="新终端快捷命令" aria-haspopup="dialog" disabled={!connected} onClick={() => {
      const next = commandWorkspace(worktreeId, index);
      if (next) setOrigin(next);
      else fail("工作区已变更，请重新选择。");
    }}><Terminal/></IconButton>
    {origin && <CommandDialog origin={origin} close={() => setOrigin(undefined)}/>}
  </>;
}

export function TerminalQuickCommands({ id, floating, focus }: {
  id: string; floating: boolean; focus: () => void;
}) {
  const [target, setTarget] = useState<{ current: CommandTarget; origin: CommandWorkspace }>();
  const open = () => {
    const next = currentTarget(id, floating);
    const origin = next && commandWorkspace(next.worktreeId, desk().layouts[next.worktreeId].focused);
    if (next && origin) setTarget({ current: next, origin });
    else fail("目标终端不可用，请重新选择终端。");
  };
  return <>
    <IconButton label="终端快捷命令" className="quick-command-trigger" aria-haspopup="dialog" onClick={open}>
      <Terminal/><span>快捷命令</span>
    </IconButton>
    {target && <CommandDialog target={target.current} origin={target.origin} close={() => setTarget(undefined)} focus={focus}/>}
  </>;
}

function loadCommands() {
  try {
    const raw = localStorage.getItem(quickCommandsKey);
    return { raw, commands: parseQuickCommands(raw) };
  } catch {
    return undefined;
  }
}

function CommandDialog({ target, origin, close, focus }: {
  target?: CommandTarget; origin: CommandWorkspace; close: () => void; focus?: () => void;
}) {
  const [library, setLibrary] = useState(loadCommands);
  const [draft, setDraft] = useState<QuickCommand>();
  const [removing, setRemoving] = useState<QuickCommand>();
  const [error, setError] = useState("");
  const sent = useRef(false);
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => {
    const controller = active.current = new AbortController();
    const invalidate = () => {
      if (!stillSelected(origin) || target && !currentTarget(target.id, target.floating)) {
        controller.abort();
        close();
      }
    };
    const stopFlow = useFlowStore.subscribe(invalidate);
    const stopDesk = useDesk.subscribe(invalidate);
    return () => { controller.abort(); stopFlow(); stopDesk(); };
  }, [origin, target]);
  const commands = library?.commands.filter(c => visibleInProject(c, origin.projectId)) ?? [];
  const edit = (command?: QuickCommand) => {
    setError("");
    setRemoving(undefined);
    setDraft(command);
  };
  const unchanged = () => {
    if (library && loadCommands()?.raw === library.raw) return true;
    setError("快捷命令已更改或无法读取，请关闭后重新打开。");
    return false;
  };
  const save = () => {
    if (!library || !draft || !unchanged() || (!removing && commandError(draft))) return;
    const updated = { ...draft, id: draft.id || crypto.randomUUID(), name: draft.name.trim() };
    const next = !draft.id ? [...library.commands, updated] : removing
      ? library.commands.filter(c => c.id !== removing.id)
      : library.commands.map(c => c.id === draft.id ? updated : c);
    try {
      const raw = JSON.stringify(next);
      localStorage.setItem(quickCommandsKey, raw);
      setLibrary({ raw, commands: next });
      edit();
    } catch {
      setError("无法写入本地存储，请检查可用空间后重试。");
    }
  };
  const sendNew = async (command: QuickCommand) => {
    const signal = active.current?.signal;
    if (sent.current || !signal || signal.aborted || !unchanged()) return;
    sent.current = true;
    setBusy(true);
    setError("");
    try {
      await fillNewTerminal(origin, command, signal, unchanged);
      close();
    } catch (cause) {
      if (signal.aborted) return;
      setError(cause instanceof Error && cause.name !== "TimeoutError" ? cause.message : "未确认填入结果，请先检查新终端。");
      sent.current = false;
      setBusy(false);
    }
  };
  const send = (command: QuickCommand) => {
    if (!target || sent.current || active.current?.signal.aborted || !unchanged()) return;
    const frame = quickCommandInput(command, target, currentTarget(target.id, target.floating));
    if (!frame || !sendWsFrame(frame)) {
      setError("目标终端已不可用，未发送命令。请重新选择终端。");
      return;
    }
    sent.current = true;
    close();
    requestAnimationFrame(() => {
      if (currentTarget(target.id, target.floating)) focus?.();
    });
  };
  const title = !draft ? "终端快捷命令" : removing ? "删除快捷命令？" : draft.id ? "编辑快捷命令" : "新建快捷命令";
  const validation = draft && commandError(draft);
  return <Modal key={title} title={title} width={target && !draft ? 620 : 510} close={close}>
    <div className="form-body quick-commands">
      <div className="quick-target">
        <SquareTerminal size={15}/>
        <div>{target && <>目标终端 · {target.title} · {target.shell} <code title={target.id}>#{target.id.slice(0, 8)}</code></>}
          <p>{origin.projectName} / {origin.workspace}</p>
          <p>新终端目录 · <code dir="ltr">{origin.path}</code></p>
          {!draft && <p>新终端仅填入，需手动按回车执行。</p>}
        </div>
      </div>
      {!library ? <p className="error-text" role="alert">无法读取本地快捷命令，原有数据未修改。</p>
        : !draft ? <>
          <div className="quick-list">
            {commands.map(command => <div className="quick-row" role="group" aria-label={command.name} key={command.id}>
              <div className="quick-description">
                <strong>{command.name}</strong><small>{command.projectId === null ? "全局" : "本项目"}</small>
                <code dir="ltr">{command.text}</code>
              </div>
              <IconButton disabled={busy} label={"编辑 " + command.name} onClick={() => edit(command)}><Pencil/></IconButton>
              {/* Wait for keyup so holding Enter cannot submit an insertion after focus returns to xterm. */}
              {target && <button disabled={busy} className={"secondary" + (command.appendEnter ? " quick-run" : "")}
                onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }}
                onKeyUp={e => { if (e.key === "Enter") send(command); }}
                onClick={() => send(command)}>
                {command.appendEnter ? <><CornerDownLeft size={13}/>填入并回车</> : "仅填入"}
              </button>}
              <button disabled={busy} className="secondary quick-new"
                onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }}
                onKeyUp={e => { if (e.key === "Enter") void sendNew(command); }}
                onClick={() => void sendNew(command)}>新终端中填入
              </button>
            </div>)}
            {!commands.length && <p className="empty-note">还没有快捷命令。保存常用的构建或测试命令，方便下次使用。</p>}
          </div>
          <footer>
            {busy && <span role="status">等待新终端就绪…</span>}
            <button className="primary" disabled={busy} onClick={() => edit({
              id: "", name: "", text: "", projectId: origin.projectId, appendEnter: false,
            })}><Plus size={14}/>新建快捷命令</button>
          </footer>
        </> : removing ? <>
          <p className="confirm-copy">确定删除{removing.projectId === null ? "全局" : "本项目的"}快捷命令“{removing.name}”吗？</p>
          <footer>
            <button className="secondary" data-autofocus onClick={() => setRemoving(undefined)}>取消</button>
            <button className="destructive" onClick={save}>确认删除</button>
          </footer>
        </> : <>
          <div className="form-pair">
            <label>名称<input data-autofocus placeholder="例如，运行测试" maxLength={80} value={draft.name}
              onChange={e => setDraft({ ...draft, name: e.target.value })}/></label>
            <label>适用范围<select value={draft.projectId === null ? "global" : "project"}
              onChange={e => setDraft({ ...draft, projectId: e.target.value === "global" ? null : origin.projectId })}>
              <option value="project">本项目 · {origin.projectName}</option>
              <option value="global">全局 · 所有项目</option>
            </select></label>
          </div>
          <label>命令<textarea rows={3} placeholder="npm test" spellCheck={false} value={draft.text}
            onChange={e => setDraft({ ...draft, text: e.target.value })}/></label>
          {draft.text && validation && <p className="error-text" role="alert">{validation}</p>}
          <label className="quick-enter">
            <input type="checkbox" aria-label="追加回车" checked={draft.appendEnter}
              onChange={e => setDraft({ ...draft, appendEnter: e.target.checked })}/>追加回车
            <span>{draft.appendEnter ? "仅在原终端使用时立即执行" : "仅填入，手动按回车执行"}</span>
          </label>
          <p className="modal-sub">命令以明文保存在本机，请勿填写密钥或密码。</p>
          <footer>
            {draft.id && <button className="danger" onClick={() => setRemoving(commands.find(c => c.id === draft.id))}>
              <Trash2 size={15}/>删除
            </button>}
            <span className="spacer"/>
            <button className="secondary" onClick={() => edit()}>取消</button>
            <button className="primary" disabled={!!validation} onClick={save}>保存</button>
          </footer>
        </>}
      {error && <p className="error-text" role="alert">{error}</p>}
    </div>
  </Modal>;
}
