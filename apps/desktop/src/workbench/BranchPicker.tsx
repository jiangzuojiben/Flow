import { useEffect, useState } from "react";
import { ArrowRight, GitBranch, GitMerge, Plus, Search, TestTubeDiagonal } from "lucide-react";
import type { WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { assertSaved, createWorktree, flow, notice, openIntegration, show } from "./actions";
import { Action, Popup } from "./ui";
import { inputMethodActive } from "./inputMethod";

function BranchList({ wt }: { wt: WorktreeRecord }) {
  const project = useFlowStore(s => s.snapshot.projects.find(p => p.id === wt.projectId));
  const worktrees = useFlowStore(s => s.snapshot.worktrees).filter(w => w.projectId === wt.projectId);
  const [query, setQuery] = useState("");
  const [branches, setBranches] = useState<string[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    flow().dispatchCommand({ type: "worktree.branches", worktreeId: wt.id }).then(result => {
      if (active) setBranches(result.branches);
    }).catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [wt.id]);
  const choose = (branch: string, existing?: WorktreeRecord) => {
    if (existing) return flow().selectWorktree(existing.id);
    if (!project) return;
    if (!wt.isMainCheckout) {
      show({ type: "newWorktree", project, baseRef: branch });
      return;
    }
    const shared = (flow().snapshot.flowProjects ?? []).filter(p => p.revision &&
      p.groups.some(g => g.bindings.some(b => b.worktreeId === wt.id)));
    const affected = shared.flatMap(p => p.groups.filter(g => g.bindings.some(b => b.worktreeId === wt.id))
      .map(g => p.name + " / " + g.name));
    show({
      type: "confirm", title: "切换分支？", accept: "切换分支", neutral: true,
      message: `将在 ${wt.path} 中从 ${wt.branch} 切换至 ${branch}。请确认终端中的任务已经结束。` +
        (affected.length ? "\n以下组合也会切换分支\n" + affected.join("\n") : ""),
      run: async () => {
        assertSaved([wt.id]);
        await flow().dispatchCommand({ type: "worktree.switchBranch", worktreeId: wt.id, branch,
          sharedProjectRevisions: shared.map(p => p.revision) });
        await flow().refreshDiff(wt.id);
        notice("已切换到 " + branch);
      },
    });
  };
  const matches = branches?.filter(b => b.toLowerCase().includes(query.toLowerCase().trim()));
  return <>
    <div className="filter-input">
      <Search size={13}/><input data-focus aria-label="搜索分支" placeholder="搜索本地分支" value={query}
        onChange={e => setQuery(e.target.value)}
        onKeyDown={e => {
          if (inputMethodActive(e.nativeEvent)) return;
          if (e.key === "ArrowDown" || (e.key === "Enter" && matches?.length === 1)) {
            const first = e.currentTarget.closest(".popup")?.querySelector<HTMLButtonElement>(".branch-list button");
            if (e.key === "Enter") first?.click();
            else first?.focus();
          }
        }}/>
    </div>
    <div className="menu-title">本地分支</div>
    <div className="branch-list">
      {matches?.map(branch => {
        const linked = worktrees.find(w => w.branch === branch);
        return <Action key={branch} icon={linked && linked.id !== wt.id ? <ArrowRight/> : <GitBranch/>}
          checked={branch === wt.branch}
          hint={linked ? linked.id !== wt.id ? "转到工作区" : undefined : wt.isMainCheckout ? undefined : "从此新建"}
          onClick={() => choose(branch, linked)}>{branch}</Action>;
      })}
      {!matches?.length && <p className="menu-note">{error || (branches ? "没有匹配的分支" : "正在读取…")}</p>}
    </div>
    <hr/>
    <Action icon={<GitMerge/>} onClick={() => openIntegration(wt)}>工作树与合并</Action>
    <Action icon={<TestTubeDiagonal/>} onClick={() => show({ type: "delivery", worktreeId: wt.id })}>测试与 PR</Action>
    <Action icon={<Plus/>} shortcut="newWorkspace" onClick={() => createWorktree(project)}>新建工作区</Action>
  </>;
}

export function BranchPicker({ wt }: { wt: WorktreeRecord }) {
  return <Popup label={"切换分支 · " + wt.branch} className="branch-trigger" above width={285}
    trigger={<><GitBranch/><span>{wt.branch}</span></>}>
    <BranchList wt={wt}/>
  </Popup>;
}
