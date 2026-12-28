import { useLayoutEffect } from "react";
import { useFlowStore } from "../store/useFlowStore";
import { expiredNotice, isLiveDestination, openNotice, useNoticeTarget } from "./notifications";
import { Modal } from "./ui";

// Closing a native dialog restores focus on keydown. Keep swallowing repeats
// from that press even after the dialog goes away or the window loses focus.
// A fresh keydown also ends a hold whose keyup happened in another window.
function useNoticeKeys() {
  useLayoutEffect(() => {
    const held = new Set<string>();
    const down = (e: KeyboardEvent) => {
      if (e.key !== "Enter" && e.key !== "Escape") return;
      if (useNoticeTarget.getState().confirmation) held.add(e.key);
      else if (!e.repeat) held.delete(e.key);
      if (e.repeat && held.has(e.key)) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    const up = (e: KeyboardEvent) => { held.delete(e.key); };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    return () => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
    };
  }, []);
}

export function NoticeConfirmation() {
  useNoticeKeys();
  const confirmation = useNoticeTarget(s => s.confirmation);
  const synced = useFlowStore(s => !!s.socketSnapshot);
  const live = useFlowStore(s => confirmation && !confirmation.expired && s.socketSnapshot &&
    isLiveDestination(s.socketSnapshot, confirmation.target));
  if (!confirmation) return null;
  const { editors, target, fromList } = confirmation;
  const titles = editors.map(e => "「" + e.title + "」").join("、");
  const cancel = () => useNoticeTarget.setState({ confirmation: undefined });
  return <Modal title={fromList ? "离开当前编辑？" : "前往通知？"} close={cancel} backdropClose="click">
    <div className="form-body">
      <p className="confirm-copy" role="status">
        {!synced ? "正在重新连接，暂时无法确认通知状态。" : !live ? expiredNotice(target)
          : `离开${titles}会丢失未保存的修改。` + (fromList ? "要放弃修改并继续吗？" : "要放弃修改并前往通知吗？")}
      </p>
      <footer>
        <button type="button" className="secondary" data-autofocus onClick={cancel}>{fromList ? "返回列表" : "继续编辑"}</button>
        {synced && live && <button type="button" className="destructive"
          onClick={() => openNotice(target, confirmation)}>放弃修改并前往</button>}
      </footer>
    </div>
  </Modal>;
}
