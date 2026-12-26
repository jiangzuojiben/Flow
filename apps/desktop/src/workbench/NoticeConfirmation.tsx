import { useFlowStore } from "../store/useFlowStore";
import { expiredNotice, openNotice, useNoticeTarget } from "./notifications";
import { isLiveNotice } from "./notificationEvents";
import { Modal } from "./ui";

// This dialog sits above the original editor, outside its form and overlay.
// Enter defaults to staying, and Escape closes only this topmost dialog.
export function NoticeConfirmation() {
  const confirmation = useNoticeTarget(s => s.confirmation);
  const synced = useNoticeTarget(s => s.synced);
  const live = useFlowStore(s => confirmation && isLiveNotice(s.snapshot, confirmation.target));
  if (!confirmation) return null;
  const { editor, target } = confirmation;
  const cancel = () => useNoticeTarget.setState({ confirmation: undefined });
  return <Modal title="前往通知？" close={cancel}>
    <div className="form-body">
      <p className="confirm-copy" role="status">
        {!synced ? "正在重新连接，暂时无法确认通知状态。" : !live ? expiredNotice(target)
          : `离开「${editor.title}」会丢失未保存的修改。要放弃修改并前往通知吗？`}
      </p>
      <footer>
        <button type="button" className="secondary" data-autofocus onClick={cancel}>继续编辑</button>
        {synced && live && <button type="button" className="destructive"
          onClick={() => openNotice(target, confirmation)}>放弃修改并前往</button>}
      </footer>
    </div>
  </Modal>;
}
