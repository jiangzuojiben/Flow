import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, RefreshCw, Sparkles, SquareTerminal } from "lucide-react";
import {
  agentNames, canLaunch, chooseAgent, permissionLabels,
  type AgentCliHealth, type AgentDefaults, type AgentMutation, type AgentProviderId, type AgentSettings, type DefaultAgent,
} from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { desk, flow, notice, persistAgentSettings } from "../actions";
import { agentPreferences, useDesk } from "../desk";
import { Action, AgentIcon, Modal, Popup } from "../ui";
import { fullAccessWarning, PermissionMenu } from "../AgentPermissionMenu";
import { SurfaceTiles } from "./SurfaceTiles";
import { AgentRow, type SaveAgent } from "./AgentRow";
import { CliUpdates } from "./CliUpdates";

const label = (id: DefaultAgent) => id === "auto" ? "自动" : id === "blank" ? "空白终端" : agentNames[id];
const overrideLabels = { surface: "打开方式", permission: "权限" };
const surfaceLabel = (surface: AgentSettings["surface"]) => surface === "chat" ? "聊天" : "终端";
function DefaultIcon({ id }: { id: DefaultAgent }) {
  return id === "auto" ? <Sparkles size={14}/> : id === "blank" ? <SquareTerminal size={14}/> : <AgentIcon id={id}/>;
}

function Defaults({ settings, agents, save }: { settings: AgentSettings; agents: AgentCliHealth[]; save: SaveAgent }) {
  const chosen = settings.preferred;
  const installed = agents.filter(a => canLaunch(a)).map(a => a.providerId);
  const values: DefaultAgent[] = ["auto", "blank", ...installed];
  const missing = !values.includes(chosen);
  const fallback = chooseAgent(agents, "auto");
  const update = (patch: Partial<AgentDefaults>) => save({ kind: "defaults", patch });
  return <section className="pref-section" data-setting="defaults">
    <h2>新智能体</h2>
    <p>所选主机上新智能体的默认设置</p>
    <div className="pref-card">
      <div className="pref-row">
        <h3>默认智能体</h3>
        <Popup label="默认智能体" width={228} align="end" className="pref-select"
          trigger={<><DefaultIcon id={chosen}/><span className="truncate">{label(chosen)}</span><ChevronDown size={12}/></>}>
          {values.map(id => <Action key={id} icon={<DefaultIcon id={id}/>} checked={id === chosen}
            hint={id === "auto" && fallback ? label(fallback.providerId) : undefined}
            onClick={() => update({ preferred: id })}>{label(id)}</Action>)}
        </Popup>
      </div>
      {missing && fallback && <p className="pref-warning">{label(chosen)} 当前不可用，新建智能体时会使用 {label(fallback.providerId)}。</p>}
      <div className="pref-permissions" data-setting="permission">
        <div className="pref-line"><h3>权限</h3>
          <PermissionMenu label="权限" value={settings.permission}
            options={["ask", "auto", "full-access", "own", "plan_readonly", "worktree_write"]}
            onChange={permission => void update({ permission })}/>
        </div>
        <p>设置智能体无需询问即可执行的操作。可在下方为单个智能体单独设置。</p>
        {settings.permission === "auto" && <div className="pref-line">
          <span>不支持自动审批的智能体</span>
          <PermissionMenu label="其他智能体的权限" value={settings.withoutAuto} options={["ask", "own", "full-access"]}
            onChange={value => { if (value === "ask" || value === "own" || value === "full-access") void update({ withoutAuto: value }); }}/>
        </div>}
      </div>
      {(["surface", "permission"] as const).map(field => {
        const overrides = agents.flatMap(({ providerId: id }) => {
          const profile = settings.profiles[id];
          if (!profile?.[field]) return [];
          const value = field === "surface" ? surfaceLabel(profile.surface!) : permissionLabels[profile.permission!];
          return [label(id) + " · " + value];
        });
        if (!overrides.length) return null;
        const title = overrideLabels[field];
        return <div key={field} className="pref-row pref-overrides">
          <div><h3>{overrides.length} 个智能体单独设置了{title}</h3>
            <p>{overrides.slice(0, 3).join("，")}{overrides.length > 3 && " 等"}</p>
          </div>
          <button className="secondary" aria-label={"全部跟随默认" + title}
            onClick={() => void save({ kind: "follow", field, revision: settings.revision })}>全部跟随默认设置</button>
        </div>;
      })}
    </div>
  </section>;
}

