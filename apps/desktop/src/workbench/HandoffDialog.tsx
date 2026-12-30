import { useMemo, useRef, useState } from "react";
import { Columns2, Forward, Search, Users, X } from "lucide-react";
import { useFlowStore } from "../store/useFlowStore";
import { dispatchLimits } from "@flow/shared";
import { openDispatchDraft } from "../components/teamwork/dispatchDesk";
import { newDispatch, reviewDraft, taskSpec } from "../components/teamwork/dispatchPlan";
import { desk, flow, focusActiveSurface, notice, overlayOpen, selected, show } from "./actions";
import { queueRequest, useBuffers, useDesk, useSending } from "./desk";
import {
  filterHandoffTargets, handoffContext, handoffGroups, handoffLayout, handoffTargets, prepareHandoff,
  type HandoffSource, type HandoffTarget,
} from "./handoff";
import { useNoticeEditor } from "./notifications";
import { draftTextLimit } from "./pastedText";
import { useDraftStatus } from "./promptDrafts";
import { verifyOrigin } from "./SourceLinks";
import { AgentIcon, Avatar, IconButton, Modal } from "./ui";
import "./handoff.css";

const close = () => show(null);
function ShortId({ target }: { target: HandoffTarget }) {
  return target.tab && <small className="handoff-id" title={"Flow ID · " + target.tab.id}>
    {target.tab.id.replace(/^draft:/, "").slice(0, 6)}
  </small>;
}

function readSource(source: HandoffSource) {
  const { snapshot, selectedWorktreeId, messagesBySession, roomMessagesByRoom } = flow();
  const context = handoffContext(snapshot, source, messagesBySession[source.id], roomMessagesByRoom[source.id]);
  return context?.wt.id === selectedWorktreeId ? context : undefined;
}

