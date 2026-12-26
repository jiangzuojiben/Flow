import { flushDrafts, useDesk } from "./desk";
import { useDraftStatus } from "./promptDrafts";

export function DraftWarning({ id }: { id?: string }) {
  const { skipped, failed, textError, indexError, cleanupError, preferencesError, readError, pending } = useDraftStatus();
  const { rememberDrafts, rememberDraftAttachments } = useDesk(s => s.prefs);
  const clearing = (!rememberDrafts && textError) ||
    ((!rememberDrafts || !rememberDraftAttachments) && (indexError || cleanupError));
  const reason = readError ? "草稿读取失败，尚未覆盖原副本。可重启后重试，或用当前输入覆盖。" :
    preferencesError ? "未能保存设置和标签页，重启后可能无法恢复草稿。" :
    clearing ? "未能清除所有草稿副本，请检查本机存储权限后重试。" :
    cleanupError ? "无法更新本机草稿附件，旧副本可能尚未清除。" :
    textError || indexError ? "草稿保存失败，本机存储空间不足或不可用。" :
    failed.size ? "部分草稿附件未保存，关闭窗口后需要补回。请检查本机存储空间。" :
    skipped.size ? (id && skipped.has(id) ? "此草稿文字未保存" : `${skipped.size} 条草稿文字未保存`) +
      "，已超出本机草稿容量。请缩短文字或清理其他草稿。" : "";
  if (!reason) return null;
  return <div role="alert" className="composer-alert">
    {reason} <button className="underline" disabled={pending} onClick={() => flushDrafts(true)}>
      {readError ? "用当前输入覆盖" : clearing ? "重试清理" : "重试保存"}
    </button>
  </div>;
}
