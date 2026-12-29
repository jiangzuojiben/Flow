import { useRef, useState, type ComponentType } from "react";
import { Check, FolderGit2, GitBranch, GitMerge, LoaderCircle, Plus, RefreshCw, SquareTerminal, X } from "lucide-react";
import { operationNames, type ProjectRecord, type WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { assertSaved, flow, show, type Overlay } from "../actions";
import { useNoticeEditor } from "../notifications";
import { GitCommit } from "../GitCommit";
import { IconButton, Modal } from "../ui";
import { MergeSession } from "./MergeSession";
import { ReviewBranch } from "./ReviewBranch";
import { CleanupPreview } from "./CleanupPreview";
import { TreeRail, treeChoices } from "./TreeRail";
import { checkLocalDrafts, messageOf, openTree, Pending, short, useRead, type ChangeRequest } from "./shared";
import "./integration.css";

type Entry = Extract<Overlay, { type: "integration" }>;
interface Props {
  entry: Entry;
  Editor: ComponentType<{ project: ProjectRecord; initialBase: string; parent: WorktreeRecord; parentHead?: string;
    dismiss: () => void; onSaved: (wt: WorktreeRecord) => void }>;
}

export default function IntegrationDesk({ entry, Editor }: Props) {
  const snap = useFlowStore(s => s.snapshot);
  const [targetId, targetAt] = useState(entry.worktreeId);
  const [source, select] = useState(entry.source);
  const [scoped, scope] = useState(!!entry.batch);
  const [generation, reload] = useState(0);
  const [commit, committing] = useState<WorktreeRecord>();
  const [creating, create] = useState(false);
  const [cleanup, previewCleanup] = useState(false);
  const [busy, working] = useState("");
  const [error, fail] = useState("");
  const [result, success] = useState("");
  const [confirm, ask] = useState<ChangeRequest>();
  const [dirty, setDirty] = useState(false);
  const [discard, queue] = useState<() => void>();
  const locked = useRef(false);
  const target = snap.worktrees.find(w => w.id === targetId);
  const project = target && snap.projects.find(p => p.id === target.projectId);
  const trees = snap.worktrees.filter(w => w.projectId === project?.id && w.status !== "archived");
  const catalog = useRead(target && project ? targetId + generation : undefined, () =>
    flow().dispatchCommand({ type: "worktree.catalog", worktreeId: targetId }));
  useNoticeEditor(dirty || busy ? "工作树与合并" : undefined, !!busy);
  const guard = (action: () => void) => {
    if (locked.current) return;
    if (dirty) queue(() => action);
    else action();
  };
  const close = () => guard(() => show(null));
  if (!target || !project) return <Modal title="工作树与合并" close={close}>
    <p className="mi-empty">目标工作树已移除，请重新选择。</p>
  </Modal>;
  const status = catalog.data?.target;
  const all = catalog.data ? treeChoices(catalog.data, trees, entry.batch?.branches) : [];
  const rows = scoped ? all.filter(c => c.task) : all;
  const current = rows.find(c => c.branch === source) ?? rows[0];
  const index = rows.indexOf(current);
  const next = [...rows.slice(index + 1), ...rows.slice(0, index)].find(row =>
    !row.status?.error && (row.status?.ahead || row.status?.dirty || !row.wt));
  const reset = () => { success(""); fail(""); };
  const refresh = () => { reset(); reload(n => n + 1); };
  const choose = (branch: string) => { reset(); select(branch); };
  const chooseTarget = (wt: WorktreeRecord) => guard(() => {
    reset();
    targetAt(wt.id);
    select(target.branch);
    scope(false);
  });

  const submit = async ({ change, returnTo }: ChangeRequest) => {
    if (locked.current) return;
    locked.current = true;
    const actions = { prepare: "正在准备合并", advance: "正在快进", finish: "正在创建合并提交", mount: "正在检出本地分支",
      abort: "正在中止合并", resolve: "正在写入并暂存文件", retire: "正在验证并移除工作树" };
    working(actions[change.action]);
    ask(undefined);
    reset();
    try {
      const origin = "source" in change ? all.find(c => c.branch === change.source)?.wt : undefined;
      assertSaved(origin ? [target.id, origin.id] : [target.id]);
      if (change.action === "retire") {
        if (!origin || origin.isMainCheckout || origin.status === "busy") throw new Error("来源工作树已变化或有任务执行中，请重新核对。");
        checkLocalDrafts(origin.id);
      }
      if ("source" in change) select(change.source);
      else if (returnTo) {
        select(returnTo);
        if (scoped && !rows.some(c => c.branch === returnTo)) scope(false);
      }
      const done = await flow().dispatchCommand({ type: "worktree.integrate", worktreeId: target.id, change });
      setDirty(false);
      const remaining = done.remaining ? "剩余 " + done.remaining + " 个冲突" : "请复核暂存区并完成合并";
      const messages = {
        advance: "已快进到 " + short(done.head) + "，来源分支已保留",
        prepare: "已开始合并 · " + remaining, resolve: "文件已暂存 · " + remaining,
        finish: "已创建合并提交 " + short(done.head) + "，来源分支已保留",
        abort: "已中止本次合并，目标已恢复到 " + short(done.head),
        retire: "工作树已移除，本地分支已保留",
        mount: "已将本地分支检出到新的独立工作树",
      };
      success(messages[done.action]);
      reload(n => n + 1);
    } catch (e) { fail(messageOf(e)); }
    finally { locked.current = false; working(""); }
  };
  const request = (req: ChangeRequest) => {
    if (req.message) ask(req);
    else void submit(req);
  };

  if (creating) return <Editor project={project} initialBase={target.branch} parent={target} parentHead={status?.head} dismiss={() => create(false)}
    onSaved={wt => { scope(false); choose(wt.branch); reload(n => n + 1); }}/>;
  if (commit) return <GitCommit wt={commit} dismiss={() => { committing(undefined); refresh(); }}/>;
  const operation = status?.operation;
  return <Modal title="工作树与合并" width={1216} close={close} backdropClose="click">
    <div className="mi-desk" aria-busy={!!busy}>
      <div className="mi-content" inert={!!busy}>
        <div className="mi-toolbar">
          <span className="mi-project" title={project.repoPath}><FolderGit2 size={15}/><b className="truncate">{project.name}</b></span>
          <label><GitBranch size={14}/>合入目标
            <select aria-label="合入目标" title={target.path} value={target.id} onChange={e => {
              const wt = trees.find(w => w.id === e.target.value);
              if (wt) chooseTarget(wt);
            }}>{trees.map(w => <option key={w.id} value={w.id}>{w.branch}{w.isMainCheckout ? " · 主工作树" : " · " + w.name}</option>)}</select>
          </label>
          {status && <span className={"mi-target-status " + (status.dirty || operation || status.error ? "mi-warn" : "")}>
            {status.error ? "需核对" : operation ? operationNames[operation] + "中" : status.dirty ? status.dirty + " 未提交" :
              status.busy ? "占用中" : "干净"}</span>}
          <div className="spacer"/>
          <button className="mi-link" onClick={() => previewCleanup(true)}>清理预览</button>
          {!!status?.dirty && !operation && <button className="mi-link" disabled={!!status.busy}
            onClick={() => committing(target)}>提交目标改动</button>}
          {!operation && <button className="secondary" disabled={!status?.head || !!status.error}
            onClick={() => create(true)} title="基于目标分支的已提交版本创建">
            <Plus size={14}/>新建工作树</button>}
          {!operation && <IconButton label="在目标工作树新建终端" onClick={() => openTree(target, true)}><SquareTerminal/></IconButton>}
          <IconButton label="刷新工作树" onClick={() => guard(refresh)}><RefreshCw/></IconButton>
        </div>
        {(result || error) && <div className={"mi-banner " + (error ? "error" : "success")} role={error ? "alert" : "status"}>
          {!error && <Check size={15}/>}<span>{error || result}</span><div className="spacer"/>
          {error && <button className="mi-link" onClick={() => guard(refresh)}>重新核对</button>}
          <IconButton label="收起操作提示" onClick={reset}><X/></IconButton>
        </div>}
        {!catalog.data || !status ? <Pending error={catalog.error}/> :
          operation ? <MergeSession target={target} key={generation} status={status} request={request} guard={guard} setDirty={setDirty}/> :
            <div className="mi-body">
              <TreeRail key={generation} target={status} all={all} trees={trees} selected={current?.branch} choose={choose}
                batch={entry.batch?.title} scoped={scoped} scope={v => { scope(v); reset(); }}/>
              {current ? <ReviewBranch target={target} source={current.branch} origin={current.wt} status={current.status}
                key={current.branch + ":" + generation} chooseTarget={chooseTarget} request={request} commit={committing}
                batch={entry.batch} next={next ? () => choose(next.branch) : undefined} refresh={refresh}/> :
                <div className="mi-empty"><GitMerge size={25}/>
                  {scoped ? "本批分派没有可比较的本地分支。" : "从目标分支新建独立工作树，让不同智能体并行开发。"}
                  {scoped ? <button className="mi-link" onClick={() => scope(false)}>查看全部分支</button> :
                    <button className="primary" onClick={() => create(true)}>从 {target.branch} 新建</button>}
                </div>}
            </div>}
      </div>
      {busy && <div role="status" className="mi-cover"><span><LoaderCircle size={16} className="animate-spin"/>{busy}…</span></div>}
    </div>
    {cleanup && <CleanupPreview target={target} trees={trees} close={() => previewCleanup(false)}/>}
    {confirm && <Modal title={confirm.title} width={530} close={() => ask(undefined)}>
      <div className="form-body"><p className="mi-confirm">{confirm.message}</p>
        <footer><button className="secondary" data-autofocus onClick={() => ask(undefined)}>取消</button>
          <button className={confirm.danger ? "destructive" : "primary"} onClick={() => void submit(confirm)}>{confirm.accept}</button>
        </footer>
      </div>
    </Modal>}
    {discard && <Modal title="放弃未保存的合并编辑" close={() => queue(undefined)}>
      <div className="form-body"><p>当前编辑还没有保存。继续会丢失这些编辑，已暂存的内容会保留。</p>
        <footer><button className="secondary" data-autofocus onClick={() => queue(undefined)}>继续编辑</button>
          <button className="destructive" onClick={() => { setDirty(false); queue(undefined); discard(); }}>放弃编辑</button></footer>
      </div>
    </Modal>}
  </Modal>;
}