export default function HandoffDialog({ source }: { source: HandoffSource }) {
  // A new message or a background transcript sync must not rewrite the preview.
  const [context] = useState(() => readSource(source));
  const server = useRef(flow().serverUrl);
  const wtId = context?.wt.id ?? "";
  const snap = useFlowStore(s => s.snapshot);
  const ready = useFlowStore(s => !!s.socketSnapshot && !s.switchingSurface);
  const layout = useDesk(s => s.layouts[wtId]);
  const prompts = useBuffers(s => s.prompts);
  const busy = useSending(s => s.ids);
  const reading = useSending(s => s.reading);
  const isolated = useDraftStatus(s => s.isolated);
  const readError = useDraftStatus(s => s.readError);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"single" | "recentFour" | "recent">("single");
  const [edits, setEdits] = useState<Partial<Record<typeof scope, string>>>({});
  const [evidence, setEvidence] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const [instruction, setInstruction] = useState("");
  const [chosen, setChosen] = useState<HandoffTarget[]>([]);
  const keys = chosen.map(t => t.key);
  const [beside, setBeside] = useState(false);
  const [error, setError] = useState("");
  const targets = useMemo(() => handoffTargets(snap, wtId, source.id, layout, prompts), [snap, wtId, source.id, layout, prompts]);
  const byKey = new Map(targets.map(t => [t.key, t]));
  const content = edits[scope] ?? context?.[scope] ?? "";
  const text = [content.trimEnd(), instruction.trim()].filter(Boolean).join("\n\n");
  const canSplit = !!layout?.groups.some(g => g.tabs.some(t => t.id === source.id)) && keys.length === 1;
  const toggle = (target: HandoffTarget) => {
    setError("");
    setChosen(list => list.some(t => t.key === target.key) ? list.filter(t => t.key !== target.key) : [...list, target]);
  };
  const matched = useMemo(() => filterHandoffTargets(targets, query), [targets, query]);
  const stale = (t: HandoffTarget) => !byKey.has(t.key) || byKey.get(t.key)?.providerId !== t.providerId;
  const changed = chosen.some(stale);
  const blocked = (target: HandoffTarget) => {
    const id = target.tab?.id;
    const prompt = id && prompts[id];
    return id && (busy.has(id) || reading[id] || isolated.has(id) || prompt && (queueRequest(prompt) || prompt.pasteMissing));
  };
  const pending = chosen.some(blocked);
  useNoticeEditor(instruction || Object.keys(edits).length ? "交接草稿" : undefined);
  const withSource = async (apply: () => void) => {
    if (!context || checking) return;
    setChecking(true);
    try {
      if (server.current !== flow().serverUrl) throw new Error("来源服务已变更，请重新选择。");
      if (context.origin) await verifyOrigin(context.origin, !source.selection);
      if (!panel.current) return;
      const current = readSource(source);
      if (current?.wt.id !== wtId || current.wt.projectId !== context.wt.projectId ||
          current[scope] !== context[scope] || evidence.some(id => current.evidence?.find(item => item.id === id)?.text !==
            context.evidence?.find(item => item.id === id)?.text)) throw new Error("来源消息已变更，请重新选择要交接的内容。");
      apply();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setChecking(false); }
  };
  const write = () => withSource(() => {
    const { snapshot, socketSnapshot, switchingSurface } = flow();
    if (!socketSnapshot || switchingSurface || useDraftStatus.getState().readError) throw new Error("请等待会话和草稿恢复后重试。");
    const buffers = useBuffers.getState();
    const available = handoffTargets(snapshot, wtId, source.id, desk().layouts[wtId], buffers.prompts);
    if (chosen.some(t => !available.some(a => a.key === t.key && a.providerId === t.providerId)))
      throw new Error("接收方已变更，请重新选择。");
    const { ids, reading } = useSending.getState();
    const sending = new Set([...ids, ...Object.keys(reading), ...useDraftStatus.getState().isolated]);
    // Revalidate every target and size before opening a tab or changing any buffer.
    const plans = prepareHandoff(available, keys, content.trimEnd(), buffers.prompts, sending,
      t => desk().createDraft(snapshot, t.bot, t.providerId), instruction.trim(), context?.origin);
    flow().selectWorktree(wtId);
    desk().update(wtId, l => handoffLayout(l, plans.map(p => p.tab), beside && canSplit ? source.id : undefined));
    useBuffers.setState(state => ({ prompts: { ...state.prompts, ...Object.fromEntries(plans.map(p => [p.tab.id, p.prompt])) } }));
    if (innerWidth < 980) desk().configure({ rightOpen: false });
    close();
    notice("已写入 " + plans.length + " 份草稿，尚未发送。" + (plans.length > 1 ? "可在会话中心查看全部草稿。" : ""));
    requestAnimationFrame(() => {
      if (!overlayOpen() && selected().tab?.id === plans[0].tab.id) focusActiveSurface();
    });
  });
  if (!context) return <Modal title="交接给智能体" close={close}><p className="empty-note">来源消息已不可用，请重新选择。</p></Modal>;
  return <Modal title="交接给智能体" width={852} close={close}>
    <div className="handoff" ref={panel} aria-busy={checking}>
      <div className="handoff-main" inert={checking}>
        <section className="handoff-targets">
          <div className="handoff-query">
            <Search size={14}/>
            <input data-autofocus aria-label="搜索接收方" value={query} placeholder="搜索 Bot、会话或 ID" onChange={e => setQuery(e.target.value)}/>
            {query && <IconButton label="清空接收方搜索" onClick={() => setQuery("")}><X/></IconButton>}
          </div>
          <div className="handoff-options">
            {Object.entries(handoffGroups).map(([kind, name]) => {
              const rows = matched.filter(t => t.kind === kind);
              return rows.length > 0 && <div role="group" aria-label={name} key={kind}>
                <h3>{name}</h3>
                {rows.map(t => {
                  const unavailable = blocked(t);
                  return <label key={t.key} title={t.name + "\n" + t.detail} data-selected={keys.includes(t.key)}>
                    <input type="checkbox" aria-label={t.name} checked={keys.includes(t.key)}
                      disabled={!!unavailable && !keys.includes(t.key)} onChange={() => toggle(t)}/>
                    {t.bot ? <Avatar bot={t.bot} size={22}/> : t.providerId ? <AgentIcon id={t.providerId} size={18}/> : <Users size={16}/>}
                    <span><span className="handoff-name"><strong className="truncate">{t.name}</strong><ShortId target={t}/></span>
                      <small className="truncate">{unavailable ? "请先处理未完成的发送或草稿" :
                        (t.tab && prompts[t.tab.id] ? "已有内容，将追加 · " : "") + t.detail}</small></span>
                  </label>;
                })}
              </div>;
            })}
            {!matched.length && <p className="empty-note">{targets.length ? "没有匹配的接收方" : "当前工作区没有可用的聊天或群聊"}</p>}
          </div>
        </section>
        <section className="handoff-preview">
          <div className="handoff-caption">
            <strong className="truncate" title={context.label}>{context.label}</strong>
            {context.recent && <select aria-label="交接范围" value={scope} onChange={e => setScope(e.target.value as typeof scope)}>
              <option value="single">仅此消息</option>
              {context.recentFour && <option value="recentFour">截至此处，最近 4 条内</option>}
              <option value="recent">截至此处，最近 {context.recentFour ? 6 : 4} 条内</option>
            </select>}
            {source.selection && (!!context.evidence?.length ? <select aria-label="加入相关证据" value="" onChange={e => {
              const item = context.evidence?.find(item => item.id === e.target.value);
              if (!item) return;
              setEdits({ single: [content.trimEnd(), item.text].filter(Boolean).join("\n\n") });
              setEvidence([...evidence, item.id]);
              setError("");
            }}>
              <option value="" disabled>{evidence.length ? "已加入 " + evidence.length + " 条证据" : "仅选段 · 可加入证据"}</option>
              {context.evidence.map(item => <option key={item.id} value={item.id} disabled={evidence.includes(item.id)}>
                加入整条 · {item.label}
              </option>)}
            </select> : <span>仅选段</span>)}
          </div>
          <textarea aria-label="交接内容" value={content} spellCheck={false}
            onChange={e => { setEdits({ ...edits, [scope]: e.target.value }); setError(""); }}/>
          <textarea aria-label="补充交接要求" placeholder="补充要求或验收说明（可选）" rows={2}
            value={instruction} onChange={e => { setInstruction(e.target.value); setError(""); }}/>
          <div className="handoff-recipients">
            {keys.length ? chosen.map(t => <button type="button" key={t.key} onClick={() => toggle(t)} title="移除接收方"
              data-unavailable={stale(t) || !!blocked(t)}>
              <span className="truncate">{stale(t) ? "失效 · " + t.name : byKey.get(t.key)?.name}</span>
              <ShortId target={t}/><X size={11}/>
            </button>) : <span>可多选接收方，仅限当前工作区</span>}
          </div>
          <p className="handoff-hint">仅追加以上文字，已有内容和附件会保留。群聊引用行中的 @ 不会点名。</p>
        </section>
      </div>
      {(error || changed || pending || readError || text.length > draftTextLimit) && <p className="error-text" role="alert">
        {error || (changed ? "接收方已变更，请移除失效项。" : readError ? "请先恢复本地草稿。" :
          pending ? "请等待接收方完成发送或恢复草稿，也可以移除该接收方。" : "交接内容过长，请缩短后再试。")}
      </p>}
      <footer>
        {chosen.every(t => t.kind === "agent" || t.kind === "bot") && <button className="secondary" type="button"
          title="带入共同目标并逐项分工，确认后才启动" disabled={checking || changed || !text.trim() || !ready || chosen.length > dispatchLimits.tasks}
          onClick={() => void withSource(() => {
            const draft = chosen.length ? newDispatch(context.wt, chosen.map(t => ({
                ...taskSpec(t.name, t.bot && t.bot.policy !== "plan_readonly" ? "" :
                  "独立分析交接内容与共同目标，给出有依据的建议，列出风险和待验证项。", t.providerId),
                botId: t.bot?.id, policy: t.bot?.policy ?? "plan_readonly",
              }))) : reviewDraft(context.wt, snap);
            draft.plan.title = ("协作 · " + context.label).slice(0, dispatchLimits.title);
            draft.plan.goal = text;
            draft.origin = "来自交接 · 可逐项编辑，尚未发送";
            openDispatchDraft(context.wt, draft);
          })}>并行分派</button>}
        {canSplit && <label><input type="checkbox" disabled={checking} checked={beside} onChange={e => setBeside(e.target.checked)}/><Columns2 size={14}/>与来源并排打开</label>}
        <div className="spacer"/>
        <button type="button" className="secondary" onClick={close}>取消</button>
        <button type="button" className="primary" disabled={checking || !keys.length || changed || pending || !text.trim() || readError || !ready || text.length > draftTextLimit}
          onClick={write}><Forward size={14}/>{keys.length > 1 ? "写入 " + keys.length + " 份草稿" : "写入草稿"}</button>
      </footer>
    </div>
  </Modal>;
}
