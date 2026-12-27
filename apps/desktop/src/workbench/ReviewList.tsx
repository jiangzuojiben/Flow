import { Pencil, X } from "lucide-react";
import { openChat, openDiff, openFile, show } from "./actions";
import { useBuffers, useDesk } from "./desk";
import { ChatTarget } from "./ChatTarget";
import { canDraft, draftReview, findReviewDraft, locationLabel, refreshReviews, removeNote, useReviews } from "./review";
import { reviewDraftStatus } from "./reviewDraft";
import { IconButton } from "./ui";

const deliveryLabels = { queued: "已排队", sending: "发送中", failed: "发送失败", aborted: "已停止", delivered: "已发送" };

export function ReviewList({ wtId }: { wtId: string }) {
  const notes = useReviews(s => s.notes).filter(n => n.wtId === wtId);
  const failed = useReviews(s => s.failed === wtId);
  const prompts = useBuffers(s => s.prompts);
  useDesk(s => s.layouts[wtId]);
  if (!notes.length && !failed) return null;
  const available = notes.filter(canDraft);
  const target = findReviewDraft(wtId, available);
  return <section className="review-list" aria-label="评审意见">
    <div className="inspector-title"><strong>评审意见 · {notes.length}</strong>
      {!!available.length && <>
        <button className="secondary" onClick={() => draftReview(wtId)}>{target ? "恢复草稿" : "带入新聊天"}</button>
        <ChatTarget wtId={wtId} choose={tab => draftReview(wtId, tab)}/>
      </>}
    </div>
    {failed && <p className="review-retry" role="alert">无法读取评审意见
      <button className="underline" onClick={() => void refreshReviews(wtId)}>重试</button>
    </p>}
    {notes.map(note => {
      const tab = findReviewDraft(wtId, [note]);
      const delivery = note.delivery;
      const active = !canDraft(note) && delivery;
      const draft = tab && reviewDraftStatus(prompts[tab.id], note);
      const status = active ? deliveryLabels[active.status] : draft ?? (delivery ? deliveryLabels[delivery.status] : "带入草稿");
      const hint = delivery?.status === "delivered" ? "已发送，自动移除失败。点击查看聊天，也可手动移除意见。" :
        status === "草稿已改" ? "查看草稿中的改写，发送后仍会保留原意见。" :
        status === "确认带入" ? "关联已有的文字和原文，发送成功后自动移除意见。" :
        active ? "查看对应聊天" : tab ? "恢复这条意见的草稿" : "将这条意见带入新聊天";
      return <div className="row" key={note.id}>
        <button className="match-row" title={note.text} onClick={() => {
          if (!note.side) return openFile(wtId, note.path, note.from);
          useReviews.setState({ reveal: note.id });
          openDiff(wtId, note.path);
        }}>
          <span className="truncate">{locationLabel(note)}</span><small className="truncate">{note.text}</small>
        </button>
        <button className="review-status" title={hint}
          onClick={() => active ? openChat(wtId, active.sessionId) : draftReview(wtId, undefined, note.id)}>{status}</button>
        <IconButton label="编辑评审意见" onClick={() => show({ type: "review", scope: note, edit: note })}><Pencil size={13}/></IconButton>
        <IconButton label="移除评审意见" onClick={() => show({
          type: "confirm", title: "移除评审意见？", message: locationLabel(note) + " · 已带入的草稿和待发消息会保留。",
          accept: "移除意见", run: () => removeNote(note),
        })}><X/></IconButton>
      </div>;
    })}
  </section>;
}
