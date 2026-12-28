import { defaultWorkspaceStage, workspaceStages, type WorkspaceStage, type WorktreeRecord } from "@flow/shared";
import { CircleCheck, CircleDashed, CircleDot, GitPullRequest } from "lucide-react";
import { worktreeName } from "./tabs";
import { Action, Popup } from "./ui";
import { stageLabels } from "./workspaceList";

const icons = { todo: CircleDashed, "in-progress": CircleDot, "in-review": GitPullRequest, completed: CircleCheck };

export function StageIcon({ stage }: { stage: WorkspaceStage }) {
  const Icon = icons[stage];
  return <Icon size={15} className={"stage-icon stage-" + stage} aria-hidden/>;
}

export function StageMenu({ wt, onChange, disabled }: {
  wt: WorktreeRecord; onChange: (stage: WorkspaceStage) => void; disabled?: boolean;
}) {
  const stage = wt.stage ?? defaultWorkspaceStage;
  return <Popup label={worktreeName(wt) + " 的看板进度 · " + stageLabels[stage]} width={166}
    trigger={<StageIcon stage={stage}/>} className="icon-btn stage-menu" disabled={disabled}>
    <div className="menu-title">设置看板进度</div>
    {workspaceStages.map(id => <Action key={id} icon={<StageIcon stage={id}/>} checked={id === stage}
      onClick={() => { if (id !== stage) onChange(id); }}>{stageLabels[id]}</Action>)}
  </Popup>;
}
