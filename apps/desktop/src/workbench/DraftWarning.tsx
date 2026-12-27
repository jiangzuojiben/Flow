import { useFlowStore } from "../store/useFlowStore";
import { defaults, flushDrafts, retryDraftRead, useDesk } from "./desk";
import { fail, report, show } from "./actions";
import { draftOwnersMatch, readWorkbench } from "./workbenchStorage";
import { worktreeName } from "./tabs";
import { useDraftStatus } from "./promptDrafts";

function reviewLegacy() {
  const saved = readWorkbench(defaults, true);
  const { snapshot } = useFlowStore.getState();
  if (!saved?.legacy || !draftOwnersMatch(saved.layouts, saved.prompts, snapshot)) {
    return fail("无法核对旧版草稿的工作区，请检查项目后重试读取。");
  }
  const rows: string[] = [];
  for (const worktree of snapshot.worktrees) {
    const layout = saved.layouts[worktree.id];
    if (!layout) continue;
    const project = snapshot.projects.find(p => p.id === worktree.projectId);
    for (const tab of [...layout.closed, ...layout.groups.flatMap(g => g.tabs)]) {
      const prompt = saved.prompts[tab.id];
      if (!prompt) continue;
      const preview = prompt.text.slice(0, 36).replace(/\s+/g, " ");
      const files = prompt.attachments.map(file => file.name).join("、");
      rows.push(`${project?.name} / ${worktreeName(worktree)} — ${[preview, files].filter(Boolean).join(" / ")}`);
    }
  }
  const confirmed = saved.legacy;
  show({ type: "confirm", neutral: true, title: "核对旧版草稿归属", accept: "确认归属并导入",
    message: "旧版未记录可核验的归属和版本。请逐项核对下列工作区，无法确认时请取消。正文和附件将分开导入。\n\n" + rows.join("\n"),
    run: () => retryDraftRead(useFlowStore.getState().snapshot, confirmed),
  });
}

export function DraftReadWarning() {
  const blocked = useDraftStatus(s => s.readError);
  const legacy = useDraftStatus(s => s.legacy);
  const recovered = useDraftStatus(s => s.recovered);
  const isolated = useDraftStatus(s => s.isolated.size);
  const ready = useFlowStore(s => s.ready);
  if (!blocked) return <>
    {isolated > 0 && <div role="status" className="composer-alert">
      有 {isolated} 份草稿暂时无法核对归属，已单独隔离。原工作区和聊天可用后会自动恢复。
    </div>}
    {recovered && <div role="status" className="composer-alert">
      上次保存中断，已恢复最后一次完整保存的内容。
      <button className="underline" onClick={() => useDraftStatus.setState({ recovered: false })}>知道了</button>
    </div>}
  </>;
  return <div role="alert" className="composer-alert">
    {legacy ? "旧版草稿归属或版本待核对。" : "工作台或草稿读取失败，无法核验版本或工作区。"}
    已隔离原副本，暂停保存、发送和加入待发队列。新输入暂存于当前窗口。
    {legacy && <button className="underline" disabled={!ready} onClick={reviewLegacy}>核对旧版草稿</button>}
    <button className="underline" disabled={!ready} onClick={() => report(retryDraftRead(useFlowStore.getState().snapshot))}>
      重试读取
    </button>
  </div>;
}

export function DraftWarning({ id }: { id?: string }) {
  const { skipped, failed, textError, indexError, cleanupError, preferencesError, pending, restoring } = useDraftStatus();
  const { rememberDrafts, rememberDraftAttachments } = useDesk(s => s.prefs);
  const clearing = !rememberDraftAttachments && (indexError || cleanupError ||
    (!rememberDrafts || skipped.size > 0) && (textError || preferencesError));
  const reason = preferencesError && clearing ? "未能保存设置和标签页，草稿副本可能尚未清除。请检查本机存储权限后重试。" :
    preferencesError ? "未能保存设置和标签页，草稿保存失败。请检查本机存储权限和剩余空间。" :
    clearing ? "未能清除所有草稿副本，请检查本机存储权限后重试。" :
    cleanupError ? "无法更新本机草稿附件，旧副本可能尚未清除。" :
    textError || indexError ? "草稿保存失败，本机存储空间不足或不可用。" :
    failed.size ? "部分草稿附件未保存，关闭窗口后需要补回。请检查本机存储空间。" : "";
  const retry = <button className="underline" disabled={pending} onClick={() => flushDrafts(true)}>
    {clearing ? "重试清理" : "重试保存"}
  </button>;
  return <>
    {reason && <div role="alert" className="composer-alert">{reason} {retry}</div>}
    {restoring && <div role="alert" className="composer-alert">
      草稿附件正在恢复，尚未保存。请等保存完成后再关闭窗口。
    </div>}
    {skipped.size > 0 && <div role="alert" className="composer-alert">
      {id && skipped.has(id) ? "此草稿文字未保存" : "草稿文字未保存"}，已超出本机草稿容量。
      本次编辑仅保留在当前窗口，请缩短文字或清理其他草稿。{!reason && retry}
    </div>}
  </>;
}
