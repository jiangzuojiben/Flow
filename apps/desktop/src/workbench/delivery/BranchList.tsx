import { useState } from "react";
import { ClipboardCopy, FolderGit2, GitBranch, GitPullRequest, Search } from "lucide-react";
import { copyText } from "../actions";
import { checkPhaseNames, testActive, testPhaseNames, type WorktreeRecord } from "@flow/shared";
import type { DeliveryEntry } from "./model";
import { batchReport, branchGroup, short, timeOf } from "./model";
import { State } from "./parts";
import { useTestFeed } from "./testFeed";
import type { Remote } from "./useEvidence";

function Watch({ link }: { link: Remote }) {
  const pr = link.data?.pr;
  const ci = pr?.state === "MERGED" ? pr.mergedCi : pr?.ci;
  const phase = link.error ? "warn" : link.loading ? "pending" : ci?.phase;
  const label = link.error ? "需刷新" : link.loading ? "读取中" : !pr ? "无 PR" : pr.state === "CLOSED" ?
    "已关闭" : (pr.state === "MERGED" ? "合并后 " : pr.draft ? "草稿 " : "CI ") + checkPhaseNames[ci?.phase ?? "none"];
  return <span className="dv-watch" title={link.error || "目标 " + link.base + " · " + timeOf(link.data?.fetchedAt)}>
    <GitPullRequest size={13}/>{pr && "#" + pr.number}{link.paused && " · 暂停"}<State state={phase}>{label}</State>
  </span>;
}
interface Props {
  trees: WorktreeRecord[];
  project: string;
  batch?: DeliveryEntry["batch"];
  scoped: boolean;
  scope: (v: boolean) => void;
  selected?: string;
  choose: (id: string) => void;
  links: Record<string, Remote>;
}

export function BranchList({ trees, project, batch, scoped, scope, selected, choose, links }: Props) {
  const [query, type] = useState("");
  const [filter, setFilter] = useState("all");
  const badges = useTestFeed(s => s.items);
  const groups = { all: "全部分支", attention: "需要处理", waiting: "等待中", green: "CI 通过", merged: "已合并", other: "其他" };
  const runs = trees.map(w => badges.find(b => b.worktreeId === w.id && b.branch === w.branch));
  const kinds = trees.map((w, i) => branchGroup(runs[i], links[w.id]?.data, !!links[w.id]?.error, links[w.id]?.loading));
  const visible = trees.filter((w, i) => (filter === "all" || kinds[i] === filter) &&
    [w.name, w.branch, batch?.branches[w.branch]].some(s => typeof s === "string" && s.toLowerCase().includes(query.trim().toLowerCase())));
  const active = runs.filter(b => testActive(b?.phase)).length;
  const failed = runs.filter(b => b?.phase === "failed").length;
  return <aside className="dv-rail">
    <div className="dv-rail-head">
      <div className="dv-row"><FolderGit2 size={15}/><b className="truncate" title={project}>{project}</b>
        <span className="spacer"/><span className="dv-mute">{trees.length} 棵工作树</span></div>
      {batch && <div className="dv-row">
        <span className="truncate" title={batch.title}>{scoped ? batch.title : "全部工作树"}</span>
        <span className="spacer"/>
        <button className="dv-link" onClick={() => { type(""); setFilter("all"); scope(!scoped); }}>{scoped ? "查看全部" : "仅本批"}</button>
      </div>}
      <label><Search size={14}/><input aria-label="筛选测试工作树" placeholder="搜索分支或任务" value={query}
        onChange={e => type(e.target.value)}/></label>
      {trees.length > 1 && <select aria-label="按测试与 PR 状态筛选" value={filter} onChange={e => setFilter(e.target.value)}>
        {Object.entries(groups).map(([value, name]) => <option key={value} value={value}>
          {name} · {value === "all" ? trees.length : kinds.filter(k => k === value).length}
        </option>)}
      </select>}
    </div>
    <div className="dv-rail-list">
      {visible.map(w => {
        const run = badges.find(b => b.worktreeId === w.id && b.branch === w.branch);
        const task = batch && Object.hasOwn(batch.branches, w.branch) ? batch.branches[w.branch] : undefined;
        const link = links[w.id];
        return <button key={w.id} aria-pressed={w.id === selected} title={w.branch + "\n" + w.path}
          className="dv-branch" onClick={() => choose(w.id)}>
          <span className="dv-row"><GitBranch size={14}/><b className="truncate">{task || w.branch}</b></span>
          <span className="dv-mute truncate">{task ? w.branch : w.isMainCheckout ? "主工作树" : w.name}</span>
          <span className="dv-row" title={run ? "最近一次测试 · " + timeOf(run.createdAt) : undefined}>
            <State state={run?.phase}>{run ? (run.whitespaceOnly ? "空白检查" : "") + testPhaseNames[run.phase] + " · " + run.passed + "/" + run.total : "未测试"}</State>
            <span className="spacer"/>{run && <code>{short(run.head)}</code>}
          </span>
          {link && <Watch link={link}/>}
        </button>;
      })}
      {!visible.length && <p className="dv-empty">没有匹配的工作树</p>}
    </div>
    <div className="dv-rail-footer">
      <div>最近测试{active ? " · " + active + " 运行中" : ""}{failed ? " · " + failed + " 失败" : ""}
        {!active && !failed && " · 按提交记录"}</div>
      {batch && <button className="dv-link" title="包括本批全部分支的测试提交、PR、评审与 CI 摘要"
        onClick={() => copyText(batchReport(batch, trees, badges, links))}><ClipboardCopy size={13}/>复制本批验证记录</button>}
    </div>
  </aside>;
}
