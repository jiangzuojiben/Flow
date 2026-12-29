import { useEffect, useRef, useState } from "react";
import { ArrowRight, Check, ChevronDown, FlaskConical, GitBranch, Github, GitMerge, GitPullRequest, ListChecks,
  LoaderCircle, RefreshCw, X } from "lucide-react";
import { acceptance, type TestRecord, type WorktreeRecord } from "@flow/shared";
import { openDispatchDraft } from "../../components/teamwork/dispatchDesk";
import { useFlowStore } from "../../store/useFlowStore";
import { assertSaved, flow, openIntegration, show } from "../actions";
import { useNoticeEditor } from "../notifications";
import { IconButton, Modal } from "../ui";
import { Acceptance, CiPanel } from "./Acceptance";
import { BranchList } from "./BranchList";
import { initialBase, investigation, localAcceptance, reason, refreshDelay, short, timeOf, type DeliveryEntry, type Section } from "./model";
import { Hint, State, type PaneProps } from "./parts";
import { PublishConfirm, type PendingAction } from "./PublishConfirm";
import { PullPanel } from "./PullPanel";
import { TestConfirm, type LaunchPlan } from "./TestConfirm";
import { refreshTests } from "./testFeed";
import { TestPanel } from "./TestPanel";
import { rememberDesk, useEvidence, useWatchlist, type Watchlist } from "./useEvidence";
import "./delivery.css";

interface DetailProps {
  entry: DeliveryEntry;
  peers: WorktreeRecord[];
  wt: WorktreeRecord;
  preferred?: string;
  select: (section: Section) => void;
  tab: Section;
  browse: () => void;
  watch: Watchlist;
  scoped: boolean;
  pause: (v: boolean) => void;
  working: (v: string) => void;
}

