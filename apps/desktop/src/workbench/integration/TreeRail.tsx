import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, CircleCheck, GitBranch, GitFork, Search, X } from "lucide-react";
import { operationNames, type IntegrationCatalog, type TreeStatus, type WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { worktreeName } from "../tabs";
import { IconButton } from "../ui";
import { short } from "./shared";
import { flow } from "../actions";
import { checkBatch, type BatchChecks } from "./batch";

export interface TreeChoice {
  branch: string;
  head: string;
  wt?: WorktreeRecord;
  status?: TreeStatus;
  task?: string;
}

export function treeChoices(catalog: IntegrationCatalog, trees: WorktreeRecord[], tasks?: Record<string, string>) {
  const choices: TreeChoice[] = [];
  for (const status of catalog.trees) {
    if (status.worktreeId === catalog.target.worktreeId) continue;
    const wt = trees.find(w => w.id === status.worktreeId);
    if (wt) choices.push({ wt, status, branch: wt.branch, head: status.head });
  }
  const priority = (row: TreeChoice) => row.status?.error ? 4 : row.status?.operation ? 0 :
    row.status?.dirty || row.status?.ahead ? 1 : row.wt?.parentWorktreeId === catalog.target.worktreeId ? 2 : 3;
  choices.sort((a, b) => priority(a) - priority(b));
  choices.push(...catalog.local.map(r => ({ ...r })));
  for (const c of choices) if (tasks && Object.hasOwn(tasks, c.branch)) c.task = tasks[c.branch];
  return choices;
}

interface Props {
  all: TreeChoice[];
  target: TreeStatus;
  trees: WorktreeRecord[];
  selected?: string;
  choose: (branch: string) => void;
  batch?: string;
  scoped: boolean;
  scope: (value: boolean) => void;
}

export function TreeRail({ all, target, trees, selected, choose, batch, scoped, scope }: Props) {
  const [query, search] = useState("");
  const [checks, setChecks] = useState<BatchChecks>(new Map());
  const controller = useRef<AbortController | null>(null);
  const [checking, busy] = useState(false);
  const candidates = all.filter(c => c.task);
  useEffect(() => () => controller.current?.abort(), []);
  const preflight = async () => {
    if (controller.current) {
      controller.current.abort();
      controller.current = null;
      busy(false);
      return;
    }
    const run = controller.current = new AbortController();
    busy(true);
    setChecks(new Map());
    await checkBatch(candidates, target.head, source =>
      flow().dispatchCommand({ type: "worktree.compare", worktreeId: target.worktreeId, source }, run.signal),
    (branch, result) => setChecks(old => new Map(old).set(branch, result)), run.signal);
    if (!run.signal.aborted) { controller.current = null; busy(false); }
  };
  const results = [...checks.values()];
  const includeCount = candidates.filter(c => checks.get(c.branch)?.kind === "included" ||
    !checks.has(c.branch) && c.status?.ahead === 0 && !c.status?.dirty && !c.status?.error && !c.status?.operation).length;
  const sessions = useFlowStore(s => s.snapshot.agentSessions);
  const matches = all.filter(c => (!scoped || c.task) &&
    [c.branch, c.task, c.wt?.name, c.wt?.comment, c.head].some(value => value?.toLowerCase().includes(query.toLowerCase().trim())));
  const managed = matches.filter(c => c.wt), local = matches.filter(c => !c.wt);
  const row = ({ wt, head, branch, task, status: s }: TreeChoice) => {
    const parent = wt && trees.find(t => t.id === wt.parentWorktreeId);
    const who = wt && sessions.find(t => t.worktreeId === wt.id);
    const name = task || (wt && worktreeName(wt)) || branch;
    const check = checks.get(branch);
    const summary = s?.error ? "不可用" : s?.operation ? operationNames[s.operation] + "中" :
      s?.busy ? "占用中" : s?.dirty ? s.dirty + " 未提交" : s?.ahead === 0 ? "已合入" : s ? "已提交" : "";
    return <button key={branch} className="mi-tree" data-active={branch === selected} aria-pressed={branch === selected}
      aria-label={"选择来源 " + branch} title={[name, branch, check?.detail, wt?.path, s?.error, s?.busy, wt?.comment,
        who?.title, parent && "来源工作树 " + worktreeName(parent)].filter(Boolean).join("\n")} onClick={() => choose(branch)}>
      <span className="mi-tree-name">{wt ? <GitFork size={14}/> : <GitBranch size={14}/>}
        <strong className="truncate">{name}</strong>
        {s?.ahead === 0 && !s.dirty && !s.error && !s.busy && !s.operation && <CircleCheck className="mi-good" size={13}/>}
      </span>
      {name !== branch && <code className="truncate">{branch}</code>}
      <span className="mi-tree-meta">
        {check && <span className={check.kind === "blocked" || check.kind === "conflict" ? "mi-warn" : "mi-good"}>
          {check.label}</span>}
        {s ? <>
          {!check && <span className={s.dirty || s.operation || s.error ? "mi-warn" : s.busy ? "mi-busy" : ""}>{summary}</span>}
          <span className="spacer"/>
          {s.ahead !== undefined && <span title="领先目标的提交数"><ArrowUp size={11}/>{s.ahead}</span>}
          {s.behind !== undefined && <span title="落后目标的提交数"><ArrowDown size={11}/>{s.behind}</span>}
        </> : !check && short(head)}
      </span>
    </button>;
  };
  return <aside className="mi-rail" aria-label="来源分支">
    {batch && <div className="mi-filters">
      <button aria-pressed={scoped} title={batch} onClick={() => scope(true)}>本批分派</button>
      <button aria-pressed={!scoped} onClick={() => scope(false)}>全部分支</button>
    </div>}
    {scoped && candidates.length > 1 && <div className="mi-batch">
      <div className="mi-row"><span>{checking ? "预检 " + checks.size : "已合入 " + includeCount} / {candidates.length}</span>
        <span className="spacer"/>
        <button className="mi-link" onClick={() => void preflight()}
          title="逐一比较本批分支与当前目标。合入任何分支后都需要重新预检。">{checking ? "停止预检" : "预检本批"}</button>
      </div>
      {checks.size > 0 && <div className="mi-batch-info" role="status">
        可合并 {results.filter(r => r.kind === "ready").length} · 冲突 {results.filter(r => r.kind === "conflict").length} · 受阻 {results.filter(r => r.kind === "blocked").length}
      </div>}
    </div>}
    <div className="mi-search"><Search size={14}/><input aria-label="搜索工作树与分支" placeholder="搜索工作树与分支"
      value={query} onChange={e => search(e.target.value)}/>
      {query && <IconButton label="清除筛选" onClick={() => search("")}><X/></IconButton>}
    </div>
    <div className="mi-branches">
      {managed.length > 0 && <><h4>来源工作树 · {managed.length}</h4>{managed.map(row)}</>}
      {local.length > 0 && <><h4>未检出的本地分支 · {local.length}</h4>{local.map(row)}</>}
      {!matches.length && <div className="mi-empty">{query ? "没有匹配的分支" : "没有其他来源分支"}</div>}
    </div>
  </aside>;
}
