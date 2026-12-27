import { useRef, useState } from "react";
import { CornerDownLeft, Pencil, Plus, SquareTerminal, Terminal, Trash2 } from "lucide-react";
import { sendWsFrame } from "../store/useFlowStore";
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

export function TerminalQuickCommands({ id, floating, focus }: {
  id: string; floating: boolean; focus: () => void;
}) {
  const [target, setTarget] = useState<CommandTarget>();
  const open = () => {
    const next = currentTarget(id, floating);
    if (next) setTarget(next);
    else fail("目标终端不可用，请重新选择终端。");
  };
  return <>
    <IconButton label="终端快捷命令" className="quick-command-trigger" aria-haspopup="dialog" onClick={open}>
      <Terminal/><span>快捷命令</span>
    </IconButton>
    {target && <CommandDialog target={target} close={() => setTarget(undefined)} focus={focus}/>}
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

function CommandDialog({ target, close, focus }: { target: CommandTarget; close: () => void; focus: () => void }) {
  const [library, setLibrary] = useState(loadCommands);
  const [draft, setDraft] = useState<QuickCommand>();
  const [removing, setRemoving] = useState<QuickCommand>();
  const [error, setError] = useState("");
  const sent = useRef(false);
  const commands = library?.commands.filter(c => visibleInProject(c, target.projectId)) ?? [];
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
  const send = (command: QuickCommand) => {
    if (sent.current || !unchanged()) return;
    const frame = quickCommandInput(command, target, currentTarget(target.id, target.floating));
    if (!frame || !sendWsFrame(frame)) {
      setError("目标终端已不可用，未发送命令。请重新选择终端。");
      return;
    }
    sent.current = true;
    close();
    requestAnimationFrame(() => {
      if (currentTarget(target.id, target.floating)) focus();
    });
  };
  const title = !draft ? "终端快捷命令" : removing ? "删除快捷命令？" : draft.id ? "编辑快捷命令" : "新建快捷命令";
  const validation = draft && commandError(draft);
  return <Modal key={title} title={title} width={510} close={close}>
    <div className="form-body quick-commands">
      <div className="quick-target">
        <SquareTerminal size={15}/>
        <div>目标终端 · {target.title} · {target.shell} <code title={target.id}>#{target.id.slice(0, 8)}</code>
          <p>{target.projectName} / {target.workspace}</p>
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
              <IconButton label={"编辑 " + command.name} onClick={() => edit(command)}><Pencil/></IconButton>
              {/* Wait for keyup so holding Enter cannot submit an insertion after focus returns to xterm. */}
              <button className={"secondary" + (command.appendEnter ? " quick-run" : "")}
                onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }}
                onKeyUp={e => { if (e.key === "Enter") send(command); }}
                onClick={() => send(command)}>
                {command.appendEnter ? <><CornerDownLeft size={13}/>填入并回车</> : "仅填入"}
              </button>
            </div>)}
            {!commands.length && <p className="empty-note">还没有快捷命令。保存常用的构建或测试命令，方便下次使用。</p>}
          </div>
          <footer>
            <button className="primary" onClick={() => edit({
              id: "", name: "", text: "", projectId: target.projectId, appendEnter: false,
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
              onChange={e => setDraft({ ...draft, projectId: e.target.value === "global" ? null : target.projectId })}>
              <option value="project">本项目 · {target.projectName}</option>
              <option value="global">全局 · 所有项目</option>
            </select></label>
          </div>
          <label>命令<textarea rows={3} placeholder="npm test" spellCheck={false} value={draft.text}
            onChange={e => setDraft({ ...draft, text: e.target.value })}/></label>
          {draft.text && validation && <p className="error-text" role="alert">{validation}</p>}
          <label className="quick-enter">
            <input type="checkbox" aria-label="追加回车" checked={draft.appendEnter}
              onChange={e => setDraft({ ...draft, appendEnter: e.target.checked })}/>追加回车
            <span>{draft.appendEnter ? "使用时立即执行当前行" : "仅填入，手动按回车执行"}</span>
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