function Detail({ entry, peers, wt, preferred, select, tab, browse, watch, scoped, pause, working }: DetailProps) {
  const { records, current, ctx, error, inspect, history, loading, active } = useEvidence(wt.id);
  const [plan, launch] = useState<LaunchPlan>();
  const [pending, ask] = useState<PendingAction>();
  const [reviewing, reviewOpen] = useState(false);
  const [message, success] = useState("");
  const [failure, fail] = useState("");
  const [typed, changeBase] = useState<string>();
  const lock = useRef(false);
  const link = watch.links[wt.id];
  const merged = wt.id === entry.targetId ? entry.afterMerge : undefined;
  const base = merged ? "" : (typed ?? (ctx ? initialBase(wt, ctx, link?.base ?? preferred) : "")).trim();
  const same = ctx && ctx.repo && link?.repo === ctx.repo && link.base === base;
  const remote = same && (!link.revision || link.revision === ctx?.revision) ? link : undefined;
  const gh = remote?.data;
  const pr = gh?.pr;
  const ci = pr?.state === "MERGED" ? pr.mergedCi : pr?.ci;
  const clear = () => { fail(""); success(""); };
  useEffect(() => {
    pause(!!pending || !!plan || reviewing);
    return () => pause(false);
  }, [pending, plan, reviewing, pause]);
  const refresh = async (connect: boolean) => {
    const fresh = await inspect();
    void history();
    void refreshTests();
    if (!connect || !fresh) return;
    if (!fresh.repo || fresh.repo !== ctx?.repo || fresh.tree.branch !== wt.branch) {
      fail("仓库或分支已变化，请核对后重新连接。");
      return;
    }
    await watch.read(wt.id, fresh.repo, base, fresh.revision);
  };
  const accept = async (item: PendingAction) => {
    if (lock.current) return;
    lock.current = true;
    working("正在核对版本并提交至 GitHub");
    clear(); ask(undefined);
    try {
      assertSaved([wt.id]);
      const result = await flow().dispatchCommand({ type: "delivery.publish", worktreeId: wt.id,
        revision: item.ctx.revision, base: item.gh.base, githubRevision: item.gh.revision, action: item.action });
      item.done?.();
      success(result.message);
    } catch (e) { fail(reason(e)); }
    finally {
      working("正在更新远端状态");
      await refresh(true);
      lock.current = false; working("");
    }
  };
  const cancel = async (run: TestRecord) => {
    if (lock.current) return;
    lock.current = true;
    clear(); working("正在取消测试");
    try {
      await flow().dispatchCommand({ type: "delivery.stop", worktreeId: wt.id, runId: run.id });
      await Promise.all([history(), refreshTests()]);
    } catch (e) { fail(reason(e)); }
    finally { lock.current = false; working(""); }
  };
  if (!ctx) return <div className="dv-empty" role={error ? "alert" : "status"}>{error || "正在核对工作树…"}
    {error && peers.length > 1 && <button className="dv-link" onClick={browse}>查看其他工作树</button>}
    {error && <button className="dv-link" onClick={() => void refresh(false)}>重试</button>}</div>;
  const analyze = (test?: TestRecord) => openDispatchDraft(wt, investigation(wt, ctx, flow().snapshot,
    rememberDesk({ ...entry, worktreeId: wt.id, base, tab }, watch.links), test, test ? undefined : gh));
  const local = () => {
    if (merged) {
      show({ type: "integration", worktreeId: wt.id, source: merged.source, batch: entry.batch });
      return;
    }
    const target = flow().snapshot.worktrees.find(w => w.projectId === wt.projectId && w.status !== "archived" && w.branch === base);
    if (target && target.id !== wt.id) show({ type: "integration", worktreeId: target.id, source: wt.branch, batch: entry.batch });
    else openIntegration(wt);
  };
  const blocked = ctx.tree.error || ctx.tree.busy || (ctx.tree.operation ? "请先完成 Git 操作" :
    ctx.tree.dirty ? "请先提交或贮藏本地改动，再刷新工作树" : active ? "测试结束后再提交" :
    gh?.readOnly ? "仓库已归档或不可写" : undefined);
  const stale = !!error || !!remote?.error || !!remote?.paused || !!same && !remote;
  const locked = loading || stale || !!remote?.loading || watch.batch;
  const pane: PaneProps = { ctx, wt, base, test: current, gh, locked, stale, blocked, request: (action, done) => {
    if (!gh || locked || blocked) return;
    ask({ ctx, gh, test: current, action, done });
  }, select, reviewOpen, analyze: () => analyze(), local };
  const report = merged ? localAcceptance(ctx, merged, current) : acceptance(ctx.tree, current, gh);
  const page = merged && (tab === "pr" || tab === "ci") ? "tests" : tab;
  const blockedCount = report.filter(v => v.state === "block").length;
  const tabs = [
    ["tests", "自动化测试", FlaskConical, current?.phase],
    ["pr", "PR 与评审", GitPullRequest, pr ? "#" + pr.number : undefined],
    ["ci", "CI 检查", ListChecks, ci?.phase],
    ["accept", "合并验收", GitMerge, stale ? "warn" : blockedCount ? "block" : report.some(v => v.state === "warn") ? "warn" : "ok"],
  ] as const;
  const remoteError = remote?.error || (same && !remote ? "工作树版本已变化，请刷新 GitHub 后核对。" : "");
  const candidates = peers.filter(w => !w.isMainCheckout && w.branch !== base);
  const noBase = !base || base === ctx.tree.branch;
  const scanning = watch.batch || !!remote?.loading;
  const title = gh ? "上次读取 " + timeOf(gh.fetchedAt) +
    (refreshDelay(gh) ? " · 窗口可见时每 " + refreshDelay(gh) / 1000 + " 秒更新" : " · 手动刷新") : "通过本机 gh 读取状态";
  return <>
    <div className="dv-toolbar dv-row">
      <div className="dv-source dv-row" title={wt.path}><GitBranch size={15}/><b className="truncate">{ctx.tree.branch}</b></div>
      <button className="dv-compact secondary" aria-label="查看分支与测试进度" aria-haspopup="dialog"
        title={wt.branch + " · 查看分支与测试进度"} onClick={browse}>
        <GitBranch size={14}/><span className="truncate">{entry.batch && Object.hasOwn(entry.batch.branches, wt.branch)
          ? entry.batch.branches[wt.branch] : wt.branch}</span><ChevronDown size={14}/>
      </button>
      {merged ? <span className="dv-mute">目标 · {short(merged.head)}</span> : <><ArrowRight size={14}/>
      <input aria-label="PR 目标分支" title="PR 目标分支" list="dv-bases" value={typed ?? base} maxLength={255}
        placeholder="目标分支" disabled={watch.batch} onChange={e => { clear(); changeBase(e.target.value); }}/>
      <datalist id="dv-bases">{ctx.branches.map(b => <option key={b} value={b}/>)}</datalist></>}
      <span className="spacer"/>
      {entry.targetId && <button className="dv-link" onClick={local}>返回合并</button>}
      <IconButton label="刷新本地状态" onClick={() => { clear(); void refresh(false); }}>
        <RefreshCw className={loading ? "animate-spin" : ""}/>
      </IconButton>
      {!merged && <button className="secondary" disabled={!ctx.repo || noBase || loading || scanning} title={ctx.remoteReason || title}
        onClick={() => { clear(); void refresh(true); }}>
        {remote?.loading ? <LoaderCircle className="animate-spin" size={14}/> : <Github size={14}/>}
        {gh || remoteError ? "刷新 GitHub" : "读取 GitHub"}
      </button>}
    </div>
    {merged ? <div className="dv-connection dv-row">
      <State state={merged.head === ctx.tree.head ? "ok" : "warn"}/>
      <span className="truncate" title={merged.source}>本地合并 · {merged.source} → {wt.branch}
        {merged.head !== ctx.tree.head && " · 目标版本已变化，请返回合并重新核对"}</span>
    </div> : <div className="dv-connection dv-row">
      <span className="truncate" title={title}>{ctx.repo || ctx.remoteReason}
        {ctx.repo && (noBase ? " · 请指定不同的目标分支" : gh ?
          " · @" + gh.viewer + " · " + timeOf(gh.fetchedAt) + (remote?.paused ? " · 已暂停" :
            refreshDelay(gh) && !remoteError ? " 更新 · 跟踪中" : " 更新") :
          remote?.loading ? " · 正在读取…" : " · 通过本机 gh 读取，需先登录 GitHub")}</span>
      <span className="spacer"/>
      {link && <button className="dv-link" disabled={watch.batch} onClick={() => { clear(); watch.remove(wt.id); }}>
        {same ? "断开" : "断开原目标"}</button>}
      {scoped && candidates.length > 1 && ctx.repo && <button className="dv-link" disabled={noBase || scanning || loading}
        title={"使用本机 gh 跟踪 " + candidates.length + " 个来源分支 → " + base}
        onClick={() => { clear(); void watch.track(candidates.map(w => w.id), ctx.repo!, base); }}>
        {watch.batch ? "正在读取本批…" : "跟踪本批 PR"}</button>}
    </div>}
    <nav className="dv-tabs" aria-label="测试与 PR 功能">
      {tabs.filter(([id]) => !merged || id === "tests" || id === "accept").map(([id, name, Icon, result]) =>
        <button key={id} aria-pressed={page === id} aria-label={name}
        onClick={() => select(id)}><Icon size={15}/>{name}{result && (id === "pr" ? <span>{result}</span> : <State state={result}/>)}</button>)}
    </nav>
    {(message || failure) && <div className="dv-message dv-row" data-error={!!failure} role={failure ? "alert" : "status"}>
      {!failure && <Check size={14}/>}<span>{failure || message}</span><span className="spacer"/>
      <IconButton label="收起操作提示" onClick={clear}><X/></IconButton></div>}
    <div className="dv-page" key={page}>
      {error && <Hint error>{error}</Hint>}
      {remoteError && <Hint error>{remoteError}{gh ? " 下方为上次结果，远端操作已暂停。" : ""}</Hint>}
      {remote?.paused && !remoteError && <Hint>保留了上次的读取结果。刷新 GitHub 可恢复跟踪和远端操作。</Hint>}
      {page !== "tests" && blocked && !merged && <Hint>{blocked}</Hint>}
      {page === "tests" ? <TestPanel ctx={ctx} peers={merged ? [wt] : peers} records={records} analyze={analyze} busy={loading || !!error}
        open={(form, batch) => launch({ form, trees: batch ? peers : [wt] })} cancel={cancel}/> :
        page === "pr" ? <PullPanel {...pane}/> : page === "ci" ? <CiPanel {...pane}/> : <Acceptance {...pane} afterMerge={merged}/>}
    </div>
    {plan && <TestConfirm plan={plan} close={() => launch(undefined)} finish={(count, errors) => {
      launch(undefined); clear();
      if (errors.length) fail("已启动 " + count + " 组，未能启动 " + errors.length + " 组\n" + errors.join("\n"));
      else success("已启动 " + count + " 组测试，关闭面板后仍在本地执行。");
      void history();
      void inspect();
    }}/>}
    {pending && <PublishConfirm pending={pending} close={() => ask(undefined)} accept={accept}/>}
  </>;
}