export function ToggleRow({ title, description, value, onChange }: {
  title: string; description?: string; value: boolean; onChange: (value: boolean) => void;
}) {
  return <div className="pref-row">
    <div><h3>{title}</h3>{description && <p>{description}</p>}</div>
    <button role="switch" className="pref-switch" aria-label={title} aria-checked={value} onClick={() => onChange(!value)}><i/></button>
  </div>;
}

type Confirm = { title: string; message: string; action: string; change: AgentMutation };

// A command edit or a fresh scan can change the section of an expanded
// agent. Keep its form mounted, including partially entered variables.
function CatalogEntry({ parent, order, children }: {
  parent: RefObject<HTMLDivElement | null>; order: number; children: ReactNode;
}) {
  const [entry] = useState(() => document.createElement("div"));
  useLayoutEffect(() => () => entry.remove(), [entry]);
  useLayoutEffect(() => {
    const list = parent.current;
    if (!list) return;
    entry.dataset.order = String(order);
    const before = Array.from(list.children).find(el => Number(el.getAttribute("data-order")) > order) ?? null;
    const moving = !!entry.parentNode;
    const focused = document.activeElement;
    const active = focused instanceof HTMLElement && entry.contains(focused) ? focused : null;
    const target = list as HTMLElement & { moveBefore?: (child: Node, before: Node | null) => void };
    if (target.moveBefore && entry.isConnected) {
      // Flush layout before moving the live form. Otherwise Chromium can leave
      // newly mounted mode buttons and the enable switch with zero-sized boxes.
      void entry.offsetHeight;
      target.moveBefore(entry, before);
    } else {
      list.insertBefore(entry, before);
      active?.focus({ preventScroll: true });
    }
    if (moving && (active || entry.querySelector(".agent-details"))) {
      (active || entry).scrollIntoView({ block: "nearest" });
    }
  }, [entry, order, parent]);
  return createPortal(children, entry);
}

