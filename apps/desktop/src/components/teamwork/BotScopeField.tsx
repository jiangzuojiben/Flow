import { Check, FolderGit2, LockKeyhole, Users } from "lucide-react";
import type { BotShareState, ProjectRecord, RoleBotRecord } from "@flow/shared";
import "./projectSpace.css";

type Scope = Pick<RoleBotRecord, "projectIds" | "shareState">;
export type BotScope = {
  // null means all projects. An empty selection in multi-select mode is incomplete.
  projectIds: string[] | null;
  shared: boolean;
  cleanup?: boolean;
  confirmed?: boolean;
};

export function initialBotScope(bot?: Scope): BotScope {
  const projectIds = bot?.projectIds?.length ? bot.projectIds : null;
  return { projectIds, shared: !!projectIds && bot?.shareState === "shared" };
}

export function botScopePlan(bot: Scope | undefined, scope: BotScope, projects: ProjectRecord[]) {
  const ids = scope.projectIds ?? [];
  const previous = bot?.shareState === "shared" ? bot.projectIds ?? [] : [];
  const targets = projects.filter(p => ids.includes(p.id));
  const canShare = targets.length > 0 && targets.length === ids.length;
  const writes = scope.shared ? targets : [];
  const stops = projects.filter(p => previous.includes(p.id) && !(scope.shared && ids.includes(p.id)));
  const cleanup = stops.length > 0 && !!scope.cleanup;
  const needsConfirmation = writes.length > 0 || cleanup;
  const valid = scope.projectIds?.length !== 0 && (!scope.shared || canShare) &&
    (!needsConfirmation || scope.confirmed);
  const shareState: BotShareState = scope.shared ? "shared" : "private";
  return {
    previous, writes, stops, canShare, cleanup, needsConfirmation,
    save: valid ? { projectIds: ids, shareState, ...(cleanup ? { confirmDeleteMirror: true } : {}) } : undefined,
  };
}

export function BotScopeField({ projects, scope, plan, onChange }: {
  projects: ProjectRecord[];
  scope: BotScope;
  plan: ReturnType<typeof botScopePlan>;
  onChange: (scope: BotScope) => void;
}) {
  const { projectIds, shared } = scope;
  const { previous, writes, stops, canShare, cleanup, needsConfirmation } = plan;
  const missing = projectIds?.filter(id => !projects.some(p => p.id === id)) ?? [];
  const select = (ids: string[] | null) => {
    // Any target change invalidates both the write and deletion confirmations.
    onChange({ projectIds: ids, shared: shared && !!ids?.length });
  };
  const mirror = (project: ProjectRecord, action: string) => <div key={project.id} className="bot-mirror">
    <strong>{action} · {project.name}</strong>
    <span className="project-file-path">{project.repoPath.replaceAll("\\", "/").replace(/\/$/, "")}/.flow/bots/</span>
  </div>;
  return <div className="project-space bot-scope">
    <section aria-label="项目可见范围">
      <div className="project-space-row">
        <h3><FolderGit2 size={15}/>项目可见范围</h3>
        <div className="member-list">
          <button type="button" className="member-chip" aria-pressed={!projectIds}
            onClick={() => select(null)}>全部项目可见</button>
          <button type="button" className="member-chip" aria-pressed={!!projectIds}
            onClick={() => { if (!projectIds) select([]); }}>指定项目（多选）</button>
        </div>
      </div>
      {projectIds && <div className="member-list" role="group" aria-label="选择可见项目">
        {projects.map(p => {
          const selected = projectIds.includes(p.id);
          return <button key={p.id} type="button" className="member-chip" title={p.repoPath}
            aria-pressed={selected} onClick={() => select(selected ? projectIds.filter(id => id !== p.id) : [...projectIds, p.id])}>
            {selected && <Check size={12}/>}<span className="truncate">{p.name}</span>
          </button>;
        })}
        {missing.map(id => <button key={id} type="button" className="member-chip" aria-pressed
          onClick={() => select(projectIds.filter(item => item !== id))}>
          <Check size={12}/>已移除的项目 · {id}
        </button>)}
      </div>}
      {projectIds?.length === 0 && <p className="project-space-note">请至少选择一个项目，或改为全部项目可见。</p>}
      {missing.length > 0 && <p className="project-space-note">已移除的项目无法写入，请取消勾选后再共享。</p>}
    </section>
    <section className="project-sharing" aria-label="团队共享授权">
      <div className="project-space-row">
        <label className="project-space-check">
          <input type="checkbox" role="switch" disabled={!canShare && !shared} checked={shared}
            onChange={e => onChange({ projectIds, shared: e.target.checked })}/>
          <span>与团队共享</span>
        </label>
        <span className="row">{shared ? <><Users size={13}/>项目共享</> : <><LockKeyhole size={13}/>私人</>}</span>
      </div>
      {!shared && <p className="project-space-note">
        仅保存在本机。{!projectIds?.length ? "指定项目后才能开启共享。" : "开启共享后，保存时将写入项目的 .flow/bots/ 目录。"}
      </p>}
      {shared && <>
        <p className="project-space-note">保存时将名称、角色、职责、长期规则、权限和智能体推荐配置写入项目目录。请勿包含密钥或私人信息。</p>
        {writes.map(p => mirror(p, previous.includes(p.id) ? "更新" : "新增共享"))}
      </>}
      {stops.length > 0 && <>
        {stops.map(p => mirror(p, "停止同步"))}
        <div className="member-list" role="group" aria-label="停止共享后的镜像处理">
          <button type="button" className="member-chip" aria-pressed={!cleanup}
            onClick={() => onChange({ projectIds, shared })}>保留镜像</button>
          <button type="button" className="member-chip" aria-pressed={cleanup}
            onClick={() => onChange({ projectIds, shared, cleanup: true })}>清理镜像</button>
        </div>
        <p className={cleanup ? "project-space-warning" : "project-space-note"}>{cleanup
          ? "仅删除本机创建且未被修改的 Bot 镜像。仓库导入或已变更的文件会保留。"
          : "停止同步的项目会保留现有文件，团队仍可读取。"}</p>
      </>}
      {needsConfirmation && <label className="project-space-check">
        <input type="checkbox" checked={!!scope.confirmed}
          onChange={e => onChange({ ...scope, confirmed: e.target.checked })}/>
        确认{[writes.length && `写入以上 ${writes.length} 个项目`, cleanup && `清理 ${stops.length} 个项目的镜像`].filter(Boolean).join("，并")}
      </label>}
    </section>
  </div>;
}