export default function DeliveryDesk({ entry }: { entry: DeliveryEntry }) {
  const snap = useFlowStore(s => s.snapshot);
  const [id, choose] = useState(entry.worktreeId);
  const [tab, select] = useState<Section>(entry.tab ?? "tests");
  const [scoped, scope] = useState(!!entry.batch && !entry.afterMerge);
  const [busy, working] = useState("");
  const [paused, pause] = useState(false);
  const [browsing, browse] = useState(false);
  const watch = useWatchlist(paused || !!busy, entry);
  useNoticeEditor(busy || paused ? "测试与 PR" : undefined, !!busy);
  useEffect(() => { void refreshTests(); }, []);
  const origin = snap.worktrees.find(w => w.id === entry.worktreeId);
  const project = snap.projects.find(p => p.id === origin?.projectId);
  const all = snap.worktrees.filter(w => w.projectId === project?.id && w.status !== "archived");
  const peers = scoped ? all.filter(w => Object.hasOwn(entry.batch!.branches, w.branch) && w.id !== entry.targetId) : all;
  const wt = peers.find(w => w.id === id) || peers[0];
  const preferred = entry.base || all.find(w => w.id === entry.targetId)?.branch || project?.defaultBranch;
  const rail = { trees: peers, selected: wt?.id, project: project?.name ?? "工作树", batch: entry.batch, scope, scoped, links: watch.links };
  return <Modal title="测试与 PR" width={1176} backdropClose="click" close={() => { if (!busy && !paused) show(null); }}>
    <div className="dv-desk" aria-busy={!!busy}>
      <div className="dv-layout" inert={!!busy}>
        <BranchList {...rail} choose={choose}/>
        <section className="dv-main">
          {wt ? <Detail key={wt.id} {...{ entry, peers, wt, preferred, tab, select, watch, scoped, pause, working }}
            browse={() => browse(true)}/> :
            <div className="dv-empty">没有可测试的工作树。
              {scoped && <button className="dv-link" onClick={() => scope(false)}>查看全部工作树</button>}
            </div>}
        </section>
      </div>
      {busy && <div className="dv-cover" role="status"><span><LoaderCircle size={16} className="animate-spin"/>{busy}…</span></div>}
    </div>
    {browsing && <Modal title="分支与测试进度" width={456} close={() => browse(false)}>
      <div className="dv-desk dv-browser">
        <BranchList {...rail} choose={id => { choose(id); browse(false); }}/>
      </div>
    </Modal>}
  </Modal>;
}