export type AgentFocus = { id: AgentProviderId; field?: string } | { section: string };
export function AgentsPage({ focus }: { focus?: AgentFocus }) {
  const snap = useFlowStore(s => s.snapshot);
  const prefs = useDesk(s => s.prefs);
  const agents = snap.installedAgents;
  const settings = agentPreferences(snap);
  const [expanded, setExpanded] = useState<AgentProviderId[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [confirm, setConfirm] = useState<Confirm>();
  const [confirming, setConfirming] = useState(false);
  const groups = useRef<HTMLDivElement>(null);
  const installedList = useRef<HTMLDivElement>(null);
  const availableList = useRef<HTMLDivElement>(null);
  const installed = agents.filter(a => a.installed && a.providerId !== "mock");
  const available = agents.filter(a => !a.installed && a.providerId !== "mock");
  const update = async (change: AgentMutation, confirmed = false) => {
    try {
      await persistAgentSettings(change, confirmed);
      if (change.kind === "reset") setExpanded(list => list.filter(id => id !== change.id));
      if (change.kind === "defaults") {
        const key = change.patch.surface ? "surface" : change.patch.permission ? "permission" : null;
        if (key) {
          const kept = Object.values(settings.profiles).filter(p => p?.[key] !== undefined).length;
          if (kept) notice(`${kept} 个智能体保留了各自的${key === "surface" ? "打开方式" : "权限"}。`);
        }
      }
      return true;
    } catch (error) {
      useFlowStore.setState({ lastError: error instanceof Error ? error.message : String(error) });
      return false;
    }
  };
  const save: SaveAgent = async change => {
    if (change.kind === "follow") {
      const field = change.field;
      const names = agents.filter(a => settings.profiles[a.providerId]?.[field]).map(a => label(a.providerId));
      const value = field === "permission" ? permissionLabels[settings.permission] : surfaceLabel(settings.surface);
      const elevated = field === "permission" && (settings.permission === "full-access" ||
        settings.permission === "auto" && settings.withoutAuto === "full-access");
      const fallback = field === "permission" && settings.permission === "auto"
        ? `不支持自动审批的智能体将优先使用“${permissionLabels[settings.withoutAuto]}”。` : "";
      setConfirm({
        title: `全部跟随默认${overrideLabels[field]}？`, action: "确认跟随", change,
        message: `${names.join("、")} 的新会话将跟随“${value}”。${fallback}其他设置和已有会话会保留。` +
          (elevated ? fullAccessWarning : ""),
      });
      return false;
    }
    if (change.kind === "defaults" && change.patch.isolatedAutoFullAccess === true) {
      setConfirm({
        title: "允许隔离工作树连跑使用完全访问？",
        message: "开启后，仅母单自动连跑创建的独立隔离工作树会以完全访问权限运行智能体（可绕开 Windows 下 Codex 沙箱导致的 Vitest / Git / Playwright 子进程 spawn EPERM 限制）。普通主分支聊天仍沿用原有权限。" + fullAccessWarning,
        action: "启用完全访问",
        change,
      });
      return false;
    }
    if ((change.kind === "profile" || change.kind === "defaults") &&
        (change.patch.permission === "full-access" || change.kind === "defaults" && change.patch.withoutAuto === "full-access")) {
      const target = change.kind === "profile" ? agentNames[change.id] : change.patch.withoutAuto ? "其他智能体" : "新智能体";
      setConfirm({ title: `允许${target}完全访问？`, message: fullAccessWarning, action: "启用完全访问", change });
      return false;
    }
    return update(change);
  };
  const refresh = async () => {
    setRefreshing(true);
    try {
      const { detected } = await flow().dispatchCommand({ type: "agents.refresh" });
      notice(`已重新检测，找到 ${detected} 个本机智能体。`);
    } catch { /* The transport presents the error. */ } finally { setRefreshing(false); }
  };
  useEffect(() => {
    if (!focus) return;
    if ("id" in focus) setExpanded(list => list.includes(focus.id) ? list : [...list, focus.id]);
    const frame = requestAnimationFrame(() => {
      const root = groups.current?.closest(".pref-content");
      const row = "section" in focus
        ? root?.querySelector<HTMLElement>(`[data-setting="${focus.section}"]`)
        : root?.querySelector<HTMLElement>(`[data-agent="${focus.id}"]`);
      const field = "field" in focus && focus.field ? row?.querySelector<HTMLElement>(focus.field) : undefined;
      (field || row)?.scrollIntoView({ block: field ? "center" : "start" });
      (field || row?.querySelector<HTMLElement>(".agent-info-button, button:not(:disabled), input:checked"))?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [focus]);
  const reveal = () => {
    groups.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    groups.current?.querySelector<HTMLButtonElement>(".agent-modes button:not(:disabled)")?.focus({ preventScroll: true });
  };
  const renderGroup = (list: AgentCliHealth[], detected: boolean) => {
    const title = detected ? "已安装" : "可安装";
    return <section className="pref-section" data-setting={detected ? "installed" : "available"}>
      <header className="inventory-heading"><h2>{title}</h2>
        <span className="pref-count">{list.length} {detected ? "已检测" : "个智能体"}</span>
        {detected && <button className="subtle-action" disabled={refreshing} onClick={refresh}>
          <RefreshCw size={12} className={refreshing ? "animate-spin" : ""}/>{refreshing ? "正在刷新…" : "刷新"}
        </button>}
      </header>
      <div className="pref-card agent-catalog" aria-label={title} role="region" ref={detected ? installedList : availableList}>
        {!list.length && <p className="empty-catalog">没有检测到本机智能体。可在下方指定可执行文件路径，或安装后刷新。</p>}
      </div>
    </section>;
  };
  return <>
    <SurfaceTiles value={settings.surface} set={surface => void save({ kind: "defaults", patch: { surface } })} reveal={reveal}/>
    <Defaults settings={settings} agents={agents} save={save}/>
    <div ref={groups} className="agent-groups">
      {renderGroup(installed, true)}
      {!!available.length && renderGroup(available, false)}
      {agents.map((agent, order) => {
        const id = agent.providerId;
        if (id === "mock") return null;
        return <CatalogEntry key={id} parent={agent.installed ? installedList : availableList} order={order}>
          <AgentRow agent={agent} settings={settings} save={save} expanded={expanded.includes(id)}
            toggle={() => setExpanded(old => old.includes(id) ? old.filter(it => it !== id) : [...old, id])}
            reset={() => setConfirm({ title: `重置 ${agentNames[id]}？`, action: "重置智能体",
              message: "这将清除单独设置的命令、模型、权限、打开方式和本机环境变量。聊天记录会保留。", change: { kind: "reset", id } })}/>
        </CatalogEntry>;
      })}
      <CliUpdates agents={agents} enabled={settings.checkCliUpdates}>
        <ToggleRow title="更新提醒" description="打开智能体设置时检查公开版本，本次运行中缓存结果 24 小时。"
          value={settings.checkCliUpdates} onChange={checkCliUpdates => void save({ kind: "defaults", patch: { checkCliUpdates } })}/>
      </CliUpdates>
      <section className="pref-section" data-setting="behavior">
        <h2>智能体行为</h2>
        <div className="pref-card">
          <ToggleRow title="隔离工作树连跑使用完全访问权限"
            description="仅作用于母单自动连跑的独立 Git 工作树分支。在 Windows 上开启后可绕开 Codex 沙箱，避免 Vitest / Git / Playwright 触发子进程 spawn EPERM 报错。"
            value={settings.isolatedAutoFullAccess} onChange={isolatedAutoFullAccess =>
              void save({ kind: "defaults", patch: { isolatedAutoFullAccess } })}/>
          <ToggleRow title="隔离 Codex 终端" description="新终端使用独立的 Codex 进程，避免不同工作区共享后台服务。需要 CLI 支持 --no-daemon。"
            value={settings.codexTerminalIsolation} onChange={codexTerminalIsolation =>
              void save({ kind: "defaults", patch: { codexTerminalIsolation } })}/>
          {settings.codexTerminalIsolation && <ToggleRow title="共享服务提醒" description="无法确认终端隔离时，在对应的终端中提醒。"
            value={settings.codexSharedServerWarning} onChange={codexSharedServerWarning =>
              void save({ kind: "defaults", patch: { codexSharedServerWarning } })}/>}
          <ToggleRow title="自动生成标签页标题" description="用新聊天的第一行内容命名标签页。" value={prefs.agentTitles}
            onChange={agentTitles => desk().configure({ agentTitles })}/>
          {window.flowDesktop?.keepAwake && <ToggleRow title="智能体运行时防止休眠" description="聊天任务结束后恢复原有电源行为。"
            value={prefs.preventAgentSleep} onChange={preventAgentSleep => desk().configure({ preventAgentSleep })}/>}
          {window.flowDesktop?.keepAwake && <ToggleRow title="保持屏幕常亮" description="Flow 阻止电脑休眠时，也让屏幕保持亮起。"
            value={prefs.keepScreenOn} onChange={keepScreenOn => desk().configure({ keepScreenOn })}/>}
        </div>
      </section>
      <section className="pref-section" data-setting="cache">
        <h2>提示缓存计时器</h2>
        <p>Claude 的缓存过期后，下一条消息可能需要重新发送完整对话。</p>
        <div className="pref-card">
          <ToggleRow title="缓存计时器" description="Claude 聊天回复结束后显示预计剩余时间。"
            value={prefs.cacheTimer} onChange={cacheTimer => desk().configure({ cacheTimer })}/>
          {prefs.cacheTimer && <label className="pref-row">
            <div><h3>计时器时长</h3><p>选择与提供商匹配的缓存时长，默认 5 分钟。</p></div>
            <select aria-label="计时器时长" value={prefs.cacheMinutes}
              onChange={e => desk().configure({ cacheMinutes: e.target.value === "60" ? 60 : 5 })}>
              <option value="5">5 分钟</option><option value="60">1 小时</option>
            </select>
          </label>}
        </div>
      </section>
      <section className="pref-section" data-agent="mock">
        <h2>内置智能体</h2>
        <div className="pref-card"><div className="pref-row">
          <div><h3>Flow Mock</h3><p>本地模拟响应，可离线测试聊天与终端。它不计入已安装数量。</p></div>
          <button className="secondary" onClick={() => void save({ kind: "defaults", patch: { preferred: "mock" } })}>
            {settings.preferred === "mock" ? "当前默认" : "设为默认"}</button>
        </div></div>
      </section>
    </div>
    {confirm && <Modal title={confirm.title} close={() => setConfirm(undefined)}>
      <div className="form-body"><p>{confirm.message}</p>
        <footer><button data-autofocus className="secondary" onClick={() => setConfirm(undefined)}>取消</button>
          <button className="destructive" disabled={confirming} onClick={async () => {
            setConfirming(true);
            if (await update(confirm.change, true)) setConfirm(undefined);
            setConfirming(false);
          }}>{confirm.action}</button></footer>
      </div>
    </Modal>}
  </>;
}
